//! Which socket has which port. TCP and UDP each have one of these for every
//! `Stack`.
//!
//! Several sockets can have the same port: with different addresses, with the
//! options for that, or because they are connections of the same server. All of
//! them are in `owners`. Those that new connections or packets can go to are also
//! in `receivers`.

use super::address::{Endpoint, Ip};
use super::chain::{Chain, OWNERS, RECEIVERS};
use super::options::{ONLY_IPV6, REUSE_ADDRESS, REUSE_PORT};
use super::shared::Shared;
use super::socket::Socket;
use crate::abi::EADDRINUSE;
use crate::sync::Field;
use crate::{Error, Result, heap};
use core::ptr;

/// Where the kernel looks for a free port. The same range as Linux's.
const FIRST_FREE: u16 = 32768;
const LAST_FREE: u16 = 60999;

/// How many lists a table has. A port is in the list for its lowest bits.
const LISTS: usize = 1024;

/// What a socket keeps about its port. Only used with the ports locked, besides
/// `port`, which its own calls may read once it is set.
#[repr(C)]
pub struct Seat {
    pub port: Field<u16>,
    /// The address that it was bound to. `0.0.0.0` and `::` mean all of them.
    pub ip: Field<Ip>,
    /// Whether the program asked for this port, and did not just get any.
    pub is_chosen: Field<bool>,
    /// For a connected UDP socket: its own address, and the only one that it gets
    /// packets from.
    connection: Field<Option<(Ip, Endpoint)>>,
    is_receiver: Field<bool>,
}

impl Seat {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NONE: Self = Self {
        port: Field::new(0),
        ip: Field::new(Ip::ANY4),
        is_chosen: Field::new(false),
        connection: Field::new(None),
        is_receiver: Field::new(false),
    };

    /// Can connections or packets go to this socket from anywhere?
    pub fn is_open(&self) -> bool {
        self.is_receiver.get() && self.connection.get().is_none()
    }
}

/// Lists of sockets by port. The memory comes when somebody needs it.
#[repr(C)]
struct Table<const WHICH: usize>(*mut [Chain<WHICH>; LISTS]);

impl<const WHICH: usize> Table<WHICH> {
    const EMPTY: Self = Self(ptr::null_mut());

    /// The sockets with this port, for as long as the table is locked.
    fn at(&self, port: u16) -> impl Iterator<Item = &'static Socket> {
        let chain = unsafe { self.0.as_ref() }.map_or(Chain::EMPTY, |lists| lists[port as usize % LISTS]);
        chain.iter().filter(move |socket| socket.seat.port.get() == port)
    }

    fn list_of(&mut self, socket: &Socket) -> Result<&mut Chain<WHICH>> {
        if self.0.is_null() {
            self.0 = heap::allocate_zeroed(size_of::<[Chain<WHICH>; LISTS]>())?.cast();
        }
        Ok(unsafe { &mut (*self.0)[socket.seat.port.get() as usize % LISTS] })
    }

    fn insert(&mut self, socket: &Socket) -> Result<()> {
        self.list_of(socket).map(|list| list.insert(socket))
    }

    fn remove(&mut self, socket: &Socket) {
        // This cannot fail, because the table exists.
        let _ = self.list_of(socket).map(|list| list.remove(socket));
    }

    fn clear(&mut self) {
        if !self.0.is_null() {
            heap::release(self.0.cast(), size_of::<[Chain<WHICH>; LISTS]>());
            self.0 = ptr::null_mut();
        }
    }
}

#[repr(C)]
pub struct Ports {
    owners: Table<OWNERS>,
    receivers: Table<RECEIVERS>,
    /// Where the search for a free port begins.
    next_free: u16,
}

/// Can a packet for one of these addresses also be for the other one?
fn overlap(ip: Ip, only_ipv6: bool, other: Ip, other_only_ipv6: bool) -> bool {
    let covers = |all: Ip, only_ipv6: bool, one: Ip| {
        all == Ip::ANY4 && one.is_v4() || all == Ip::ANY6 && !(only_ipv6 && one.is_v4())
    };
    ip == other || covers(ip, only_ipv6, other) || covers(other, other_only_ipv6, ip)
}

impl Ports {
    pub const NEW: Self = Self { owners: Table::EMPTY, receivers: Table::EMPTY, next_free: FIRST_FREE };

    /// Is this port taken, as far as this socket is concerned?
    fn is_taken(&self, socket: &Socket, ip: Ip, port: u16) -> bool {
        self.owners.at(port).any(|other| {
            if ptr::eq(other, socket)
                || !overlap(
                    ip,
                    socket.options.has(ONLY_IPV6),
                    other.seat.ip.get(),
                    other.options.has(ONLY_IPV6),
                )
            {
                return false;
            }
            let both = |option| socket.options.has(option) && other.options.has(option);
            let shares_address = both(REUSE_ADDRESS) && !(socket.is_stream() && other.seat.is_receiver.get());
            let shares_port = both(REUSE_PORT) && socket.creator.uid == other.creator.uid;
            !shares_address && !shares_port
        })
    }

    /// Gives a socket an address and a port. Port 0 means any that is free.
    pub fn bind(&mut self, socket: &Socket, name: Endpoint) -> Result<u16> {
        let port = match name.port {
            0 => self.find_free(socket, name.ip)?,
            port if self.is_taken(socket, name.ip, port) => return Err(Error(EADDRINUSE)),
            port => port,
        };
        self.add(socket, Endpoint { port, ..name })?;
        socket.seat.is_chosen.set(name.port != 0);
        Ok(port)
    }

    fn find_free(&mut self, socket: &Socket, ip: Ip) -> Result<u16> {
        let first = self.next_free;
        loop {
            let port = self.next_free;
            self.next_free = if port == LAST_FREE { FIRST_FREE } else { port + 1 };
            // Nobody else may have it at all, or the connections of both sockets
            // could not be told apart.
            if self.owners.at(port).next().is_none() && !self.is_taken(socket, ip, port) {
                return Ok(port);
            }
            if self.next_free == first {
                return Err(Error(EADDRINUSE));
            }
        }
    }

    /// Adds a socket whose port was already checked, or comes from a server.
    pub fn add(&mut self, socket: &Socket, name: Endpoint) -> Result<()> {
        socket.seat.port.set(name.port);
        socket.seat.ip.set(name.ip);
        self.owners.insert(socket).inspect_err(|_| socket.seat.port.set(0))
    }

    /// From now on, connections or packets can go to this socket.
    pub fn start_receiving(&mut self, socket: &Socket) -> Result<()> {
        if socket.seat.is_receiver.get() {
            return Ok(());
        }
        // It can share its port with sockets that do not receive, but maybe one of
        // them does by now.
        if socket.is_stream() && self.is_taken(socket, socket.seat.ip.get(), socket.seat.port.get()) {
            return Err(Error(EADDRINUSE));
        }
        self.receivers.insert(socket)?;
        socket.seat.is_receiver.set(true);
        Ok(())
    }

    pub fn stop_receiving(&mut self, socket: &Socket) {
        if socket.seat.is_receiver.replace(false) {
            self.receivers.remove(socket);
        }
    }

    /// Only takes packets from this address from now on, if they are for `own`.
    pub fn set_connection(&mut self, socket: &Socket, connection: Option<(Ip, Endpoint)>) {
        socket.seat.connection.set(connection);
    }

    pub fn release(&mut self, socket: &Socket) {
        self.stop_receiving(socket);
        if socket.seat.port.get() != 0 {
            self.owners.remove(socket);
            socket.seat.port.set(0);
        }
    }

    /// How well a socket fits a packet, or `None` if it does not. As on Linux, a
    /// connected socket comes before others, and one for this address before one
    /// for all of them.
    fn score(socket: &Socket, from: Endpoint, to: Endpoint) -> Option<u32> {
        let connection = socket.seat.connection.get();
        let own = connection.map_or(socket.seat.ip.get(), |(own, _)| own);
        let address = match own {
            _ if own == to.ip => 4,
            Ip::ANY4 if to.ip.is_v4() => 1,
            Ip::ANY6 if !(to.ip.is_v4() && socket.options.has(ONLY_IPV6)) => 0,
            _ => return None,
        };
        match connection {
            None => Some(address),
            Some((_, remote)) if remote == from => Some(address + 8),
            Some(_) => None,
        }
    }

    /// The socket that gets a connection or a packet. If several share the port,
    /// each sender has one that it stays with.
    pub fn find(&self, from: Endpoint, to: Endpoint) -> Option<Shared<Socket>> {
        let mut best: Option<(&Socket, u32)> = None;
        let mut sharing = 0;
        for socket in self.receivers.at(to.port) {
            let Some(score) = Self::score(socket, from, to) else { continue };
            match best {
                Some((_, known)) if score < known => {}
                Some((known, same)) if score == same => {
                    let is_group = known.options.has(REUSE_PORT) && socket.options.has(REUSE_PORT);
                    sharing += is_group as u32;
                }
                _ => {
                    best = Some((socket, score));
                    sharing = 1;
                }
            }
        }
        let (first, score) = best?;
        let mut chosen = first;
        if sharing > 1 {
            let is_same = |socket: &&Socket| {
                Self::score(socket, from, to) == Some(score) && socket.options.has(REUSE_PORT)
            };
            let turn = spread(from) % sharing;
            chosen = self.receivers.at(to.port).filter(is_same).nth(turn as usize).unwrap_or(first);
        }
        Some(unsafe { Shared::again(chosen) })
    }

    /// The sockets that get a packet for everybody, one after the other.
    pub fn find_nth(&self, from: Endpoint, to: Endpoint, nth: usize) -> Option<Shared<Socket>> {
        let is_for = |socket: &&Socket| Self::score(socket, from, to).is_some();
        self.receivers.at(to.port).filter(is_for).nth(nth).map(|socket| unsafe { Shared::again(socket) })
    }

    /// Nobody has a port any more.
    pub fn clear(&mut self) {
        self.owners.clear();
        self.receivers.clear();
        self.next_free = FIRST_FREE;
    }
}

/// Turns the sender's address into a number that is different for each port.
fn spread(from: Endpoint) -> u32 {
    let mixed = (from.ip.v4_number() ^ (from.port as u32) << 16 | from.port as u32).wrapping_mul(0x9E37_79B1);
    mixed ^ mixed >> 15
}
