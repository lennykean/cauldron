//! One TCP connection. smoltcp speaks TCP with the bridge, which passes the data on.
//!
//! As in the bridge, each connection has its own small smoltcp interface with one socket. smoltcp
//! searches all sockets of an interface for every packet, so one shared interface would get slower
//! with each connection.

use std::net::{Ipv4Addr, SocketAddrV4};

use smoltcp::iface::{Config, Interface, PollResult, SocketHandle, SocketSet};
use smoltcp::phy::{self, Checksum, Device, DeviceCapabilities, Medium};
use smoltcp::socket::tcp::{Socket, SocketBuffer, State};
use smoltcp::time::{Duration, Instant};
use smoltcp::wire::{HardwareAddress, IpAddress, IpCidr};

use crate::buffers::Buffers;
use crate::link::Page;
use crate::window;

/// How long to wait for an answer while a connection opens. The bridge itself tries for a minute.
const OPEN_TIMEOUT: Duration = Duration::from_secs(75);
/// smoltcp has no reason to act sooner than this after it had nothing to do. Its shortest time limit
/// is one second.
const SHORTEST_WAIT: Duration = Duration::from_millis(10);

/// The other end, and our own port.
pub type Flow = (SocketAddrV4, u16);

/// What [`Connection::state`] says. `bridge-link.ts` has the same numbers.
pub mod state {
    /// The connection has opened. This stays set.
    pub const OPEN: u32 = 1;
    /// There is data to read.
    pub const DATA: u32 = 2;
    /// The other side has finished sending, and everything has been read.
    pub const END: u32 = 4;
    /// There is room for data to send.
    pub const ROOM: u32 = 8;
    /// The bridge has forgotten the connection. There may still be data to read.
    pub const OVER: u32 = 16;
    /// Above this bit is one of the numbers in `failure`, or 0.
    pub const FAILURE_SHIFT: u32 = 8;
}

/// Why a connection failed.
pub mod failure {
    pub const REFUSED: u32 = 1;
    pub const RESET: u32 = 2;
    pub const TIMED_OUT: u32 = 3;
    /// The code of the ICMP message is added to this.
    pub const UNREACHABLE: u32 = 16;
}

/// Who knows about a connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Owner {
    /// The bridge is opening it. The page will hear of it when it is open.
    Bridge,
    Page,
    /// The page does not want it any more. It is only kept until the bridge has been told.
    Nobody,
}

pub struct Connection {
    pub flow: Flow,
    pub owner: Owner,
    /// It waits for its turn to send.
    pub is_queued: bool,
    /// When smoltcp wants to act again, although nothing arrived.
    pub deadline: Option<Instant>,
    iface: Interface,
    sockets: SocketSet<'static>,
    handle: SocketHandle,
    buffers: Buffers,
    is_open: bool,
    /// The other side has finished sending.
    has_ended: bool,
    is_over: bool,
    failure: u32,
    /// Nobody will read what arrives.
    is_ignored: bool,
}

impl Connection {
    /// Starts to open a connection, or to answer one that the bridge opens.
    pub fn new(
        flow: Flow,
        owner: Owner,
        address: Ipv4Addr,
        mut buffers: Buffers,
        seed: u64,
        now: Instant,
        wire: &mut impl Device,
    ) -> Self {
        let mut config = Config::new(HardwareAddress::Ip);
        config.random_seed = seed;
        let mut iface = Interface::new(config, wire, now);
        iface.update_ip_addrs(|addresses| {
            // A prefix of 0 means that every address is directly connected.
            let address = IpCidr::new(IpAddress::Ipv4(address), 0);
            addresses.push(address).expect("the list was empty");
        });

        // SAFETY: `into_buffers` drops the socket before anybody else gets the buffers.
        let (receive, send) = unsafe { buffers.split() };
        let mut socket = Socket::new(SocketBuffer::new(receive), SocketBuffer::new(send));
        // The link loses nothing and is fast, so waiting to combine data or acknowledgements
        // would only add delay. `Link::flush` combines what comes at the same time.
        socket.set_nagle_enabled(false);
        socket.set_ack_delay(None);
        socket.set_timeout(Some(OPEN_TIMEOUT));
        let (remote, port) = flow;
        let local = (IpAddress::Ipv4(address), port);
        if owner == Owner::Page {
            let remote = (IpAddress::Ipv4(*remote.ip()), remote.port());
            socket
                .connect(iface.context(), remote, local)
                .expect("a new socket with addresses and ports can connect");
        } else {
            socket
                .listen(local)
                .expect("a new socket with a port can listen");
        }

        let mut sockets = SocketSet::new(Vec::with_capacity(1));
        let handle = sockets.add(socket);
        Connection {
            flow,
            owner,
            is_queued: false,
            deadline: None,
            iface,
            sockets,
            handle,
            buffers,
            is_open: false,
            has_ended: false,
            is_over: false,
            failure: 0,
            is_ignored: false,
        }
    }

    pub fn into_buffers(self) -> Buffers {
        drop(self.sockets);
        self.buffers
    }

    fn socket(&self) -> &Socket<'static> {
        self.sockets.get(self.handle)
    }

    fn socket_mut(&mut self) -> &mut Socket<'static> {
        self.sockets.get_mut(self.handle)
    }

    pub fn is_open(&self) -> bool {
        self.is_open
    }

    pub fn is_over(&self) -> bool {
        self.is_over
    }

    /// The bits in [`state`].
    pub fn state(&self) -> u32 {
        let socket = self.socket();
        let bit = |is_set: bool, bit: u32| if is_set { bit } else { 0 };
        bit(self.is_open, state::OPEN)
            | bit(socket.can_recv(), state::DATA)
            | bit(self.has_ended && !socket.can_recv(), state::END)
            | bit(socket.can_send(), state::ROOM)
            | bit(self.is_over, state::OVER)
            | self.failure << state::FAILURE_SHIFT
    }

    /// Handles a packet, which is in `wire`. `resets` says whether it breaks the connection.
    pub fn receive(&mut self, now: Instant, wire: &mut impl Device, resets: bool) {
        self.iface.poll_ingress_single(now, wire, &mut self.sockets);
        if self.is_ignored {
            self.ignore();
        }
        let socket = self.sockets.get_mut::<Socket>(self.handle);
        if !self.is_open && socket.may_send() {
            self.is_open = true;
            // From now on, silence is normal. If the bridge goes away, the WebSocket closes.
            socket.set_timeout(None);
        }
        match socket.state() {
            State::CloseWait | State::LastAck | State::Closing | State::TimeWait => {
                self.has_ended = true;
            }
            // smoltcp forgets the other end when a connection is over.
            State::Closed if socket.remote_endpoint().is_none() => self.end(match resets {
                false => 0,
                true if self.is_open => failure::RESET,
                true => failure::REFUSED,
            }),
            // The bridge gave up before the connection was open.
            State::Listen => self.end(failure::RESET),
            _ => {}
        }
    }

    fn end(&mut self, failure: u32) {
        self.is_over = true;
        self.failure = failure;
        self.deadline = None;
    }

    /// Sends the next packet. Returns false if there is nothing to send now. Do not call this when
    /// the connection is over.
    pub fn send(&mut self, now: Instant, wire: &mut impl Device) -> bool {
        if self.iface.poll_egress(now, wire, &mut self.sockets) == PollResult::SocketStateChanged {
            return true;
        }
        let socket = self.sockets.get::<Socket>(self.handle);
        match socket.state() {
            // Nothing arrived that ended it, so it was the time limit.
            State::Closed if socket.remote_endpoint().is_none() => self.end(failure::TIMED_OUT),
            // Waiting here guards against late packets on an unreliable network. This link delivers
            // everything in order, so it is enough that the last answer is out.
            State::TimeWait => self.end(0),
            _ => {
                let at = self.iface.poll_at(now, &self.sockets);
                self.deadline = at.map(|at| at.max(now + SHORTEST_WAIT));
            }
        }
        false
    }

    /// Lets `take` have up to `most` bytes of what has arrived.
    pub fn read(&mut self, most: usize, take: impl FnOnce(&[u8])) {
        // This only fails when there is nothing to read.
        let _ = self.socket_mut().recv(|data| {
            let count = data.len().min(most);
            take(&data[..count]);
            (count, ())
        });
    }

    /// Lets `give` fill some of the free space, and returns how much it did fill.
    pub fn write(&mut self, give: impl FnOnce(&mut [u8]) -> usize) -> usize {
        if !self.socket().can_send() {
            return 0;
        }
        self.socket_mut()
            .send(|space| {
                let count = give(space).min(space.len());
                (count, count)
            })
            .unwrap_or(0)
    }

    /// Throws away what has arrived and what still will.
    pub fn ignore(&mut self) {
        self.is_ignored = true;
        while self.socket().can_recv() {
            self.read(usize::MAX, |_| {});
        }
    }

    /// Nothing more will be written.
    pub fn finish(&mut self) {
        self.socket_mut().close();
    }

    /// Breaks the connection. The bridge hears of it when this gets to send.
    pub fn abort(&mut self) {
        self.socket_mut().abort();
    }

    /// The bridge has said that the connection cannot be opened.
    pub fn fail(&mut self, code: u8) {
        self.end(failure::UNREACHABLE + u32::from(code));
    }
}

/// The "network card" of a connection during one call: at most one packet in, and the way out.
pub struct Wire<'a, P> {
    pub received: Option<&'a [u8]>,
    pub page: &'a mut P,
    /// Room for one packet of the largest size.
    pub buffer: &'a mut [u8],
    /// How many bytes were sent.
    pub sent: usize,
}

impl<P: Page> Device for Wire<'_, P> {
    type RxToken<'a>
        = RxToken<'a>
    where
        Self: 'a;
    type TxToken<'a>
        = TxToken<'a, P>
    where
        Self: 'a;

    fn receive(&mut self, now: Instant) -> Option<(RxToken<'_>, TxToken<'_, P>)> {
        let packet = self.received.take()?;
        Some((RxToken(packet), self.transmit(now)?))
    }

    fn transmit(&mut self, _: Instant) -> Option<TxToken<'_, P>> {
        Some(TxToken {
            page: self.page,
            buffer: self.buffer,
            sent: &mut self.sent,
        })
    }

    fn capabilities(&self) -> DeviceCapabilities {
        let mut capabilities = DeviceCapabilities::default();
        capabilities.medium = Medium::Ip;
        capabilities.max_transmission_unit = self.buffer.len();
        // See `packet::read`.
        capabilities.checksum.ipv4 = Checksum::Tx;
        capabilities.checksum.tcp = Checksum::Tx;
        capabilities
    }
}

pub struct RxToken<'a>(&'a [u8]);

impl phy::RxToken for RxToken<'_> {
    fn consume<R, F: FnOnce(&[u8]) -> R>(self, f: F) -> R {
        f(self.0)
    }
}

pub struct TxToken<'a, P> {
    page: &'a mut P,
    buffer: &'a mut [u8],
    sent: &'a mut usize,
}

impl<P: Page> phy::TxToken for TxToken<'_, P> {
    fn consume<R, F: FnOnce(&mut [u8]) -> R>(self, length: usize, f: F) -> R {
        let packet = &mut self.buffer[..length];
        let result = f(packet);
        window::hold_back(packet);
        self.page.send(packet);
        *self.sent += length;
        result
    }
}
