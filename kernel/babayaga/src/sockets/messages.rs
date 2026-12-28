//! Sending and receiving: `struct msghdr`, and what programs send along with the
//! data.

use super::Used;
use super::names::{self, Name, Raw};
use super::pieces::{Nowhere, Pieces};
use crate::abi::*;
use crate::file_system::{Input, Output, Time};
use crate::gossamer::Destination;
use crate::gossamer::address::{Endpoint, Ip};
use crate::gossamer::interfaces;
use crate::gossamer::link::{Received, Taking};
use crate::gossamer::options::{
    DESCRIPTIONS, HOPS, PACKET_INFO, PACKET_INFO6, PASS_CREDENTIALS, RECEIVE_CLASS, RECEIVE_HOPS,
    RECEIVE_HOPS_2292, RECEIVE_TOS, RECEIVE_TTL,
};
use crate::gossamer::packet::{About, Credentials};
use crate::gossamer::socket::{Family, Protocol, Socket, Style};
use crate::gossamer::unix;
use crate::process::{self, Process};
use crate::program::Address;
use crate::thread::Thread;
use crate::{Error, Result, host};
use core::mem::replace;
use core::sync::atomic::Ordering::SeqCst;

// The flags of the calls.
const OUT_OF_BAND: u32 = 0x1;
const PEEK: u32 = 0x2;
const CONTROL_CUT: u32 = 0x8;
const CUT: u32 = 0x20;
const DO_NOT_WAIT: u32 = 0x40;
const END_OF_RECORD: u32 = 0x80;
const WAIT_ALL: u32 = 0x100;
const ERROR_QUEUE: u32 = 0x2000;
const NO_SIGNAL: u32 = 0x4000;
const WAIT_FOR_ONE: u32 = 0x10000;
const FAST_OPEN: u32 = 0x2000_0000;
const CLOSE_ON_EXEC: u32 = 0x4000_0000;

/// The most files that can go with one message.
const MAX_FILES: usize = 253;

/// The size of pointers and lengths in the program's structures.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Words {
    /// 32 bits, for wosix programs.
    Short,
    /// 64 bits, for emulated programs. They only use addresses below 4 GB.
    Long,
}

impl Words {
    fn size(self) -> u32 {
        if self == Words::Long { 8 } else { 4 }
    }

    /// Reads a pointer or a length.
    fn read(self, from: Address) -> Result<u64> {
        if self == Words::Long { from.read::<u64>() } else { from.read::<u32>().map(u64::from) }
    }

    fn write(self, to: Address, value: u32) -> Result<()> {
        if self == Words::Long { to.write(&(value as u64)) } else { to.write(&value) }
    }

    fn pointer(self, from: Address) -> Result<Address> {
        Address::of(self.read(from)?)
    }

    pub fn piece_size(self) -> u32 {
        2 * self.size()
    }

    /// Reads a `struct iovec`.
    pub fn piece(self, at: Address) -> Result<(Address, u32)> {
        let len = self.read(at.add(self.size()))?;
        let limit = if self == Words::Long { i64::MAX as u64 } else { i32::MAX as u64 };
        if len > limit {
            return Err(Error(EINVAL));
        }
        let len = len.min(super::pieces::MAX_TRANSFER as u64) as u32;
        // Nobody uses the address of an empty piece.
        let start = if len == 0 { Address::NULL } else { self.pointer(at)? };
        Ok((start, len))
    }

    /// The size of `struct msghdr`, and of `struct mmsghdr`.
    fn header_size(self) -> u32 {
        if self == Words::Long { 56 } else { 28 }
    }

    fn entry_size(self) -> u32 {
        if self == Words::Long { 64 } else { 32 }
    }

    /// The size of `struct cmsghdr`: a length and two numbers of 32 bits.
    fn control_size(self) -> u32 {
        self.size() + 8
    }

    /// Where the next one can begin.
    fn align(self, len: u32) -> u32 {
        len.next_multiple_of(self.size())
    }
}

/// Linux's `struct msghdr`.
struct Header {
    at: Address,
    words: Words,
    name: Address,
    name_len: u32,
    pieces: Address,
    count: u32,
    control: Address,
    control_len: u32,
}

impl Header {
    fn read(at: Address, words: Words) -> Result<Self> {
        let size = words.size();
        let name = words.pointer(at)?;
        // Linux takes a null pointer for no address, whatever the length is.
        let name_len = if name == Address::NULL { 0 } else { at.add(size).read::<i32>()? };
        let count = words.read(at.add(3 * size))?;
        let control_len = words.read(at.add(5 * size))?;
        Ok(Self {
            at,
            words,
            name,
            name_len: u32::try_from(name_len).map_err(|_| Error(EINVAL))?,
            pieces: words.pointer(at.add(2 * size))?,
            count: u32::try_from(count).map_err(|_| Error(EMSGSIZE))?,
            control: words.pointer(at.add(4 * size))?,
            control_len: u32::try_from(control_len)
                .ok()
                .filter(|len| *len < 1 << 31)
                .ok_or(Error(ENOBUFS))?,
        })
    }

    fn buffer(&self) -> Result<Pieces> {
        Pieces::new(self.pieces, self.count, self.words)
    }

    /// Reports what was received.
    fn write_back(&self, name_len: usize, control_len: u32, flags: u32) -> Result<()> {
        let size = self.words.size();
        if self.name != Address::NULL {
            self.at.add(size).write(&(name_len as u32))?;
        }
        self.words.write(self.at.add(5 * size), control_len)?;
        self.at.add(6 * size).write(&flags)
    }
}

// --- Sending ----------------------------------------------------------------------

/// Sends data, wherever it comes from. Returns how much.
fn send_from(
    thread: &'static Thread,
    socket: &Used,
    from: &mut dyn Input,
    to: &Destination,
    mut about: About,
    flags: u32,
) -> Result<u32> {
    let len = from.left();
    about.is_urgent = flags & OUT_OF_BAND != 0;
    if about.is_urgent && (!socket.is_stream() || len == 0 && socket.family == Family::Unix) {
        return Err(Error(EOPNOTSUPP));
    }
    let can_wait = socket.can_wait() && flags & DO_NOT_WAIT == 0;
    let result = socket.send(from, to, about, can_wait);
    let sent = len - from.left();
    let is_interrupted = result == Err(Error(EINTR));
    if result.is_ok() || socket.is_stream() && sent > 0 && !is_interrupted {
        return Ok(sent as u32);
    }
    if result == Err(Error(EPIPE)) && socket.is_stream() && flags & NO_SIGNAL == 0 {
        process::signal_caller(thread, SIGPIPE);
    }
    result.map(|()| 0)
}

/// Calls `send` with the address where a message goes.
fn with_destination<T>(
    socket: &Used,
    name: Address,
    len: u32,
    flags: u32,
    send: impl FnOnce(&Destination) -> Result<T>,
) -> Result<T> {
    if name == Address::NULL || len == 0 {
        return send(&Destination::Usual);
    }
    let raw = Raw::read(name, len)?;
    match socket.protocol {
        // They have a connection, and the address means nothing.
        Protocol::Tcp if flags & FAST_OPEN != 0 => Err(Error(EOPNOTSUPP)),
        Protocol::Tcp | Protocol::Netlink => send(&Destination::Usual),
        Protocol::Unix if socket.style == Style::Records => send(&Destination::Usual),
        Protocol::Unix => send(&Destination::Unix(&raw.unix()?.ok_or(Error(EINVAL))?)),
        Protocol::Udp | Protocol::Ping if raw.family()? == names::NONE && socket.family == Family::Ip6 => {
            send(&Destination::Usual)
        }
        Protocol::Udp | Protocol::Ping => send(&Destination::Ip(raw.ip(socket)?)),
    }
}

/// `sendto`, and `send` without an address.
pub fn send(
    thread: &'static Thread,
    fd: i32,
    data: Address,
    len: u32,
    flags: u32,
    name: Address,
    name_len: u32,
) -> Result<u32> {
    let socket = Used::get(thread.process(), fd)?;
    let mut from = Pieces::one(data, len);
    with_destination(&socket, name, name_len, flags, |to| {
        send_from(thread, &socket, &mut from, to, About::NOTHING, flags)
    })
}

/// `sendmsg`.
pub fn send_message(
    thread: &'static Thread,
    fd: i32,
    message: Address,
    flags: u32,
    words: Words,
) -> Result<u32> {
    let socket = Used::get(thread.process(), fd)?;
    let header = Header::read(message, words)?;
    send_one(thread, &socket, &header, &mut header.buffer()?, flags)
}

fn send_one(
    thread: &'static Thread,
    socket: &Used,
    header: &Header,
    from: &mut Pieces,
    flags: u32,
) -> Result<u32> {
    let about = read_control(thread.process(), socket, header)?;
    with_destination(socket, header.name, header.name_len, flags, |to| {
        send_from(thread, socket, from, to, about, flags)
    })
}

/// `sendmmsg`: sends several messages, and returns how many. As on Linux, one of which only a
/// part went into a stream counts as well, and is the last one. Otherwise what follows could
/// come before the rest of it.
pub fn send_messages(
    thread: &'static Thread,
    fd: i32,
    list: Address,
    count: u32,
    flags: u32,
    words: Words,
) -> Result<u32> {
    let socket = Used::get(thread.process(), fd)?;
    let mut is_cut = false;
    each_message(thread, list, count, words, |_, message| {
        if is_cut {
            return Err(Error(EAGAIN));
        }
        let header = Header::read(message, words)?;
        let mut from = header.buffer()?;
        let result = send_one(thread, &socket, &header, &mut from, flags);
        is_cut = from.left() > 0;
        result
    })
}

/// Does something for each `struct mmsghdr`, and writes down the result. After the
/// first one, an error only ends the list.
///
/// If a signal comes in while one of them waits, `Thread::progress` tells how many were done.
/// A message counts as soon as a part of it is done, and `Thread::part` says how much, so that
/// the call can go on from there.
fn each_message(
    thread: &'static Thread,
    list: Address,
    count: u32,
    words: Words,
    mut each: impl FnMut(u32, Address) -> Result<u32>,
) -> Result<u32> {
    let count = count.min(super::pieces::MAX_PIECES);
    let part = thread.part.replace(0);
    // While one message is at work, `progress` is about its bytes.
    let first = thread.progress.replace(part) - u32::from(part > 0);
    for index in first..count {
        let message = list.add(index * words.entry_size());
        let write_len = |len: u32| message.add(words.header_size()).write(&len);
        match each(index, message).and_then(write_len) {
            // The next one has all its time.
            Ok(()) => thread.forget_call(),
            Err(Error(EINTR)) => {
                let part = thread.progress.replace(0);
                if part > 0 {
                    write_len(part)?;
                }
                thread.part.set(part);
                thread.progress.set(index + u32::from(part > 0));
                return Err(Error(EINTR));
            }
            Err(error) if index == 0 => return Err(error),
            Err(_) => return Ok(index),
        }
    }
    Ok(count)
}

// Levels and types of what goes along with a message.
const SOCKET: i32 = 1;
const IP: i32 = 0;
const IPV6: i32 = 41;
const FILES: i32 = 1;
const CREDENTIALS: i32 = 2;
const IP_TOS: i32 = 1;
const IP_TTL: i32 = 2;
const IP_PKTINFO: i32 = 8;
const IP_RECVERR: i32 = 11;
const IPV6_RECVERR: i32 = 25;
const IPV6_PKTINFO: i32 = 50;
const IPV6_HOPLIMIT: i32 = 52;
const IPV6_2292HOPLIMIT: i32 = 8;
const IPV6_TCLASS: i32 = 67;

/// Reads what the program wants to send along.
fn read_control(process: &Process, socket: &Socket, header: &Header) -> Result<About> {
    let mut about = About::NOTHING;
    let words = header.words;
    let start = words.control_size();
    let mut at = 0;
    while header.control != Address::NULL && header.control_len - at >= start {
        let place = header.control.add(at);
        let len = words.read(place)?;
        if len < start as u64 || len > (header.control_len - at) as u64 {
            return Err(Error(EINVAL));
        }
        let [level, kind] = place.add(words.size()).read::<[i32; 2]>()?;
        let (data, data_len) = (place.add(start), len as u32 - start);
        if level == SOCKET {
            read_from_socket_level(process, socket, kind, data, data_len, &mut about)?;
        } else {
            read_from_ip_level(socket, level, kind, data, data_len, &mut about)?;
        }
        at = (at + words.align(len as u32)).min(header.control_len);
    }
    Ok(about)
}

fn read_from_socket_level(
    process: &Process,
    socket: &Socket,
    kind: i32,
    data: Address,
    len: u32,
    about: &mut About,
) -> Result<()> {
    match kind {
        FILES if socket.family != Family::Unix => Err(Error(EINVAL)),
        FILES => {
            let count = len / 4;
            if about.files.count() + count as usize > MAX_FILES {
                return Err(Error(EINVAL));
            }
            (0..count).try_for_each(|index| {
                let fd = data.add(4 * index).read::<i32>()?;
                about.files.add(process.files.get(fd)?.keep())
            })
        }
        CREDENTIALS => {
            if len as usize != size_of::<Credentials>() {
                return Err(Error(EINVAL));
            }
            let claimed = data.read::<Credentials>()?;
            let own = unix::credentials_of(process);
            let user = process.user.get();
            let is_own =
                [user.uid, user.euid].contains(&claimed.uid) && [user.gid, user.egid].contains(&claimed.gid);
            // Not even root in a container may name another process.
            if claimed.pid != own.pid || !is_own && user.euid != 0 {
                return Err(Error(EPERM));
            }
            about.credentials = Some(claimed);
            Ok(())
        }
        _ if socket.family == Family::Unix => Err(Error(EINVAL)),
        // Such as the time when to send it.
        _ => Ok(()),
    }
}

fn read_from_ip_level(
    socket: &Socket,
    level: i32,
    kind: i32,
    data: Address,
    len: u32,
    about: &mut About,
) -> Result<()> {
    match (level, kind) {
        _ if !matches!(socket.protocol, Protocol::Udp | Protocol::Ping) => Ok(()),
        // Which address the packet comes from.
        (IP, IP_PKTINFO) if len >= 12 => {
            about.from.ip = Ip::v4(data.add(4).read::<[u8; 4]>()?);
            Ok(())
        }
        (IPV6, IPV6_PKTINFO) if len >= 20 => {
            about.from.ip = Ip(data.read::<[u8; 16]>()?);
            Ok(())
        }
        (IP, IP_TOS) if len == 1 => {
            about.class = Some(data.read()?);
            Ok(())
        }
        (IP, IP_TOS | IP_TTL) | (IPV6, IPV6_HOPLIMIT | IPV6_TCLASS) if len == 4 => {
            let number = data.read::<i32>()?;
            let is_usual = number == -1 && level == IPV6;
            let least = if kind == IP_TTL && level == IP { 1 } else { 0 };
            if !is_usual && !(least..256).contains(&number) {
                return Err(Error(EINVAL));
            }
            let field = if matches!((level, kind), (IP, IP_TTL) | (IPV6, IPV6_HOPLIMIT)) {
                &mut about.hops
            } else {
                &mut about.class
            };
            *field = (!is_usual).then_some(number as u8);
            Ok(())
        }
        (IP | IPV6, _) => Err(Error(EINVAL)),
        _ => Ok(()),
    }
}

// --- Receiving --------------------------------------------------------------------

/// Receives data to wherever it goes. Returns the result of the call, the flags for
/// `msghdr`, and what came with the data.
fn receive_to(
    socket: &Used,
    to: &mut dyn Output,
    flags: u32,
    can_wait: bool,
) -> Result<(u32, u32, Received)> {
    if flags & ERROR_QUEUE != 0 {
        let room = to.room();
        let received = socket.receive_lost(to)?;
        let cut = if received.len > room { CUT } else { 0 };
        return Ok((received.len.min(room) as u32, ERROR_QUEUE | cut, received));
    }
    let taking = if flags & PEEK != 0 { Taking::Look } else { Taking::Remove };
    if flags & OUT_OF_BAND != 0 {
        if !socket.is_stream() {
            return Err(Error(if socket.family == Family::Unix { EOPNOTSUPP } else { EINVAL }));
        }
        let len = socket.receive_urgent(to, taking)?;
        return Ok((len as u32, OUT_OF_BAND, Received::new(false)));
    }
    let can_wait = can_wait && socket.can_wait() && flags & DO_NOT_WAIT == 0;
    let wants_all = flags & WAIT_ALL != 0;
    let room = to.room();
    let throws_away = socket.protocol == Protocol::Tcp && flags & CUT != 0;
    let received = if throws_away {
        socket.receive(&mut Nowhere(room), taking, wants_all, can_wait)?
    } else {
        socket.receive(to, taking, wants_all, can_wait)?
    };
    let mut result = received.len;
    let mut reported = 0;
    if !socket.is_stream() && received.len > room {
        reported |= CUT;
        if flags & CUT == 0 {
            result = room;
        }
    }
    if socket.style == Style::Records && received.len > 0 {
        reported |= flags & CLOSE_ON_EXEC & END_OF_RECORD;
    }
    Ok((result as u32, reported, received))
}

/// Who has sent this, as the program gets to know it.
fn sender(socket: &Socket, about: &About) -> Name {
    match socket.protocol {
        // Where a lost packet was going.
        Protocol::Udp | Protocol::Ping if about.error != 0 => Name::Ip(socket.family, about.to),
        Protocol::Udp | Protocol::Ping => Name::Ip(socket.family, about.from),
        Protocol::Netlink => Name::Netlink { number: 0, groups: 0 },
        Protocol::Tcp => Name::Unknown,
        Protocol::Unix => {
            let name = match socket.style {
                Style::Datagram => about.sender.clone(),
                _ => unix::peer_name(socket).ok().flatten(),
            };
            name.map_or(Name::Unknown, |name| Name::Unix(Some(name.address)))
        }
    }
}

/// `recvfrom`, and `recv` without an address.
pub fn receive(
    thread: &'static Thread,
    fd: i32,
    data: Address,
    len: u32,
    flags: u32,
    name: Address,
    name_len: Address,
) -> Result<u32> {
    let socket = Used::get(thread.process(), fd)?;
    let (result, _, received) = receive_to(&socket, &mut Pieces::one(data, len), flags, true)?;
    if name != Address::NULL {
        names::write(&sender(&socket, &received.about), name, name_len)?;
    }
    Ok(result)
}

/// `recvmsg`.
pub fn receive_message(
    thread: &'static Thread,
    fd: i32,
    message: Address,
    flags: u32,
    words: Words,
) -> Result<u32> {
    let socket = Used::get(thread.process(), fd)?;
    receive_one(thread, &socket, message, flags, words, true)
}

fn receive_one(
    thread: &'static Thread,
    socket: &Used,
    message: Address,
    flags: u32,
    words: Words,
    can_wait: bool,
) -> Result<u32> {
    let header = Header::read(message, words)?;
    let (result, mut reported, mut received) = receive_to(socket, &mut header.buffer()?, flags, can_wait)?;
    let name_len = if header.name == Address::NULL {
        0
    } else {
        names::write_at(&sender(socket, &received.about), header.name, header.name_len as usize)?
    };
    let mut control = Control { header: &header, used: 0, is_cut: false };
    write_control(thread.process(), socket, &mut received.about, flags, &mut control)?;
    if control.is_cut {
        reported |= CONTROL_CUT;
    }
    reported |= flags & CLOSE_ON_EXEC;
    header.write_back(name_len, control.used, reported)?;
    Ok(result)
}

/// `recvmmsg`. The timeout only counts between messages, as on Linux, and the program gets
/// to know how much of it is left.
pub fn receive_messages(
    thread: &'static Thread,
    fd: i32,
    list: Address,
    count: u32,
    flags: u32,
    timeout_at: Address,
    words: Words,
) -> Result<u32> {
    let socket = Used::get(thread.process(), fd)?;
    let timeout = timeout_at.read_optional::<Timespec>()?;
    let is_valid = |time: &Timespec| time.sec >= 0 && (0..1_000_000_000).contains(&time.nsec);
    if timeout.is_some_and(|time| !is_valid(&time)) {
        return Err(Error(EINVAL));
    }
    let nanoseconds = |time: Timespec| time.sec.saturating_mul(1_000_000_000).saturating_add(time.nsec);
    let until = timeout.map(|time| host::now(CLOCK_MONOTONIC).saturating_add(nanoseconds(time)));
    // Not at the start, also not when the call is made again.
    let mut is_behind_another = false;
    thread.parking.stays.set(until.is_some());
    let result = each_message(thread, list, count, words, |index, message| {
        let is_over = || until.is_some_and(|until| host::now(CLOCK_MONOTONIC) >= until);
        if replace(&mut is_behind_another, true) && is_over() {
            return Err(Error(EAGAIN));
        }
        let can_wait = index == 0 || flags & WAIT_FOR_ONE == 0;
        receive_one(thread, &socket, message, flags, words, can_wait)
    });
    thread.parking.stays.set(false);
    // After an interruption, the call goes on with the rest.
    if let (Some(until), Ok(_) | Err(Error(EINTR))) = (until, result) {
        let left = (until - host::now(CLOCK_MONOTONIC)).max(0);
        timeout_at.write(&Timespec::from_nanoseconds(left))?;
    }
    result
}

/// Where the program wants what comes along with a message.
struct Control<'a> {
    header: &'a Header,
    used: u32,
    /// Something did not fit.
    is_cut: bool,
}

impl Control<'_> {
    fn room(&self) -> u32 {
        if self.header.control == Address::NULL { 0 } else { self.header.control_len - self.used }
    }

    /// Adds a structure. If it does not fit, the program gets a part of it.
    fn add(&mut self, level: i32, kind: i32, data: &[u8]) -> Result<()> {
        let words = self.header.words;
        let start = words.control_size();
        if self.room() < start {
            self.is_cut = true;
            return Ok(());
        }
        let len = start + data.len() as u32;
        self.is_cut |= self.room() < len;
        let len = len.min(self.room());
        let place = self.header.control.add(self.used);
        words.write(place, len)?;
        place.add(words.size()).write(&[level, kind])?;
        place.add(start).write_bytes(&data[..(len - start) as usize])?;
        self.used += words.align(start + data.len() as u32).min(self.room());
        Ok(())
    }
}

/// The options of SO_TIMESTAMP and its relatives.
const TIMESTAMP: i32 = 29;
const TIMESTAMP_NANOSECONDS: i32 = 35;
const TIMESTAMP_NEW: i32 = 63;
const TIMESTAMP_NANOSECONDS_NEW: i32 = 64;

fn write_control(
    process: &Process,
    socket: &Socket,
    about: &mut About,
    flags: u32,
    control: &mut Control,
) -> Result<()> {
    let kind = socket.options.timestamps.load(SeqCst);
    if kind != 0 && !socket.is_stream() {
        let time = if about.time == 0 { host::now(CLOCK_REALTIME) } else { about.time };
        control.add(SOCKET, kind, &describe_time(kind, time))?;
    }
    match socket.family {
        Family::Unix => {
            if socket.options.has(PASS_CREDENTIALS) {
                let Credentials { pid, uid, gid } = about.credentials.unwrap_or(Credentials::NOBODY);
                control.add(SOCKET, CREDENTIALS, bytes_of(&[pid as u32, uid, gid]))?;
            }
            write_files(process, about, flags, control)
        }
        Family::Ip4 | Family::Ip6 if about.error != 0 => write_error(socket, about, control),
        Family::Ip4 | Family::Ip6 if !socket.is_stream() => write_ip(socket, about, control),
        _ => Ok(()),
    }
}

fn describe_time(kind: i32, time: Time) -> [u8; 16] {
    let (seconds, rest) = (time.div_euclid(1_000_000_000), time.rem_euclid(1_000_000_000));
    let is_exact = matches!(kind, TIMESTAMP_NANOSECONDS | TIMESTAMP_NANOSECONDS_NEW);
    debug_assert!(is_exact || matches!(kind, TIMESTAMP | TIMESTAMP_NEW));
    let mut bytes = [0; 16];
    bytes[..8].copy_from_slice(&seconds.to_ne_bytes());
    bytes[8..].copy_from_slice(&if is_exact { rest } else { rest / 1000 }.to_ne_bytes());
    bytes
}

fn bytes_of(numbers: &[u32]) -> &[u8] {
    unsafe { core::slice::from_raw_parts(numbers.as_ptr().cast(), size_of_val(numbers)) }
}

/// Gives the files that came with a message to the process. Those that do not fit
/// are closed.
fn write_files(process: &Process, about: &mut About, flags: u32, control: &mut Control) -> Result<()> {
    if about.files.count() == 0 {
        return Ok(());
    }
    let start = control.header.words.control_size();
    let room = control.room().saturating_sub(start) as usize / 4;
    let mut numbers = [0; MAX_FILES];
    let mut count = 0;
    while count < room.min(MAX_FILES) {
        let Some(file) = about.files.take_first() else { break };
        match process.files.add(file, flags & CLOSE_ON_EXEC != 0, 0) {
            Ok(fd) => numbers[count] = fd as u32,
            Err(_) => {
                file.release();
                control.is_cut = true;
                break;
            }
        }
        count += 1;
    }
    control.is_cut |= about.files.count() > 0;
    // Close the others now, and not only when the caller is done.
    drop(about.files.take());
    if count > 0 { control.add(SOCKET, FILES, bytes_of(&numbers[..count])) } else { Ok(()) }
}

/// Where a packet came from and went to, for those who asked for that. IPv6 sockets
/// also get packets of IPv4.
fn write_ip(socket: &Socket, about: &About, control: &mut Control) -> Result<()> {
    let options = &socket.options;
    let index = || interfaces::index_of(socket.stack, about.to.ip);
    let hops = about.hops.map_or(DESCRIPTIONS[HOPS].first as u32, u32::from);
    let class = about.class.unwrap_or(0);
    if socket.family == Family::Ip6 && options.has(PACKET_INFO6) {
        let mut info = [0; 20];
        info[..16].copy_from_slice(&about.to.ip.0);
        info[16..].copy_from_slice(&index().to_ne_bytes());
        control.add(IPV6, IPV6_PKTINFO, &info)?;
    }
    if about.to.ip.is_v4() {
        if options.has(PACKET_INFO) {
            let address = u32::from_ne_bytes(about.to.ip.v4_bytes());
            control.add(IP, IP_PKTINFO, bytes_of(&[index(), address, address]))?;
        }
        if options.has(RECEIVE_TTL) {
            control.add(IP, IP_TTL, bytes_of(&[hops]))?;
        }
        if options.has(RECEIVE_TOS) {
            control.add(IP, IP_TOS, &[class])?;
        }
        return Ok(());
    }
    if options.has(RECEIVE_HOPS) {
        control.add(IPV6, IPV6_HOPLIMIT, bytes_of(&[hops]))?;
    }
    if options.has(RECEIVE_CLASS) {
        control.add(IPV6, IPV6_TCLASS, bytes_of(&[class as u32]))?;
    }
    if options.has(RECEIVE_HOPS_2292) {
        control.add(IPV6, IPV6_2292HOPLIMIT, bytes_of(&[hops]))?;
    }
    Ok(())
}

/// Why a packet did not arrive: Linux's `struct sock_extended_err`, and then the address
/// of whoever reported it. That looks as if an ICMP message had come.
fn write_error(socket: &Socket, about: &About, control: &mut Control) -> Result<()> {
    const FROM_ICMP: u8 = 2;
    const FROM_ICMP6: u8 = 3;
    /// The type of the message says that something cannot be reached, and the code what.
    const UNREACHABLE: u8 = 3;
    const UNREACHABLE6: u8 = 1;
    let is_v4 = about.to.ip.is_v4();
    let code = match about.error {
        ENETUNREACH => 0,
        ECONNREFUSED if is_v4 => 3,
        ECONNREFUSED => 4,
        EACCES | EPERM if is_v4 => 13,
        EACCES | EPERM => 1,
        _ if is_v4 => 1,
        _ => 3,
    };
    let mut data = [0; 16 + names::MAX_LEN];
    data[..4].copy_from_slice(&about.error.to_ne_bytes());
    let [origin, kind] = if is_v4 { [FROM_ICMP, UNREACHABLE] } else { [FROM_ICMP6, UNREACHABLE6] };
    data[4..7].copy_from_slice(&[origin, kind, code]);
    // The other container itself says that a port is closed. Everything else comes from
    // this one.
    let reporter = if about.error == ECONNREFUSED { about.to.ip } else { about.from.ip };
    let name = Name::Ip(socket.family, Endpoint::new(reporter, 0));
    let len = 16 + name.encode(&mut data[16..]);
    let (level, kind) = if socket.family == Family::Ip4 { (IP, IP_RECVERR) } else { (IPV6, IPV6_RECVERR) };
    control.add(level, kind, &data[..len])
}
