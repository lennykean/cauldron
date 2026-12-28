//! The calls for sockets. What is behind them is in gossamer/.
//!
//! Emulated programs and wosix programs share these functions. linux/sockets.rs and
//! calls.rs only pass the arguments on. The structures of both are the same, except
//! that a pointer has another size: see `Words`.

mod interfaces;
mod messages;
mod names;
mod options;
mod pieces;

pub use interfaces::control as control_interface;
pub use messages::{Words, receive, receive_message, receive_messages, send, send_message, send_messages};
pub use options::{get as get_option, set as set_option};

use crate::abi::*;
use crate::container::Container;
use crate::files::{InUse, OpenFile, SpecialKind};
use crate::gossamer::address::Endpoint;
use crate::gossamer::options::ONLY_IPV6;
use crate::gossamer::shared::Shared;
use crate::gossamer::socket::{Family, Protocol, Socket, Style};
use crate::gossamer::{netlink, ping, tcp, udp, unix};
use crate::process::{self, Look, Process};
use crate::program::Address;
use crate::thread::Thread;
use crate::{Error, Result};
use alloc::vec;
use alloc::vec::Vec;
use names::Name;

/// Errors that only sockets have.
const ESOCKTNOSUPPORT: i32 = 94;
/// There is no protocol with this number, or a higher one.
const IPPROTO_MAX: i32 = 263;

// The type of a new socket can have these on top.
const NONBLOCK: u32 = O_NONBLOCK;
const CLOEXEC: u32 = O_CLOEXEC;
const STYLE: u32 = 0xf;

/// A socket that a program uses in a call, by its file number.
struct Used {
    file: InUse,
    socket: *const Socket,
}

impl Used {
    fn get(process: &Process, fd: i32) -> Result<Self> {
        Self::of(process.files.get(fd)?).ok_or(Error(ENOTSOCK))
    }

    /// `None` if the file is not a socket.
    fn of(file: InUse) -> Option<Self> {
        let special = file.special().filter(|special| special.kind() == SpecialKind::Socket)?;
        let socket = core::ptr::from_ref(special).cast();
        Some(Self { file, socket })
    }

    /// May a call on it wait?
    fn can_wait(&self) -> bool {
        self.file.flags() & O_NONBLOCK == 0
    }

    fn shared(&self) -> Shared<Socket> {
        unsafe { Shared::again(self) }
    }
}

impl core::ops::Deref for Used {
    type Target = Socket;

    fn deref(&self) -> &Socket {
        // It exists for as long as the file does.
        unsafe { &*self.socket }
    }
}

/// The process with the lowest number that has a socket open, for each of these. 0 if there
/// is none.
pub fn owners(container: &Container, sockets: &[Shared<Socket>]) -> Vec<i32> {
    let mut owners = vec![0; sockets.len()];
    let mut pid = 0;
    while let Some(next) = process::next_process(container, pid) {
        pid = next + 1;
        let Some(look) = Look::at(container, next) else { continue };
        let mut fd = 0;
        while let Some(next) = look.next_file(fd) {
            fd = next + 1;
            let Ok(file) = look.file(next as i32) else { continue };
            let Some(socket) = Used::of(file) else { continue };
            let found = sockets.iter().position(|other| other.is(&socket));
            if let Some(owner) = found.map(|index| &mut owners[index]).filter(|owner| **owner == 0) {
                *owner = look.pid;
            }
        }
    }
    owners
}

/// A netlink socket of a process, where `mq_notify` sends something.
pub fn netlink(process: &Process, fd: i32) -> Result<Shared<Socket>> {
    let used = Used::get(process, fd)?;
    if used.protocol == Protocol::Netlink { Ok(used.shared()) } else { Err(Error(EINVAL)) }
}

/// Gives a socket to a program. `flags` are those of the type.
fn open(process: &Process, socket: Shared<Socket>, flags: u32) -> Result<i32> {
    let socket = socket.keep();
    let file = OpenFile::for_special(socket, O_RDWR | flags & NONBLOCK)
        .inspect_err(|_| drop(unsafe { Shared::take_back(socket) }))?;
    process.files.add(file, flags & CLOEXEC != 0, 0).inspect_err(|_| file.release())
}

/// Which kind of socket the three arguments of `socket` mean.
fn choose(process: &Process, family: i32, style: u32, protocol: i32) -> Result<(Family, Style, Protocol)> {
    let style = match style {
        1 => Style::Stream,
        2 => Style::Datagram,
        3 => Style::Raw,
        5 => Style::Records,
        0..=10 => return Err(Error(ESOCKTNOSUPPORT)),
        _ => return Err(Error(EINVAL)),
    };
    let family = match family {
        1 => Family::Unix,
        2 => Family::Ip4,
        10 => Family::Ip6,
        16 => Family::Netlink,
        _ => return Err(Error(EAFNOSUPPORT)),
    };
    let echo = if family == Family::Ip6 { 58 } else { 1 };
    Ok(match (family, style, protocol) {
        (Family::Unix, _, 2..) => return Err(Error(EPROTONOSUPPORT)),
        (Family::Unix, Style::Raw, _) => (family, Style::Datagram, Protocol::Unix),
        (Family::Unix, ..) => (family, style, Protocol::Unix),
        (Family::Netlink, Style::Raw | Style::Datagram, 0) => (family, style, Protocol::Netlink),
        (Family::Netlink, Style::Raw | Style::Datagram, _) => return Err(Error(EPROTONOSUPPORT)),
        (Family::Ip4 | Family::Ip6, _, ..0 | IPPROTO_MAX..) => return Err(Error(EINVAL)),
        (Family::Ip4 | Family::Ip6, Style::Stream, 0 | 6) => (family, style, Protocol::Tcp),
        (Family::Ip4 | Family::Ip6, Style::Datagram, 0 | 17) => (family, style, Protocol::Udp),
        (Family::Ip4 | Family::Ip6, Style::Datagram, _) if protocol == echo => {
            (family, style, Protocol::Ping)
        }
        (Family::Ip4 | Family::Ip6, Style::Raw, _) if protocol == echo => {
            if process.user.get().euid != 0 {
                return Err(Error(EPERM));
            }
            (family, style, Protocol::Ping)
        }
        (Family::Ip4 | Family::Ip6, Style::Stream | Style::Datagram | Style::Raw, _) => {
            return Err(Error(EPROTONOSUPPORT));
        }
        _ => return Err(Error(ESOCKTNOSUPPORT)),
    })
}

fn new(process: &'static Process, family: i32, kind: u32, protocol: i32) -> Result<Shared<Socket>> {
    if kind & !(STYLE | NONBLOCK | CLOEXEC) != 0 {
        return Err(Error(EINVAL));
    }
    let (family, style, protocol) = choose(process, family, kind & STYLE, protocol)?;
    let (container, creator) = (process.container(), unix::credentials_of(process));
    Socket::create(container, container.stack(), family, style, protocol, creator, 0)
}

pub fn create(thread: &'static Thread, family: i32, kind: u32, protocol: i32) -> Result<i32> {
    let process = thread.process();
    open(process, new(process, family, kind, protocol)?, kind)
}

pub fn create_pair(
    thread: &'static Thread,
    family: i32,
    kind: u32,
    protocol: i32,
    to: Address,
) -> Result<()> {
    let process = thread.process();
    let (first, second) = (new(process, family, kind, protocol)?, new(process, family, kind, protocol)?);
    if first.family != Family::Unix {
        return Err(Error(EOPNOTSUPP));
    }
    unix::pair(&first, &second, unix::credentials_of(process))?;
    let first = open(process, first, kind)?;
    let close = |fd: i32| {
        let _ = process.files.close(fd);
    };
    let second = open(process, second, kind).inspect_err(|_| close(first))?;
    to.write(&[first, second]).inspect_err(|_| {
        close(first);
        close(second);
    })
}

pub fn bind(thread: &'static Thread, fd: i32, name: Address, len: u32) -> Result<()> {
    let process = thread.process();
    let socket = Used::get(process, fd)?;
    let raw = names::Raw::read(name, len)?;
    match socket.protocol {
        Protocol::Unix => match raw.unix()? {
            Some(address) => unix::bind(&socket, process, &address),
            None => unix::bind_to_any(&socket),
        },
        Protocol::Netlink => {
            let (number, groups) = raw.netlink()?;
            let own = socket.state.lock().netlink[0];
            if own != 0 && number != own && number != 0 {
                return Err(Error(EINVAL));
            }
            if number != 0 {
                socket.state.lock().netlink[0] = number;
            } else if own == 0 {
                netlink::choose_number(&socket);
            }
            socket.state.lock().netlink[1] = groups;
            Ok(())
        }
        Protocol::Ping => {
            let name = raw.ip_to_bind(&socket)?;
            socket.seat.ip.set(name.ip);
            socket.state.lock().local = Endpoint::new(name.ip, ping::identity(&socket));
            Ok(())
        }
        Protocol::Tcp | Protocol::Udp => tcp::bind(&socket, raw.ip_to_bind(&socket)?),
    }
}

pub fn listen(thread: &'static Thread, fd: i32, backlog: i32) -> Result<()> {
    let process = thread.process();
    let socket = Used::get(process, fd)?;
    match socket.protocol {
        Protocol::Unix => unix::listen(&socket, backlog, unix::credentials_of(process)),
        Protocol::Tcp => tcp::listen(&socket, backlog),
        _ => Err(Error(EOPNOTSUPP)),
    }
}

/// Returns the first connection that has come in. `name` and `len` may be null.
pub fn accept(thread: &'static Thread, fd: i32, name: Address, len: Address, flags: u32) -> Result<i32> {
    if flags & !(NONBLOCK | CLOEXEC) != 0 {
        return Err(Error(EINVAL));
    }
    let process = thread.process();
    let socket = Used::get(process, fd)?;
    let connection = socket.accept(socket.can_wait())?;
    connection.set_user(process.pid.get());
    let result = || {
        if name != Address::NULL {
            // Also if the other side has ended the connection already.
            let peer = match connection.side() {
                Some(side) if connection.protocol == Protocol::Tcp => {
                    Name::Ip(connection.family, side.peer_name())
                }
                _ => peer_name(&connection)?,
            };
            names::write(&peer, name, len)?;
        }
        open(process, connection.clone(), flags)
    };
    result().inspect_err(|_| connection.finish(true))
}

pub fn connect(thread: &'static Thread, fd: i32, name: Address, len: u32) -> Result<()> {
    let process = thread.process();
    let socket = Used::get(process, fd)?;
    let raw = names::Raw::read(name, len)?;
    let can_wait = socket.can_wait();
    if raw.family()? == names::NONE {
        return disconnect(&socket);
    }
    socket.set_user(process.pid.get());
    match socket.protocol {
        Protocol::Unix => {
            let address = raw.unix()?.ok_or(Error(EINVAL))?;
            unix::connect(&socket.shared(), process, &address, unix::credentials_of(process), can_wait)
        }
        Protocol::Tcp => {
            // While there is a connection, Linux does not look at the address.
            let to = if socket.side().is_some() { Endpoint::NONE4 } else { raw.ip(&socket)? };
            tcp::connect(&socket.shared(), to, can_wait)
        }
        Protocol::Udp => {
            if raw.family()? == names::IP4 && names::is_only_ipv6(&socket) {
                return Err(Error(EAFNOSUPPORT));
            }
            udp::connect(&socket, raw.ip(&socket)?)
        }
        Protocol::Ping => {
            let to = raw.ip(&socket)?;
            socket.state.lock().remote = Some(to);
            Ok(())
        }
        Protocol::Netlink => raw.netlink().map(|_| ()),
    }
}

/// `connect` with an address of the family AF_UNSPEC.
fn disconnect(socket: &Socket) -> Result<()> {
    match socket.protocol {
        Protocol::Unix if socket.style == Style::Datagram => unix::set_peer(socket, None),
        Protocol::Unix => return Err(Error(EINVAL)),
        Protocol::Tcp => socket.disconnect(),
        Protocol::Udp => udp::disconnect(socket),
        Protocol::Ping | Protocol::Netlink => socket.state.lock().remote = None,
    }
    Ok(())
}

pub fn shut_down(thread: &'static Thread, fd: i32, how: u32) -> Result<()> {
    let socket = Used::get(thread.process(), fd)?;
    if how > 2 {
        return Err(Error(EINVAL));
    }
    // The three values become bits for reading and writing.
    socket.shut_down(how + 1)
}

fn own_name(socket: &Socket) -> Name {
    match socket.protocol {
        Protocol::Unix => Name::Unix(socket.state.lock().name.as_ref().map(|name| name.address)),
        Protocol::Netlink => {
            let [number, groups] = socket.state.lock().netlink;
            Name::Netlink { number, groups }
        }
        _ => Name::Ip(socket.family, socket.state.lock().local),
    }
}

fn peer_name(socket: &Socket) -> Result<Name> {
    match socket.protocol {
        Protocol::Unix => Ok(Name::Unix(unix::peer_name(socket)?.map(|name| name.address))),
        Protocol::Netlink => Ok(Name::Netlink { number: 0, groups: 0 }),
        Protocol::Tcp => {
            let side = socket.side().filter(|side| side.is_connected()).ok_or(Error(ENOTCONN))?;
            Ok(Name::Ip(socket.family, side.peer_name()))
        }
        Protocol::Udp | Protocol::Ping => {
            Ok(Name::Ip(socket.family, socket.state.lock().remote.ok_or(Error(ENOTCONN))?))
        }
    }
}

pub fn get_own_name(thread: &'static Thread, fd: i32, to: Address, len: Address) -> Result<()> {
    let socket = Used::get(thread.process(), fd)?;
    names::write(&own_name(&socket), to, len)
}

pub fn get_peer_name(thread: &'static Thread, fd: i32, to: Address, len: Address) -> Result<()> {
    let socket = Used::get(thread.process(), fd)?;
    names::write(&peer_name(&socket)?, to, len)
}

/// Can an IPv6 socket also be used for IPv4?
fn has_both(socket: &Socket) -> bool {
    socket.family == Family::Ip6 && !socket.options.has(ONLY_IPV6)
}
