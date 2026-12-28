//! TCP: finding the other side, and connecting to it.

use core::sync::atomic::Ordering::SeqCst;

use super::address::{Endpoint, Ip};
use super::interfaces::{Way, find_way, is_own};
use super::link::{Link, Rules, Side, Stage};
use super::options::FREE_BIND;
use super::outside;
use super::shared::Shared;
use super::socket::{Phase, Protocol, Socket, buffer_between};
use crate::abi::*;
use crate::{Error, Result};

/// Where programs look up names, over TCP and UDP.
pub const NAME_SERVER: Endpoint = Endpoint { ip: Ip::NAME_SERVER, port: 53 };

/// `bind`, for TCP and UDP.
pub fn bind(socket: &Socket, name: Endpoint) -> Result<()> {
    let is_usable = name.ip.is_any()
        || is_own(socket.stack, name.ip)
        || name.ip.is_multicast()
        || name.ip.is_broadcast()
        || socket.options.has(FREE_BIND);
    if !is_usable {
        return Err(Error(EADDRNOTAVAIL));
    }
    let mut state = socket.state.lock();
    if socket.seat.port.get() != 0 || !matches!(state.phase, Phase::Idle) {
        return Err(Error(EINVAL));
    }
    let mut ports = socket.ports().ok_or(Error(EOPNOTSUPP))?.lock();
    let port = ports.bind(socket, name)?;
    if socket.protocol == Protocol::Udp {
        ports.start_receiving(socket).inspect_err(|_| ports.release(socket))?;
    }
    state.local = Endpoint { port, ..name };
    Ok(())
}

/// Gives the socket any free port if it has none.
pub fn bind_if_needed(socket: &Socket) -> Result<()> {
    if socket.seat.port.get() != 0 {
        return Ok(());
    }
    let ip = socket.state.lock().local.ip;
    match bind(socket, Endpoint::new(ip, 0)) {
        // Another thread was faster.
        Err(_) if socket.seat.port.get() != 0 => Ok(()),
        Err(Error(EADDRINUSE)) => Err(Error(EADDRNOTAVAIL)),
        result => result,
    }
}

pub fn listen(socket: &Socket, backlog: i32) -> Result<()> {
    if matches!(socket.state.lock().phase, Phase::Idle) {
        bind_if_needed(socket)?;
    }
    socket.start_listening(backlog, |_| socket.stack.tcp.lock().start_receiving(socket))?;
    outside::note_ports(socket.container);
    Ok(())
}

pub fn connect(socket: &Shared<Socket>, to: Endpoint, can_wait: bool) -> Result<()> {
    let is_busy = match &socket.state.lock().phase {
        Phase::Idle => false,
        Phase::Connected { is_reported: false, .. } => true,
        _ => return Err(Error(EISCONN)),
    };
    if is_busy {
        return socket.finish_connecting(can_wait, false);
    }
    let way = find_way(socket.stack, to.ip)?;
    if matches!(way, Way::Everybody { .. }) {
        return Err(Error(ENETUNREACH));
    }
    bind_if_needed(socket)?;
    let from = source(socket, to.ip, &way)?;
    socket.forget_past();
    begin(socket, &way, from, way.target(to))?;
    // As on Linux, the answer only counts for the next call if this one may not wait,
    // even if it is there already.
    if can_wait { socket.finish_connecting(true, true) } else { Err(Error(EINPROGRESS)) }
}

/// The address that packets of this socket come from.
pub fn source(socket: &Socket, to: Ip, way: &Way) -> Result<Endpoint> {
    let (ip, port) = (socket.seat.ip.get(), socket.seat.port.get());
    if ip.is_any() || ip.is_multicast() || ip.is_broadcast() {
        return Ok(Endpoint::new(way.source(), port));
    }
    if ip.is_v4() != to.is_v4() {
        return Err(Error(ENETUNREACH));
    }
    // 127.0.0.1 means something else on the other side.
    let stays_inside =
        to.is_any() || is_own(socket.stack, to) || matches!(way, Way::Everybody { network: None, .. });
    if ip.is_loopback() && !stays_inside { Err(Error(EINVAL)) } else { Ok(Endpoint::new(ip, port)) }
}

/// Asks the other side. The answer can be there when this returns, or come later.
fn begin(socket: &Shared<Socket>, way: &Way, from: Endpoint, to: Endpoint) -> Result<()> {
    let listener = match way {
        Way::Inside { stack, .. } if to != NAME_SERVER => stack.tcp.lock().find(from, to),
        // Linux asks for three seconds who has this address.
        Way::Nobody { .. } => return fail(socket, 0, [from, to], EHOSTUNREACH),
        _ => return outside::ask(socket, from, to),
    };
    match listener.filter(|listener| listener.answers(socket.container)) {
        Some(listener) => join(socket, &listener, from, to).map(|_| ()),
        // A program can reach itself if it happens to connect to its own port.
        None if from == to => connect_to_itself(socket, from),
        None if goes_outside(socket, from, to) => outside::ask(socket, from, to),
        None => {
            let container = if let Way::Inside { stack, .. } = way { stack.owner() } else { 0 };
            fail(socket, container, [from, to], ECONNREFUSED)
        }
    }
}

/// Whether `localhost` means more than this container, see `Stack::shares_loopback`.
fn goes_outside(socket: &Socket, from: Endpoint, to: Endpoint) -> bool {
    if !to.ip.is_loopback() || !socket.stack.shares_loopback.load(SeqCst) {
        return false;
    }
    // Programs often try ::1 first, and the next address if nobody listens there. What listens
    // on 127.0.0.1 in this container comes before everything outside.
    let next = Endpoint::new(Ip::LOOPBACK4, to.port);
    to.ip.is_v4() || socket.stack.tcp.lock().find(from, next).is_none()
}

fn connect_to_itself(socket: &Shared<Socket>, name: Endpoint) -> Result<()> {
    let limits = [buffer_between(socket, socket); 2];
    let link = Link::new(Rules::Tcp, Stage::Open, [name; 2], limits, [socket.clone(), socket.clone()])?;
    socket.set_connected(Side { link, index: 0 }, false)
}

/// Connects a socket to a listening one. If too many connections wait there, this
/// one stays unanswered for now.
pub fn join(socket: &Shared<Socket>, listener: &Socket, from: Endpoint, to: Endpoint) -> Result<Side> {
    let other = listener.create_other()?;
    other.stack.tcp.lock().add(&other, to)?;
    let side = Socket::connect_to(socket, &other, Rules::Tcp, Stage::Connecting, [from, to])?;
    if let Err(Error(error)) = listener.admit(&other, &side, true) {
        side.opposite().refuse(error);
        other.finish(true);
    }
    Ok(side)
}

/// Lets the attempt to connect to a container fail. A program that does not wait learns it
/// from SO_ERROR, or from its next `connect`.
fn fail(socket: &Shared<Socket>, container: u32, names: [Endpoint; 2], error: i32) -> Result<()> {
    // Nobody is on the other side, so the socket takes that place too.
    let sockets = [socket.clone(), socket.clone()];
    let containers = [socket.container.number(), container];
    let link = Link::between(containers, Rules::Tcp, Stage::Connecting, names, [0; 2], sockets)?;
    let side = Side { link, index: 0 };
    socket.set_connected(side.clone(), false)?;
    side.opposite().refuse(error);
    Ok(())
}
