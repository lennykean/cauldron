//! Sorts the bridge's packets by connection, and lets connections take turns with sending.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::ops::RangeInclusive;

use smoltcp::iface::{Config, Interface, SocketSet};
use smoltcp::time::Instant;
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr, IpProtocol};

use crate::buffers::Pool;
use crate::packet::{self, Received, Undelivered};
use crate::tcp::{Connection, Flow, Owner, Wire};

/// Our ports for the connections that we open. The page takes the lower ones for published ports.
const OWN_PORTS: RangeInclusive<u16> = 16384..=65535;

/// What the link tells the page. The page must not call the link from here.
pub trait Page {
    /// Sends a packet to the bridge.
    fn send(&mut self, packet: &[u8]);
    /// Something happened to a connection. [`Link::state`] says how it is now.
    fn changed(&mut self, id: u32);
    /// A connection has arrived at one of our open ports.
    fn accepted(&mut self, id: u32, flow: Flow);
    /// A UDP packet has arrived.
    fn datagram(&mut self, from: SocketAddrV4, port: u16, data: &[u8]);
    /// Somebody has answered a ping.
    fn pong(&mut self, from: Ipv4Addr, ident: u16, seq: u16);
    /// A UDP packet or a ping of ours could not be delivered.
    fn undelivered(&mut self, what: &Undelivered);
}

/// When to call [`Link::flush`] again, if nothing else happens.
#[derive(Debug, PartialEq, Eq)]
pub enum Next {
    /// When the WebSocket has got rid of some of its data.
    WithRoom,
    At(Instant),
    Never,
}

pub struct Link<P> {
    pub page: P,
    address: Ipv4Addr,
    /// Room for one packet of the largest size that the bridge takes.
    buffer: Vec<u8>,
    connections: BTreeMap<u32, Connection>,
    /// Which connection a packet belongs to.
    flows: BTreeMap<Flow, u32>,
    open_ports: BTreeSet<u16>,
    /// Connections that may have something to send, in the order of their turns.
    queue: VecDeque<u32>,
    /// No connection has an earlier deadline than this.
    timer: Option<Instant>,
    pool: Pool,
    /// Has no sockets, so it answers TCP packets that belong to no connection like a closed port.
    closed: Interface,
    last_id: u32,
    next_port: u16,
    seed: u64,
}

impl<P: Page> Link<P> {
    /// `address` and `mtu` come from the bridge's welcome.
    pub fn new(mut page: P, address: Ipv4Addr, mtu: usize, seed: u64, now: Instant) -> Self {
        let mut buffer = vec![0; mtu];
        let mut wire = Wire {
            received: None,
            page: &mut page,
            buffer: &mut buffer,
            sent: 0,
        };
        let mut closed = Interface::new(Config::new(HardwareAddress::Ip), &mut wire, now);
        closed.update_ip_addrs(|addresses| {
            let address = IpCidr::new(IpAddress::Ipv4(address), 0);
            addresses.push(address).expect("the list was empty");
        });
        Link {
            page,
            address,
            buffer,
            connections: BTreeMap::new(),
            flows: BTreeMap::new(),
            open_ports: BTreeSet::new(),
            queue: VecDeque::new(),
            timer: None,
            pool: Pool::default(),
            closed,
            last_id: 0,
            next_port: *OWN_PORTS.start(),
            seed,
        }
    }

    /// Handles a packet from the bridge.
    pub fn receive(&mut self, packet: &[u8], now: Instant) {
        match packet::read(packet) {
            Some(Received::Tcp {
                from,
                port,
                opens,
                resets,
            }) => self.receive_tcp(packet, (from, port), opens, resets, now),
            Some(Received::Udp { from, port, data }) => self.page.datagram(from, port, data),
            Some(Received::Pong { from, ident, seq }) => self.page.pong(from, ident, seq),
            Some(Received::Undelivered(what)) if what.protocol == IpProtocol::Tcp => {
                self.refuse(&what);
            }
            Some(Received::Undelivered(what)) => self.page.undelivered(&what),
            None => {}
        }
    }

    fn receive_tcp(&mut self, packet: &[u8], flow: Flow, opens: bool, resets: bool, now: Instant) {
        let mut id = self.flows.get(&flow).copied();
        if id.is_none() && opens && self.open_ports.contains(&flow.1) {
            id = self.add(flow, Owner::Bridge, now);
        }
        let mut wire = Wire {
            received: Some(packet),
            page: &mut self.page,
            buffer: &mut self.buffer,
            sent: 0,
        };
        let Some(id) = id else {
            let mut no_sockets = SocketSet::new(Vec::new());
            self.closed
                .poll_ingress_single(now, &mut wire, &mut no_sockets);
            return;
        };
        let connection = self.connections.get_mut(&id).expect("it has a flow");
        connection.receive(now, &mut wire, resets);
        self.enqueue(id);
        self.settle(id);
    }

    /// Handles an ICMP error about a TCP packet.
    fn refuse(&mut self, what: &Undelivered) {
        let Some(&id) = self.flows.get(&(what.to, what.port)) else {
            return;
        };
        let connection = self.connections.get_mut(&id).expect("it has a flow");
        // An open connection survives this, because the way may work again soon.
        if !connection.is_open() {
            connection.fail(what.code);
            self.settle(id);
        }
    }

    /// Sends what is due, but not much more than `room` bytes. Connections take turns.
    pub fn flush(&mut self, now: Instant, room: usize) -> Next {
        if self.timer.is_some_and(|at| at <= now) {
            self.wake(now);
        }
        let mut wire = Wire {
            received: None,
            page: &mut self.page,
            buffer: &mut self.buffer,
            sent: 0,
        };
        let mut over = Vec::new();
        while let Some(&id) = self.queue.front() {
            if wire.sent >= room {
                break;
            }
            self.queue.pop_front();
            let Some(connection) = self.connections.get_mut(&id) else {
                continue;
            };
            if !connection.is_over() && connection.send(now, &mut wire) {
                self.queue.push_back(id);
                continue;
            }
            connection.is_queued = false;
            if let Some(at) = connection.deadline {
                self.timer = Some(self.timer.map_or(at, |timer| timer.min(at)));
            }
            if connection.is_over() {
                over.push(id);
            }
        }
        for id in over {
            self.settle(id);
        }
        if !self.queue.is_empty() {
            Next::WithRoom
        } else {
            self.timer.map_or(Next::Never, Next::At)
        }
    }

    /// Gives a turn to the connections whose deadline has passed, and finds the next deadline.
    fn wake(&mut self, now: Instant) {
        self.timer = None;
        for (&id, connection) in &mut self.connections {
            match connection.deadline {
                Some(at) if at > now => {
                    self.timer = Some(self.timer.map_or(at, |timer| timer.min(at)));
                }
                Some(_) if !connection.is_queued => {
                    connection.is_queued = true;
                    self.queue.push_back(id);
                }
                _ => {}
            }
        }
    }

    fn enqueue(&mut self, id: u32) {
        if let Some(connection) = self.connections.get_mut(&id)
            && !connection.is_queued
        {
            connection.is_queued = true;
            self.queue.push_back(id);
        }
    }

    /// Tells the page about a connection, and forgets it if nobody needs it any more.
    fn settle(&mut self, id: u32) {
        let Some(connection) = self.connections.get_mut(&id) else {
            return;
        };
        let (flow, is_over) = (connection.flow, connection.is_over());
        if is_over && self.flows.get(&flow) == Some(&id) {
            // The bridge may use the same ports again while the page still reads the rest.
            self.flows.remove(&flow);
        }
        match connection.owner {
            Owner::Page => self.page.changed(id),
            Owner::Bridge if connection.is_open() => {
                connection.owner = Owner::Page;
                self.page.accepted(id, flow);
                self.page.changed(id);
            }
            _ if is_over => self.remove(id),
            _ => {}
        }
    }

    fn add(&mut self, flow: Flow, owner: Owner, now: Instant) -> Option<u32> {
        let buffers = self.pool.take()?;
        // This only has to differ from one connection to the next.
        self.seed = self.seed.wrapping_add(1);
        let mut wire = Wire {
            received: None,
            page: &mut self.page,
            buffer: &mut self.buffer,
            sent: 0,
        };
        let connection = Connection::new(
            flow,
            owner,
            self.address,
            buffers,
            self.seed,
            now,
            &mut wire,
        );
        self.last_id += 1;
        self.flows.insert(flow, self.last_id);
        self.connections.insert(self.last_id, connection);
        self.enqueue(self.last_id);
        Some(self.last_id)
    }

    fn remove(&mut self, id: u32) {
        if let Some(connection) = self.connections.remove(&id) {
            if self.flows.get(&connection.flow) == Some(&id) {
                self.flows.remove(&connection.flow);
            }
            self.pool.give_back(connection.into_buffers());
        }
        if self.connections.is_empty() {
            self.timer = None;
        }
    }

    // What the page does with TCP connections. Most of it only takes effect with the next `flush`.

    /// Starts to open a connection. Returns `None` if there are too many already.
    pub fn connect(&mut self, to: SocketAddrV4, now: Instant) -> Option<u32> {
        let port = self.free_port(to)?;
        self.add((to, port), Owner::Page, now)
    }

    /// Goes through all ports before it uses one again, so that nobody mistakes a new connection for
    /// an old one.
    fn free_port(&mut self, to: SocketAddrV4) -> Option<u16> {
        for _ in OWN_PORTS {
            let port = self.next_port;
            self.next_port = port.checked_add(1).unwrap_or(*OWN_PORTS.start());
            if !self.flows.contains_key(&(to, port)) {
                return Some(port);
            }
        }
        None
    }

    pub fn open_port(&mut self, port: u16) {
        self.open_ports.insert(port);
    }

    /// Accepts no more connections. Those that exist go on.
    pub fn close_port(&mut self, port: u16) {
        self.open_ports.remove(&port);
    }

    /// The bits in [`crate::tcp::state`].
    pub fn state(&self, id: u32) -> u32 {
        self.connections.get(&id).map_or(0, Connection::state)
    }

    /// Our own port.
    pub fn port(&self, id: u32) -> u16 {
        self.connections.get(&id).map_or(0, |found| found.flow.1)
    }

    /// Lets `take` have up to `most` bytes of what has arrived.
    pub fn read(&mut self, id: u32, most: usize, take: impl FnOnce(&[u8])) {
        if let Some(connection) = self.connections.get_mut(&id) {
            connection.read(most, take);
            // The bridge can send more now.
            self.enqueue(id);
        }
    }

    /// Lets `give` fill free space with data to send, and returns how much it was.
    pub fn write(&mut self, id: u32, give: impl FnOnce(&mut [u8]) -> usize) -> usize {
        let Some(connection) = self.connections.get_mut(&id) else {
            return 0;
        };
        let count = connection.write(give);
        self.enqueue(id);
        count
    }

    /// Throws away what has arrived and what still will.
    pub fn ignore(&mut self, id: u32) {
        if let Some(connection) = self.connections.get_mut(&id) {
            connection.ignore();
            self.enqueue(id);
        }
    }

    /// Nothing more will be written.
    pub fn finish(&mut self, id: u32) {
        if let Some(connection) = self.connections.get_mut(&id) {
            connection.finish();
            self.enqueue(id);
        }
    }

    /// The page is done with a connection. It breaks, unless it is over.
    pub fn release(&mut self, id: u32) {
        let Some(connection) = self.connections.get_mut(&id) else {
            return;
        };
        if connection.is_over() {
            self.remove(id);
            return;
        }
        connection.owner = Owner::Nobody;
        connection.abort();
        self.enqueue(id);
    }

    // Everything else has no state here.

    /// Sends a UDP packet. Returns false if it is too large.
    pub fn send_datagram(&mut self, port: u16, to: SocketAddrV4, data: &[u8]) -> bool {
        let from = SocketAddrV4::new(self.address, port);
        let size = packet::udp(&mut self.buffer, from, to, data);
        if let Some(size) = size {
            self.page.send(&self.buffer[..size]);
        }
        size.is_some()
    }

    pub fn ping(&mut self, to: Ipv4Addr, ident: u16, seq: u16) {
        let size = packet::ping(&mut self.buffer, self.address, to, ident, seq);
        self.page.send(&self.buffer[..size]);
    }
}
