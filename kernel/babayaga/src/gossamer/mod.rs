//! Gossamer, the virtual network: sockets, and what connects them.
//!
//! There are no packets on a wire here, and no protocols. All containers share this
//! kernel, so a connection is an object with two queues, whether it is a Unix socket
//! or TCP between two containers. What a program sends is copied once into the
//! kernel, and once out of it.
//!
//! - `socket.rs`: what all sockets have in common, and waiting for them
//! - `link.rs`: connections. `packet.rs`: what is in their queues
//! - `tcp.rs`, `udp.rs`, `unix.rs`, `ping.rs`, `netlink.rs`: one kind of socket each
//! - `stack.rs`: what a container has of all this, or several together
//! - `interfaces.rs`: networks, and where an address leads
//! - `ports.rs`: which socket has which port. `groups.rs`: multicast
//! - `garbage.rs`: Unix sockets that nobody can receive any more
//! - `outside.rs`: everything that JavaScript is the other end of
//! - `traffic.rs`: how much goes through, and who is connected to whom
//!
//! linux/sockets has the system calls. They turn what programs pass into the types
//! of this module.

pub mod address;
mod chain;
mod garbage;
mod groups;
pub mod interfaces;
pub mod link;
pub mod netlink;
pub mod options;
mod outside;
pub mod packet;
pub mod ping;
mod ports;
pub mod shared;
pub mod socket;
pub mod stack;
pub mod tcp;
pub mod traffic;
pub mod udp;
pub mod unix;

use crate::abi::*;
use crate::program::Address;
use crate::{Error, Result};
use address::Endpoint;
use socket::Socket;

/// The most connections that can wait for `accept`: `net.core.somaxconn`.
pub const MAX_BACKLOG: u32 = 4096;

/// `ioctl`, for all kinds of sockets.
pub fn control(socket: &Socket, request: u32, argument: i64) -> Result<i64> {
    // The rest is about interfaces, and has little to do with this socket.
    let to = Address::of(argument as u64)?;
    let number = match request {
        FIONREAD | SIOCOUTQ if socket.is_listening() => return Err(Error(EINVAL)),
        FIONREAD => socket.available(),
        SIOCOUTQ => socket.unsent(),
        SIOCATMARK if socket.is_stream() => socket.side().is_some_and(|side| side.is_at_urgent()).into(),
        _ => return crate::sockets::control_interface(socket, request, to),
    };
    to.write(&(number as i32)).map(|()| 0)
}

// Linux's numbers for ioctl.
/// How many bytes can be read, and how many are still on their way.
const FIONREAD: u32 = 0x541b;
const SIOCOUTQ: u32 = 0x5411;
/// Is this where the urgent byte was, or is?
const SIOCATMARK: u32 = 0x8905;

/// Where a program wants to send something.
pub enum Destination<'a> {
    /// Where the socket is connected to.
    Usual,
    Ip(Endpoint),
    Unix(&'a unix::Address),
}
