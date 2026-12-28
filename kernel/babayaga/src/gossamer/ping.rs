//! ICMP, only for `ping`: a socket sends a request, and the answer comes at once.
//!
//! Linux has two kinds of sockets for this. With SOCK_DGRAM, the kernel chooses the
//! number that belongs to the socket, and nobody needs special rights. With
//! SOCK_RAW, the program sees all answers for its container, each with its IPv4
//! header.

use super::address::{Endpoint, Ip};
use super::interfaces::{self, Way, find_way};
use super::link::READING;
use super::options::ICMP_FILTER;
use super::packet::{About, Packet};
use super::shared::Shared;
use super::socket::{Family, Protocol, Socket, Style};
use super::stack::Stack;
use super::tcp::NAME_SERVER;
use super::traffic::{self, HEADERS_PING};
use super::{Destination, outside, udp};
use crate::abi::*;
use crate::file_system::Input;
use crate::{Error, Result, host};
use core::sync::atomic::Ordering::SeqCst;

/// The start of every message: type, code, checksum, the socket's number, and which
/// request it is.
const HEADER: usize = 8;
const IP_HEADER: usize = 20;
const MAX_DATA: usize = 65507;

/// The types of a request and its answer, for IPv4 and IPv6.
const TYPES4: [u8; 2] = [8, 0];
const TYPES6: [u8; 2] = [128, 129];

/// The checksum of the internet protocols.
fn checksum(parts: &[&[u8]]) -> u16 {
    let mut sum = 0u32;
    for part in parts {
        for pair in part.chunks(2) {
            sum += u16::from_be_bytes([pair[0], *pair.get(1).unwrap_or(&0)]) as u32;
            sum = (sum & 0xffff) + (sum >> 16);
        }
    }
    !(sum as u16)
}

/// The number that stands for a socket with SOCK_DGRAM, as in `bind`. It counts as the
/// port.
pub fn identity(socket: &Socket) -> u16 {
    if socket.seat.port.get() == 0 {
        let number = (socket.number as u16).max(1);
        socket.seat.port.set(number);
        socket.state.lock().local.port = number;
    }
    socket.seat.port.get()
}

pub fn send(socket: &Socket, from: &mut dyn Input, to: &Destination) -> Result<()> {
    let to = match to {
        Destination::Ip(to) => to.ip,
        Destination::Usual => socket.state.lock().remote.ok_or(Error(EDESTADDRREQ))?.ip,
        Destination::Unix(_) => return Err(Error(EAFNOSUPPORT)),
    };
    if from.left() > MAX_DATA {
        return Err(Error(EMSGSIZE));
    }
    socket.inbox.lock().take_error()?;
    let way = find_way(socket.stack, to)?;
    // Raw sockets have no ports.
    let port = if socket.style == Style::Raw { 0 } else { identity(socket) };
    let source = Endpoint::new(way.source(), port);
    let to = way.target(Endpoint::new(to, 0));
    let mut packet = Packet::with(from, About { from: to, to: source, ..About::NOTHING })?;
    let [request, answer] = if socket.family == Family::Ip6 { TYPES6 } else { TYPES4 };
    match packet.data() {
        [kind, 0, _, _, _, _, _, _, ..] if *kind == request => {}
        // A raw socket can send anything, but nobody listens to it.
        _ if socket.style == Style::Raw => return Ok(()),
        _ => return Err(Error(EINVAL)),
    }
    if socket.style == Style::Datagram {
        packet.data_mut()[4..6].copy_from_slice(&source.port.to_be_bytes());
    }
    let receiver = match way {
        Way::Everybody { .. } => return Err(Error(EACCES)),
        Way::Inside { stack, .. } if to.ip != NAME_SERVER.ip => Some(stack),
        _ => None,
    };
    let (here, size) = (Some(socket.stack), HEADERS_PING + packet.len());
    traffic::count_packet([here, receiver], [source, to], size);
    if let Way::Nobody { .. } = way {
        (packet.about.from, packet.about.to) = (source, to);
        udp::report_lost(socket, packet, EHOSTUNREACH);
        return Ok(());
    }
    if let Some(receiver) = receiver {
        // Raw sockets on the other side see the request too.
        (packet.about.from, packet.about.to) = (source, to);
        deliver(receiver, &packet)?;
        (packet.about.from, packet.about.to) = (to, source);
    }
    // The answer is the request with another type.
    let data = packet.data_mut();
    data[0] = answer;
    data[2..4].fill(0);
    let sum = checksum(&[data]);
    data[2..4].copy_from_slice(&sum.to_be_bytes());
    let is_here = match way {
        Way::Inside { .. } => to.ip != NAME_SERVER.ip || to.ip.is_loopback(),
        // The gateway is the host itself.
        _ => interfaces::gateway_of(socket.stack, source.ip) == Some(to.ip),
    };
    if is_here {
        traffic::count_packet([receiver, here], [to, source], size);
        deliver(socket.stack, &packet)
    } else {
        outside::send(socket.container, Protocol::Ping, packet)
    }
}

/// Gives a message to the sockets that want it: an answer to the one that asked, and
/// everything to raw sockets, unless their filter says something else.
pub fn deliver(stack: &Stack, packet: &Packet) -> Result<()> {
    let About { from, to, .. } = packet.about;
    let data = packet.data();
    if data.len() < HEADER {
        return Err(Error(EINVAL));
    }
    let identity = u16::from_be_bytes([data[4], data[5]]);
    let is_answer = data[0] == if from.ip.is_v4() { TYPES4[1] } else { TYPES6[1] };
    let is_wanted = |socket: &Socket| match socket.style {
        Style::Raw => data[0] >= 32 || socket.options.get(ICMP_FILTER) as u32 >> data[0] & 1 == 0,
        _ => is_answer && socket.seat.port.get() == identity,
    };
    let mut last: Option<Shared<Socket>> = None;
    while let Some(socket) = stack.sockets.next(last.as_deref()) {
        let is_for = socket.protocol == Protocol::Ping
            && (socket.family == Family::Ip6) != from.ip.is_v4()
            && is_wanted(&socket)
            && socket.inbox.lock().shut & READING == 0;
        if is_for {
            let has_header = socket.style == Style::Raw && from.ip.is_v4();
            let mut copy = Packet::new(IP_HEADER + data.len(), About { from, to, ..About::NOTHING })?;
            if has_header {
                let header = ip_header(from.ip, to.ip, data.len());
                copy.fill(&mut &header[..], IP_HEADER)?;
            }
            copy.fill(&mut &data[..], data.len())?;
            if socket.options.timestamps.load(SeqCst) != 0 {
                copy.about.time = host::now(CLOCK_REALTIME);
            }
            socket.deliver(copy);
        }
        last = Some(socket);
    }
    Ok(())
}

fn ip_header(from: Ip, to: Ip, len: usize) -> [u8; IP_HEADER] {
    let mut header = [0; IP_HEADER];
    header[0] = 0x45; // Version 4, and 5 words for the header.
    header[2..4].copy_from_slice(&((IP_HEADER + len) as u16).to_be_bytes());
    header[8] = 64; // How many more routers it may pass.
    header[9] = 1; // ICMP
    header[12..16].copy_from_slice(&from.v4_bytes());
    header[16..20].copy_from_slice(&to.v4_bytes());
    let sum = checksum(&[&header]);
    header[10..12].copy_from_slice(&sum.to_be_bytes());
    header
}
