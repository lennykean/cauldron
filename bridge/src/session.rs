//! One connected client: sorts its packets, and starts a task for each new flow.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::Arc;

use bytes::Bytes;
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{Semaphore, mpsc};
use tokio::task::{AbortHandle, JoinSet};

use crate::dns::Over;
use crate::link::{Link, Out};
use crate::packet::{self, Request, unreachable};
use crate::policy::Blocked;
use crate::protocol::{self, FromClient, Port, PortResult, ToClient, Transport, close};
use crate::server::Bridge;
use crate::{net, ping, tcp, udp};

/// The two ends of the link. Every client has the same address, because clients cannot see each
/// other. The numbers spell C-A-U-L-D on a phone keypad, and are unlikely to be in use elsewhere.
pub const GATEWAY: Ipv4Addr = Ipv4Addr::new(10, 228, 53, 1);
pub const CLIENT: Ipv4Addr = Ipv4Addr::new(10, 228, 53, 2);
const DNS_PORT: u16 = 53;

/// Limits for one client. They only stop a runaway program from exhausting the PC.
const MAX_TCP: usize = 2048;
const MAX_UDP: usize = 1024;
const MAX_PINGS: usize = 256;
const MAX_LOOKUPS: usize = 256;

/// How many packets may wait for one TCP connection. The TCP window limits this first, unless a
/// program sends a great many tiny packets.
const TCP_QUEUE: usize = 1024;

/// How many connections to published ports may wait until the session handles them. The system has
/// a queue too, but macOS only keeps 128 there and resets some of the others.
const ARRIVALS: usize = 1024;

/// The address that the client sees on the other end, and the client's own port.
type Flow = (SocketAddrV4, u16);

/// Something that arrived at a published port.
pub enum Arrival {
    Tcp(TcpStream, u16),
    Udp(udp::Arrival),
}

pub struct Session {
    bridge: Arc<Bridge>,
    link: Link,
    /// Ends with the session, and closes every socket that belongs to it.
    tasks: JoinSet<()>,
    tcp: HashMap<Flow, mpsc::Sender<Bytes>>,
    udp: HashMap<Flow, mpsc::Sender<Bytes>>,
    /// By address and by the identifier that the pinging program chose.
    pings: HashMap<(Ipv4Addr, u16), mpsc::Sender<ping::Request>>,
    published: HashMap<(Transport, u16), AbortHandle>,
    arrivals: (mpsc::Sender<Arrival>, mpsc::Receiver<Arrival>),
    next_port: u16,
    lookups: Arc<Semaphore>,
}

impl Session {
    pub fn new(bridge: Arc<Bridge>, link: Link) -> Self {
        Session {
            bridge,
            link,
            tasks: JoinSet::new(),
            tcp: HashMap::new(),
            udp: HashMap::new(),
            pings: HashMap::new(),
            published: HashMap::new(),
            arrivals: mpsc::channel(ARRIVALS),
            next_port: 49152,
            lookups: Arc::new(Semaphore::new(MAX_LOOKUPS)),
        }
    }

    /// Handles what arrives at published ports. It only finishes when something did.
    pub async fn next_arrival(&mut self) {
        let Some(arrival) = self.arrivals.1.recv().await else {
            return;
        };
        self.forget_finished();
        match arrival {
            Arrival::Tcp(stream, client_port) => {
                let client = SocketAddrV4::new(CLIENT, client_port);
                if self.tcp.len() >= MAX_TCP {
                    return;
                }
                let Some(gateway) = self.free_port(client_port) else {
                    return;
                };
                let (sender, receiver) = mpsc::channel(TCP_QUEUE);
                self.tcp.insert((gateway, client_port), sender);
                let link = self.link.clone();
                self.tasks
                    .spawn(tcp::incoming(stream, gateway, client, receiver, link));
            }
            Arrival::Udp(arrival) => {
                let client = SocketAddrV4::new(CLIENT, arrival.client_port);
                if self.udp.len() >= MAX_UDP {
                    return;
                }
                let Some(gateway) = self.free_port(client.port()) else {
                    return;
                };
                let (sender, receiver) = mpsc::channel(udp::QUEUE);
                self.udp.insert((gateway, client.port()), sender);
                let link = self.link.clone();
                self.tasks
                    .spawn(udp::incoming(arrival, gateway, client, receiver, link));
            }
        }
    }

    /// Picks a port on the gateway's address for a new flow to the client.
    fn free_port(&mut self, client_port: u16) -> Option<SocketAddrV4> {
        for _ in 49152..=u16::MAX {
            let gateway = SocketAddrV4::new(GATEWAY, self.next_port);
            self.next_port = self.next_port.checked_add(1).unwrap_or(49152);
            let flow = (gateway, client_port);
            if !self.tcp.contains_key(&flow) && !self.udp.contains_key(&flow) {
                return Some(gateway);
            }
        }
        None
    }

    /// Handles one packet from the client. This never waits, so that a slow flow cannot hold up
    /// the others.
    pub fn packet(&mut self, packet: Bytes) {
        let request = match packet::read(&packet, CLIENT) {
            Ok(request) => request,
            Err(reason) => {
                crate::detail!("ignored {reason}");
                return;
            }
        };
        match request {
            Request::Tcp {
                dst,
                client_port,
                opens,
                resets,
            } => self.tcp_packet(packet, dst, client_port, opens, resets),
            Request::Udp {
                dst,
                client_port,
                payload,
            } => {
                if *dst.ip() == GATEWAY && dst.port() == DNS_PORT {
                    let query = packet.slice_ref(payload);
                    self.lookup(query, client_port);
                } else {
                    self.udp_packet(packet, dst, client_port);
                }
            }
            Request::Ping {
                dst,
                ident,
                seq,
                ttl,
                payload,
            } => {
                let data = packet.slice_ref(payload);
                self.ping(&packet, dst, ident, ping::Request { seq, ttl, data });
            }
            Request::Ignore => {}
            Request::Unsupported { dst } => {
                if self.bridge.policy.check(dst).is_ok() {
                    let error = packet::icmp_unreachable(dst, &packet, unreachable::PROTOCOL);
                    self.link.send_or_drop(error);
                }
            }
        }
    }

    fn tcp_packet(
        &mut self,
        mut packet: Bytes,
        dst: SocketAddrV4,
        client_port: u16,
        opens: bool,
        resets: bool,
    ) {
        let flow = (dst, client_port);
        if let Some(sender) = self.tcp.get(&flow) {
            match sender.try_send(packet) {
                Ok(()) => return,
                Err(mpsc::error::TrySendError::Full(_)) => {
                    crate::detail!("tcp {dst}: dropped a packet, too many are waiting");
                    return;
                }
                // The connection has ended. This may be a new one with the same ports.
                Err(mpsc::error::TrySendError::Closed(unsent)) => {
                    packet = unsent;
                    self.tcp.remove(&flow);
                }
            }
        }
        if !opens {
            if !resets && let Some(reset) = packet::tcp_reset(&packet) {
                self.link.send_or_drop(reset);
            }
            return;
        }

        let client = SocketAddrV4::new(CLIENT, client_port);
        let link = self.link.clone();
        if *dst.ip() == GATEWAY {
            if dst.port() != DNS_PORT {
                self.link
                    .send_or_drop(packet::tcp_reset(&packet).expect("a first packet is no reset"));
                return;
            }
            let (sender, receiver) = mpsc::channel(TCP_QUEUE);
            self.tcp.insert(flow, sender);
            let bridge = self.bridge.clone();
            self.tasks.spawn(async move {
                let (mut near, far) = tokio::io::duplex(65537);
                let open = tcp::Open::FromClient(packet);
                let _ = tokio::join!(
                    tcp::relay(&mut near, dst, client, open, receiver, &link),
                    bridge.dns.serve(far),
                );
            });
            return;
        }
        if let Err(blocked) = self
            .bridge
            .policy
            .check_destination(*dst.ip(), Some(dst.port()))
        {
            self.block(&packet, *dst.ip(), blocked);
            return;
        }
        if self.tcp.len() >= MAX_TCP {
            self.forget_finished();
            if self.tcp.len() >= MAX_TCP {
                crate::say!("a client has {MAX_TCP} open connections, which is the limit");
                return;
            }
        }
        let (sender, receiver) = mpsc::channel(TCP_QUEUE);
        self.tcp.insert(flow, sender);
        self.tasks
            .spawn(tcp::outgoing(client, dst, packet, receiver, link));
    }

    fn udp_packet(&mut self, mut packet: Bytes, dst: SocketAddrV4, client_port: u16) {
        let flow = (dst, client_port);
        if let Some(sender) = self.udp.get(&flow) {
            match sender.try_send(packet) {
                Err(mpsc::error::TrySendError::Closed(unsent)) => {
                    packet = unsent;
                    self.udp.remove(&flow);
                }
                _ => return,
            }
        }
        if *dst.ip() == GATEWAY {
            let error = packet::icmp_unreachable(GATEWAY, &packet, unreachable::PORT);
            self.link.send_or_drop(error);
            return;
        }
        if let Err(blocked) = self
            .bridge
            .policy
            .check_destination(*dst.ip(), Some(dst.port()))
        {
            self.block(&packet, *dst.ip(), blocked);
            return;
        }
        if self.udp.len() >= MAX_UDP {
            self.forget_finished();
            if self.udp.len() >= MAX_UDP {
                return;
            }
        }
        let (sender, receiver) = mpsc::channel(udp::QUEUE);
        let _ = sender.try_send(packet);
        self.udp.insert(flow, sender);
        let client = SocketAddrV4::new(CLIENT, client_port);
        let link = self.link.clone();
        self.tasks.spawn(udp::outgoing(client, dst, receiver, link));
    }

    fn ping(&mut self, packet: &Bytes, dst: Ipv4Addr, ident: u16, mut request: ping::Request) {
        if dst == GATEWAY {
            let reply = packet::ping_reply(GATEWAY, CLIENT, ident, request.seq, &request.data);
            self.link.send_or_drop(reply);
            return;
        }
        let flow = (dst, ident);
        if let Some(sender) = self.pings.get(&flow) {
            match sender.try_send(request) {
                Err(mpsc::error::TrySendError::Closed(unsent)) => request = unsent,
                _ => return,
            }
        }
        if let Err(blocked) = self.bridge.policy.check_destination(dst, None) {
            self.block(packet, dst, blocked);
            return;
        }
        if self.pings.len() >= MAX_PINGS {
            self.forget_finished();
            if self.pings.len() >= MAX_PINGS {
                return;
            }
        }
        let (sender, receiver) = mpsc::channel(ping::QUEUE);
        let _ = sender.try_send(request);
        self.pings.insert(flow, sender);
        let link = self.link.clone();
        self.tasks.spawn(ping::relay(dst, ident, receiver, link));
    }

    fn lookup(&mut self, query: Bytes, client_port: u16) {
        let Ok(permit) = self.lookups.clone().try_acquire_owned() else {
            return;
        };
        let bridge = self.bridge.clone();
        let link = self.link.clone();
        self.tasks.spawn(async move {
            if let Some(answer) = bridge.dns.answer(&query, Over::Udp).await
                && answer.len() <= packet::max_udp_payload(link.mtu)
            {
                let from = SocketAddrV4::new(GATEWAY, DNS_PORT);
                let to = SocketAddrV4::new(CLIENT, client_port);
                link.send(packet::udp(from, to, &answer)).await;
            }
            drop(permit);
        });
    }

    /// Refuses a packet because of the policy, and tells the user.
    fn block(&self, packet: &Bytes, dst: Ipv4Addr, blocked: Blocked) {
        // Multicast and broadcast are ordinary background noise, and must not be answered.
        if dst.is_multicast() || dst.is_broadcast() {
            crate::detail!("ignored a packet to {dst}");
            return;
        }
        let error = packet::icmp_unreachable(GATEWAY, packet, unreachable::PROHIBITED);
        self.link.send_or_drop(error);
        let hint = if blocked.can_allow {
            format!(". To allow it, use --allow {dst}")
        } else {
            String::new()
        };
        crate::say_once!("blocked {dst}: it is {blocked}{hint}");
    }

    /// Handles a JSON message after the welcome.
    pub async fn control(&mut self, text: &str) -> Result<(), (u16, String)> {
        let answer = match protocol::parse(text)? {
            FromClient::Hello { .. } => {
                return Err((close::BAD_MESSAGE, "hello was already sent".into()));
            }
            FromClient::Publish { ports } => ToClient::Published {
                ports: self.publish(&ports).await,
            },
            FromClient::Unpublish { ports } => ToClient::Unpublished {
                ports: self.unpublish(&ports).await,
            },
        };
        let _ = self.link.out.send(Out::Text(answer.to_json())).await;
        Ok(())
    }

    /// Opens ports on the PC. A port that fails does not affect the others.
    pub async fn publish(&mut self, ports: &[Port]) -> Vec<PortResult> {
        let mut results = Vec::new();
        for &port in ports {
            let (port, error) = match self.open_port(port).await {
                Ok(port) => (port, None),
                Err(error) => (port, Some(error)),
            };
            results.push(PortResult { port, error });
        }
        results
    }

    async fn open_port(&mut self, mut port: Port) -> Result<Port, String> {
        if port.client_port == 0 {
            return Err("client_port cannot be 0".into());
        }
        let explain = |error: std::io::Error| match error.kind() {
            std::io::ErrorKind::AddrInUse => "the port is already in use".to_string(),
            std::io::ErrorKind::PermissionDenied => "the system does not allow this port".into(),
            _ => error.to_string(),
        };
        let arrivals = self.arrivals.0.clone();
        let task = match port.protocol {
            Transport::Tcp => {
                let published = net::publish(port.host_port).map_err(explain)?;
                port.host_port = published.port().map_err(explain)?;
                self.tasks.spawn(async move {
                    loop {
                        match published.accept().await {
                            Ok(stream) => {
                                let _ = arrivals.send(Arrival::Tcp(stream, port.client_port)).await;
                            }
                            // Usually too many open files. Accepting again at once cannot help.
                            Err(_) => tokio::time::sleep(crate::RETRY).await,
                        }
                    }
                })
            }
            Transport::Udp => {
                let address = (Ipv4Addr::LOCALHOST, port.host_port);
                let socket = UdpSocket::bind(address).await.map_err(explain)?;
                net::allow_large_packets(&socket);
                port.host_port = socket.local_addr().map_err(explain)?.port();
                self.tasks
                    .spawn(udp::listen(socket, port.client_port, arrivals))
            }
        };
        self.published.insert((port.protocol, port.host_port), task);
        Ok(port)
    }

    /// Closes ports on the PC. Connections that are already open stay open.
    async fn unpublish(&mut self, ports: &[Port]) -> Vec<PortResult> {
        let mut results = Vec::new();
        for &port in ports {
            let error = match self.published.remove(&(port.protocol, port.host_port)) {
                Some(task) => {
                    task.abort();
                    // The port is free once the task is gone.
                    while !task.is_finished() {
                        tokio::task::yield_now().await;
                    }
                    None
                }
                None => Some("the port is not published".to_string()),
            };
            results.push(PortResult { port, error });
        }
        results
    }

    /// Drops what is left of flows that have ended.
    pub fn forget_finished(&mut self) {
        while self.tasks.try_join_next().is_some() {}
        self.tcp.retain(|_, sender| !sender.is_closed());
        self.udp.retain(|_, sender| !sender.is_closed());
        self.pings.retain(|_, sender| !sender.is_closed());
    }
}
