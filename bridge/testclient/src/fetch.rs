//! Downloads a file, to measure speed.
//!
//! `fetch` uses the bridge, with smoltcp on this side as well. That is how the browser will use
//! it. `direct` uses an ordinary socket. Both print one line of JSON.

use std::collections::VecDeque;
use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{FutureExt, SinkExt, StreamExt};
use serde_json::json;
use smoltcp::iface::{Config, Interface, SocketSet};
use smoltcp::phy::{self, Device, DeviceCapabilities, Medium};
use smoltcp::socket::tcp::{Socket, SocketBuffer};
use smoltcp::time::Instant as SmolInstant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

use crate::{Options, Result, open};

const BUFFER: usize = 1024 * 1024;

struct Target {
    address: Ipv4Addr,
    port: u16,
    request: String,
}

/// Reads `<address>[:<port>] <host> <path> [<bytes>]`. The address is separate from the host, so
/// that DNS is not part of the measurement.
fn target(options: &Options) -> Result<Target> {
    let [address, host, path, limit @ ..] = &options.rest[..] else {
        return Err("expected <address>[:<port>] <host> <path> [<bytes>]".into());
    };
    let (address, port) = address.split_once(':').unwrap_or((address, "80"));
    let range = match limit.first() {
        Some(bytes) => format!("Range: bytes=0-{}\r\n", bytes.parse::<u64>()? - 1),
        None => String::new(),
    };
    Ok(Target {
        address: address.parse()?,
        port: port.parse()?,
        request: format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{range}Connection: close\r\n\r\n"),
    })
}

#[derive(Default)]
struct Timing {
    connected: Option<Duration>,
    first_byte: Option<Duration>,
    head: Vec<u8>,
    bytes: u64,
}

impl Timing {
    fn data(&mut self, start: Instant, data: &[u8]) {
        self.first_byte.get_or_insert_with(|| start.elapsed());
        if self.head.len() < 15 {
            self.head.extend(data.iter().take(15 - self.head.len()));
        }
        self.bytes += data.len() as u64;
    }

    fn print(&self, start: Instant) -> Result<()> {
        let total = start.elapsed().as_secs_f64();
        let ms = |t: Option<Duration>| t.map_or(-1.0, |t| t.as_secs_f64() * 1000.0);
        let status = String::from_utf8_lossy(&self.head);
        println!(
            "{}",
            json!({
                "status": status.split(' ').nth(1),
                "connect_ms": ms(self.connected),
                "first_byte_ms": ms(self.first_byte),
                "seconds": total,
                "bytes": self.bytes,
                "megabytes_per_second": self.bytes as f64 / total / 1e6,
            })
        );
        Ok(())
    }
}

pub async fn direct(options: &Options) -> Result<()> {
    let target = target(options)?;
    // The first connection of a process is slow on Windows, because it loads libraries. `fetch`
    // has that behind it when its clock starts, so do the same here.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    TcpStream::connect(listener.local_addr()?).await?;

    let mut timing = Timing::default();
    let start = Instant::now();
    let mut stream = TcpStream::connect((target.address, target.port)).await?;
    timing.connected = Some(start.elapsed());
    stream.write_all(target.request.as_bytes()).await?;
    let mut buffer = vec![0; BUFFER];
    loop {
        match stream.read(&mut buffer).await? {
            0 => return timing.print(start),
            length => timing.data(start, &buffer[..length]),
        }
    }
}

pub async fn fetch(options: &Options) -> Result<()> {
    let target = target(options)?;
    let (mut link, welcome) = open(options).await?;
    let text = |name: &str| welcome[name].as_str().unwrap_or_default().to_string();
    let address: Ipv4Addr = text("address").parse()?;
    let gateway: Ipv4Addr = text("gateway").parse()?;

    let mut wire = Wire {
        received: VecDeque::new(),
        sent: Vec::new(),
        mtu: welcome["mtu"].as_u64().unwrap_or(1500) as usize,
    };
    let start = Instant::now();
    let now = || SmolInstant::from_micros(start.elapsed().as_micros() as i64);
    let mut config = Config::new(HardwareAddress::Ip);
    config.random_seed = std::process::id().into();
    let mut iface = Interface::new(config, &mut wire, now());
    iface.update_ip_addrs(|addresses| {
        let own = IpCidr::new(IpAddress::Ipv4(address), 32);
        addresses.push(own).expect("the list was empty");
    });
    iface.routes_mut().add_default_ipv4_route(gateway)?;
    let mut socket = Socket::new(
        SocketBuffer::new(vec![0; BUFFER]),
        SocketBuffer::new(vec![0; 64 * 1024]),
    );
    let remote = (IpAddress::Ipv4(target.address), target.port);
    socket.connect(iface.context(), remote, 40000)?;
    let mut sockets = SocketSet::new(Vec::new());
    let handle = sockets.add(socket);

    let mut timing = Timing::default();
    loop {
        iface.poll(now(), &mut wire, &mut sockets);
        let socket = sockets.get_mut::<Socket>(handle);
        if timing.connected.is_none() && socket.may_send() {
            timing.connected = Some(start.elapsed());
            socket.send_slice(target.request.as_bytes())?;
        }
        while socket.can_recv() {
            socket.recv(|data| {
                timing.data(start, data);
                (data.len(), ())
            })?;
        }
        let finished = timing.connected.is_some() && !socket.may_recv();
        if !socket.is_open() && !finished {
            return Err("the connection failed".into());
        }
        // Reading made room for more data. Tell the other side.
        iface.poll(now(), &mut wire, &mut sockets);
        for packet in wire.sent.drain(..) {
            link.feed(Message::Binary(packet.into())).await?;
        }
        link.flush().await?;
        if finished {
            return timing.print(start);
        }

        let wait = iface
            .poll_delay(now(), &sockets)
            .map_or(Duration::from_secs(10), Duration::from);
        let mut message = tokio::select! {
            message = link.next() => message,
            () = tokio::time::sleep(wait) => continue,
        };
        // Take everything else that has already arrived.
        for _ in 0..64 {
            match message {
                Some(Ok(Message::Binary(packet))) => wire.received.push_back(packet),
                Some(Ok(_)) => {}
                other => return Err(format!("the link failed: {other:?}").into()),
            }
            match link.next().now_or_never() {
                Some(next) => message = next,
                None => break,
            }
        }
    }
}

struct Wire {
    received: VecDeque<Bytes>,
    sent: Vec<Vec<u8>>,
    mtu: usize,
}

impl Device for Wire {
    type RxToken<'a> = RxToken;
    type TxToken<'a> = TxToken<'a>;

    fn receive(&mut self, _: SmolInstant) -> Option<(RxToken, TxToken<'_>)> {
        let packet = self.received.pop_front()?;
        Some((RxToken(packet), TxToken(&mut self.sent)))
    }

    fn transmit(&mut self, _: SmolInstant) -> Option<TxToken<'_>> {
        Some(TxToken(&mut self.sent))
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut capabilities = DeviceCapabilities::default();
        capabilities.medium = Medium::Ip;
        capabilities.max_transmission_unit = self.mtu;
        capabilities
    }
}

struct RxToken(Bytes);

impl phy::RxToken for RxToken {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.0)
    }
}

struct TxToken<'a>(&'a mut Vec<Vec<u8>>);

impl phy::TxToken for TxToken<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut packet = vec![0; len];
        let result = f(&mut packet);
        self.0.push(packet);
        result
    }
}
