//! What goes through Gossamer: totals for each interface, and a picture of all connections.
//!
//! A connection counts what its two sides send. The totals of an interface are those of
//! its open connections and of all that have ended, so sending something changes only one
//! place. Packets of UDP go into the totals one by one.
//!
//! Some things are only noted while somebody looks at the picture: when a connection was
//! used, which ones have ended, and who sends packets to whom.

use super::address::{Endpoint, Ip};
use super::interfaces::{self, LOOPBACK};
use super::link::{Link, Rules, Side};
use super::shared::Shared;
use super::socket::Socket;
use super::stack::{self, Stack};
use super::unix::MAX_NAME;
use crate::abi::*;
use crate::container::{self, Container};
use crate::file_system::Time;
use crate::sync::{Field, Lock};
use crate::{Error, Result, host, reply};
use alloc::vec::Vec;
use core::mem::take;
use core::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Count {
    pub bytes: u64,
    pub packets: u64,
}

/// What went through an interface.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Traffic {
    pub received: Count,
    pub sent: Count,
}

impl Count {
    pub const NONE: Self = Self { bytes: 0, packets: 0 };

    fn add(&mut self, other: Count) {
        self.bytes += other.bytes;
        self.packets += other.packets;
    }
}

impl Traffic {
    pub const NONE: Self = Self { received: Count::NONE, sent: Count::NONE };

    pub fn add(&mut self, other: Traffic) {
        self.received.add(other.received);
        self.sent.add(other.sent);
    }
}

/// What packets have besides the data on a real network, which `docker stats` counts too.
const HEADERS_TCP: u64 = 66;
pub const HEADERS_UDP: usize = 42;
/// For a ping, programs send the header of ICMP themselves.
pub const HEADERS_PING: usize = 34;

/// Is somebody looking?
static IS_WATCHED: AtomicBool = AtomicBool::new(false);

pub fn is_watched() -> bool {
    IS_WATCHED.load(SeqCst)
}

// --- Totals ---------------------------------------------------------------------------

/// What one side of a connection has sent.
#[repr(C)]
pub struct Counter {
    pub bytes: AtomicU64,
    /// How many calls that took.
    calls: AtomicU64,
    /// When it was used last, if somebody looks at that.
    used: AtomicU64,
}

impl Counter {
    pub const NEW: Self =
        Self { bytes: AtomicU64::new(0), calls: AtomicU64::new(0), used: AtomicU64::new(0) };

    #[inline]
    pub fn add(&self, bytes: usize) {
        self.bytes.fetch_add(bytes as u64, SeqCst);
        self.calls.fetch_add(1, SeqCst);
        if is_watched() {
            self.used.store(host::now(CLOCK_REALTIME) as u64, SeqCst);
        }
    }

    fn count(&self) -> Count {
        /// Linux passes on up to 64 KB as one packet, if the network card can cut it.
        const LARGE: u64 = 65536;
        let (bytes, calls) = (self.bytes.load(SeqCst), self.calls.load(SeqCst));
        let packets = calls.max(bytes / LARGE);
        Count { bytes: bytes + packets * HEADERS_TCP, packets }
    }
}

/// The address and the traffic of one end of a TCP connection.
fn traffic_of(side: &Side) -> (Ip, Traffic) {
    let counts = side.link.counters.each_ref().map(Counter::count);
    let [first, second] = &side.link.sockets;
    let is_inside = first.stack.is(second.stack);
    let ip = if is_inside { Ip::LOOPBACK4 } else { side.local_name().ip };
    (ip, Traffic { received: counts[1 - side.index], sent: counts[side.index] })
}

/// Ends a connection of a program, which `end` takes away from its socket. Afterwards, the
/// totals have what the connection has counted. Nobody ever sees it twice, or not at all.
pub fn count_ended<T>(stack: &Stack, end: impl FnOnce() -> (T, Option<Side>)) -> T {
    let mut loopback = stack.loopback.lock();
    let (result, side) = end();
    if let Some(side) = side {
        let (ip, traffic) = traffic_of(&side);
        if !interfaces::count(stack, ip, traffic) {
            loopback.add(traffic);
        }
        drop(loopback);
        drop(side);
    }
    result
}

/// All that went through an interface.
pub fn total(stack: &Stack, index: u32) -> Traffic {
    let loopback = stack.loopback.lock();
    let mut total = if index == LOOPBACK { *loopback } else { interfaces::counted(stack, index) };
    let mut last: Option<Shared<Socket>> = None;
    while let Some(socket) = stack.sockets.next(last.as_deref()) {
        if let Some(side) = socket.side().filter(|side| side.link.rules == Rules::Tcp) {
            let (ip, traffic) = traffic_of(&side);
            if interfaces::index_of(stack, ip) == index {
                total.add(traffic);
            }
        }
        last = Some(socket);
    }
    total
}

/// A packet from a network stack to another one, or to itself. `None` is the outside. `size`
/// includes the headers.
pub fn count_packet(ends: [Option<&Stack>; 2], names: [Endpoint; 2], size: usize) {
    let count = Count { bytes: size as u64, packets: 1 };
    // What goes over the loopback interface is sent and received there. The server for name
    // lookups is outside, but that is where it has its address.
    let is_lookup = names.iter().any(|name| name.ip == Ip::NAME_SERVER);
    let inside = match ends {
        [Some(from), Some(to)] if from.is(to) => Some(from),
        [Some(stack), None] | [None, Some(stack)] if is_lookup => Some(stack),
        _ => None,
    };
    if let Some(stack) = inside {
        stack.loopback.lock().add(Traffic { received: count, sent: count });
        return;
    }
    let [from, to] = ends;
    if let Some(from) = from {
        interfaces::count(from, names[0].ip, Traffic { sent: count, ..Traffic::NONE });
    }
    if let Some(to) = to {
        interfaces::count(to, names[1].ip, Traffic { received: count, ..Traffic::NONE });
    }
}

// --- The picture ------------------------------------------------------------------------

/// A connection, as the host reads it.
#[repr(C)]
#[derive(Clone, Copy)]
struct Record {
    /// Never used for another one.
    id: u64,
    opened: Time,
    /// 0 while it is open.
    closed: Time,
    /// Bytes from the client to the server, and back.
    sent: [u64; 2],
    /// When each side sent something last, or 0.
    used: [Time; 2],
    /// 6 for TCP, 17 for UDP, 0 for a Unix socket.
    protocol: u32,
    /// Why it never came to a connection, or 0.
    error: i32,
    /// The port on the PC, if it came in through a published one.
    published: u32,
    /// How long the name of a Unix socket is.
    path_len: u32,
    /// Of the client and the server. 0 is the outside.
    containers: [u32; 2],
    /// 0 if it is not known.
    pids: [i32; 2],
    names: [Endpoint; 2],
    path: [u8; MAX_NAME],
    /// What carries it to the outside or from there, see `Link`.
    through: u32,
    reserved: u32,
}

/// The host counts on this size.
const _: () = assert!(size_of::<Record>() == 240);

/// Connections that have ended since the host asked.
struct Ended {
    records: Vec<Record>,
    /// How many were thrown away because the host did not come.
    missed: u32,
}

const MOST_ENDED: usize = 2048;
static ENDED: Lock<Ended> = Lock::new(Ended::NONE);

impl Ended {
    const NONE: Self = Self { records: Vec::new(), missed: 0 };

    fn add(&mut self, record: Record) {
        if self.records.len() >= MOST_ENDED {
            // The latest ones are worth more than the oldest.
            self.missed += self.records.len() as u32;
            self.records.clear();
        }
        match self.records.try_reserve(1) {
            Ok(()) => self.records.push(record),
            Err(_) => self.missed += 1,
        }
    }
}

/// Two places that send UDP packets to each other. With more than this, the one ends that was
/// not used for the longest time: every name lookup has a port of its own.
const MOST_FLOWS: usize = 512;
static FLOWS: Lock<Vec<Record>> = Lock::new(Vec::new());
/// They have no end. After this time without a packet, they are over.
const FLOW_ENDS: Time = 30_000_000_000;

/// The number of a connection that begins now: microseconds since 1970, or one more than the last.
/// When the machine goes back to an earlier state, the numbers since then do not come again.
pub fn next_number(now: Time) -> u64 {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let next = |last: u64| (last + 1).max(now as u64 / 1000);
    next(LAST.update(SeqCst, SeqCst, next))
}

fn describe(link: &Link, closed: Time) -> Option<Record> {
    let mut path = [0; MAX_NAME];
    let mut path_len = 0;
    if link.rules != Rules::Tcp {
        // The others are pairs that a program keeps for itself.
        let text = link.title.as_ref()?.address.text();
        path[..text.len()].copy_from_slice(text);
        path_len = text.len() as u32;
    }
    let error = link.failure.load(SeqCst);
    Some(Record {
        id: link.id,
        opened: link.opened,
        closed,
        sent: link.counters.each_ref().map(|counter| counter.bytes.load(SeqCst)),
        used: link.counters.each_ref().map(|counter| counter.used.load(SeqCst) as Time),
        protocol: if link.rules == Rules::Tcp { 6 } else { 0 },
        error,
        published: link.published.load(SeqCst),
        path_len,
        containers: link.containers,
        // Without a connection, there was nobody at the other end.
        pids: [link.sockets[0].user(), if error == 0 { link.sockets[1].user() } else { 0 }],
        names: link.names,
        path,
        through: link.through.load(SeqCst),
        reserved: 0,
    })
}

/// The connection is gone: both sides have closed it.
pub fn note_end(link: &Link) {
    if is_watched()
        && let Some(record) = describe(link, host::now(CLOCK_REALTIME))
    {
        ENDED.lock().add(record);
    }
}

// --- UDP ------------------------------------------------------------------------------

impl Record {
    /// When either side has sent something last.
    fn last_used(&self) -> Time {
        self.used[0].max(self.used[1])
    }

    fn end_now(self) {
        ENDED.lock().add(Record { closed: self.last_used(), ..self });
    }
}

/// Finds two places that have sent packets to each other, and which of them has sent this one: 0
/// for the client, which has sent the first one.
fn find_flow(flows: &[Record], containers: [u32; 2], names: [Endpoint; 2]) -> Option<(usize, usize)> {
    let is_same = |flow: &Record, turn: usize| {
        let is_end = |end: usize| {
            flow.names[end ^ turn] == names[end] && flow.containers[end ^ turn] == containers[end]
        };
        is_end(0) && is_end(1)
    };
    let find = |(index, flow)| [0, 1].into_iter().find(|&turn| is_same(flow, turn)).map(|turn| (index, turn));
    flows.iter().enumerate().find_map(find)
}

/// Who has sent a UDP packet.
pub enum Sender<'a> {
    Program(&'a Socket),
    /// `published` is the port on the PC that it came in through, or 0.
    Outside {
        published: u32,
    },
}

/// A UDP packet to a container or, if `to` is `None`, to the outside. This is for the picture of
/// all connections. `len` is without headers.
pub fn note_packet(sender: Sender, to: Option<&Stack>, names: [Endpoint; 2], len: usize) {
    if !is_watched() {
        return;
    }
    let (from, own_pid, published) = match sender {
        Sender::Program(socket) => (socket.container.number(), socket.user(), 0),
        Sender::Outside { published } => (0, 0, published),
    };
    // Containers can share a network, so only the socket says which one gets it.
    let receiver = to.and_then(|to| to.udp.lock().find(names[0], names[1]));
    let (to, other_pid) = match &receiver {
        Some(receiver) => (receiver.container.number(), receiver.user()),
        None => (to.map_or(0, Stack::owner), 0),
    };
    let containers = [from, to];
    let now = host::now(CLOCK_REALTIME);
    let mut flows = FLOWS.lock();
    if let Some((index, turn)) = find_flow(&flows, containers, names) {
        let flow = &mut flows[index];
        flow.sent[turn] += len as u64;
        flow.used[turn] = now;
        flow.pids[turn] = own_pid;
        return;
    }
    if flows.len() >= MOST_FLOWS {
        let oldest = (0..flows.len()).min_by_key(|&index| flows[index].last_used());
        oldest.map(|index| flows.swap_remove(index)).into_iter().for_each(Record::end_now);
    }
    if flows.try_reserve(1).is_err() {
        return;
    }
    flows.push(Record {
        id: next_number(now),
        opened: now,
        closed: 0,
        sent: [len as u64, 0],
        used: [now, 0],
        protocol: 17,
        error: 0,
        published,
        path_len: 0,
        containers,
        pids: [own_pid, other_pid],
        names,
        path: [0; MAX_NAME],
        through: 0,
        reserved: 0,
    });
}

/// Something carries the packets between a program and the outside. The program's address comes
/// first.
pub fn note_way(container: &Container, names: [Endpoint; 2], through: u32) {
    // It can also be in another container that shares the network.
    let program = container.stack().udp.lock().find(names[1], names[0]);
    let number = program.map_or(container.number(), |program| program.container.number());
    let mut flows = FLOWS.lock();
    if let Some((index, _)) = find_flow(&flows, [number, 0], names) {
        flows[index].through = through;
    }
}

/// They do not arrive there. The next packet counts as a new attempt, as with `connect`.
pub fn note_failure(container: &Container, names: [Endpoint; 2], error: i32) {
    let mut flows = FLOWS.lock();
    if let Some((index, _)) = find_flow(&flows, [container.number(), 0], names) {
        Record { error, ..flows.swap_remove(index) }.end_now();
    }
}

/// Moves flows that are over to the connections that have ended.
fn end_flows() {
    let now = host::now(CLOCK_REALTIME);
    let is_over = |flow: &mut Record| now - flow.last_used() > FLOW_ENDS;
    FLOWS.lock().extract_if(.., is_over).for_each(Record::end_now);
}

// --- For the host -----------------------------------------------------------------------

/// Calls `each` for every open connection, once.
fn each_open(mut each: impl FnMut(Record)) {
    for stack in stack::all() {
        let mut last: Option<Shared<Socket>> = None;
        while let Some(socket) = stack.sockets.next(last.as_deref()) {
            // The client's end counts, or the server's if the client is gone.
            let is_first = |side: &Side| side.index == 0 || !side.link.is_at(0);
            if let Some(record) = socket.side().filter(is_first).and_then(|side| describe(&side.link, 0)) {
                each(record);
            }
            last = Some(socket);
        }
    }
    FLOWS.lock().iter().for_each(|flow| each(*flow));
}

/// The host wants to look at the connections, or has enough of it.
#[unsafe(export_name = "host.gossamer_watch")]
extern "C" fn gossamer_watch(is_on: bool) {
    IS_WATCHED.store(is_on, SeqCst);
    // What was noted before has no meaning for somebody who begins to look.
    drop(ENDED.replace(Ended::NONE));
    drop(FLOWS.replace(Vec::new()));
}

/// Lists the connections: those that have ended since the last time, and all that are open.
/// Returns how many there are. If that is more than fit, nothing counts as seen.
#[unsafe(export_name = "host.gossamer_connections")]
unsafe extern "C" fn gossamer_connections(to: *mut Record, limit: usize) -> i32 {
    end_flows();
    let mut count = 0;
    let mut add = |record: Record| {
        if count < limit {
            unsafe { to.add(count).write(record) };
        }
        count += 1;
    };
    // First the open ones. One that ends right now is then there twice, and not missing.
    each_open(&mut add);
    let mut ended = ENDED.lock();
    ended.records.iter().for_each(|record| add(*record));
    if count <= limit {
        ended.records.clear();
    }
    count as i32
}

/// How many connections have ended since the last call that no list has, because there were too many.
#[unsafe(export_name = "host.gossamer_missed")]
extern "C" fn gossamer_missed() -> u32 {
    take(&mut ENDED.lock().missed)
}

/// The total traffic of a container in one of its networks. Returns the address of four
/// numbers of 64 bits: bytes and packets received, bytes and packets sent.
#[unsafe(export_name = "host.gossamer_traffic")]
extern "C" fn gossamer_traffic(container: u32, network: u32) -> i32 {
    static RESULT: Field<Traffic> = Field::new(Traffic::NONE);
    let find = || -> Result<i32> {
        let stack = container::find(container)?.stack();
        let index = interfaces::index_in(stack, network).ok_or(Error(ENOENT))?;
        RESULT.set(total(stack, index));
        Ok(RESULT.address().addr() as i32)
    };
    reply(find())
}
