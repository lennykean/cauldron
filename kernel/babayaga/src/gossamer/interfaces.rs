//! Which networks a container is in, and where an address leads.
//!
//! A network is only a number that the host has chosen. A container has one address
//! in each network that it joined, and an interface for it: eth0, eth1 and so on.
//! Containers with the same number reach each other. There is no routing between
//! networks, and everything else goes through a gateway, which is the host.
//!
//! Containers can share all that, so it belongs to their `Stack`.

use super::address::{Endpoint, Ip};
use super::stack::{self, Stack};
use super::traffic::Traffic;
use crate::abi::*;
use crate::sync::Lock;
use crate::{Error, Result};

/// For all containers together.
const MAX_CONNECTIONS: usize = 512;

/// The number of the loopback interface. The others follow.
pub const LOOPBACK: u32 = 1;

/// The connection of a container to a network.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Interface {
    /// The number of the stack, or 0 if this place in the table is free.
    stack: u32,
    pub network: u32,
    /// The digit in `eth0`.
    pub number: u32,
    /// Addresses are numbers here, with the first byte on top.
    pub address: u32,
    pub prefix_length: u32,
    /// 0 if there is none.
    pub gateway: u32,
    pub mac: [u8; 6],
    /// Without the connections that are open. See traffic.rs.
    traffic: Traffic,
}

impl Interface {
    const NONE: Self = Self {
        stack: 0,
        network: 0,
        number: 0,
        address: 0,
        prefix_length: 0,
        gateway: 0,
        mac: [0; 6],
        traffic: Traffic::NONE,
    };

    /// As `if_nametoindex` returns it.
    pub fn index(&self) -> u32 {
        LOOPBACK + 1 + self.number
    }

    pub fn mask(&self) -> u32 {
        u32::MAX.checked_shl(32 - self.prefix_length).unwrap_or(0)
    }

    pub fn broadcast(&self) -> u32 {
        self.address | !self.mask()
    }

    fn contains(&self, address: u32) -> bool {
        (self.address ^ address) & self.mask() == 0
    }
}

#[repr(C)]
struct Table {
    interfaces: [Interface; MAX_CONNECTIONS],
    /// Nothing behind this is in use.
    end: usize,
}

static TABLE: Lock<Table> = Lock::new(Table { interfaces: [Interface::NONE; MAX_CONNECTIONS], end: 0 });

impl Table {
    fn all(&self) -> impl Iterator<Item = &Interface> {
        self.interfaces[..self.end].iter().filter(|interface| interface.stack != 0)
    }

    fn of(&self, stack: &Stack) -> impl Iterator<Item = &Interface> {
        let number = stack.number();
        self.all().filter(move |interface| interface.stack == number)
    }

    /// The interface for addresses that are in none of its networks.
    fn default_of(&self, stack: &Stack) -> Option<&Interface> {
        self.of(stack).filter(|own| own.gateway != 0).min_by_key(|own| own.number)
    }
}

/// The container joins a network, and gets the lowest free `eth`.
pub fn join(stack: &Stack, mut interface: Interface) -> Result<()> {
    if interface.prefix_length > 32 || interface.address == 0 {
        return Err(Error(EINVAL));
    }
    let mut table = TABLE.lock();
    let is_taken =
        |other: &Interface| other.network == interface.network && other.address == interface.address;
    if table.all().any(is_taken) || table.of(stack).any(|other| other.network == interface.network) {
        return Err(Error(EEXIST));
    }
    let is_used = |number: &u32| table.of(stack).any(|other| other.number == *number);
    interface.number = (0..).find(|number| !is_used(number)).unwrap_or(0);
    interface.stack = stack.number();
    let place = table.interfaces.iter().position(|other| other.stack == 0).ok_or(Error(ENOMEM))?;
    table.interfaces[place] = interface;
    table.end = table.end.max(place + 1);
    Ok(())
}

/// Returns the address that the container had there, and the number of the interface.
pub fn leave(stack: &Stack, network: u32) -> Option<(Ip, u32)> {
    let mut table = TABLE.lock();
    let end = table.end;
    let is_wanted = |other: &&mut Interface| other.stack == stack.number() && other.network == network;
    let interface = table.interfaces[..end].iter_mut().find(is_wanted)?;
    let old = core::mem::replace(interface, Interface::NONE);
    Some((ip(old.address), old.index()))
}

pub fn leave_all(stack: &Stack) {
    let mut table = TABLE.lock();
    let end = table.end;
    for interface in &mut table.interfaces[..end] {
        if interface.stack == stack.number() {
            *interface = Interface::NONE;
        }
    }
}

/// The interfaces of a container besides loopback, in order. Calls `each` with a
/// copy, and without the lock.
pub fn each(stack: &Stack, mut each: impl FnMut(&Interface) -> Result<()>) -> Result<()> {
    let mut number = 0;
    loop {
        let next =
            TABLE.lock().of(stack).filter(|other| other.number >= number).min_by_key(|i| i.number).copied();
        let Some(interface) = next else { return Ok(()) };
        each(&interface)?;
        number = interface.number + 1;
    }
}

pub fn ip(address: u32) -> Ip {
    Ip::v4(address.to_be_bytes())
}

/// Where a packet goes.
#[derive(Clone, Copy)]
pub enum Way {
    /// To a container, maybe the same one. `source` is where the packet comes from,
    /// unless the program says something else.
    Inside { stack: &'static Stack, source: Ip },
    /// To the host.
    Outside { source: Ip },
    /// To everybody in this network. Without a network, only to the container itself,
    /// through its loopback interface.
    Everybody { network: Option<u32>, source: Ip },
    /// One of the container's networks should have the address, but nobody there does.
    Nobody { source: Ip },
}

impl Way {
    pub fn source(&self) -> Ip {
        match *self {
            Way::Inside { source, .. }
            | Way::Outside { source }
            | Way::Everybody { source, .. }
            | Way::Nobody { source } => source,
        }
    }

    /// Where the packet goes, if a program has sent it to this address. `0.0.0.0` stands
    /// for the container itself.
    pub fn target(&self, to: Endpoint) -> Endpoint {
        if to.ip.is_any() { Endpoint { ip: self.source(), ..to } } else { to }
    }
}

/// Is this one of the container's own addresses?
pub fn is_own(stack: &Stack, address: Ip) -> bool {
    address.is_loopback()
        || address.is_v4() && TABLE.lock().of(stack).any(|other| other.address == address.v4_number())
}

/// Finds out where an address leads. `0.0.0.0` and `::` mean the container itself.
pub fn find_way(from: &'static Stack, to: Ip) -> Result<Way> {
    if to == Ip::LOOPBACK_ALL {
        return find_way_to_all(from, LOOPBACK);
    }
    if to.is_loopback() || to.is_any() {
        let source = if to.is_v4() { Ip::LOOPBACK4 } else { Ip::LOOPBACK6 };
        return Ok(Way::Inside { stack: from, source });
    }
    if !to.is_v4() {
        return Err(Error(ENETUNREACH)); // As in Docker, where only loopback has IPv6.
    }
    if to.is_broadcast() || to.is_multicast() {
        return find_way_to_all(from, 0);
    }
    let table = TABLE.lock();
    let address = to.v4_number();
    let default = table.default_of(from);
    if table.of(from).any(|own| own.address == address) {
        return Ok(Way::Inside { stack: from, source: to });
    }
    let Some(own) = table.of(from).find(|own| own.contains(address)) else {
        let default = default.ok_or(Error(ENETUNREACH))?;
        return Ok(Way::Outside { source: ip(default.address) });
    };
    let source = ip(own.address);
    if own.gateway == address {
        return Ok(Way::Outside { source });
    }
    if own.broadcast() == address && own.prefix_length < 31 {
        return Ok(Way::Everybody { network: Some(own.network), source });
    }
    let other = table.all().find(|other| other.network == own.network && other.address == address);
    Ok(match other {
        Some(other) => Way::Inside { stack: stack::at(other.stack), source },
        None => Way::Nobody { source },
    })
}

/// The way of a packet to 255.255.255.255 or to a multicast group, through the interface
/// with this number. 0 means the usual one.
pub fn find_way_to_all(from: &'static Stack, interface: u32) -> Result<Way> {
    if interface == LOOPBACK {
        return Ok(Way::Everybody { network: None, source: Ip::LOOPBACK4 });
    }
    let table = TABLE.lock();
    let own = match interface {
        0 => table.default_of(from),
        _ => table.of(from).find(|own| own.index() == interface),
    };
    let own = own.ok_or(Error(ENETUNREACH))?;
    Ok(Way::Everybody { network: Some(own.network), source: ip(own.address) })
}

/// The number of the interface that a program means: with this number or, if that is 0,
/// with this address. `0.0.0.0` means the usual one for packets to many.
pub fn choose(stack: &Stack, index: u32, address: Ip) -> Result<u32> {
    if index == LOOPBACK || index == 0 && address.is_loopback() {
        return Ok(LOOPBACK);
    }
    let table = TABLE.lock();
    let own = match index {
        0 if address.is_any() => table.default_of(stack),
        0 => table.of(stack).find(|own| own.address == address.v4_number()),
        _ => table.of(stack).find(|own| own.index() == index),
    };
    own.map(Interface::index).ok_or(Error(ENODEV))
}

/// The address of the interface with this number.
pub fn address_of(stack: &Stack, index: u32) -> Ip {
    let table = TABLE.lock();
    let own = table.of(stack).find(|own| own.index() == index);
    own.map_or(if index == LOOPBACK { Ip::LOOPBACK4 } else { Ip::ANY4 }, |own| ip(own.address))
}

/// Who is in a network, one after the other, each with the number of its interface
/// there. Begins with `place` 0, and returns the next place too.
pub fn member(network: u32, place: usize) -> Option<(usize, &'static Stack, u32)> {
    let table = TABLE.lock();
    let is_member = |other: &Interface| other.stack != 0 && other.network == network;
    let found = (place..table.end).find(|&index| is_member(&table.interfaces[index]))?;
    let interface = &table.interfaces[found];
    Some((found + 1, stack::at(interface.stack), interface.index()))
}

/// Which address of the container is in the same network as this one, for
/// connections from the host. The first one if there is none.
pub fn address_for(stack: &Stack, other: Ip) -> Option<Ip> {
    let table = TABLE.lock();
    let first = table.of(stack).min_by_key(|own| own.number);
    let own = table.of(stack).find(|own| other.is_v4() && own.contains(other.v4_number()));
    own.or(first).map(|own| ip(own.address))
}

/// The number of the interface that has this address.
pub fn index_of(stack: &Stack, address: Ip) -> u32 {
    let table = TABLE.lock();
    let own = table.of(stack).find(|own| own.address == address.v4_number());
    own.map_or(LOOPBACK, Interface::index)
}

/// The number of the interface for a network.
pub fn index_in(stack: &Stack, network: u32) -> Option<u32> {
    TABLE.lock().of(stack).find(|own| own.network == network).map(Interface::index)
}

/// Adds to what went through the interface with this address. Returns whether there is one.
pub fn count(stack: &Stack, address: Ip, traffic: Traffic) -> bool {
    let mut table = TABLE.lock();
    let (end, number) = (table.end, stack.number());
    let own = table.interfaces[..end]
        .iter_mut()
        .find(|own| own.stack == number && address.is_v4() && own.address == address.v4_number());
    own.map(|own| own.traffic.add(traffic)).is_some()
}

/// What `count` has added for the interface with this number.
pub fn counted(stack: &Stack, index: u32) -> Traffic {
    let table = TABLE.lock();
    table.of(stack).find(|own| own.index() == index).map_or(Traffic::NONE, |own| own.traffic)
}

/// The gateway of the network that has this address of the container.
pub fn gateway_of(stack: &Stack, address: Ip) -> Option<Ip> {
    let table = TABLE.lock();
    let own = table.of(stack).find(|own| own.address == address.v4_number())?;
    (own.gateway != 0).then(|| ip(own.gateway))
}

impl Interface {
    /// For `join`.
    pub fn new(network: u32, address: u32, prefix_length: u32, gateway: u32, mac: [u8; 6]) -> Self {
        Self { network, address, prefix_length, gateway, mac, ..Self::NONE }
    }
}
