//! Tests a whole session against a client that uses smoltcp, as the browser will.
//!
//! The servers in these tests are ordinary sockets on 127.0.0.1. The client is slow and the queue
//! to it is tiny, which brings out problems that hide on a fast link.

use std::collections::VecDeque;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use smoltcp::iface::{Config, Interface, SocketHandle, SocketSet};
use smoltcp::phy::{self, Device, DeviceCapabilities, Medium};
use smoltcp::socket::tcp::{Socket, SocketBuffer, State};
use smoltcp::time::Instant as SmolInstant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr, Ipv4Packet, UdpPacket};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{mpsc, watch};

use crate::dns::Dns;
use crate::link::{Link, Out};
use crate::packet;
use crate::policy::Policy;
use crate::protocol::{Port, Transport};
use crate::server::{Bridge, MAX_PACKET};
use crate::session::{CLIENT, GATEWAY, Session};

struct Client {
    session: Session,
    queue: mpsc::Receiver<Out>,
    start: Instant,
    wire: Wire,
    iface: Interface,
    sockets: SocketSet<'static>,
    next_port: u16,
}

impl Client {
    fn new(queue_size: usize) -> Self {
        let policy = Policy {
            allow_private: true,
            ..Policy::default()
        };
        let bridge = Bridge {
            origins: Vec::new(),
            token: String::new(),
            dns: Dns::new(policy.clone(), None),
            policy,
            mtu: MAX_PACKET,
            clients: Bridge::client_limit(),
            closing: watch::channel(false).1,
        };
        let start = Instant::now();
        let (out, queue) = mpsc::channel(queue_size);
        let link = Link {
            out,
            gateway: GATEWAY,
            mtu: MAX_PACKET,
            start,
        };
        let mut wire = Wire::default();
        let mut iface = Interface::new(
            Config::new(HardwareAddress::Ip),
            &mut wire,
            SmolInstant::ZERO,
        );
        iface.update_ip_addrs(|addresses| {
            addresses
                .push(IpCidr::new(IpAddress::Ipv4(CLIENT), 0))
                .unwrap();
        });
        Client {
            session: Session::new(Arc::new(bridge), link),
            queue,
            start,
            wire,
            iface,
            sockets: SocketSet::new(Vec::new()),
            next_port: 40000,
        }
    }

    fn socket(&mut self) -> Socket<'static> {
        let buffer = || SocketBuffer::new(vec![0; 128 * 1024]);
        Socket::new(buffer(), buffer())
    }

    fn connect(&mut self, to: SocketAddrV4) -> SocketHandle {
        let mut socket = self.socket();
        self.next_port += 1;
        let remote = (IpAddress::Ipv4(*to.ip()), to.port());
        socket
            .connect(self.iface.context(), remote, self.next_port)
            .unwrap();
        self.sockets.add(socket)
    }

    fn listen(&mut self, port: u16) -> SocketHandle {
        let mut socket = self.socket();
        socket.listen(port).unwrap();
        self.sockets.add(socket)
    }

    fn get(&mut self, handle: SocketHandle) -> &mut Socket<'static> {
        self.sockets.get_mut(handle)
    }

    /// Exchanges packets with the session until `done` returns true.
    async fn run(&mut self, what: &str, mut done: impl FnMut(&mut SocketSet<'static>) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let now = SmolInstant::from_micros(self.start.elapsed().as_micros() as i64);
            self.iface.poll(now, &mut self.wire, &mut self.sockets);
            for packet in self.wire.sent.drain(..) {
                self.session.packet(packet.into());
            }
            if done(&mut self.sockets) {
                return;
            }
            assert!(Instant::now() < deadline, "stuck: {what}");
            tokio::select! {
                out = self.queue.recv() => {
                    if let Some(Out::Packet(packet)) = out {
                        self.wire.received.push_back(packet.into());
                    }
                }
                () = self.session.next_arrival() => {}
                () = tokio::time::sleep(Duration::from_millis(5)) => {}
            }
        }
    }
}

#[derive(Default)]
struct Wire {
    received: VecDeque<Bytes>,
    sent: Vec<Vec<u8>>,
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
        capabilities.max_transmission_unit = MAX_PACKET;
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

/// Waits for something that should happen at once.
async fn soon<T>(what: &str, result: impl Future<Output = T>) -> T {
    let limit = Duration::from_secs(5);
    let result = tokio::time::timeout(limit, result).await;
    result.unwrap_or_else(|_| panic!("waited too long: {what}"))
}

async fn listener() -> (TcpListener, SocketAddrV4) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    (listener, SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

/// Data in which every part looks different.
fn pattern(length: usize) -> Vec<u8> {
    (0..length)
        .map(|i| (i ^ (i >> 8) ^ (i >> 16)) as u8)
        .collect()
}

fn read_all(socket: &mut Socket, into: &mut Vec<u8>) {
    while socket.can_recv() {
        socket
            .recv(|data| {
                into.extend_from_slice(data);
                (data.len(), ())
            })
            .unwrap();
    }
}

/// Connections that wait for room in the queue must take turns, and never block each other.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn many_connections_share_a_tiny_queue() {
    const CONNECTIONS: usize = 100;
    #[cfg(unix)]
    crate::net::allow_many_sockets();
    let expected = pattern(100_000);
    let (listener, address) = listener().await;
    let data = expected.clone();
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let data = data.clone();
            tokio::spawn(async move { stream.write_all(&data).await });
        }
    });

    let mut client = Client::new(2);
    let handles: Vec<_> = (0..CONNECTIONS).map(|_| client.connect(address)).collect();
    let mut received = vec![Vec::new(); CONNECTIONS];
    client
        .run("downloads", |sockets| {
            for (handle, data) in handles.iter().zip(&mut received) {
                let socket = sockets.get_mut::<Socket>(*handle);
                read_all(socket, data);
                if socket.state() == State::CloseWait {
                    socket.close();
                }
            }
            received.iter().all(|data| data.len() >= expected.len())
        })
        .await;
    assert!(received.iter().all(|data| *data == expected));

    // Afterwards, the session has to be free for others.
    let handle = client.connect(address);
    client
        .run("one more connection", |sockets| {
            sockets.get_mut::<Socket>(handle).can_recv()
        })
        .await;
}

/// One side can finish sending while the other goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn each_direction_closes_on_its_own() {
    let (listener, address) = listener().await;
    let sent = pattern(300_000);
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        // The server is slow to start, so that data has to wait in the bridge.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut request = Vec::new();
        stream.read_to_end(&mut request).await.unwrap();
        stream.write_all(b"got it").await.unwrap();
        request
    });

    let mut client = Client::new(2);
    let handle = client.connect(address);
    let (mut position, mut answer) = (0, Vec::new());
    client
        .run("request and answer", |sockets| {
            let socket = sockets.get_mut::<Socket>(handle);
            if socket.may_send() && position < sent.len() {
                position += socket.send_slice(&sent[position..]).unwrap();
                if position == sent.len() {
                    socket.close();
                }
            }
            read_all(socket, &mut answer);
            !socket.is_open()
        })
        .await;
    assert_eq!(answer, b"got it");
    assert!(server.await.unwrap() == sent, "the request changed");
}

/// Everything that the client sent arrives, even if the server has stopped sending long before.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delivers_data_after_the_server_finished_sending() {
    let (listener, address) = listener().await;
    let sent = pattern(3_000_000);
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        stream.shutdown().await.unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        let mut request = Vec::new();
        stream.read_to_end(&mut request).await.unwrap();
        request
    });

    let mut client = Client::new(4);
    let handle = client.connect(address);
    let mut position = 0;
    client
        .run("upload", |sockets| {
            let socket = sockets.get_mut::<Socket>(handle);
            if socket.may_send() && position < sent.len() {
                position += socket.send_slice(&sent[position..]).unwrap();
                if position == sent.len() {
                    socket.close();
                }
            }
            !socket.is_open()
        })
        .await;
    assert!(server.await.unwrap() == sent, "the upload changed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_closed_port_looks_closed() {
    let (listener, address) = listener().await;
    drop(listener);
    let mut client = Client::new(2);
    let handle = client.connect(address);
    client
        .run("refusal", |sockets| {
            let state = sockets.get_mut::<Socket>(handle).state();
            assert_ne!(state, State::Established);
            state == State::Closed
        })
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failures_reach_the_other_side() {
    let (listener, address) = listener().await;
    let mut client = Client::new(2);

    // The server fails. The client must not mistake that for a normal end.
    let handle = client.connect(address);
    let mut open = client.get(handle).state();
    client
        .run("connection", |sockets| {
            open = sockets.get_mut::<Socket>(handle).state();
            open == State::Established
        })
        .await;
    let (stream, _) = listener.accept().await.unwrap();
    crate::net::reset_on_close(&stream);
    drop(stream);
    client
        .run("reset from the server", |sockets| {
            let state = sockets.get_mut::<Socket>(handle).state();
            assert_ne!(state, State::CloseWait, "looks like a normal end");
            state == State::Closed
        })
        .await;

    // The client fails.
    let handle = client.connect(address);
    client
        .run("connection", |sockets| {
            sockets.get_mut::<Socket>(handle).state() == State::Established
        })
        .await;
    let (mut stream, _) = listener.accept().await.unwrap();
    client.get(handle).abort();
    let server = tokio::spawn(async move { stream.read(&mut [0; 10]).await });
    client
        .run("reset from the client", |_| server.is_finished())
        .await;
    let error = server.await.unwrap().unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::ConnectionReset);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_published_port_leads_to_the_client() {
    let mut client = Client::new(2);
    let handle = client.listen(80);
    let port = Port {
        protocol: Transport::Tcp,
        host_port: 0,
        client_port: 80,
    };
    let results = client.session.publish(&[port]).await;
    assert_eq!(results[0].error, None);
    let address = (Ipv4Addr::LOCALHOST, results[0].port.host_port);

    let visitor = tokio::spawn(async move {
        let mut stream = TcpStream::connect(address).await.unwrap();
        stream.write_all(b"hello").await.unwrap();
        stream.shutdown().await.unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await.unwrap();
        answer
    });
    let mut request = Vec::new();
    client
        .run("visit", |sockets| {
            let socket = sockets.get_mut::<Socket>(handle);
            read_all(socket, &mut request);
            if socket.state() == State::CloseWait {
                socket.send_slice(b"welcome").unwrap();
                socket.close();
            }
            visitor.is_finished()
        })
        .await;
    assert_eq!(request, b"hello");
    assert_eq!(visitor.await.unwrap(), "welcome");
}

/// The session can be busy for a moment. Visitors of a published port should not notice.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn many_visitors_can_wait_at_a_published_port() {
    #[cfg(unix)]
    crate::net::allow_many_sockets();
    let mut client = Client::new(2);
    let port = Port {
        protocol: Transport::Tcp,
        host_port: 0,
        client_port: 80,
    };
    let published = client.session.publish(&[port]).await[0].port.host_port;
    let mut visitors = Vec::new();
    for number in 1..=400 {
        let visit = TcpStream::connect((Ipv4Addr::LOCALHOST, published));
        let visitor = soon(&format!("visitor {number}"), visit).await;
        visitors.push(visitor.unwrap());
    }
}

/// This also shows that the largest packets fit into the buffers of the sockets.
#[tokio::test]
async fn udp_packets_of_every_size_pass() {
    let mut client = Client::new(8);
    let from_client = SocketAddrV4::new(CLIENT, 5000);
    let server = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let program = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    crate::net::allow_large_packets(&server);
    crate::net::allow_large_packets(&program);
    let to_server = SocketAddrV4::new(Ipv4Addr::LOCALHOST, server.local_addr().unwrap().port());
    let port = Port {
        protocol: Transport::Udp,
        host_port: 0,
        client_port: 5000,
    };
    let published = client.session.publish(&[port]).await[0].port.host_port;

    let largest = pattern(packet::max_udp_payload(MAX_PACKET));
    let mut buffer = vec![0; MAX_PACKET];
    for size in [0, 1, 1472, 9217, largest.len()] {
        let data = &largest[..size];

        // The client sends to a server, which sends the same back.
        let packet = packet::udp(from_client, to_server, data);
        client.session.packet(packet.into());
        let received = soon("the server", server.recv_from(&mut buffer)).await;
        let (length, bridge) = received.unwrap();
        assert!(&buffer[..length] == data, "to the server, {size}");
        server.send_to(data, bridge).await.unwrap();
        let Some(Out::Packet(packet)) = soon("the client", client.queue.recv()).await else {
            panic!("not a packet");
        };
        assert!(
            packet == packet::udp(to_server, from_client, data),
            "{size}"
        );

        // A program on the PC sends to the published port, and the client sends the same back.
        let address = (Ipv4Addr::LOCALHOST, published);
        program.send_to(data, address).await.unwrap();
        if size == 0 {
            soon("the published port", client.session.next_arrival()).await;
        }
        let Some(Out::Packet(packet)) = soon("the client", client.queue.recv()).await else {
            panic!("not a packet");
        };
        let ip = Ipv4Packet::new_checked(&packet[..]).unwrap();
        let udp = UdpPacket::new_checked(ip.payload()).unwrap();
        assert!(udp.payload() == data, "from the published port, {size}");
        let gateway = SocketAddrV4::new(ip.src_addr(), udp.src_port());
        let packet = packet::udp(from_client, gateway, data);
        client.session.packet(packet.into());
        let length = soon("the program", program.recv(&mut buffer)).await;
        assert!(&buffer[..length.unwrap()] == data, "to the program, {size}");
    }
}
