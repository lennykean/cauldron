//! UDP: packets that go straight into the inbox of the socket they are for.

use super::address::{Endpoint, Ip};
use super::interfaces::{self, LOOPBACK, Way, find_way, find_way_to_all, is_own};
use super::link::WRITING;
use super::options::{
    BROADCAST, CLASS, HOPS, MULTICAST_ALL, MULTICAST_HOPS, MULTICAST_INTERFACE, MULTICAST_LOOP,
    MULTICAST_TTL, RECEIVE_ERRORS, RECEIVE_ERRORS6, TOS, TTL,
};
use super::packet::{About, Packet};
use super::shared::Shared;
use super::socket::{Protocol, Socket};
use super::stack::Stack;
use super::tcp::{NAME_SERVER, bind_if_needed, source};
use super::traffic::{self, HEADERS_UDP, Sender};
use super::{Destination, outside};
use crate::abi::*;
use crate::file_system::Input;
use crate::{Error, Result, host};
use core::sync::atomic::Ordering::SeqCst;

/// The most data that fits into one packet of IPv4, and of IPv6.
const MAX_DATA: usize = 65507;
const MAX_DATA6: usize = 65527;

/// Where a packet goes. `own` is the address that it comes from, if that is clear: then
/// packets for many use that interface.
fn way_from(socket: &Socket, own: Ip, to: Endpoint) -> Result<Way> {
    let is_multicast = to.ip.is_multicast();
    let way = if to.ip.is_v4() && (is_multicast || to.ip.is_broadcast()) {
        let chosen = if is_multicast { socket.options.get(MULTICAST_INTERFACE) as u32 } else { 0 };
        let has_own = !own.is_any() && is_own(socket.stack, own);
        let interface = match chosen {
            0 if has_own => interfaces::index_of(socket.stack, own),
            _ => chosen,
        };
        find_way_to_all(socket.stack, interface)?
    } else {
        find_way(socket.stack, to.ip)?
    };
    let is_broadcast = matches!(way, Way::Everybody { .. }) && !is_multicast;
    if is_broadcast && !socket.options.has(BROADCAST) { Err(Error(EACCES)) } else { Ok(way) }
}

/// Sets where packets go from now on. That is also the only place that they can
/// come from.
pub fn connect(socket: &Socket, to: Endpoint) -> Result<()> {
    let own = socket.state.lock().local.ip;
    let way = way_from(socket, own, to)?;
    bind_if_needed(socket)?;
    let from = source(socket, to.ip, &way)?;
    let to = way.target(to);
    let mut state = socket.state.lock();
    socket.stack.udp.lock().set_connection(socket, Some((from.ip, to)));
    state.local = from;
    state.remote = Some(to);
    Ok(())
}

/// Takes packets from everywhere again. A port that the program did not ask for is free
/// after this.
pub fn disconnect(socket: &Socket) {
    let mut state = socket.state.lock();
    let mut ports = socket.stack.udp.lock();
    ports.set_connection(socket, None);
    if !socket.seat.is_chosen.get() {
        ports.release(socket);
        state.local.port = 0;
    }
    state.local.ip = socket.seat.ip.get();
    state.remote = None;
}

/// `about` can say which address the packet should come from, and how far it may go.
pub fn send(socket: &Socket, from: &mut dyn Input, to: &Destination, about: &About) -> Result<()> {
    let (connected, own) = {
        let state = socket.state.lock();
        (state.remote, state.local.ip)
    };
    let to = match to {
        Destination::Ip(to) => *to,
        Destination::Usual => connected.ok_or(Error(EDESTADDRREQ))?,
        Destination::Unix(_) => return Err(Error(EAFNOSUPPORT)),
    };
    if from.left() > if to.ip.is_v4() { MAX_DATA } else { MAX_DATA6 } {
        return Err(Error(EMSGSIZE));
    }
    if to.port == 0 {
        return Err(Error(EINVAL));
    }
    let chosen = about.from.ip;
    let way = way_from(socket, if chosen.is_any() { own } else { chosen }, to)?;
    {
        let mut inbox = socket.inbox.lock();
        inbox.take_error()?;
        if inbox.shut & WRITING != 0 {
            return Err(Error(EPIPE));
        }
    }
    bind_if_needed(socket)?;
    let mut sender = source(socket, to.ip, &way)?;
    if !chosen.is_any() {
        if !is_own(socket.stack, chosen) {
            return Err(Error(ENETUNREACH));
        }
        sender.ip = chosen;
    }
    let to = way.target(to);
    let [hops, class] = match (to.ip.is_v4(), to.ip.is_multicast()) {
        (true, false) => [TTL, TOS],
        (true, true) => [MULTICAST_TTL, TOS],
        (false, false) => [HOPS, CLASS],
        (false, true) => [MULTICAST_HOPS, CLASS],
    }
    .map(|option| socket.options.get(option) as u8);
    let receiver = match way {
        Way::Inside { stack, .. } if to != NAME_SERVER => Some(stack),
        _ => None,
    };
    let names = [sender, to];
    traffic::count_packet([Some(socket.stack), receiver], names, HEADERS_UDP + from.left());
    traffic::note_packet(Sender::Program(socket), receiver, names, from.left());
    let packet = Packet::with(
        from,
        About {
            from: sender,
            to,
            hops: about.hops.or(Some(hops)),
            class: about.class.or(Some(class)),
            ..About::NOTHING
        },
    )?;
    match way {
        Way::Inside { stack, .. } if to != NAME_SERVER => {
            // Without a receiver, a message comes back that nobody has this port.
            if let Err(packet) = deliver(stack, packet) {
                report_lost(socket, packet, ECONNREFUSED);
            }
        }
        Way::Everybody { network, .. } => deliver_to_all(socket, network, &packet)?,
        Way::Nobody { .. } => report_lost(socket, packet, EHOSTUNREACH),
        _ => outside::send(socket.container, Protocol::Udp, packet)?,
    }
    Ok(())
}

/// Gives a packet to the socket with its port, or returns it if there is none. If the
/// inbox is full, the packet is lost, as usual with UDP.
pub fn deliver(stack: &Stack, packet: Packet) -> core::result::Result<(), Packet> {
    let found = stack.udp.lock().find(packet.about.from, packet.about.to);
    let Some(receiver) = found else { return Err(packet) };
    receive(&receiver, packet);
    Ok(())
}

fn receive(receiver: &Socket, mut packet: Packet) {
    if receiver.options.timestamps.load(SeqCst) != 0 {
        packet.about.time = host::now(CLOCK_REALTIME);
    }
    receiver.deliver(packet);
}

/// A packet for a broadcast or multicast address goes to every socket in the
/// network that has the port. Without a network, only to those of the container.
fn deliver_to_all(sender: &Socket, network: Option<u32>, packet: &Packet) -> Result<()> {
    let Some(network) = network else { return deliver_to_each(sender.stack, LOOPBACK, packet) };
    let is_multicast = packet.about.to.ip.is_multicast();
    let mut place = 0;
    while let Some((next, stack, interface)) = interfaces::member(network, place) {
        place = next;
        let is_wanted = match stack.is(sender.stack) {
            true => !is_multicast || sender.options.has(MULTICAST_LOOP),
            false => packet.about.hops != Some(0),
        };
        if is_wanted {
            deliver_to_each(stack, interface, packet)?;
        }
    }
    Ok(())
}

fn deliver_to_each(stack: &Stack, interface: u32, packet: &Packet) -> Result<()> {
    let About { from, to, hops, class, .. } = packet.about;
    let groups = &stack.groups;
    let is_multicast = to.ip.is_multicast();
    if is_multicast && !groups.reaches(to.ip, interface) {
        return Ok(());
    }
    for index in 0.. {
        let Some(receiver) = stack.udp.lock().find_nth(from, to, index) else { break };
        if is_multicast && !receiver.options.has(MULTICAST_ALL) && !groups.has(&receiver, to.ip, interface) {
            continue;
        }
        let about = About { from, to, hops, class, ..About::NOTHING };
        receive(&receiver, Packet::with(&mut packet.data(), about)?);
    }
    Ok(())
}

/// A packet of this socket did not arrive. That is not an error for a program that sends to
/// many places, unless it wants to know everything. Then it gets the packet back.
pub fn report_lost(socket: &Socket, mut packet: Packet, error: i32) {
    let option = if packet.about.to.ip.is_v4() { RECEIVE_ERRORS } else { RECEIVE_ERRORS6 };
    if socket.options.has(option) {
        packet.about.error = error;
        socket.fail_with(packet, error);
    } else if error == ECONNREFUSED && socket.state.lock().remote.is_some() {
        socket.fail(error);
    }
}

/// Tells the socket at `from` that what it sent to `to` did not arrive.
pub fn fail(stack: &Stack, from: Endpoint, to: Endpoint, error: i32) {
    let sender: Option<Shared<Socket>> = stack.udp.lock().find(to, from);
    if let (Some(sender), Ok(packet)) = (sender, Packet::new(0, About { from, to, ..About::NOTHING })) {
        report_lost(&sender, packet, error);
    }
}
