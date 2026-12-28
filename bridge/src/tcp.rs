//! Relays one TCP connection between the client and the PC.
//!
//! smoltcp speaks TCP with the client. On the other side is an ordinary stream. Each connection
//! has its own small smoltcp interface with one socket, so connections share no state and need no
//! locks. The session sorts the client's packets by connection before they get here.

use std::collections::VecDeque;
use std::future::poll_fn;
use std::io;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::pin::{Pin, pin};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use smoltcp::iface::{Config, Interface, SocketSet};
use smoltcp::phy::{self, Device, DeviceCapabilities, Medium};
use smoltcp::socket::tcp::{Socket, SocketBuffer, State};
use smoltcp::time::Instant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_util::sync::PollSender;

use crate::link::{Link, Out};
use crate::packet::{self, unreachable};
use crate::{net, window};

/// How much data can be on its way in each direction. One connection cannot be faster than one
/// buffer per round trip on the link.
///
/// Do not make this smaller to save memory. From about 1 MB, Windows only provides memory for the
/// parts that are used. It fills smaller blocks with zeros at once, and with buffers of 512 KB, a
/// thousand idle connections took a gigabyte.
const BUFFER: usize = 1024 * 1024;

/// How long the PC may take to connect.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// How long the client may take to answer while a connection opens.
const OPEN_TIMEOUT: Duration = Duration::from_secs(20);
/// How often to check that the client still knows an idle connection, and when to give up.
const KEEP_ALIVE: Duration = Duration::from_secs(60);
const DEAD_AFTER: Duration = Duration::from_secs(300);

/// How a connection starts on the client's side.
pub enum Open {
    /// The client opened it with this packet.
    FromClient(Bytes),
    /// A program on the PC opened it, through a published port.
    ToClient,
}

#[derive(Debug, PartialEq, Eq)]
pub enum End {
    /// Both sides finished sending.
    Finished,
    /// The client gave up on the connection, or stopped answering.
    ClientFailed,
    /// The stream on the PC failed. The client has been told.
    HostFailed,
    /// The client's link closed.
    LinkClosed,
}

/// Handles a connection that the client opens to `dst`.
///
/// The client only sees the connection open once it really is open. A closed port looks closed.
pub async fn outgoing(
    client: SocketAddrV4,
    dst: SocketAddrV4,
    syn: Bytes,
    mut packets: mpsc::Receiver<Bytes>,
    link: Link,
) {
    let connecting = async {
        let late = |_| Err(io::ErrorKind::TimedOut.into());
        let result = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(dst)).await;
        result.unwrap_or_else(late)
    };
    let (mut stream, syn) = match open(connecting, client, syn, &mut packets, &link).await {
        Ok(opened) => opened,
        Err(reason) => {
            crate::detail!("tcp {dst}: {reason}");
            return;
        }
    };
    net::prepare(&stream);
    let end = relay(
        &mut stream,
        dst,
        client,
        Open::FromClient(syn),
        packets,
        &link,
    )
    .await;
    if end != End::Finished {
        net::reset_on_close(&stream);
    }
    crate::detail!("tcp {dst}: {end:?}");
}

/// Waits until the PC has connected. Returns the stream and the packet that opens the connection
/// on the client's side, or why there is nothing more to do.
async fn open<S>(
    connecting: impl Future<Output = io::Result<S>>,
    client: SocketAddrV4,
    mut syn: Bytes,
    packets: &mut mpsc::Receiver<Bytes>,
    link: &Link,
) -> Result<(S, Bytes), String> {
    let mut connecting = pin!(connecting);
    loop {
        tokio::select! {
            // First the packets, because the client may have started again in the meantime. Its
            // latest attempt counts.
            biased;
            packet = packets.recv() => {
                let packet = packet.ok_or("the link closed")?;
                match packet::read(&packet, *client.ip()) {
                    Ok(packet::Request::Tcp { opens: true, .. }) => syn = packet,
                    // Without this, the server could still see a connection that breaks at once.
                    Ok(packet::Request::Tcp { resets: true, .. }) => {
                        return Err("the client gave up".into());
                    }
                    _ => {}
                }
            }
            result = &mut connecting => {
                let error = match result {
                    Ok(stream) => return Ok((stream, syn)),
                    Err(error) => error,
                };
                if let Some(answer) = refusal(&error, link.gateway, &syn) {
                    link.send(answer).await;
                }
                return Err(error.to_string());
            }
        }
    }
}

/// The packet that tells the client why the PC could not connect, if it should get one.
fn refusal(error: &io::Error, gateway: Ipv4Addr, syn: &[u8]) -> Option<Vec<u8>> {
    use io::ErrorKind::*;
    let code = match error.kind() {
        // macOS resets a connection when too many wait at the server's port.
        ConnectionRefused | ConnectionReset => return packet::tcp_reset(syn),
        // Nobody answers on a real network either. The client knows how long it wants to wait.
        TimedOut => return None,
        NetworkUnreachable | NetworkDown | AddrNotAvailable => unreachable::NETWORK,
        _ => unreachable::HOST,
    };
    Some(packet::icmp_unreachable(gateway, syn, code))
}

/// Handles a connection that arrived at a published port.
pub async fn incoming(
    mut stream: TcpStream,
    gateway: SocketAddrV4,
    client: SocketAddrV4,
    packets: mpsc::Receiver<Bytes>,
    link: Link,
) {
    net::prepare(&stream);
    net::buffer_more(&stream);
    let end = relay(&mut stream, gateway, client, Open::ToClient, packets, &link).await;
    if end != End::Finished {
        net::reset_on_close(&stream);
    }
    crate::detail!("tcp to client port {}: {end:?}", client.port());
}

/// Moves data between `stream` and the client until both sides have finished.
///
/// `local` is the address that the client sees on the other end.
pub async fn relay<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    local: SocketAddrV4,
    client: SocketAddrV4,
    open: Open,
    packets: mpsc::Receiver<Bytes>,
    link: &Link,
) -> End {
    let mut relay = Relay::new(local, client, open, packets, link);
    let mut timer = pin!(tokio::time::sleep(Duration::ZERO));
    poll_fn(|cx| relay.poll(cx, Pin::new(&mut *stream), timer.as_mut())).await
}

struct Relay {
    link: Link,
    wire: Wire,
    iface: Interface,
    sockets: SocketSet<'static>,
    handle: smoltcp::iface::SocketHandle,
    packets: mpsc::Receiver<Bytes>,
    /// When `timer` will fire.
    armed: Option<Instant>,
    established: bool,
    /// smoltcp has nothing more to exchange with the client.
    over: bool,
    /// The PC's side has finished sending.
    host_done: bool,
    /// The client has finished sending. Some of its data may still wait for the PC's side.
    client_closed: bool,
    /// The client has finished sending, and the PC's side has everything.
    client_done: bool,
    host_failed: bool,
}

impl Relay {
    fn new(
        local: SocketAddrV4,
        client: SocketAddrV4,
        open: Open,
        packets: mpsc::Receiver<Bytes>,
        link: &Link,
    ) -> Self {
        let mut wire = Wire {
            received: VecDeque::new(),
            output: Output {
                queue: PollSender::new(link.out.clone()),
                has_place: false,
                full: false,
            },
            mtu: link.mtu,
        };
        let mut config = Config::new(HardwareAddress::Ip);
        config.random_seed = getrandom::u64().expect("the system has random numbers");
        let mut iface = Interface::new(config, &mut wire, link.now());
        iface.update_ip_addrs(|addrs| {
            // A prefix of 0 means that every address, and so the client, is directly connected.
            let address = IpCidr::new(IpAddress::Ipv4(*local.ip()), 0);
            addrs.push(address).expect("the list was empty");
        });

        let mut socket = Socket::new(
            SocketBuffer::new(vec![0; BUFFER]),
            SocketBuffer::new(vec![0; BUFFER]),
        );
        // The link loses nothing and is fast, so waiting to combine data or acknowledgements
        // would only add delay.
        socket.set_nagle_enabled(false);
        socket.set_ack_delay(None);
        socket.set_timeout(Some(OPEN_TIMEOUT.into()));

        match open {
            Open::FromClient(syn) => {
                socket
                    .listen((IpAddress::Ipv4(*local.ip()), local.port()))
                    .expect("a new socket with a port can listen");
                wire.received.push_back(syn);
            }
            Open::ToClient => socket
                .connect(
                    iface.context(),
                    (IpAddress::Ipv4(*client.ip()), client.port()),
                    (IpAddress::Ipv4(*local.ip()), local.port()),
                )
                .expect("a new socket with addresses and ports can connect"),
        }

        let mut sockets = SocketSet::new(Vec::with_capacity(1));
        let handle = sockets.add(socket);
        Relay {
            link: link.clone(),
            wire,
            iface,
            sockets,
            handle,
            packets,
            armed: None,
            established: false,
            over: false,
            host_done: false,
            client_closed: false,
            client_done: false,
            host_failed: false,
        }
    }

    fn poll<S: AsyncRead + AsyncWrite>(
        &mut self,
        cx: &mut Context<'_>,
        mut stream: Pin<&mut S>,
        mut timer: Pin<&mut tokio::time::Sleep>,
    ) -> Poll<End> {
        loop {
            // Let smoltcp handle what the client sent, and send what is due.
            while self.wire.received.len() < 64 {
                match self.packets.poll_recv(cx) {
                    Poll::Ready(Some(packet)) => self.wire.received.push_back(packet),
                    Poll::Ready(None) => return Poll::Ready(End::LinkClosed),
                    Poll::Pending => break,
                }
            }
            let now = self.link.now();
            if !self.over {
                self.wire.output.full = false;
                self.iface.poll(now, &mut self.wire, &mut self.sockets);
                self.over = self.is_over();
                self.wire.output.full &= !self.over;
                self.wire.output.release_unused();
            }
            if self.move_data(cx, stream.as_mut()) {
                continue;
            }
            if self.over {
                return match self.end() {
                    Some(end) => Poll::Ready(end),
                    None => Poll::Pending,
                };
            }

            // Nothing more to do now. Make sure that the right events wake this task.
            if self.wire.output.full {
                match self.wire.output.poll_place(cx) {
                    Poll::Ready(true) => continue,
                    Poll::Ready(false) => return Poll::Ready(End::LinkClosed),
                    Poll::Pending => return Poll::Pending,
                }
            }
            if let Some(at) = self.iface.poll_at(now, &self.sockets) {
                // Moving the timer costs time, and the deadline moves with every packet. So only
                // move it forward. If it fires early, this loop sets it again.
                if self.armed.is_none_or(|armed| at < armed) {
                    let wait = Duration::from(at.max(now) - now).max(Duration::from_millis(1));
                    timer.as_mut().reset(tokio::time::Instant::now() + wait);
                    self.armed = Some(at);
                }
            }
            if self.armed.is_some() && timer.as_mut().poll(cx).is_ready() {
                self.armed = None;
                continue;
            }
            return Poll::Pending;
        }
    }

    /// Whether smoltcp is done with the client.
    fn is_over(&self) -> bool {
        let socket = self.sockets.get::<Socket>(self.handle);
        match socket.state() {
            // smoltcp forgets the client's address once it has told it everything.
            State::Closed => socket.remote_endpoint().is_none(),
            // Waiting here guards against late packets on an unreliable network. This link
            // delivers everything in order, so it is enough that the last answer is out.
            State::TimeWait => !self.wire.output.full,
            // The client reset the connection before it was fully open.
            State::Listen => !self.wire.output.full,
            _ => false,
        }
    }

    /// How the connection ended, or `None` while the PC's side still has to take some data.
    fn end(&self) -> Option<End> {
        if self.host_failed {
            Some(End::HostFailed)
        } else if self.client_closed && !self.client_done {
            None
        } else if self.host_done && self.client_done {
            Some(End::Finished)
        } else {
            Some(End::ClientFailed)
        }
    }

    /// Moves as much data as possible, and returns whether smoltcp now has something to do.
    fn move_data<S: AsyncRead + AsyncWrite>(
        &mut self,
        cx: &mut Context<'_>,
        mut stream: Pin<&mut S>,
    ) -> bool {
        let socket = self.sockets.get_mut::<Socket>(self.handle);
        let mut moved = false;

        if !self.established && socket.may_send() {
            self.established = true;
            socket.set_timeout(Some(DEAD_AFTER.into()));
            socket.set_keep_alive(Some(KEEP_ALIVE.into()));
        }

        // From the client to the PC.
        while socket.can_recv() && !self.host_failed {
            let result = socket.recv(|data| match stream.as_mut().poll_write(cx, data) {
                Poll::Ready(Ok(count)) => (count, Poll::Ready(Ok(count))),
                other => (0, other),
            });
            match result {
                Ok(Poll::Ready(Ok(count))) if count > 0 => moved = true,
                Ok(Poll::Pending) => break,
                // The PC's side is gone.
                _ => {
                    self.host_failed = true;
                    socket.abort();
                    return true;
                }
            }
        }
        self.client_closed |= matches!(
            socket.state(),
            State::CloseWait | State::LastAck | State::Closing | State::TimeWait
        );
        if self.client_closed
            && !self.client_done
            && !socket.can_recv()
            && stream.as_mut().poll_shutdown(cx).is_ready()
        {
            self.client_done = true;
            moved = true;
        }

        // From the PC to the client.
        while !self.host_done && socket.can_send() {
            let result = socket.send(|space| {
                let mut buffer = ReadBuf::new(space);
                match stream.as_mut().poll_read(cx, &mut buffer) {
                    Poll::Ready(Ok(())) => {
                        let count = buffer.filled().len();
                        (count, Poll::Ready(Ok(count)))
                    }
                    Poll::Ready(Err(error)) => (0, Poll::Ready(Err(error))),
                    Poll::Pending => (0, Poll::Pending),
                }
            });
            match result {
                Ok(Poll::Ready(Ok(0))) => {
                    self.host_done = true;
                    socket.close();
                    moved = true;
                }
                Ok(Poll::Ready(Ok(_))) => moved = true,
                Ok(Poll::Pending) => break,
                _ => {
                    self.host_failed = true;
                    socket.abort();
                    return true;
                }
            }
        }
        moved
    }
}

/// The "network card" of one connection: a queue in, and the link's queue out.
struct Wire {
    received: VecDeque<Bytes>,
    output: Output,
    mtu: usize,
}

impl Device for Wire {
    type RxToken<'a> = RxToken;
    type TxToken<'a> = TxToken<'a>;

    fn receive(&mut self, _: Instant) -> Option<(RxToken, TxToken<'_>)> {
        if self.received.is_empty() {
            return None;
        }
        // Handling a packet can produce an answer, so there must be a place for one.
        let place = self.output.place()?;
        Some((RxToken(self.received.pop_front()?), place))
    }

    fn transmit(&mut self, _: Instant) -> Option<TxToken<'_>> {
        self.output.place()
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut capabilities = DeviceCapabilities::default();
        capabilities.medium = Medium::Ip;
        capabilities.max_transmission_unit = self.mtu;
        capabilities
    }
}

/// A connection's access to the link's queue, which all connections share.
///
/// When the queue is full, connections line up for the next free place. A connection that gets a
/// place has to use it. If it only took it as a sign to try again, the place would go to the next
/// one in line, and with enough connections it would go around forever.
struct Output {
    queue: PollSender<Out>,
    /// `queue` holds a place that this connection waited for.
    has_place: bool,
    /// smoltcp wanted to send, but there was no place.
    full: bool,
}

impl Output {
    fn place(&mut self) -> Option<TxToken<'_>> {
        if self.has_place {
            return Some(TxToken::Held(self));
        }
        let free = self.queue.get_ref().and_then(|q| q.try_reserve().ok());
        self.full |= free.is_none();
        free.map(TxToken::Free)
    }

    /// Lines up for a place and holds it. Returns false if the link has closed.
    fn poll_place(&mut self, cx: &mut Context<'_>) -> Poll<bool> {
        self.queue.poll_reserve(cx).map(|result| {
            self.has_place = result.is_ok();
            result.is_ok()
        })
    }

    /// Lets others have the place, or the spot in the line, if smoltcp has nothing left to send.
    fn release_unused(&mut self) {
        if self.has_place || !self.full {
            self.queue.abort_send();
            self.has_place = false;
        }
    }
}

struct RxToken(Bytes);

impl phy::RxToken for RxToken {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(&self.0)
    }
}

enum TxToken<'a> {
    /// A place that was free.
    Free(mpsc::Permit<'a, Out>),
    /// The place that the connection waited for.
    Held(&'a mut Output),
}

impl phy::TxToken for TxToken<'_> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, len: usize, f: F) -> R {
        let mut packet = vec![0; len];
        let result = f(&mut packet);
        window::hold_back(&mut packet);
        match self {
            TxToken::Free(place) => place.send(Out::Packet(packet)),
            TxToken::Held(output) => {
                output.has_place = false;
                // This only fails when the link has closed, and then there is nobody to tell.
                let _ = output.queue.send_item(Out::Packet(packet));
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use smoltcp::phy::ChecksumCapabilities;
    use smoltcp::wire::{
        Icmpv4Message, Icmpv4Packet, IpProtocol, Ipv4Packet, Ipv4Repr, TcpControl, TcpPacket,
        TcpRepr, TcpSeqNumber,
    };

    use super::*;
    use crate::session::{CLIENT, GATEWAY};

    const FROM: SocketAddrV4 = SocketAddrV4::new(CLIENT, 40000);
    const TO: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(93, 184, 216, 34), 80);

    /// A packet without data from the client.
    fn tcp(control: TcpControl, seq: i32) -> Bytes {
        let checksums = ChecksumCapabilities::default();
        let tcp = TcpRepr {
            src_port: FROM.port(),
            dst_port: TO.port(),
            control,
            seq_number: TcpSeqNumber(seq),
            ack_number: None,
            window_len: 1000,
            window_scale: None,
            max_seg_size: None,
            sack_permitted: false,
            sack_ranges: [None; 3],
            timestamp: None,
            payload: &[],
        };
        let ip = Ipv4Repr {
            src_addr: *FROM.ip(),
            dst_addr: *TO.ip(),
            next_header: IpProtocol::Tcp,
            payload_len: tcp.buffer_len(),
            hop_limit: 64,
        };
        let mut packet = vec![0; ip.buffer_len() + tcp.buffer_len()];
        let mut whole = Ipv4Packet::new_unchecked(&mut packet[..]);
        ip.emit(&mut whole, &checksums);
        tcp.emit(
            &mut TcpPacket::new_unchecked(whole.payload_mut()),
            &IpAddress::Ipv4(*FROM.ip()),
            &IpAddress::Ipv4(*TO.ip()),
            &checksums,
        );
        packet.into()
    }

    fn link() -> (Link, mpsc::Receiver<Out>) {
        let (out, queue) = mpsc::channel(8);
        let link = Link {
            out,
            gateway: GATEWAY,
            mtu: 65535,
            start: std::time::Instant::now(),
        };
        (link, queue)
    }

    /// What the client gets after an error of the PC.
    async fn answer_to(error: io::ErrorKind) -> &'static str {
        let (link, mut queue) = link();
        let (_sender, mut packets) = mpsc::channel(8);
        let connecting = std::future::ready(Err::<(), _>(error.into()));
        let syn = tcp(TcpControl::Syn, 1);
        assert!(
            open(connecting, FROM, syn, &mut packets, &link)
                .await
                .is_err()
        );
        drop(link);
        let Some(Out::Packet(packet)) = queue.recv().await else {
            return "nothing";
        };
        let ip = Ipv4Packet::new_checked(&packet[..]).unwrap();
        assert_eq!(ip.dst_addr(), CLIENT);
        if ip.next_header() == IpProtocol::Tcp {
            assert_eq!(ip.src_addr(), *TO.ip());
            assert!(TcpPacket::new_checked(ip.payload()).unwrap().rst());
            return "reset";
        }
        assert_eq!(ip.src_addr(), GATEWAY);
        let icmp = Icmpv4Packet::new_checked(ip.payload()).unwrap();
        assert_eq!(icmp.msg_type(), Icmpv4Message::DstUnreachable);
        match icmp.msg_code() {
            unreachable::NETWORK => "no network",
            unreachable::HOST => "no host",
            code => panic!("code {code}"),
        }
    }

    #[tokio::test]
    async fn errors_look_like_those_of_a_network() {
        use io::ErrorKind::*;
        assert_eq!(answer_to(ConnectionRefused).await, "reset");
        assert_eq!(answer_to(ConnectionReset).await, "reset");
        assert_eq!(answer_to(TimedOut).await, "nothing");
        assert_eq!(answer_to(NetworkUnreachable).await, "no network");
        assert_eq!(answer_to(HostUnreachable).await, "no host");
        assert_eq!(answer_to(Other).await, "no host");
    }

    #[tokio::test]
    async fn the_client_can_give_up_or_start_again_while_the_pc_connects() {
        let (link, mut queue) = link();
        let (sender, mut packets) = mpsc::channel(8);
        let first = tcp(TcpControl::Syn, 1);
        let second = tcp(TcpControl::Syn, 2);
        sender.try_send(second.clone()).unwrap();
        let connected = std::future::ready(Ok(()));
        let opened = open(connected, FROM, first.clone(), &mut packets, &link).await;
        assert_eq!(opened, Ok(((), second)));

        sender.try_send(tcp(TcpControl::Rst, 2)).unwrap();
        let never = std::future::pending::<io::Result<()>>();
        let opened = open(never, FROM, first, &mut packets, &link).await;
        assert_eq!(opened, Err("the client gave up".into()));
        assert!(queue.try_recv().is_err(), "nobody listens any more");
    }
}
