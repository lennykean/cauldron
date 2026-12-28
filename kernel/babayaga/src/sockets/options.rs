//! `getsockopt` and `setsockopt`.
//!
//! Most options are a number that a table in gossamer/options.rs describes. This file has
//! those that are something else, or that do more than keep a number.

use super::Used;
use crate::abi::*;
use crate::file_system::Time;
use crate::gossamer::address::Ip;
use crate::gossamer::options::{self as known, DESCRIPTIONS, IP, IPV6, SOCKET, TCP, Values};
use crate::gossamer::packet::Credentials;
use crate::gossamer::socket::{Family, Protocol, Socket, Style};
use crate::gossamer::{interfaces, netlink};
use crate::process::Process;
use crate::program::Address;
use crate::thread::Thread;
use crate::{Error, Result};
use core::sync::atomic::{AtomicI32, Ordering::SeqCst};

// Options of the socket itself. Those with NEW are for programs whose C library has
// 32-bit pointers but 64-bit times.
const TYPE: i32 = 3;
const ERROR: i32 = 4;
const SEND_BUFFER: i32 = 7;
const RECEIVE_BUFFER: i32 = 8;
const LINGER: i32 = 13;
const PEER_CREDENTIALS: i32 = 17;
const RECEIVE_LOW_WATER: i32 = 18;
const SEND_LOW_WATER: i32 = 19;
const RECEIVE_TIMEOUT: i32 = 20;
const SEND_TIMEOUT: i32 = 21;
const BIND_TO_DEVICE: i32 = 25;
const ATTACH_FILTER: i32 = 26;
const DETACH_FILTER: i32 = 27;
const TIMESTAMP: i32 = 29;
const IS_LISTENING: i32 = 30;
const SEND_BUFFER_FORCE: i32 = 32;
const RECEIVE_BUFFER_FORCE: i32 = 33;
const TIMESTAMP_NANOSECONDS: i32 = 35;
const PROTOCOL: i32 = 38;
const DOMAIN: i32 = 39;
const COOKIE: i32 = 57;
const PEER_GROUPS: i32 = 59;
const BIND_TO_INDEX: i32 = 62;
const TIMESTAMP_NEW: i32 = 63;
const TIMESTAMP_NANOSECONDS_NEW: i32 = 64;
const RECEIVE_TIMEOUT_NEW: i32 = 66;
const SEND_TIMEOUT_NEW: i32 = 67;

// Of TCP.
const TCP_INFO: i32 = 11;
const TCP_CONGESTION: i32 = 13;
const TCP_REPAIR: i32 = 19;

// Of IPv4 and IPv6.
const IP_MTU: i32 = 14;
const IP_MULTICAST_INTERFACE: i32 = 32;
const IP_JOIN: i32 = 35;
const IP_LEAVE: i32 = 36;
const IP_JOIN_SOURCE: i32 = 39;
const IP_LEAVE_SOURCE: i32 = 40;
const JOIN: i32 = 42;
const LEAVE: i32 = 45;
const JOIN_SOURCE: i32 = 46;
const LEAVE_SOURCE: i32 = 47;
const IPV6_MULTICAST_INTERFACE: i32 = 17;
const IPV6_JOIN: i32 = 20;
const IPV6_LEAVE: i32 = 21;
const IPV6_MTU: i32 = 24;

// Levels that mostly have options which mean nothing here.
const RAW: i32 = 255;
const RAW_FILTER: i32 = 1;
const ICMPV6: i32 = 58;
const NETLINK: i32 = 270;

/// `net.core.wmem_max` and `rmem_max`, and the least that a socket gets.
const MOST_BUFFER: u32 = 212_992;
const LEAST_SEND_BUFFER: i32 = 4608;
const LEAST_RECEIVE_BUFFER: i32 = 2304;

/// The ways to avoid congestion that a program can choose. All are the same here.
const CONGESTION: [&[u8]; 2] = [b"cubic", b"reno"];

/// The longest name of an interface or such a way, with a zero byte.
const NAME: usize = 16;

/// The structure behind SO_LINGER.
type Linger = [i32; 2];

/// The options in the table for this level and name.
fn find(socket: &Socket, level: i32, name: i32) -> Option<usize> {
    let is_ip = matches!(socket.family, Family::Ip4 | Family::Ip6);
    let exists = match level {
        SOCKET => true,
        TCP => socket.protocol == Protocol::Tcp,
        known::UDP => socket.protocol == Protocol::Udp,
        IP => is_ip,
        IPV6 => socket.family == Family::Ip6,
        _ => false,
    };
    let is_it = |option: &known::Description| option.level == level && option.name == name;
    if exists { DESCRIPTIONS.iter().position(is_it) } else { None }
}

pub fn set(thread: &'static Thread, fd: i32, level: i32, name: i32, value: Address, len: u32) -> Result<()> {
    let process = thread.process();
    let socket = Used::get(process, fd)?;
    if len as i32 <= -1 {
        return Err(Error(EINVAL));
    }
    if let Some(option) = find(&socket, level, name) {
        return set_number(process, &socket, option, level, value, len);
    }
    let number = || if len < 4 { Err(Error(EINVAL)) } else { value.read::<i32>() };
    match (level, name) {
        (SOCKET, SEND_BUFFER) => {
            set_buffer(&socket, &socket.options.send_buffer, number()?, LEAST_SEND_BUFFER)
        }
        (SOCKET, RECEIVE_BUFFER) => {
            set_buffer(&socket, &socket.options.receive_buffer, number()?, LEAST_RECEIVE_BUFFER)
        }
        // Going over the limit needs rights that containers do not have.
        (SOCKET, SEND_BUFFER_FORCE | RECEIVE_BUFFER_FORCE) => Err(Error(EPERM)),
        (SOCKET, LINGER) => {
            if len < 8 {
                return Err(Error(EINVAL));
            }
            let [is_on, seconds] = value.read::<Linger>()?;
            socket.options.linger.store(if is_on != 0 { seconds.max(0) } else { -1 }, SeqCst);
            Ok(())
        }
        (SOCKET, RECEIVE_LOW_WATER) => {
            let bytes = match number()? {
                0 => 1,
                ..0 => i32::MAX,
                bytes => bytes,
            };
            socket.options.low_water.store(bytes, SeqCst);
            Ok(())
        }
        (SOCKET, RECEIVE_TIMEOUT | RECEIVE_TIMEOUT_NEW) => {
            socket.options.receive_timeout.store(read_timeout(value, len)?, SeqCst);
            Ok(())
        }
        (SOCKET, SEND_TIMEOUT | SEND_TIMEOUT_NEW) => {
            socket.options.send_timeout.store(read_timeout(value, len)?, SeqCst);
            Ok(())
        }
        (SOCKET, TIMESTAMP | TIMESTAMP_NANOSECONDS | TIMESTAMP_NEW | TIMESTAMP_NANOSECONDS_NEW) => {
            let kind = if number()? != 0 { name } else { 0 };
            socket.options.timestamps.store(kind, SeqCst);
            Ok(())
        }
        (SOCKET, BIND_TO_DEVICE) => bind_to_device(&socket, value, len),
        (SOCKET, BIND_TO_INDEX) => {
            let index = number()?;
            if index != 0 {
                interfaces::choose(socket.stack, index as u32, Ip::ANY4)?;
            }
            socket.options.set(known::BOUND_INTERFACE, index);
            Ok(())
        }
        // Programs use filters to see fewer packets. They check them anyway.
        (SOCKET, ATTACH_FILTER | DETACH_FILTER) => Ok(()),
        (TCP, TCP_CONGESTION) if socket.protocol == Protocol::Tcp => {
            if len == 0 {
                return Err(Error(EINVAL));
            }
            let text = read_name(value, len)?;
            let chosen = CONGESTION.iter().position(|name| *name == name_in(&text));
            socket.options.set(known::CONGESTION, chosen.ok_or(Error(ENOENT))? as i32);
            Ok(())
        }
        // This would take a connection apart, to move it somewhere else.
        (TCP, TCP_REPAIR) if socket.protocol == Protocol::Tcp => Err(Error(EPERM)),
        (IP, IP_MULTICAST_INTERFACE) if socket.family != Family::Unix => {
            let (ip, index) = read_interface(value, len)?;
            let is_none = index == 0 && ip.is_any();
            let choose = || interfaces::choose(socket.stack, index, ip).map_err(|_| Error(EADDRNOTAVAIL));
            let chosen = if is_none { 0 } else { choose()? };
            socket.options.set(known::MULTICAST_INTERFACE, chosen as i32);
            Ok(())
        }
        (IPV6, IPV6_MULTICAST_INTERFACE) if socket.family == Family::Ip6 => {
            let index = number()?;
            if index != 0 {
                interfaces::choose(socket.stack, index as u32, Ip::ANY4)?;
            }
            socket.options.set(known::MULTICAST_INTERFACE6, index);
            Ok(())
        }
        (IP | IPV6, _) if socket.protocol != Protocol::Unix && Membership::is_one(level, name) => {
            let membership = Membership::read(level, name, value, len)?;
            membership.change(&socket)
        }
        (NETLINK, _) if socket.protocol == Protocol::Netlink => Ok(()),
        (RAW, RAW_FILTER) if socket.style == Style::Raw => {
            socket.options.set(known::ICMP_FILTER, number()?);
            Ok(())
        }
        (RAW | ICMPV6, _) if socket.style == Style::Raw => Ok(()),
        _ => Err(unknown(&socket, level)),
    }
}

/// The error for an option that does not exist.
fn unknown(socket: &Socket, level: i32) -> Error {
    let is_stream = socket.protocol == Protocol::Tcp;
    // Unix sockets have no options but the general ones.
    Error(if level != SOCKET && socket.family == Family::Unix && !is_stream {
        EOPNOTSUPP
    } else {
        ENOPROTOOPT
    })
}

fn set_number(
    process: &Process,
    socket: &Socket,
    option: usize,
    level: i32,
    value: Address,
    len: u32,
) -> Result<()> {
    let number = match len {
        4.. => value.read::<i32>()?,
        // Options of IPv4 can also be a single byte, and some of them nothing at all.
        1..4 if level == IP => value.read::<u8>()? as i32,
        0 if level == IP && !matches!(option, known::TTL | known::MULTICAST_TTL | known::MULTICAST_LOOP) => 0,
        _ => return Err(Error(EINVAL)),
    };
    let is_root = process.user.get().euid == 0;
    let is_tcp = socket.protocol == Protocol::Tcp;
    match option {
        // A bound socket has already said which addresses it takes.
        known::ONLY_IPV6 if socket.seat.port.get() != 0 => return Err(Error(EINVAL)),
        known::DEBUG if number != 0 => return Err(Error(EACCES)),
        known::MARK | known::TRANSPARENT if !is_root => return Err(Error(EPERM)),
        known::PEEK_FROM if is_tcp => return Err(Error(EOPNOTSUPP)),
        known::REUSE_PORT if number != 0 && socket.family == Family::Unix => return Err(Error(EOPNOTSUPP)),
        known::SEGMENT if (1..88).contains(&number) => return Err(Error(EINVAL)),
        _ => {}
    }
    let first = DESCRIPTIONS[option].first;
    let number = match DESCRIPTIONS[option].values {
        Values::Flag => (number != 0) as i32,
        Values::Usual(..) if number == -1 => first,
        Values::Between(least, most) | Values::Usual(least, most) if !(least..=most).contains(&number) => {
            return Err(Error(EINVAL));
        }
        Values::Byte => number & 0xff,
        _ => number,
    };
    let number = match option {
        // The lowest two bits belong to TCP itself.
        known::TOS | known::CLASS if is_tcp => number & !3,
        // How long the connection stays after both sides have closed it.
        known::LINGER2 if number < 0 => -1,
        known::LINGER2 if number == 0 => first,
        known::LINGER2 => number.min(120),
        _ => number,
    };
    socket.options.set(option, number);
    Ok(())
}

fn set_buffer(socket: &Socket, option: &AtomicI32, size: i32, least: i32) -> Result<()> {
    // For Linux, negative numbers are very large ones.
    let size = (size as u32).min(MOST_BUFFER) as i32;
    // It doubles the number, because it also counts its own data.
    option.store((2 * size).max(least), SeqCst);
    socket.update_limits();
    Ok(())
}

/// Reads a `struct timeval`. 0 means no limit.
fn read_timeout(from: Address, len: u32) -> Result<Time> {
    if len < 16 {
        return Err(Error(EINVAL));
    }
    let [seconds, microseconds] = from.read::<[i64; 2]>()?;
    if !(0..1_000_000).contains(&microseconds) {
        return Err(Error(EDOM));
    }
    if seconds < 0 {
        return Ok(1); // Linux does not wait at all then.
    }
    // Linux counts in milliseconds.
    let milliseconds = microseconds.div_euclid(1000) + (microseconds % 1000 != 0) as i64;
    Ok(seconds.saturating_mul(1_000_000_000).saturating_add(milliseconds * 1_000_000))
}

fn read_name(from: Address, len: u32) -> Result<[u8; NAME]> {
    let mut text = [0; NAME];
    from.read_bytes(&mut text[..(len as usize).min(NAME)])?;
    Ok(text)
}

/// The text up to the zero byte.
fn name_in(text: &[u8; NAME]) -> &[u8] {
    text.split(|&byte| byte == 0).next().unwrap_or(&[])
}

/// There is no way to have only one interface, but programs that name the one that
/// they use anyway should go on working.
fn bind_to_device(socket: &Socket, name: Address, len: u32) -> Result<()> {
    let text = read_name(name, len)?;
    let wanted = name_in(&text);
    let mut found = if wanted.is_empty() { Some(0) } else { None };
    netlink::each_link(socket.stack, |index, link, _| {
        if link.name() == wanted {
            found = Some(index);
        }
        Ok(())
    })?;
    socket.options.set(known::BOUND_INTERFACE, found.ok_or(Error(ENODEV))? as i32);
    Ok(())
}

/// Reads one of the three structures that name an interface for IPv4: with its address,
/// with a group before that, or with its number behind that.
fn read_interface(from: Address, len: u32) -> Result<(Ip, u32)> {
    let at = match len {
        ..4 => return Err(Error(EINVAL)),
        4..8 => 0,
        8.. => 4,
    };
    let index = if len >= 12 { from.add(8).read::<u32>()? } else { 0 };
    Ok((Ip::v4(from.add(at).read()?), index))
}

/// What a program wants to join or leave.
struct Membership {
    group: Ip,
    /// How the program names the interface.
    address: Ip,
    index: u32,
    joins: bool,
    /// It only wants packets from one sender. It gets all of them, but may join the same
    /// group again for another sender.
    has_source: bool,
}

impl Membership {
    fn is_one(level: i32, name: i32) -> bool {
        match level {
            IPV6 => matches!(name, IPV6_JOIN | IPV6_LEAVE | JOIN | LEAVE | JOIN_SOURCE | LEAVE_SOURCE),
            _ => matches!(
                name,
                IP_JOIN
                    | IP_LEAVE
                    | IP_JOIN_SOURCE
                    | IP_LEAVE_SOURCE
                    | JOIN
                    | LEAVE
                    | JOIN_SOURCE
                    | LEAVE_SOURCE
            ),
        }
    }

    fn read(level: i32, name: i32, from: Address, len: u32) -> Result<Self> {
        let is_at_least = |size: u32| if len < size { Err(Error(EINVAL)) } else { Ok(()) };
        let mut this = Self {
            group: Ip::ANY4,
            address: Ip::ANY4,
            index: 0,
            joins: matches!(name, IP_JOIN | IP_JOIN_SOURCE | JOIN | JOIN_SOURCE)
                || level == IPV6 && name == IPV6_JOIN,
            has_source: matches!(name, IP_JOIN_SOURCE | IP_LEAVE_SOURCE | JOIN_SOURCE | LEAVE_SOURCE),
        };
        match name {
            JOIN | LEAVE | JOIN_SOURCE | LEAVE_SOURCE => {
                // `struct group_req`: a number, and an address that begins where 64-bit
                // numbers can, which is another place for 32-bit programs.
                is_at_least(132)?;
                let at = from.add(if len % 8 == 0 { 8 } else { 4 });
                this.index = from.read()?;
                this.group = match at.read::<u16>()? {
                    2 => Ip::v4(at.add(4).read()?),
                    10 => Ip(at.add(8).read()?),
                    _ => return Err(Error(EADDRNOTAVAIL)),
                };
            }
            _ if level == IPV6 => {
                is_at_least(20)?;
                (this.group, this.index) = (Ip(from.read()?), from.add(16).read()?);
            }
            _ => {
                is_at_least(8)?;
                this.group = Ip::v4(from.read()?);
                (this.address, this.index) = read_interface(from, if this.has_source { 8 } else { len })?;
            }
        }
        Ok(this)
    }

    fn change(&self, socket: &Socket) -> Result<()> {
        if !self.group.is_multicast() {
            return Err(Error(EINVAL));
        }
        let interface = interfaces::choose(socket.stack, self.index, self.address)?;
        let groups = &socket.stack.groups;
        if !self.joins {
            return groups.leave(socket, self.group, interface);
        }
        match groups.join(socket, self.group, interface) {
            Err(Error(EADDRINUSE)) if self.has_source => Ok(()),
            result => result,
        }
    }
}

/// Where an option goes: `getsockopt` has an address, and that of the length.
struct Target {
    at: Address,
    len: Address,
    room: usize,
}

impl Target {
    /// Writes as much of the value as fits, and how much that is.
    fn put(&self, bytes: &[u8]) -> Result<()> {
        let count = bytes.len().min(self.room);
        self.at.write_bytes(&bytes[..count])?;
        self.len.write(&(count as u32))
    }

    fn put_number(&self, number: i32) -> Result<()> {
        self.put(&number.to_ne_bytes())
    }

    fn put_time(&self, time: Time) -> Result<()> {
        let mut bytes = [0; 16];
        bytes[..8].copy_from_slice(&(time / 1_000_000_000).to_ne_bytes());
        bytes[8..].copy_from_slice(&(time % 1_000_000_000 / 1000).to_ne_bytes());
        self.put(&bytes)
    }
}

pub fn get(
    thread: &'static Thread,
    fd: i32,
    level: i32,
    name: i32,
    value: Address,
    len: Address,
) -> Result<()> {
    let socket = Used::get(thread.process(), fd)?;
    let room = usize::try_from(len.read::<i32>()?).map_err(|_| Error(EINVAL))?;
    let to = Target { at: value, len, room };
    if let Some(option) = find(&socket, level, name) {
        let number = match option {
            known::PEEK_FROM if socket.protocol == Protocol::Tcp => return Err(Error(EOPNOTSUPP)),
            known::SEGMENT => segment(&socket),
            _ => socket.options.get(option),
        };
        // Here a single byte is enough, if the program has no room for more.
        if level == IP && (1..4).contains(&room) && (0..256).contains(&number) {
            return to.put(&[number as u8]);
        }
        return to.put_number(number);
    }
    let options = &socket.options;
    let timestamps = options.timestamps.load(SeqCst);
    match (level, name) {
        (SOCKET, TYPE) => to.put_number(socket.style as i32),
        (SOCKET, ERROR) => to.put_number(socket.take_error()),
        (SOCKET, SEND_BUFFER) => to.put_number(socket.send_buffer() as i32),
        (SOCKET, RECEIVE_BUFFER) => to.put_number(socket.receive_buffer() as i32),
        (SOCKET, LINGER) => {
            let seconds = options.linger.load(SeqCst);
            let linger: Linger = [(seconds >= 0) as i32, seconds.max(0)];
            to.put(&unsafe { core::mem::transmute::<Linger, [u8; 8]>(linger) })
        }
        (SOCKET, PEER_CREDENTIALS) => {
            let Credentials { pid, uid, gid } = socket.state.lock().peer_credentials;
            to.put(&unsafe { core::mem::transmute::<[u32; 3], [u8; 12]>([pid as u32, uid, gid]) })
        }
        (SOCKET, PEER_GROUPS) => to.put(&[]),
        (SOCKET, RECEIVE_LOW_WATER) => to.put_number(options.low_water.load(SeqCst)),
        (SOCKET, SEND_LOW_WATER) => to.put_number(1),
        (SOCKET, RECEIVE_TIMEOUT | RECEIVE_TIMEOUT_NEW) => to.put_time(options.receive_timeout.load(SeqCst)),
        (SOCKET, SEND_TIMEOUT | SEND_TIMEOUT_NEW) => to.put_time(options.send_timeout.load(SeqCst)),
        (SOCKET, TIMESTAMP | TIMESTAMP_NANOSECONDS | TIMESTAMP_NEW | TIMESTAMP_NANOSECONDS_NEW) => {
            to.put_number((timestamps == name) as i32)
        }
        (SOCKET, IS_LISTENING) => to.put_number(socket.is_listening() as i32),
        (SOCKET, PROTOCOL) => to.put_number(match socket.protocol {
            Protocol::Tcp => 6,
            Protocol::Udp => 17,
            Protocol::Ping if socket.family == Family::Ip6 => 58,
            Protocol::Ping => 1,
            Protocol::Unix | Protocol::Netlink => 0,
        }),
        (SOCKET, DOMAIN) => to.put_number(socket.family as i32),
        (SOCKET, COOKIE) if room < 8 => Err(Error(EINVAL)),
        (SOCKET, COOKIE) => to.put(&(socket.number as u64).to_ne_bytes()),
        (SOCKET, BIND_TO_INDEX) => to.put_number(options.get(known::BOUND_INTERFACE)),
        (SOCKET, BIND_TO_DEVICE) => {
            let bound = options.get(known::BOUND_INTERFACE) as u32;
            let mut name = None;
            netlink::each_link(socket.stack, |index, link, _| {
                if index == bound {
                    name = Some(link.name);
                }
                Ok(())
            })?;
            match name {
                None => to.put(&[]),
                Some(_) if room < NAME => Err(Error(EINVAL)),
                Some(name) => to.put(&name[..name_in(&name).len() + 1]),
            }
        }
        (TCP, TCP_INFO) if socket.protocol == Protocol::Tcp => to.put(&describe_connection(&socket)),
        (TCP, TCP_CONGESTION) if socket.protocol == Protocol::Tcp => {
            let chosen = CONGESTION[options.get(known::CONGESTION) as usize];
            let mut name = [0; NAME];
            name[..chosen.len()].copy_from_slice(chosen);
            to.put(&name)
        }
        // A packet of IPv4 cannot be larger.
        (IP, IP_MTU) if socket.family != Family::Unix => to.put_number(mtu(&socket)?.min(65535)),
        (IPV6, IPV6_MTU) if socket.family == Family::Ip6 => to.put_number(mtu(&socket)?),
        (IP, IP_MULTICAST_INTERFACE) if socket.family != Family::Unix => {
            let index = options.get(known::MULTICAST_INTERFACE) as u32;
            to.put(&interfaces::address_of(socket.stack, index).v4_bytes())
        }
        (IPV6, IPV6_MULTICAST_INTERFACE) if socket.family == Family::Ip6 => {
            to.put_number(options.get(known::MULTICAST_INTERFACE6))
        }
        // Linux has another error here than for `setsockopt`.
        _ if socket.family == Family::Ip4 && ![SOCKET, IP, own_level(&socket)].contains(&level) => {
            Err(Error(EOPNOTSUPP))
        }
        _ => Err(unknown(&socket, level)),
    }
}

/// The level of the options that only this kind of socket has.
fn own_level(socket: &Socket) -> i32 {
    if socket.protocol == Protocol::Tcp { TCP } else { known::UDP }
}

/// How much data one packet of a TCP connection can have.
fn segment(socket: &Socket) -> i32 {
    const HEADERS: i32 = 52; // Of IPv4 and TCP, with a time.
    match (mtu(socket), socket.options.get(known::SEGMENT)) {
        (Ok(mtu), _) => mtu.min(65535) - HEADERS,
        (Err(_), 0) => 536,
        (Err(_), chosen) => chosen,
    }
}

/// The size of the largest packet on the way of the connection.
fn mtu(socket: &Socket) -> Result<i32> {
    let remote = match socket.side() {
        Some(side) => side.peer_name(),
        None => socket.state.lock().remote.ok_or(Error(ENOTCONN))?,
    };
    let is_own = interfaces::is_own(socket.stack, remote.ip);
    Ok(if is_own { netlink::LOOPBACK_MTU } else { netlink::MTU } as i32)
}

/// Linux's `struct tcp_info`. What only a real network has gets plausible values.
fn describe_connection(socket: &Socket) -> [u8; 232] {
    let mut info = [0; 232];
    let mut put = |at: usize, bytes: &[u8]| info[at..at + bytes.len()].copy_from_slice(bytes);
    let side = socket.side();
    let state = socket.connection_state();
    let (sent, received) = match &side {
        None => (0, 0),
        Some(side) => {
            let count = |index: usize| side.link.counters[index].bytes.load(SeqCst);
            (count(side.index), count(1 - side.index))
        }
    };
    let segment = 1448u32;
    let numbers: [(usize, u32); 14] = [
        (8, 201_000),          // rto
        (12, 40_000),          // ato
        (16, segment),         // snd_mss
        (20, segment),         // rcv_mss
        (60, netlink::MTU),    // pmtu
        (64, 65_535),          // rcv_ssthresh
        (68, 30),              // rtt, in microseconds
        (72, 10),              // rttvar
        (76, i32::MAX as u32), // snd_ssthresh
        (80, 10),              // snd_cwnd
        (84, segment),         // advmss
        (88, 3),               // reordering
        (96, 65_535),          // rcv_space
        (148, 10),             // min_rtt
    ];
    put(0, &[state]);
    put(5, &[0b111]); // Timestamps, selective acknowledgements and window scaling.
    put(6, &[0x77]);
    numbers.iter().for_each(|(at, number)| put(*at, &number.to_ne_bytes()));
    put(104, &u64::MAX.to_ne_bytes()); // pacing_rate
    put(112, &u64::MAX.to_ne_bytes()); // max_pacing_rate
    put(120, &sent.to_ne_bytes()); // bytes_acked
    put(128, &received.to_ne_bytes()); // bytes_received
    let segments = |bytes: u64| (bytes.div_ceil(segment as u64) as u32).to_ne_bytes();
    put(136, &segments(sent)); // segs_out
    put(140, &segments(received)); // segs_in
    put(152, &segments(received)); // data_segs_in
    put(156, &segments(sent)); // data_segs_out
    put(192, &segments(sent)); // delivered
    put(200, &sent.to_ne_bytes()); // bytes_sent
    info
}
