//! Netlink, as far as programs use it to ask for interfaces, addresses and routes:
//! `ip addr`, `getifaddrs`, and the standard library of Go. Nothing can be changed.
//!
//! A program sends a request and gets the answers as packets, which are all there
//! when `send` returns. The numbers are Linux's.

use super::address::Ip;
use super::interfaces::{self, Interface, LOOPBACK};
use super::packet::{About, Packet};
use super::socket::Socket;
use super::stack::Stack;
use crate::abi::*;
use crate::file_system::Input;
use crate::{Error, Result};

/// The longest request that is understood. Real ones have less than 100 bytes.
const MAX_REQUEST: usize = 4096;

/// How much goes into one packet. Programs have buffers of 4 KB or more.
const MAX_PACKET: usize = 3840;

// Types of messages.
const ERROR: u16 = 2;
const DONE: u16 = 3;
const FIRST_REQUEST: u16 = 16;
const NEW_LINK: u16 = 16;
const GET_LINK: u16 = 18;
const NEW_ADDRESS: u16 = 20;
const GET_ADDRESS: u16 = 22;
const NEW_ROUTE: u16 = 24;
const GET_ROUTE: u16 = 26;

// Flags.
const REQUEST: u16 = 1;
const MULTI: u16 = 2;
const ACKNOWLEDGE: u16 = 4;
/// NLM_F_ROOT | NLM_F_MATCH
const DUMP: u16 = 0x300;

const HEADER: usize = 16;

// Flags of an interface.
const UP: u32 = 1;
const BROADCAST: u32 = 2;
const IS_LOOPBACK: u32 = 8;
const RUNNING: u32 = 0x40;
const MULTICAST: u32 = 0x1000;
const LOWER_UP: u32 = 0x10000;

pub const LOOPBACK_MTU: u32 = 65536;
pub const MTU: u32 = 1500;

/// What the calls report about an interface, besides its addresses.
pub struct Description {
    pub name: [u8; 16],
    pub name_len: usize,
    pub flags: u32,
    pub mtu: u32,
    /// ARPHRD_LOOPBACK or ARPHRD_ETHER.
    pub kind: u16,
    pub mac: [u8; 6],
}

impl Description {
    /// `None` means loopback.
    pub fn of(interface: Option<&Interface>) -> Self {
        let mut name = [0; 16];
        let Some(interface) = interface else {
            name[..2].copy_from_slice(b"lo");
            let flags = UP | IS_LOOPBACK | RUNNING | LOWER_UP;
            return Self { name, name_len: 2, flags, mtu: LOOPBACK_MTU, kind: 772, mac: [0; 6] };
        };
        name[..3].copy_from_slice(b"eth");
        let mut name_len = 3;
        if interface.number >= 10 {
            name[name_len] = b'0' + (interface.number / 10 % 10) as u8;
            name_len += 1;
        }
        name[name_len] = b'0' + (interface.number % 10) as u8;
        let flags = UP | BROADCAST | RUNNING | MULTICAST | LOWER_UP;
        Self { name, name_len: name_len + 1, flags, mtu: MTU, kind: 1, mac: interface.mac }
    }

    pub fn name(&self) -> &[u8] {
        &self.name[..self.name_len]
    }
}

/// Calls `each` for all interfaces, beginning with loopback.
pub fn each_link(
    stack: &Stack,
    mut each: impl FnMut(u32, &Description, Option<&Interface>) -> Result<()>,
) -> Result<()> {
    each(LOOPBACK, &Description::of(None), None)?;
    interfaces::each(stack, |interface| {
        each(interface.index(), &Description::of(Some(interface)), Some(interface))
    })
}

/// Collects the answers, and sends them when a packet is full.
struct Answers<'a> {
    socket: &'a Socket,
    packet: Option<Packet>,
    /// What every message begins with.
    flags: u16,
    sequence: u32,
    /// How many messages there were.
    count: usize,
}

/// One message on its way. The longest are those for interfaces.
struct Message {
    bytes: [u8; 512],
    len: usize,
}

impl Message {
    fn new(kind: u16) -> Self {
        let mut message = Self { bytes: [0; 512], len: HEADER };
        message.bytes[4..6].copy_from_slice(&kind.to_ne_bytes());
        message
    }

    fn add(&mut self, bytes: &[u8]) {
        self.bytes[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
    }

    fn attribute(&mut self, kind: u16, value: &[u8]) {
        self.add(&(4 + value.len() as u16).to_ne_bytes());
        self.add(&kind.to_ne_bytes());
        self.add(value);
        self.len = self.len.next_multiple_of(4);
    }

    fn number(&mut self, kind: u16, value: u32) {
        self.attribute(kind, &value.to_ne_bytes());
    }

    fn text(&mut self, kind: u16, value: &[u8]) {
        let mut text = [0; 32];
        text[..value.len()].copy_from_slice(value);
        self.attribute(kind, &text[..value.len() + 1]);
    }
}

impl Answers<'_> {
    fn add(&mut self, mut message: Message) -> Result<()> {
        let len = message.len;
        message.bytes[..4].copy_from_slice(&(len as u32).to_ne_bytes());
        message.bytes[6..8].copy_from_slice(&self.flags.to_ne_bytes());
        message.bytes[8..12].copy_from_slice(&self.sequence.to_ne_bytes());
        let own = self.socket.state.lock().netlink[0];
        message.bytes[12..16].copy_from_slice(&own.to_ne_bytes());
        if self.packet.as_ref().is_some_and(|packet| packet.len() + len > MAX_PACKET) {
            self.send();
        }
        let mut packet = match self.packet.take() {
            Some(packet) => packet,
            None => Packet::new(MAX_PACKET, About::NOTHING)?,
        };
        packet.fill(&mut &message.bytes[..len], len)?;
        self.packet = Some(packet);
        self.count += 1;
        Ok(())
    }

    fn send(&mut self) {
        if let Some(packet) = self.packet.take() {
            self.socket.deliver(packet);
        }
    }

    /// The end of a list.
    fn finish(&mut self) -> Result<()> {
        let mut message = Message::new(DONE);
        message.add(&0u32.to_ne_bytes());
        self.add(message)?;
        self.send();
        Ok(())
    }

    /// The answer to a request that fails, or that wants to know that it worked.
    fn fail(&mut self, error: i32, request: &[u8]) -> Result<()> {
        let mut message = Message::new(ERROR);
        message.add(&(-error).to_ne_bytes());
        message.add(&request[..HEADER]);
        self.add(message)?;
        self.send();
        Ok(())
    }
}

/// What a request asks for, from the bytes behind its header.
struct Request<'a> {
    stack: &'static Stack,
    /// The family of addresses, or 0 for all.
    family: u8,
    body: &'a [u8],
}

impl Request<'_> {
    /// The value of an attribute. They begin at `start`.
    fn attribute(&self, start: usize, wanted: u16) -> Option<&[u8]> {
        let mut rest = self.body.get(start..)?;
        while let [a, b, c, d, ..] = *rest {
            let len = u16::from_ne_bytes([a, b]) as usize;
            let kind = u16::from_ne_bytes([c, d]) & 0x3fff;
            if len < 4 {
                break;
            }
            if kind == wanted {
                return rest.get(4..len);
            }
            rest = rest.get(len.next_multiple_of(4)..)?;
        }
        None
    }

    fn number_at(&self, at: usize) -> u32 {
        self.body.get(at..at + 4).map_or(0, |b| u32::from_ne_bytes([b[0], b[1], b[2], b[3]]))
    }
}

const INET: u8 = 2;
const INET6: u8 = 10;

pub fn send(socket: &Socket, from: &mut dyn Input) -> Result<()> {
    if from.left() > MAX_REQUEST {
        return Err(Error(EMSGSIZE));
    }
    let mut buffer = [0; MAX_REQUEST];
    let len = from.left();
    from.read(&mut buffer[..len])?;
    if socket.state.lock().netlink[0] == 0 {
        choose_number(socket);
    }
    let mut rest = &buffer[..len];
    while rest.len() >= HEADER {
        let number = |at: usize| u32::from_ne_bytes([rest[at], rest[at + 1], rest[at + 2], rest[at + 3]]);
        let len = number(0) as usize;
        if len < HEADER || len > rest.len() {
            break;
        }
        let (kind, flags, sequence) = (number(4) as u16, (number(4) >> 16) as u16, number(8));
        if flags & REQUEST != 0 && kind >= FIRST_REQUEST {
            answer(socket, kind, flags, sequence, &rest[..len])?;
        }
        rest = rest.get(len.next_multiple_of(4)..).unwrap_or(&[]);
    }
    Ok(())
}

/// Each socket has a number in place of an address. Usually that is the process ID.
pub fn choose_number(socket: &Socket) {
    let is_free = |number: u32| {
        let mut last = None;
        while let Some(other) = socket.stack.sockets.next(last.as_deref()) {
            if !core::ptr::eq(&*other, socket) && other.state.lock().netlink[0] == number {
                return false;
            }
            last = Some(other);
        }
        true
    };
    let own = socket.creator.pid as u32;
    let number = if is_free(own) { own } else { 0xffff_f000 - socket.number };
    socket.state.lock().netlink[0] = number;
}

fn answer(socket: &Socket, kind: u16, flags: u16, sequence: u32, request: &[u8]) -> Result<()> {
    let is_dump = flags & DUMP != 0;
    let multi = if is_dump { MULTI } else { 0 };
    let mut answers = Answers { socket, packet: None, flags: multi, sequence, count: 0 };
    let body = &request[HEADER..];
    let asked = Request { stack: socket.stack, family: body.first().copied().unwrap_or(0), body };
    let result = match kind {
        GET_LINK => links(&asked, is_dump, &mut answers),
        GET_ADDRESS if is_dump => addresses(&asked, &mut answers),
        GET_ROUTE if is_dump => routes(&asked, &mut answers),
        GET_ROUTE => route_to(&asked, &mut answers),
        // The other lists are empty: neighbours, rules, queues and so on.
        _ if kind % 4 == 2 && is_dump => Ok(()),
        // Changes need rights that containers do not have.
        _ if kind % 4 != 2 => Err(Error(EPERM)),
        _ => Err(Error(EOPNOTSUPP)),
    };
    match result {
        Err(Error(error)) => {
            answers.flags = 0;
            answers.fail(error, request)
        }
        Ok(()) if is_dump => answers.finish(),
        Ok(()) if flags & ACKNOWLEDGE != 0 => answers.fail(0, request),
        Ok(()) => {
            answers.send();
            Ok(())
        }
    }
}

fn links(asked: &Request, is_dump: bool, answers: &mut Answers) -> Result<()> {
    let index = asked.number_at(4);
    let name = asked.attribute(16, 3).map(|name| name.split(|&byte| byte == 0).next().unwrap_or(&[]));
    each_link(asked.stack, |own, link, _| {
        let is_wanted = is_dump || own == index || index == 0 && name == Some(link.name());
        if is_wanted { answers.add(describe(own, link)) } else { Ok(()) }
    })?;
    if answers.count == 0 { Err(Error(ENODEV)) } else { Ok(()) }
}

fn describe(index: u32, link: &Description) -> Message {
    let mut message = Message::new(NEW_LINK);
    message.add(&[0, 0]); // The family: any.
    message.add(&link.kind.to_ne_bytes());
    message.add(&index.to_ne_bytes());
    message.add(&link.flags.to_ne_bytes());
    message.add(&[0; 4]);
    let is_loopback = index == LOOPBACK;
    message.text(3, link.name()); // IFLA_IFNAME
    message.number(13, 1000); // IFLA_TXQLEN
    message.attribute(16, &[if is_loopback { 0 } else { 6 }]); // IFLA_OPERSTATE: unknown, up
    message.attribute(17, &[0]); // IFLA_LINKMODE
    message.number(4, link.mtu); // IFLA_MTU
    message.number(27, 0); // IFLA_GROUP
    message.number(30, 0); // IFLA_PROMISCUITY
    message.number(31, 1); // IFLA_NUM_TX_QUEUES
    message.number(32, 1); // IFLA_NUM_RX_QUEUES
    message.attribute(33, &[1]); // IFLA_CARRIER
    message.text(6, b"noqueue"); // IFLA_QDISC
    message.attribute(1, &link.mac); // IFLA_ADDRESS
    message.attribute(2, &if is_loopback { [0; 6] } else { [0xff; 6] }); // IFLA_BROADCAST
    message.attribute(23, &[0; 192]); // IFLA_STATS64
    message
}

/// The values of an address or a route that lasts for ever.
const FOR_EVER: [u8; 16] = {
    let mut info = [0; 16];
    let mut index = 0;
    while index < 8 {
        info[index] = 0xff;
        index += 1;
    }
    info
};

const PERMANENT: u8 = 0x80;
const SCOPE_GLOBAL: u8 = 0;
const SCOPE_LINK: u8 = 253;
const SCOPE_HOST: u8 = 254;

fn addresses(asked: &Request, answers: &mut Answers) -> Result<()> {
    let wants = |family: u8| asked.family == 0 || asked.family == family;
    let wanted_index = if asked.body.len() >= 8 { asked.number_at(4) } else { 0 };
    each_link(asked.stack, |index, link, interface| {
        if !wants(INET) || wanted_index != 0 && wanted_index != index {
            return Ok(());
        }
        let (address, prefix_length) = interface.map_or((0x7f00_0001, 8), |i| (i.address, i.prefix_length));
        let scope = if interface.is_none() { SCOPE_HOST } else { SCOPE_GLOBAL };
        let mut message = Message::new(NEW_ADDRESS);
        message.add(&[INET, prefix_length as u8, PERMANENT, scope]);
        message.add(&index.to_ne_bytes());
        message.number(1, address.to_be()); // IFA_ADDRESS
        message.number(2, address.to_be()); // IFA_LOCAL
        if let Some(interface) = interface {
            message.number(4, interface.broadcast().to_be()); // IFA_BROADCAST
        }
        message.text(3, link.name()); // IFA_LABEL
        message.number(8, PERMANENT as u32); // IFA_FLAGS
        message.attribute(6, &FOR_EVER); // IFA_CACHEINFO
        answers.add(message)
    })?;
    if wants(INET6) && (wanted_index == 0 || wanted_index == LOOPBACK) {
        let mut message = Message::new(NEW_ADDRESS);
        message.add(&[INET6, 128, PERMANENT, SCOPE_HOST]);
        message.add(&LOOPBACK.to_ne_bytes());
        message.attribute(1, &Ip::LOOPBACK6.0);
        message.attribute(6, &FOR_EVER);
        message.number(8, PERMANENT as u32);
        answers.add(message)?;
    }
    Ok(())
}

const MAIN_TABLE: u8 = 254;
const LOCAL_TABLE: u8 = 255;
const BY_KERNEL: u8 = 2;
const BY_BOOT: u8 = 3;

/// Types of routes: to somebody else, and to the container itself.
const UNICAST: u8 = 1;
const LOCAL: u8 = 2;

// Flags of a route.
/// It is the answer for one address, and not an entry of a table.
const CLONED: u32 = 0x200;
/// The program wants to know in which table it is.
const LOOKUP_TABLE: u32 = 0x1000;
const TO_ITSELF: u32 = 0x8000_0000;

/// One route. Without a gateway, the addresses are reached directly.
struct Route {
    /// The first address, and how many bits of it count.
    to: u32,
    prefix_length: u8,
    gateway: u32,
    index: u32,
    source: u32,
}

impl Route {
    /// An entry of the table.
    fn describe(&self) -> Message {
        let is_direct = self.gateway == 0;
        let (by, scope) = if is_direct { (BY_KERNEL, SCOPE_LINK) } else { (BY_BOOT, SCOPE_GLOBAL) };
        self.describe_as([MAIN_TABLE, by, scope, UNICAST], 0)
    }

    /// The answer for one address.
    fn describe_way(&self, wanted: u32) -> Message {
        let is_local = self.index == LOOPBACK;
        let table = if is_local && wanted & LOOKUP_TABLE != 0 { LOCAL_TABLE } else { MAIN_TABLE };
        let (kind, flag) = if is_local { (LOCAL, TO_ITSELF) } else { (UNICAST, 0) };
        self.describe_as([table, 0, SCOPE_GLOBAL, kind], CLONED | flag)
    }

    /// `how` is the table, who has added the route, its scope and its type.
    fn describe_as(&self, how: [u8; 4], flags: u32) -> Message {
        let mut message = Message::new(NEW_ROUTE);
        message.add(&[INET, self.prefix_length, 0, 0]);
        message.add(&how);
        message.add(&flags.to_ne_bytes());
        message.number(15, how[0] as u32); // RTA_TABLE
        if self.prefix_length > 0 {
            message.number(1, self.to.to_be()); // RTA_DST
        }
        if self.gateway != 0 {
            message.number(5, self.gateway.to_be()); // RTA_GATEWAY
        }
        if self.source != 0 {
            message.number(7, self.source.to_be()); // RTA_PREFSRC
        }
        message.number(4, self.index); // RTA_OIF
        message
    }
}

fn routes(asked: &Request, answers: &mut Answers) -> Result<()> {
    if asked.family != 0 && asked.family != INET {
        return Ok(());
    }
    // Only the first gateway is used.
    let mut has_default = false;
    interfaces::each(asked.stack, |interface| {
        if interface.gateway == 0 || core::mem::replace(&mut has_default, true) {
            return Ok(());
        }
        let route = Route {
            to: 0,
            prefix_length: 0,
            gateway: interface.gateway,
            index: interface.index(),
            source: 0,
        };
        answers.add(route.describe())
    })?;
    interfaces::each(asked.stack, |interface| {
        let route = Route {
            to: interface.address & interface.mask(),
            prefix_length: interface.prefix_length as u8,
            gateway: 0,
            index: interface.index(),
            source: interface.address,
        };
        answers.add(route.describe())
    })
}

/// `ip route get`: which way packets to an address go.
fn route_to(asked: &Request, answers: &mut Answers) -> Result<()> {
    let to = asked.attribute(12, 1).filter(|to| to.len() == 4 && asked.family == INET);
    let to = to.map(|to| Ip::v4([to[0], to[1], to[2], to[3]])).ok_or(Error(ENETUNREACH))?;
    let number = to.v4_number();
    let mut route = Route { to: number, prefix_length: 32, gateway: 0, index: LOOPBACK, source: number };
    if !to.is_loopback() && !interfaces::is_own(asked.stack, to) {
        let mut best = None;
        interfaces::each(asked.stack, |interface| {
            let is_inside = (interface.address ^ number) & interface.mask() == 0;
            if is_inside || interface.gateway != 0 && best.is_none() {
                let gateway = if is_inside { 0 } else { interface.gateway };
                best = Some((gateway, interface.index(), interface.address));
            }
            Ok(())
        })?;
        (route.gateway, route.index, route.source) = best.ok_or(Error(ENETUNREACH))?;
    }
    answers.add(route.describe_way(asked.number_at(8)))
}
