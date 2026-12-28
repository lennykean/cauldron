//! Everything that JavaScript is the other end of: connections and packets to the
//! world outside, connections from there, and Unix sockets whose server is the
//! host.
//!
//! Such an end is a socket too, only that no program has it. Its number stands for
//! it on the other side. When something about it changes, that is noted here, and
//! the kernel thread asks for the notes with `gossamer_next`. docs/machine.md describes
//! all functions, under "Gossamer".
//!
//! They only run on the kernel thread. So an end that one of them uses cannot be
//! closed by somebody else in the meantime.

use super::address::{Endpoint, Ip};
use super::interfaces::{self, Interface};
use super::link::{Rules, Stage, WRITING};
use super::packet::{About, Credentials, Packet, weight};
use super::shared::{List, Shared};
use super::socket::{Family, Protocol, Socket, Style};
use super::stack::{self, Stack};
use super::{ping, tcp, traffic, udp, unix};
use crate::abi::*;
use crate::container::{self, Container, MAX_CONTAINERS};
use crate::file_system::{Kind, New, Owner};
use crate::host::{self, NETWORK, ring};
use crate::mounts::{self, How};
use crate::paths::{self, LastLink, Location};
use crate::sync::{Field, Lock};
use crate::{Error, Result, names, process, reply};
use alloc::collections::VecDeque;
use alloc::vec::Vec;
use core::mem::replace;
use core::slice::from_raw_parts;
use core::sync::atomic::{AtomicU32, AtomicU64, Ordering::SeqCst};

/// How much may wait for the host in packets without a connection. What comes after
/// that is lost.
const MAX_WAITING: usize = 4 << 20;

/// Who the host is, as programs see it. As in Docker, where the engine is outside
/// the container.
const HOST: Credentials = Credentials { pid: 0, uid: 0, gid: 0 };

/// A program wants this connection, and the host has to answer. Next to the events
/// of `poll`.
const ASKED: u32 = 1 << 31;

/// One of the host's ends.
#[repr(C)]
struct End {
    /// `None` until it is created.
    socket: Option<Shared<Socket>>,
    is_used: bool,
    /// What has changed since the host asked, as events of `poll`.
    news: u32,
    /// Whether `queue` has it.
    is_queued: bool,
}

/// A packet without a connection.
#[repr(C)]
struct Loose {
    container: u32,
    protocol: Protocol,
    packet: Packet,
}

#[repr(C)]
struct Table {
    /// The end with the number `n` is at `n - 1`.
    ends: Vec<End>,
    /// The numbers of those with news. There is always room for all of them.
    queue: VecDeque<u32>,
    packets: List<Loose>,
    /// Together, as `packet::weight` counts it.
    waiting: usize,
}

unsafe impl Send for Table {}

static TABLE: Lock<Table> =
    Lock::new(Table { ends: Vec::new(), queue: VecDeque::new(), packets: List::EMPTY, waiting: 0 });

/// A bit for each container whose ports have changed.
static CHANGED_PORTS: AtomicU64 = AtomicU64::new(0);
const _: () = assert!(MAX_CONTAINERS <= 64);

impl Table {
    /// Finds a free number.
    fn reserve(&mut self) -> Result<u32> {
        let place = match self.ends.iter().position(|end| !end.is_used) {
            Some(place) => place,
            None => {
                let count = self.ends.len() + 1;
                self.ends.try_reserve(1).map_err(|_| Error(ENOMEM))?;
                self.queue.try_reserve(count - self.queue.len()).map_err(|_| Error(ENOMEM))?;
                self.ends.push(End { socket: None, is_used: false, news: 0, is_queued: false });
                count - 1
            }
        };
        let end = &mut self.ends[place];
        end.is_used = true;
        end.news = 0;
        Ok(place as u32 + 1)
    }

    fn end(&mut self, number: u32) -> Option<&mut End> {
        self.ends.get_mut(number.wrapping_sub(1) as usize)
    }
}

/// Creates an end for the host. It has something to do with this container.
pub fn create(
    container: &'static Container,
    family: Family,
    style: Style,
    protocol: Protocol,
) -> Result<Shared<Socket>> {
    create_in(stack::of_host(), container, family, style, protocol)
}

fn create_in(
    stack: &'static Stack,
    container: &'static Container,
    family: Family,
    style: Style,
    protocol: Protocol,
) -> Result<Shared<Socket>> {
    let number = TABLE.lock().reserve()?;
    let socket = Socket::create(container, stack, family, style, protocol, HOST, number)
        .inspect_err(|_| forget(number))?;
    if let Some(end) = TABLE.lock().end(number) {
        end.socket = Some(socket.clone());
    }
    Ok(socket)
}

/// The end is closed, and the number is free again.
pub fn forget(number: u32) {
    let mut table = TABLE.lock();
    let socket = table.end(number).and_then(|end| {
        end.is_used = false;
        end.socket.take()
    });
    // It takes other locks when it goes away.
    drop(table);
    drop(socket);
}

/// Something has changed about one of the host's ends.
pub fn note(number: u32, events: i32) {
    let mut table = TABLE.lock();
    let Some(end) = table.end(number) else { return };
    end.news |= events as u32;
    if !replace(&mut end.is_queued, true) {
        table.queue.push_back(number);
        drop(table);
        ring(NETWORK);
    }
}

/// The ports of a container that programs wait on have changed.
pub fn note_ports(container: &Container) {
    CHANGED_PORTS.fetch_or(1 << container.index(), SeqCst);
    ring(NETWORK);
}

/// Asks the host for a connection to an address outside. The answer comes later.
pub fn ask(socket: &Shared<Socket>, from: Endpoint, to: Endpoint) -> Result<()> {
    let other = create(socket.container, socket.family, socket.style, socket.protocol)?;
    Socket::connect_to(socket, &other, Rules::Tcp, Stage::Connecting, [from, to])
        .inspect_err(|_| other.finish(true))?;
    note(other.host, ASKED as i32);
    Ok(())
}

/// Sends a packet to the world outside.
pub fn send(container: &Container, protocol: Protocol, packet: Packet) -> Result<()> {
    let size = weight(packet.len());
    let mut table = TABLE.lock();
    if table.waiting + size > MAX_WAITING {
        drop(table);
        drop(packet);
        return Ok(());
    }
    table.packets.push(Loose { container: container.number(), protocol, packet })?;
    table.waiting += size;
    drop(table);
    ring(NETWORK);
    Ok(())
}

/// Closes the host's ends of all connections with this container. The host has
/// usually done that before.
pub fn close_all_of(container: &Container) {
    let is_of =
        |end: &End| end.socket.as_ref().is_some_and(|socket| core::ptr::eq(socket.container, container));
    loop {
        let found = TABLE.lock().ends.iter().find(|end| is_of(end)).and_then(|end| end.socket.clone());
        match found {
            Some(socket) => socket.finish(true),
            None => break,
        }
    }
    CHANGED_PORTS.fetch_and(!(1 << container.index()), SeqCst);
}

// --- What the host asks -----------------------------------------------------------

/// Details of what `gossamer_next` and others return, and of what the host passes.
#[repr(C)]
#[derive(Clone, Copy)]
struct Details {
    number: u32,
    container: u32,
    /// The Unix socket that a connection came to.
    listener: u32,
    /// The data of a packet, or the next data of a connection.
    data: *const u8,
    len: usize,
    program: Credentials,
    from: Endpoint,
    to: Endpoint,
}

const NO_DETAILS: Details = Details {
    number: 0,
    container: 0,
    listener: 0,
    data: core::ptr::null(),
    len: 0,
    program: HOST,
    from: Endpoint::NONE4,
    to: Endpoint::NONE4,
};

static DETAILS: Field<Details> = Field::new(NO_DETAILS);

fn details() -> &'static mut Details {
    unsafe { &mut *DETAILS.address() }
}

#[unsafe(export_name = "host.gossamer_details")]
extern "C" fn gossamer_details() -> *const Details {
    DETAILS.address()
}

/// What `gossamer_next` has found.
#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
enum News {
    Nothing,
    /// Something about a connection has changed.
    Changed,
    /// A program wants a connection to an address outside.
    Asked,
    /// A program has connected to one of the host's Unix sockets.
    Accepted,
    /// A UDP packet to an address outside.
    Datagram,
    /// The answer to a ping, if there is one: a program wants to know.
    Ping,
    /// The ports of a container have changed.
    Ports,
}

/// The packet that the host is looking at, or is about to send.
static PACKET: Lock<Option<Packet>> = Lock::new(None);

fn set_packet(packet: Option<Packet>) {
    let old = replace(&mut *PACKET.lock(), packet);
    drop(old);
}

fn take_packet() -> Option<Packet> {
    PACKET.lock().take()
}

/// Returns the next news, with details in `DETAILS`. A packet stays in memory until
/// the next call of a function here.
#[unsafe(export_name = "host.gossamer_next")]
extern "C" fn gossamer_next() -> News {
    static TURNS: AtomicU32 = AtomicU32::new(0);
    set_packet(None);
    let ports = CHANGED_PORTS.load(SeqCst);
    if ports != 0 {
        let index = ports.trailing_zeros();
        CHANGED_PORTS.fetch_and(!(1 << index), SeqCst);
        details().container = index + 1;
        return News::Ports;
    }
    // They take turns, so that many packets do not keep the connections waiting.
    let is_turn = TURNS.fetch_add(1, SeqCst) % 2 == 0;
    let first = if is_turn { next_packet() } else { next_end() };
    if first != News::Nothing {
        return first;
    }
    if is_turn { next_end() } else { next_packet() }
}

fn next_packet() -> News {
    let mut table = TABLE.lock();
    let Some(Loose { container, protocol, packet }) = table.packets.pop() else { return News::Nothing };
    table.waiting -= weight(packet.len());
    drop(table);
    let details = details();
    details.container = container;
    (details.data, details.len) = (packet.data().as_ptr(), packet.len());
    (details.from, details.to) = (packet.about.from, packet.about.to);
    set_packet(Some(packet));
    if protocol == Protocol::Ping { News::Ping } else { News::Datagram }
}

fn next_end() -> News {
    loop {
        let mut table = TABLE.lock();
        let Some(number) = table.queue.pop_front() else { return News::Nothing };
        let Some(end) = table.end(number) else { continue };
        end.is_queued = false;
        let news = replace(&mut end.news, 0);
        let Some(socket) = end.socket.clone() else { continue };
        drop(table);
        let details = details();
        details.number = number;
        details.container = socket.container.number();
        if socket.is_listening() {
            let Ok(connection) = socket.accept(false) else { continue };
            // There may be more.
            note(number, POLLIN);
            details.number = connection.host;
            details.listener = number;
            details.program = connection.state.lock().peer_credentials;
            return News::Accepted;
        }
        if news & ASKED == 0 {
            return News::Changed;
        }
        let Some(side) = socket.side() else { continue };
        (details.from, details.to) = (side.peer_name(), side.local_name());
        if news != ASKED {
            // The program has already given up. The host learns that next.
            note(number, (news & !ASKED) as i32);
        }
        return News::Asked;
    }
}

/// The end with this number.
fn find(number: u32) -> Result<Shared<Socket>> {
    TABLE.lock().end(number).and_then(|end| end.socket.clone()).ok_or(Error(EBADF))
}

fn check(result: Result<()>) -> i32 {
    reply(result.map(|()| 0))
}

/// The answer to `Asked`: the connection exists, or there is an error. Returns an
/// error if the program does not want it any more.
#[unsafe(export_name = "host.gossamer_answer")]
extern "C" fn gossamer_answer(number: u32, error: i32) -> i32 {
    let answer = || {
        let socket = find(number)?;
        let side = socket.side().ok_or(Error(EBADF))?;
        if error != 0 {
            side.refuse(error);
            socket.finish(true);
            return Ok(());
        }
        if side.open() { Ok(()) } else { Err(Error(ECONNABORTED)) }
    };
    check(answer())
}

/// What carries a connection to the outside, or from there, for the picture of all connections. The
/// number is for the host. 0 is nothing.
#[unsafe(export_name = "host.gossamer_through")]
extern "C" fn gossamer_through(number: u32, through: u32) {
    if let Some(side) = find(number).ok().and_then(|socket| socket.side()) {
        side.link.through.store(through, SeqCst);
    }
}

/// The same for the packets of a program. The addresses are in `DETAILS`, as in those that it sends.
#[unsafe(export_name = "host.gossamer_packets_through")]
extern "C" fn gossamer_packets_through(container: u32, through: u32) {
    if let Ok(container) = container::find(container) {
        traffic::note_way(container, [details().from, details().to], through);
    }
}

/// What `gossamer_peek` has found.
#[repr(u32)]
enum Peek {
    /// Nothing at the moment.
    Nothing,
    Data,
    /// The program will not send any more.
    End,
    /// The connection is broken.
    Broken,
}

/// Looks for data that the program has sent. `gossamer_take` removes it.
#[unsafe(export_name = "host.gossamer_peek")]
extern "C" fn gossamer_peek(number: u32) -> Peek {
    let Some(side) = find(number).ok().and_then(|socket| socket.side()) else { return Peek::Broken };
    if let Some(data) = side.next_data() {
        let details = details();
        (details.data, details.len) = (data.as_ptr(), data.len());
        return Peek::Data;
    }
    match side.has_ended() {
        None => Peek::Nothing,
        Some(Ok(())) => Peek::End,
        Some(Err(_)) => Peek::Broken,
    }
}

#[unsafe(export_name = "host.gossamer_take")]
extern "C" fn gossamer_take(number: u32, len: usize) {
    if let Some(side) = find(number).ok().and_then(|socket| socket.side()) {
        side.skip(len);
    }
}

/// How many bytes the host can send now. An error if the program does not take any
/// more.
#[unsafe(export_name = "host.gossamer_room")]
extern "C" fn gossamer_room(number: u32) -> i32 {
    let room = || {
        let side = find(number)?.side().ok_or(Error(EBADF))?;
        side.room().map(|room| room.min(i32::MAX as usize) as i32)
    };
    reply(room())
}

/// Memory for data that the next `gossamer_send` or `gossamer_deliver` sends. Returns 0 if
/// there is none.
#[unsafe(export_name = "host.gossamer_packet")]
extern "C" fn gossamer_packet(len: usize) -> *mut u8 {
    let Ok(mut packet) = Packet::new(len, About::NOTHING) else { return core::ptr::null_mut() };
    let data = packet.extend(len);
    set_packet(Some(packet));
    data
}

/// Sends the packet over a connection.
#[unsafe(export_name = "host.gossamer_send")]
extern "C" fn gossamer_send(number: u32) {
    let side = find(number).ok().and_then(|socket| socket.side());
    if let (Some(side), Some(packet)) = (side, take_packet()) {
        side.send_packet(packet);
    }
}

/// Sends the packet to a program, as if it came from outside. Both addresses are in
/// `DETAILS`, and the port on the PC if it came in through a published one, or 0.
#[unsafe(export_name = "host.gossamer_deliver")]
extern "C" fn gossamer_deliver(container: u32, is_ping: bool) -> i32 {
    let Some(mut packet) = take_packet() else { return -EINVAL };
    let names = [details().from, details().to];
    [packet.about.from, packet.about.to] = names;
    let deliver = |container: &'static Container| {
        let stack = container.stack();
        let headers = if is_ping { traffic::HEADERS_PING } else { traffic::HEADERS_UDP };
        traffic::count_packet([None, Some(stack)], names, headers + packet.len());
        if is_ping {
            return ping::deliver(stack, &packet);
        }
        let sender = traffic::Sender::Outside { published: details().number };
        traffic::note_packet(sender, Some(stack), names, packet.len());
        udp::deliver(stack, packet).map_err(|_| Error(ECONNREFUSED))
    };
    check(container::find(container).and_then(deliver))
}

/// Says that a packet from a program did not arrive. The addresses are as in the
/// packet.
#[unsafe(export_name = "host.gossamer_fail")]
extern "C" fn gossamer_fail(container: u32, error: i32) {
    if let Ok(container) = container::find(container) {
        let names = [details().from, details().to];
        traffic::note_failure(container, names, error);
        udp::fail(container.stack(), names[0], names[1], error);
    }
}

/// The host will not send any more.
#[unsafe(export_name = "host.gossamer_end")]
extern "C" fn gossamer_end(number: u32) {
    if let Some(side) = find(number).ok().and_then(|socket| socket.side()) {
        side.shut_down(WRITING);
    }
}

/// The host does not need the connection any more. If `abort`, or if the program has
/// sent something that the host did not take, then it breaks. Also closes a Unix
/// socket that the host has opened, but not its file.
#[unsafe(export_name = "host.gossamer_close")]
extern "C" fn gossamer_close(number: u32, abort: bool) {
    if let Ok(socket) = find(number) {
        socket.finish(abort);
    }
}

/// Connects to a program that waits on a port. The first address in `DETAILS` is
/// where the connection comes from. Without an address, that is the gateway. The number
/// there is the port on the PC, for a published port, or 0. Returns the number of the host's end, with both addresses in `DETAILS`.
#[unsafe(export_name = "host.gossamer_connect")]
extern "C" fn gossamer_connect(container: u32, port: u16, loopback: bool) -> i32 {
    let connect = || connect(container::find(container)?, details().from, port, loopback);
    reply(connect().map(|number| number as i32))
}

fn connect(container: &'static Container, from: Endpoint, port: u16, loopback: bool) -> Result<u32> {
    let stack = container.stack();
    let own = interfaces::address_for(stack, from.ip);
    let gateway = own.and_then(|own| interfaces::gateway_of(stack, own));
    let mut names = [None; 3];
    let from_ip = if from.ip.is_any() { gateway.or(own) } else { Some(from.ip) };
    if let (Some(own), Some(from_ip)) = (own, from_ip) {
        names[0] = Some((Endpoint::new(from_ip, from.port), Endpoint::new(own, port)));
    }
    if loopback {
        // A server there only expects local clients.
        for (name, ip) in names[1..].iter_mut().zip([Ip::LOOPBACK4, Ip::LOOPBACK6]) {
            *name = Some((Endpoint::new(ip, from.port), Endpoint::new(ip, port)));
        }
    }
    for (from, to) in names.into_iter().flatten() {
        let listener = stack.tcp.lock().find(from, to);
        let Some(listener) = listener.filter(|it| it.answers(container)) else { continue };
        let socket = create(listener.container, listener.family, listener.style, listener.protocol)?;
        let side = tcp::join(&socket, &listener, from, to).inspect_err(|_| socket.finish(true))?;
        side.link.published.store(details().number, SeqCst);
        (details().from, details().to) = (from, to);
        return Ok(socket.host);
    }
    Err(Error(ECONNREFUSED))
}

/// Whether connections to 127.0.0.1 come to the host if nobody in the container listens there.
#[unsafe(export_name = "host.gossamer_share_loopback")]
extern "C" fn gossamer_share_loopback(container: u32, on: bool) -> i32 {
    reply(container::find(container).map(|container| {
        container.stack().shares_loopback.store(on, SeqCst);
        0
    }))
}

/// Opens a Unix socket in a container. Whoever connects to it gets to the host.
/// Returns its number.
#[unsafe(export_name = "host.gossamer_listen")]
unsafe extern "C" fn gossamer_listen(
    container: u32,
    path: *const u8,
    len: usize,
    permissions: u32,
    owner: u32,
    group: u32,
) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let owner = Owner { permissions, owner, group };
    let listen = || listen(container::find(container)?, path, owner);
    reply(listen().map(|number| number as i32))
}

fn listen(container: &'static Container, path: &[u8], owner: Owner) -> Result<u32> {
    remove_file(container, path, gives_way)?;
    let now = host::now(CLOCK_REALTIME);
    let file = names::create_for_host(&container.mounts.root(), path, New::Socket, owner, now)
        .map_err(|error| if error == Error(EEXIST) { Error(EADDRINUSE) } else { error })?;
    let socket = create(container, Family::Unix, Style::Stream, Protocol::Unix)?;
    let start = || {
        unix::set_name(&socket, unix::name_of_file(path, file.clone())?)?;
        unix::listen(&socket, super::MAX_BACKLOG as i32, HOST)?;
        // Docker mounts its socket, and nobody can remove or replace a file that is mounted. Otherwise, a
        // `dockerd` that an image starts would put its own one here, and leave it behind when it fails.
        // If the container has not started yet, its start takes this mount away, and only the file stays.
        mounts::bind(container, file, path, How { part: path, ..How::default() })
    };
    start().inspect_err(|_| socket.finish(true))?;
    Ok(socket.host)
}

/// Waits on a TCP port of 127.0.0.1 in a container, as one of its programs would, but only for the
/// programs of this container: see `Socket::answers`. Port 0 means any that is free. Whoever connects gets to the host. Returns the number, and the port in `DETAILS`.
#[unsafe(export_name = "host.gossamer_listen_on")]
extern "C" fn gossamer_listen_on(container: u32, port: u16) -> i32 {
    let listen = || {
        let container = container::find(container)?;
        let stack = container.stack();
        let socket = create_in(stack, container, Family::Ip4, Style::Stream, Protocol::Tcp)?;
        let start = || {
            tcp::bind(&socket, Endpoint::new(Ip::LOOPBACK4, port))?;
            tcp::listen(&socket, super::MAX_BACKLOG as i32)
        };
        start().inspect_err(|_| socket.finish(true))?;
        details().to = Endpoint::new(Ip::LOOPBACK4, socket.seat.port.get());
        Ok(socket.host as i32)
    };
    reply(listen())
}

/// Removes the file of a Unix socket, if there is one.
#[unsafe(export_name = "host.gossamer_remove_file")]
unsafe extern "C" fn gossamer_remove_file(container: u32, path: *const u8, len: usize) -> i32 {
    let path = unsafe { from_raw_parts(path, len) };
    let is_socket = |file: &Location| Ok(file.kind == Kind::Socket);
    check(container::find(container).and_then(|container| remove_file(container, path, is_socket)))
}

/// Docker mounts its socket over a file or a link. Images have an empty one there for that reason. There
/// is nothing in it that somebody could miss.
fn gives_way(file: &Location) -> Result<bool> {
    Ok(match file.kind {
        Kind::Socket | Kind::Symlink => true,
        Kind::File => file.attributes_for(file.node, &process::HOST.user.get())?.size == 0,
        _ => false,
    })
}

/// Removes what is at this path, if `is_wanted` says so.
fn remove_file(container: &Container, path: &[u8], is_wanted: impl Fn(&Location) -> Result<bool>) -> Result<()> {
    let find = || paths::walk(&process::HOST, &paths::root(container), path, LastLink::Name);
    let mut found = match find() {
        Err(Error(ENOENT)) => return Ok(()), // Not even the directory is there.
        found => found?,
    };
    // A socket of the host is mounted on its own file. See `listen`.
    while let Some(file) = found.file.take_if(|file| file.kind == Kind::Socket && file.is_mount_root()) {
        container.mounts.remove(&file)?;
        found = find()?;
    }
    match &found.file {
        Some(file) if is_wanted(file)? => {
            let now = host::now(CLOCK_REALTIME);
            found.directory.remove(found.directory.node, found.name(), false, now)
        }
        _ => Ok(()),
    }
}

/// The container joins a network. IPv4 addresses are numbers, with the first byte
/// on top. A gateway of 0 means that there is none.
#[unsafe(export_name = "host.gossamer_join")]
extern "C" fn gossamer_join(
    container: u32,
    network: u32,
    address: u32,
    prefix_length: u32,
    gateway: u32,
    mac_start: u32,
    mac_end: u32,
) -> i32 {
    let [a, b, ..] = (mac_start << 16).to_be_bytes();
    let [c, d, e, f] = mac_end.to_be_bytes();
    let interface = Interface::new(network, address, prefix_length, gateway, [a, b, c, d, e, f]);
    check(container::find(container).and_then(|container| interfaces::join(container.stack(), interface)))
}

/// The container uses the network of another one from now on, with all addresses and ports, or
/// one of its own again if both are the same. None of its programs may run.
#[unsafe(export_name = "host.gossamer_share")]
extern "C" fn gossamer_share(container: u32, other: u32) -> i32 {
    let share = || stack::share(container::find(container)?, container::find(other)?);
    check(share())
}

/// The container leaves a network. Its connections there break.
#[unsafe(export_name = "host.gossamer_leave")]
extern "C" fn gossamer_leave(container: u32, network: u32) -> i32 {
    let leave = |container: &'static Container| {
        let stack = container.stack();
        let (address, interface) = interfaces::leave(stack, network).ok_or(Error(ENOENT))?;
        stack.groups.forget_interface(interface);
        let mut last: Option<Shared<Socket>> = None;
        while let Some(socket) = stack.sockets.next(last.as_deref()) {
            if let Some(side) = socket.side()
                && side.link.rules == Rules::Tcp
                && side.local_name().ip == address
            {
                side.abort(ETIMEDOUT);
            }
            last = Some(socket);
        }
        Ok(())
    };
    check(container::find(container).and_then(leave))
}

/// A port that a program waits on.
#[repr(C)]
struct Port {
    /// 6 for TCP, 17 for UDP.
    protocol: u32,
    name: Endpoint,
    /// The process with the lowest number that has the socket open. 0 if that has just changed.
    pid: i32,
}

/// Lists the ports of a container, without those of others that share its network. Returns
/// how many there are, which can be more than fit. Then it writes nothing.
#[unsafe(export_name = "host.gossamer_ports")]
unsafe extern "C" fn gossamer_ports(container: u32, to: *mut Port, limit: usize) -> i32 {
    let list = |container: &'static Container| {
        let mut waiting = Vec::new();
        let mut last: Option<Shared<Socket>> = None;
        while let Some(socket) = container.stack().sockets.next(last.as_deref()) {
            // What the host waits on is not a program of the container.
            let is_own = core::ptr::eq(socket.container, container) && socket.host == 0;
            if is_own && socket.waits_on_port().is_some() {
                waiting.push(socket.clone());
            }
            last = Some(socket);
        }
        if waiting.len() <= limit && !waiting.is_empty() {
            let owners = crate::sockets::owners(container, &waiting);
            for (index, (socket, pid)) in waiting.iter().zip(owners).enumerate() {
                let protocol = if socket.protocol == Protocol::Tcp { 6 } else { 17 };
                let name = Endpoint::new(socket.seat.ip.get(), socket.seat.port.get());
                unsafe { to.add(index).write(Port { protocol, name, pid }) };
            }
        }
        Ok(waiting.len() as i32)
    };
    reply(container::find(container).and_then(list))
}

/// Breaks everything that the host was part of. After loading, all of it is new
/// on the host's side.
#[unsafe(export_name = "host.gossamer_restored")]
extern "C" fn gossamer_restored() {
    for index in 0..MAX_CONTAINERS as u32 {
        if let Ok(container) = container::find(index + 1) {
            close_all_of(container);
            note_ports(container);
        }
    }
    let packets = {
        let mut table = TABLE.lock();
        table.waiting = 0;
        table.packets.take()
    };
    drop(packets);
}
