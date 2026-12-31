//! What JavaScript calls, and what it has to provide. `machine/src/bridge-link.ts` is the other side.
//!
//! Only numbers cross the border. An address is a number too: 10.0.0.1 is 0x0a000001. A time is in
//! milliseconds, from any starting point. Data stays in this memory, and JavaScript gets to know
//! where it is.

use std::cell::RefCell;
use std::net::{Ipv4Addr, SocketAddrV4};

use smoltcp::time::Instant;

use crate::link::{Link, Next, Page};
use crate::packet::Undelivered;
use crate::tcp::Flow;

/// The functions that JavaScript has to provide. They take notes and copy data. They must not call
/// anything below, because the link is busy while they run.
mod page {
    #[link(wasm_import_module = "page")]
    unsafe extern "C" {
        /// Sends a packet over the WebSocket.
        pub safe fn send(packet: *const u8, length: usize);
        /// Takes data that `read` has found.
        pub safe fn take(data: *const u8, length: usize);
        /// Copies up to `length` bytes for `write` to `space`, and returns how many.
        pub safe fn give(space: *mut u8, length: usize) -> usize;
        pub safe fn changed(id: u32);
        pub safe fn accepted(id: u32, port: u32, from_port: u32);
        pub safe fn datagram(
            address: u32,
            from_port: u32,
            port: u32,
            data: *const u8,
            length: usize,
        );
        pub safe fn pong(address: u32, ident: u32, seq: u32);
        pub safe fn undelivered(protocol: u32, port: u32, address: u32, to_port: u32, code: u32);
        /// Something here is broken. It says what, and then this program stops.
        pub safe fn panicked(text: *const u8, length: usize);
    }
}

struct JavaScript;

impl Page for JavaScript {
    fn send(&mut self, packet: &[u8]) {
        page::send(packet.as_ptr(), packet.len());
    }

    fn changed(&mut self, id: u32) {
        page::changed(id);
    }

    fn accepted(&mut self, id: u32, (from, port): Flow) {
        page::accepted(id, port.into(), from.port().into());
    }

    fn datagram(&mut self, from: SocketAddrV4, port: u16, data: &[u8]) {
        let (address, from_port) = (from.ip().to_bits(), from.port().into());
        page::datagram(address, from_port, port.into(), data.as_ptr(), data.len());
    }

    fn pong(&mut self, from: Ipv4Addr, ident: u16, seq: u16) {
        page::pong(from.to_bits(), ident.into(), seq.into());
    }

    fn undelivered(&mut self, what: &Undelivered) {
        page::undelivered(
            u8::from(what.protocol).into(),
            what.port.into(),
            what.to.ip().to_bits(),
            what.to.port().into(),
            what.code.into(),
        );
    }
}

struct Started {
    link: Link<JavaScript>,
    /// JavaScript puts packets and datagrams here.
    input: Vec<u8>,
}

thread_local! {
    static STARTED: RefCell<Option<Started>> = const { RefCell::new(None) };
}

fn with<R>(f: impl FnOnce(&mut Started) -> R) -> R {
    STARTED.with_borrow_mut(|started| f(started.as_mut().expect("start was called")))
}

fn time(milliseconds: f64) -> Instant {
    Instant::from_micros((milliseconds * 1000.0) as i64)
}

fn endpoint(address: u32, port: u32) -> SocketAddrV4 {
    SocketAddrV4::new(Ipv4Addr::from_bits(address), port as u16)
}

/// Call this first, with the address and the packet size from the bridge's welcome, and any number.
/// Returns where to put packets for `receive` and data for `send_datagram`.
#[unsafe(no_mangle)]
pub extern "C" fn start(address: u32, mtu: usize, seed: f64, now: f64) -> *mut u8 {
    std::panic::set_hook(Box::new(|info| {
        let text = info.to_string();
        page::panicked(text.as_ptr(), text.len());
    }));
    let address = Ipv4Addr::from_bits(address);
    let mut input = vec![0; mtu];
    let place = input.as_mut_ptr();
    let link = Link::new(JavaScript, address, mtu, seed.to_bits(), time(now));
    STARTED.set(Some(Started { link, input }));
    place
}

/// Handles a packet of the bridge that JavaScript has put into place.
#[unsafe(no_mangle)]
pub extern "C" fn receive(length: usize, now: f64) {
    with(|Started { link, input }| link.receive(&input[..length], time(now)));
}

/// Sends what is due, but not much more than `room` bytes. Returns when to call it again if nothing
/// else happens: a time, `Infinity` for never, or 0 for as soon as there is more room.
#[unsafe(no_mangle)]
pub extern "C" fn flush(now: f64, room: usize) -> f64 {
    match with(|started| started.link.flush(time(now), room)) {
        Next::WithRoom => 0.0,
        Next::At(at) => at.total_micros() as f64 / 1000.0,
        Next::Never => f64::INFINITY,
    }
}

/// Starts to open a connection. Returns its number, or 0 if there are too many already.
#[unsafe(no_mangle)]
pub extern "C" fn connect(address: u32, port: u32, now: f64) -> u32 {
    let to = endpoint(address, port);
    with(|started| started.link.connect(to, time(now)).unwrap_or(0))
}

/// Accepts connections that the bridge opens to this port of ours.
#[unsafe(no_mangle)]
pub extern "C" fn open_port(port: u32) {
    with(|started| started.link.open_port(port as u16));
}

#[unsafe(no_mangle)]
pub extern "C" fn close_port(port: u32) {
    with(|started| started.link.close_port(port as u16));
}

/// The bits in `tcp::state`.
#[unsafe(no_mangle)]
pub extern "C" fn state(id: u32) -> u32 {
    with(|started| started.link.state(id))
}

/// Our own port of a connection.
#[unsafe(no_mangle)]
pub extern "C" fn port(id: u32) -> u32 {
    with(|started| started.link.port(id).into())
}

/// Calls `take` with up to `most` bytes, if there are any.
#[unsafe(no_mangle)]
pub extern "C" fn tcp_read(id: u32, most: usize) {
    with(|started| {
        started
            .link
            .read(id, most, |data| page::take(data.as_ptr(), data.len()));
    });
}

/// Calls `give` if there is room, and returns how many bytes that gave.
#[unsafe(no_mangle)]
pub extern "C" fn tcp_write(id: u32) -> usize {
    with(|started| {
        started
            .link
            .write(id, |space| page::give(space.as_mut_ptr(), space.len()))
    })
}

/// Throws away what has arrived and what still will.
#[unsafe(no_mangle)]
pub extern "C" fn ignore(id: u32) {
    with(|started| started.link.ignore(id));
}

/// Nothing more will be written.
#[unsafe(no_mangle)]
pub extern "C" fn finish(id: u32) {
    with(|started| started.link.finish(id));
}

/// JavaScript is done with a connection, and will not use its number again. The connection breaks,
/// unless it is over.
#[unsafe(no_mangle)]
pub extern "C" fn release(id: u32) {
    with(|started| started.link.release(id));
}

/// Sends a UDP packet with data that JavaScript has put into place. Returns 0 if it is too large.
#[unsafe(no_mangle)]
pub extern "C" fn send_datagram(port: u32, address: u32, to_port: u32, length: usize) -> u32 {
    with(|Started { link, input }| {
        let to = endpoint(address, to_port);
        link.send_datagram(port as u16, to, &input[..length]).into()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ping(address: u32, ident: u32, seq: u32) {
    let to = Ipv4Addr::from_bits(address);
    with(|started| started.link.ping(to, ident as u16, seq as u16));
}
