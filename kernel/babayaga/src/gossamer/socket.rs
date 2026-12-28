//! Sockets: what all kinds have in common, and waiting for them.
//!
//! What a call does depends on the kind of socket: see tcp.rs, udp.rs, unix.rs and
//! so on. A socket is one of two things. Either it has connections, then the
//! `phase` says how far it is and link.rs does the rest. Or it sends and receives
//! packets one by one, and has an `inbox` for them.
//!
//! The order for locks is: `state`, the ports of a network, a link or an inbox.
//! Nobody holds the `state` of two sockets. Only `accept` looks at the connections that
//! wait, while it holds the one of the socket that listens.

use super::address::Endpoint;
use super::chain::{ALL, Chain, Place};
use super::link::{
    ANYTHING, BOTH, Link, READING, Received, Rules, Side, Stage, Taking, look_at_record, take_record,
};
use super::options::{Options, PASS_CREDENTIALS, PEEK_FROM};
use super::packet::{About, Credentials, Packet, Queue, weight};
use super::ports::Seat;
use super::shared::{List, Shared};
use super::stack::Stack;
use super::{garbage, outside, ping, traffic, udp, unix};
use crate::abi::*;
use crate::container::Container;
use crate::file_system::{self, Time};
use crate::files::{Signals, Special, SpecialKind};
use crate::process;
use crate::program::{Input, Output};
use crate::sync::{Field, Lock};
use crate::thread::current;
use crate::watchers::{POLLRDHUP, POLLWRBAND, Watchers};
use crate::{Error, Result, attention};
use core::mem::replace;
use core::sync::atomic::{AtomicI32, AtomicU32, Ordering::SeqCst};

/// The size of a buffer that Linux uses if a program does not say anything.
pub const USUAL_BUFFER: usize = 212_992;

/// The family of addresses, with Linux's numbers.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Family {
    Unix = 1,
    Ip4 = 2,
    Ip6 = 10,
    Netlink = 16,
}

/// The type of a socket, with Linux's numbers.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Style {
    Stream = 1,
    Datagram = 2,
    Raw = 3,
    /// SOCK_SEQPACKET: with a connection, and with borders between messages.
    Records = 5,
}

/// Who carries out the calls.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Protocol {
    Unix,
    Tcp,
    Udp,
    Ping,
    Netlink,
}

/// How far a socket is that has connections.
#[repr(C, u32)]
pub enum Phase {
    /// It can still become anything.
    Idle,
    Listening(Listener),
    /// It has a connection, or tried to get one, or had one.
    Connected {
        side: Side,
        /// `connect` has returned how it went.
        is_reported: bool,
    },
}

#[repr(C)]
pub struct Listener {
    pub backlog: usize,
    /// Connections that `accept` will return.
    pub ready: List<Shared<Socket>>,
    /// Those that came when there were too many of them. The other side waits.
    pub waiting: List<Shared<Socket>>,
    /// What `shutdown` was called for. Only a Unix socket still listens after that.
    pub shut: u32,
}

/// What a socket is right now. Changes together.
#[repr(C)]
pub struct State {
    pub phase: Phase,
    /// As `getsockname` returns it, for TCP and UDP.
    pub local: Endpoint,
    /// For a socket without connections: where packets go if `send` has no address.
    pub remote: Option<Endpoint>,
    /// The same for Unix sockets.
    pub peer: Option<Shared<Socket>>,
    pub name: Option<Shared<unix::Name>>,
    /// Who connected to this, or who waited for the connection.
    pub peer_credentials: Credentials,
    /// Netlink: the number that stands for the address, and the groups.
    pub netlink: [u32; 2],
}

/// What has arrived at a socket without connections.
#[repr(C)]
pub struct Inbox {
    pub queue: Queue,
    /// What this socket sent and what did not arrive, for programs that want to know.
    pub lost: Queue,
    /// How much may be in the queue, as `weight` counts it.
    pub limit: usize,
    pub error: i32,
    pub shut: u32,
    /// The program has closed the socket.
    pub is_closed: bool,
    /// Unix sockets that send here, and wait for the queue to get shorter.
    pub senders: List<Shared<Socket>>,
}

impl Inbox {
    pub fn take_error(&mut self) -> Result<()> {
        match replace(&mut self.error, 0) {
            0 => Ok(()),
            error => Err(Error(error)),
        }
    }
}

#[repr(C)]
pub struct Socket {
    pub family: Family,
    pub style: Style,
    pub protocol: Protocol,
    /// Which one of the host's connections this is, or 0 if a program has it.
    pub host: u32,
    /// The container where it was created.
    pub container: &'static Container,
    /// The network of that container at the time. It counts, also if a program elsewhere got
    /// the socket.
    pub stack: &'static Stack,
    /// Different for every socket, for cookies and the like.
    pub number: u32,
    /// The number of the file that programs have open, or 0. The same as in
    /// `/proc/self/fd`, so that `netstat` finds out whose socket it is.
    file_number: AtomicU32,
    pub creator: Credentials,
    /// The process that has connected with it, or accepted it. Until then, its creator.
    user: AtomicI32,
    pub watchers: Watchers,
    pub options: Options,
    pub state: Lock<State>,
    pub inbox: Lock<Inbox>,
    /// Who waits for room in the queue of this socket. For Unix sockets.
    pub room: Watchers,
    pub seat: Seat,
    pub places: [Place; 3],
    /// Whether it is in the list of all sockets already. Set once.
    is_listed: Field<bool>,
    /// Who gets signals about it.
    owner: Lock<Signals>,
    pub mark: garbage::Mark,
}

/// The sockets of a network.
#[repr(transparent)]
pub struct All(pub Lock<Chain<ALL>>);

impl All {
    /// The next one after this, or the first one. Sockets that come or go in the
    /// meantime may be left out.
    pub fn next(&self, after: Option<&Socket>) -> Option<Shared<Socket>> {
        let list = self.0.lock();
        let mut rest = after.map_or(list.iter(), Chain::<ALL>::after);
        rest.find_map(|socket| unsafe { Shared::try_again(socket) })
    }
}

/// The last user is gone.
impl Drop for Socket {
    fn drop(&mut self) {
        self.release_port();
        if self.is_listed.get() {
            self.stack.sockets.0.lock().remove(self);
        }
    }
}

impl Socket {
    pub fn create(
        container: &'static Container,
        stack: &'static Stack,
        family: Family,
        style: Style,
        protocol: Protocol,
        creator: Credentials,
        host: u32,
    ) -> Result<Shared<Socket>> {
        static LAST_NUMBER: AtomicU32 = AtomicU32::new(1000);
        let none = if family == Family::Ip6 { Endpoint::NONE6 } else { Endpoint::NONE4 };
        let state = State {
            phase: Phase::Idle,
            local: none,
            remote: None,
            peer: None,
            name: None,
            peer_credentials: Credentials { pid: 0, uid: u32::MAX, gid: u32::MAX },
            netlink: [0; 2],
        };
        let inbox = Inbox {
            queue: Queue::EMPTY,
            lost: Queue::EMPTY,
            limit: USUAL_BUFFER,
            error: 0,
            shut: 0,
            is_closed: false,
            senders: List::EMPTY,
        };
        let socket = Shared::new(Socket {
            family,
            style,
            protocol,
            host,
            container,
            stack,
            number: LAST_NUMBER.fetch_add(1, SeqCst) + 1,
            file_number: AtomicU32::new(0),
            creator,
            user: AtomicI32::new(creator.pid),
            watchers: Watchers::NEW,
            options: Options::new(),
            state: Lock::new(state),
            inbox: Lock::new(inbox),
            room: Watchers::NEW,
            seat: Seat::NONE,
            places: [const { Place::NONE }; 3],
            is_listed: Field::new(false),
            owner: Lock::new(Signals::default()),
            mark: garbage::Mark::NONE,
        })?;
        stack.sockets.0.lock().insert(&socket);
        socket.is_listed.set(true);
        Ok(socket)
    }

    /// Does it send a stream of bytes over a connection?
    pub fn is_stream(&self) -> bool {
        self.style == Style::Stream
    }

    fn has_connections(&self) -> bool {
        matches!(self.style, Style::Stream | Style::Records)
    }

    /// Something has changed. Whoever waits for these events gets to know.
    pub fn tell(&self, events: i32) {
        if self.host != 0 { outside::note(self.host, events) } else { self.watchers.notify(events) }
    }

    /// The other side has sent an urgent byte. The owner gets this signal without O_ASYNC.
    pub fn signal_urgent(&self) {
        let Signals { owner, is_thread, .. } = *self.owner.lock();
        process::signal_owner(self.container, owner, is_thread, SIGURG);
    }

    /// The connection, if it has or had one.
    pub fn side(&self) -> Option<Side> {
        match &self.state.lock().phase {
            Phase::Connected { side, .. } => Some(side.clone()),
            _ => None,
        }
    }

    /// Whether programs of this container find it when they connect. What the host listens on is
    /// for one container only: another one that shares its network gets nothing of what is offered
    /// where people work, such as the way of an agent to the editor.
    pub fn answers(&self, container: &Container) -> bool {
        self.host == 0 || core::ptr::eq(self.container, container)
    }

    pub fn is_listening(&self) -> bool {
        matches!(self.state.lock().phase, Phase::Listening(_))
    }

    /// Tries something until it returns a value. Where it would have to wait but may
    /// not, or no longer, it fails with EAGAIN.
    fn wait_for<T>(
        &self,
        events: i32,
        can_wait: bool,
        attempt: impl FnMut() -> Result<Option<T>>,
    ) -> Result<T> {
        let timeout = self.options.timeout(events & POLLOUT != 0);
        wait_at(&self.watchers, events, can_wait, timeout, attempt)
    }

    /// Waits for something to read. The thread can leave its worker, see parking.rs.
    fn wait_long<T>(&self, can_wait: bool, mut attempt: impl FnMut() -> Result<Option<T>>) -> Result<T> {
        if !can_wait || self.options.timeout(false).is_some() {
            return self.wait_for(POLLIN, can_wait, attempt);
        }
        self.watchers.wait_long(POLLIN, None, &mut attempt)?.ok_or(Error(EAGAIN))
    }

    // --- Connections ----------------------------------------------------------------

    /// Creates both ends of a connection. The first one has to be idle.
    pub fn connect_to(
        this: &Shared<Socket>,
        other: &Shared<Socket>,
        rules: Rules,
        stage: Stage,
        names: [Endpoint; 2],
    ) -> Result<Side> {
        let limits = [buffer_between(other, this), buffer_between(this, other)];
        let link = Link::new(rules, stage, names, limits, [this.clone(), other.clone()])?;
        let side = Side { link, index: 0 };
        this.set_connected(side.clone(), false)?;
        other.set_connected(side.opposite(), true)?;
        Ok(side)
    }

    /// A new connection begins. What happened to the last one no longer matters.
    pub fn forget_past(&self) {
        let mut inbox = self.inbox.lock();
        inbox.error = 0;
        inbox.shut = 0;
    }

    /// Goes back to where the socket was before `connect_to`.
    pub fn forget_connection(&self) {
        let old = replace(&mut self.state.lock().phase, Phase::Idle);
        drop(old);
    }

    /// Remembers the connection of a socket that was idle.
    pub fn set_connected(&self, side: Side, is_reported: bool) -> Result<()> {
        let mut state = self.state.lock();
        if !matches!(state.phase, Phase::Idle) {
            return Err(Error(EISCONN));
        }
        state.local = side.local_name();
        state.phase = Phase::Connected { side, is_reported };
        Ok(())
    }

    /// Creates the socket for a connection to this one, which listens. It has the same
    /// options.
    pub fn create_other(&self) -> Result<Shared<Socket>> {
        let other = if self.host != 0 {
            outside::create(self.container, self.family, self.style, self.protocol)?
        } else {
            let Self { container, stack, family, style, protocol, creator, .. } = *self;
            Socket::create(container, stack, family, style, protocol, creator, 0)?
        };
        other.options.copy_from(&self.options);
        other.set_user(0);
        Ok(other)
    }

    /// `listen`. If the socket does so already, this only changes the backlog.
    pub fn start_listening(
        &self,
        backlog: i32,
        prepare: impl FnOnce(&mut State) -> Result<()>,
    ) -> Result<()> {
        // Linux also turns a negative number into the largest one.
        let backlog = (backlog as u32).min(super::MAX_BACKLOG) as usize;
        let mut state = self.state.lock();
        match &mut state.phase {
            Phase::Listening(listener) => {
                listener.backlog = backlog;
                drop(state);
                // There can be room now for somebody who waits.
                self.room.notify(POLLOUT);
                return Ok(());
            }
            Phase::Connected { .. } => return Err(Error(EINVAL)),
            Phase::Idle => {}
        }
        prepare(&mut state)?;
        let listener = Listener { backlog, ready: List::EMPTY, waiting: List::EMPTY, shut: 0 };
        state.phase = Phase::Listening(listener);
        Ok(())
    }

    /// Takes the first connection that is ready.
    pub fn accept(&self, can_wait: bool) -> Result<Shared<Socket>> {
        if !self.has_connections() {
            return Err(Error(EOPNOTSUPP));
        }
        self.wait_long(can_wait, || {
            let mut given_up = List::EMPTY;
            let mut state = self.state.lock();
            let Phase::Listening(listener) = &mut state.phase else { return Err(Error(EINVAL)) };
            let first = listener.ready.pop();
            if first.is_none() && listener.shut & READING != 0 {
                return Err(Error(if can_wait { EINVAL } else { EAGAIN }));
            }
            while listener.ready.len() <= listener.backlog {
                let Some(next) = listener.waiting.first() else { break };
                let is_wanted = next.side().is_some_and(|side| side.open());
                listener.waiting.pass_to(if is_wanted { &mut listener.ready } else { &mut given_up });
            }
            drop(state);
            if first.is_some() {
                self.room.notify(POLLOUT);
            }
            given_up.iter().for_each(|socket| socket.finish(true));
            Ok(first)
        })
    }

    /// Adds a connection to this listening socket. If `may_wait`, the other side
    /// waits when there are too many already, and otherwise this fails with EAGAIN.
    /// Fails with ECONNREFUSED if the socket does not listen any more.
    pub fn admit(&self, connection: &Shared<Socket>, side: &Side, may_wait: bool) -> Result<()> {
        let mut state = self.state.lock();
        let Phase::Listening(listener) = &mut state.phase else { return Err(Error(ECONNREFUSED)) };
        if listener.shut & READING != 0 {
            return Err(Error(ECONNREFUSED));
        }
        if listener.ready.len() > listener.backlog {
            return if may_wait { listener.waiting.push(connection.clone()) } else { Err(Error(EAGAIN)) };
        }
        listener.ready.push(connection.clone())?;
        side.opposite().open();
        drop(state);
        self.tell(POLLIN);
        Ok(())
    }

    /// Ends the attempt to connect, or waits for its end. `is_first` if this is the
    /// call that began it.
    pub fn finish_connecting(&self, can_wait: bool, is_first: bool) -> Result<()> {
        let result = self.wait_for(POLLOUT, can_wait, || {
            let mut state = self.state.lock();
            let Phase::Connected { side, is_reported } = &mut state.phase else {
                return Err(Error(ECONNABORTED));
            };
            let side = side.clone();
            let mut ends = side.lock();
            match ends[side.index].stage {
                Stage::Connecting => Ok(None),
                Stage::Open => {
                    *is_reported = true;
                    Ok(Some(()))
                }
                Stage::Over => {
                    let error = ends[side.index].take_error();
                    drop(ends);
                    let old = replace(&mut state.phase, Phase::Idle);
                    state.local.ip = self.seat.ip.get();
                    drop(state);
                    drop(old);
                    error?;
                    Err(Error(ECONNABORTED))
                }
            }
        });
        match result {
            Err(Error(EAGAIN)) => Err(Error(if is_first { EINPROGRESS } else { EALREADY })),
            result => result,
        }
    }

    /// The error of a call that needs a connection when there is none. A connection that
    /// the program itself broke off has left one behind.
    fn without_connection(&self, error: i32) -> Error {
        self.inbox.lock().take_error().err().unwrap_or(Error(error))
    }

    // --- Sending ----------------------------------------------------------------------

    /// Sends a stream over the connection. A call that has to wait sends everything,
    /// unless an error ends it. `from` tells how far it came. If a signal comes in between,
    /// `Thread::progress` does, and the call may go on from there. `is_urgent` is for MSG_OOB.
    pub fn send_stream(
        &self,
        from: &mut dyn file_system::Input,
        mut about: Option<About>,
        is_urgent: bool,
        can_wait: bool,
    ) -> Result<()> {
        let not_connected = if self.protocol == Protocol::Tcp { EPIPE } else { ENOTCONN };
        let side = self.side().ok_or_else(|| self.without_connection(not_connected))?;
        let thread = current();
        // What this call did before it was interrupted.
        let before = thread.progress.replace(0) as usize;
        from.advance(before);
        if before > 0 {
            about = None; // That went with the first part.
        }
        let total = from.left() + before;
        let result =
            self.wait_for(POLLOUT, can_wait, || Ok(side.send(from, &mut about, is_urgent)?.then_some(())));
        let sent = total - from.left();
        if result == Err(Error(EINTR)) {
            thread.progress.set(sent as u32);
            return Err(Error(EINTR));
        }
        if sent > 0 { Ok(()) } else { result }
    }

    /// Sends one record over the connection.
    pub fn send_record(&self, from: &mut dyn file_system::Input, about: About, can_wait: bool) -> Result<()> {
        let side = self.side().ok_or(Error(ENOTCONN))?;
        let mut about = Some(about);
        self.wait_for(POLLOUT, can_wait, || Ok(side.send_record(from, &mut about)?.then_some(())))
    }

    /// Puts a packet into the inbox. Returns false if it is full.
    pub fn deliver(&self, packet: Packet) -> bool {
        let mut inbox = self.inbox.lock();
        if inbox.queue.weight() + weight(packet.len()) > inbox.limit && inbox.queue.packets() > 0 {
            return false;
        }
        inbox.queue.push(packet);
        drop(inbox);
        self.tell(POLLIN);
        true
    }

    /// The next call on this socket fails.
    pub fn fail(&self, error: i32) {
        self.inbox.lock().error = error;
        self.tell(POLLERR);
    }

    /// The same, and the program can get back the packet that is the reason.
    pub fn fail_with(&self, packet: Packet, error: i32) {
        let mut inbox = self.inbox.lock();
        inbox.error = error;
        let has_room = inbox.lost.weight() + weight(packet.len()) <= inbox.limit;
        let rest = if has_room {
            inbox.lost.push(packet);
            None
        } else {
            Some(packet)
        };
        drop(inbox);
        drop(rest);
        self.tell(POLLERR);
    }

    // --- Receiving --------------------------------------------------------------------

    /// Receives from a stream. `wants_all` is for MSG_WAITALL. If a signal comes in before there
    /// is enough, it gets what there was. After a pause, the call goes on from there, and
    /// `Thread::progress` tells how much that was.
    pub fn receive_stream(
        &self,
        to: &mut dyn file_system::Output,
        taking: Taking,
        wants_all: bool,
        can_wait: bool,
    ) -> Result<Received> {
        let mut received = Received::new(self.options.has(PASS_CREDENTIALS));
        let room = to.room();
        let thread = current();
        // What this call got before it was interrupted.
        let before = thread.progress.replace(0) as usize;
        if taking == Taking::Remove && before > 0 {
            to.advance(before);
            received.len = before;
        }
        let Some(side) = self.side() else {
            if received.len > 0 {
                return Ok(received);
            }
            if self.protocol != Protocol::Tcp {
                return Err(Error(EINVAL));
            }
            let error = self.without_connection(ENOTCONN);
            let is_shut = self.inbox.lock().shut & READING != 0;
            return if is_shut && error == Error(ENOTCONN) { Ok(received) } else { Err(error) };
        };
        let low_water = self.options.low_water.load(SeqCst).max(1) as usize;
        // Whoever only looks at a Unix socket gets what is there, also with MSG_WAITALL.
        let waits_for_all = wants_all && (taking == Taking::Remove || self.protocol == Protocol::Tcp);
        let target = if waits_for_all { room } else { low_water.min(room) }.max(1);
        let peek_from = self.options.get(PEEK_FROM);
        if peek_from > 0 && taking == Taking::Look {
            received.skip = peek_from as usize;
        }
        let result =
            self.wait_long(can_wait, || Ok(side.receive(to, target, taking, &mut received)?.then_some(())));
        if result == Err(Error(EINTR)) {
            // With SO_PASSCRED, the rest could be from somebody else. Then it is for the next call.
            let ends = self.options.has(PASS_CREDENTIALS) || attention::has_news(thread);
            if received.len == 0 || !ends {
                thread.progress.set(received.len as u32);
                return Err(Error(EINTR));
            }
        }
        if received.len == 0 {
            result?;
        }
        if peek_from >= 0 {
            // The next look goes on where this one ended.
            let len = received.len as i32;
            let next = if taking == Taking::Look { peek_from + len } else { (peek_from - len).max(0) };
            self.options.set(PEEK_FROM, next);
        }
        Ok(received)
    }

    /// Takes the urgent byte, for MSG_OOB. Returns how much that was: 1, or 0 if there is no
    /// room for it.
    pub fn receive_urgent(&self, to: &mut dyn file_system::Output, taking: Taking) -> Result<usize> {
        self.side().ok_or(Error(EINVAL))?.receive_urgent(to, taking)
    }

    pub fn receive_record(
        &self,
        to: &mut dyn file_system::Output,
        taking: Taking,
        can_wait: bool,
    ) -> Result<Received> {
        let side = self.side().ok_or(Error(ENOTCONN))?;
        let mut received = Received::new(self.options.has(PASS_CREDENTIALS));
        self.wait_long(can_wait, || Ok(side.receive_record(to, taking, &mut received)?.then_some(())))?;
        Ok(received)
    }

    /// Takes the next packet out of the inbox.
    pub fn receive_packet(
        &self,
        to: &mut dyn file_system::Output,
        taking: Taking,
        can_wait: bool,
    ) -> Result<Received> {
        let mut received = Received::new(self.options.has(PASS_CREDENTIALS));
        self.wait_long(can_wait, || {
            let mut inbox = self.inbox.lock();
            inbox.take_error()?;
            if taking == Taking::Look && inbox.queue.packets() > 0 {
                return look_at_record(&inbox.queue, to, &mut received).map(Some);
            }
            let Some(packet) = inbox.queue.pop() else {
                // Linux does not report the end to a call that does not wait.
                return Ok((can_wait && inbox.shut & READING != 0).then_some(()));
            };
            let senders = inbox.senders.take();
            drop(inbox);
            self.room.notify(POLLOUT);
            senders.iter().for_each(|sender| sender.tell(POLLOUT));
            take_record(packet, to, &mut received).map(Some)
        })?;
        Ok(received)
    }

    /// Takes back a packet that did not arrive, for MSG_ERRQUEUE.
    pub fn receive_lost(&self, to: &mut dyn file_system::Output) -> Result<Received> {
        let mut inbox = self.inbox.lock();
        let packet = inbox.lost.pop().ok_or(Error(EAGAIN))?;
        // With the last one, the error counts as reported.
        inbox.error = inbox.lost.first().map_or(0, |next| next.about.error);
        drop(inbox);
        let mut received = Received::new(false);
        take_record(packet, to, &mut received)?;
        Ok(received)
    }

    // --- Ending -----------------------------------------------------------------------

    pub fn shut_down(&self, how: u32) -> Result<()> {
        if !self.has_connections() {
            return self.shut_inbox(how);
        }
        if self.is_listening() {
            return self.shut_listener(how);
        }
        let not_connected = if self.protocol == Protocol::Tcp { Err(Error(ENOTCONN)) } else { Ok(()) };
        let Some(side) = self.side() else {
            // TCP remembers this anyway.
            self.inbox.lock().shut |= how;
            self.tell(ANYTHING);
            return not_connected;
        };
        let stage = side.lock()[side.index].stage;
        match stage {
            Stage::Connecting => self.disconnect(),
            Stage::Open => side.shut_down(how),
            Stage::Over => return not_connected,
        }
        Ok(())
    }

    fn shut_listener(&self, how: u32) -> Result<()> {
        if self.family == Family::Unix {
            // What has come in already can still be accepted.
            if let Phase::Listening(listener) = &mut self.state.lock().phase {
                listener.shut |= how;
            }
            self.tell(ANYTHING);
            self.room.notify(ANYTHING);
        } else if how & READING != 0 {
            // TCP ignores the other direction.
            self.disconnect();
        }
        Ok(())
    }

    /// Makes the socket as it was before it connected or listened. It keeps its port.
    pub fn disconnect(&self) {
        if let Some(ports) = self.ports() {
            ports.lock().stop_receiving(self);
            outside::note_ports(self.container);
        }
        let old = self.take_phase();
        self.state.lock().local.ip = self.seat.ip.get();
        if let Phase::Connected { side, .. } = &old
            && side.lock()[side.index].stage != Stage::Over
        {
            self.inbox.lock().error = ECONNRESET;
        }
        self.end_phase(old, true);
        self.tell(ANYTHING);
        self.room.notify(ANYTHING);
    }

    fn shut_inbox(&self, how: u32) -> Result<()> {
        let is_connected = self.state.lock().remote.is_some() || self.family == Family::Unix;
        self.inbox.lock().shut |= how;
        self.tell(ANYTHING);
        // Whoever waits for room here will not get any.
        self.room.notify(ANYTHING);
        // Another thread may wait for room there, to send with this socket.
        let peer = self.state.lock().peer.clone();
        if let Some(peer) = peer {
            peer.room.notify(ANYTHING);
        }
        if is_connected { Ok(()) } else { Err(Error(ENOTCONN)) }
    }

    fn release_port(&self) {
        if let Some(ports) = self.ports() {
            let is_news = self.waits_on_port().is_some();
            ports.lock().release(self);
            if is_news {
                outside::note_ports(self.container);
            }
        }
    }

    /// The number of the protocol, if programs elsewhere can expect somebody at the
    /// port of this socket. That is not so for a UDP socket that got any port because
    /// it sent something.
    pub fn waits_on_port(&self) -> Option<u32> {
        let is_open = self.seat.port.get() != 0 && self.seat.is_open();
        match self.protocol {
            Protocol::Tcp if is_open => Some(6),
            Protocol::Udp if is_open && self.seat.is_chosen.get() => Some(17),
            _ => None,
        }
    }

    pub fn ports(&self) -> Option<&'static Lock<super::ports::Ports>> {
        match self.protocol {
            Protocol::Tcp => Some(&self.stack.tcp),
            Protocol::Udp => Some(&self.stack.udp),
            _ => None,
        }
    }

    /// Makes the socket idle. The caller has to end what it was before.
    fn take_phase(&self) -> Phase {
        traffic::count_ended(self.stack, || {
            let phase = replace(&mut self.state.lock().phase, Phase::Idle);
            let side = match &phase {
                Phase::Connected { side, .. } if side.link.rules == Rules::Tcp && self.host == 0 => {
                    Some(side.clone())
                }
                _ => None,
            };
            (phase, side)
        })
    }

    /// With `abort`, the other side of a connection gets an error.
    fn end_phase(&self, phase: Phase, abort: bool) {
        match phase {
            Phase::Idle => {}
            Phase::Connected { side, .. } => side.close(abort),
            Phase::Listening(listener) => {
                for connection in listener.waiting.iter() {
                    if let Some(side) = connection.side() {
                        side.refuse(ECONNREFUSED);
                    }
                    connection.finish(true);
                }
                for connection in listener.ready.iter() {
                    connection.finish(true);
                }
            }
        }
    }

    /// Nobody uses the socket any more. `abort` if a connection should break and not
    /// just end.
    pub fn finish(&self, abort: bool) {
        self.release_port();
        let phase = self.take_phase();
        let (peer, name) = {
            let mut state = self.state.lock();
            (state.peer.take(), state.name.take())
        };
        self.end_phase(phase, abort);
        let (queue, lost, senders) = {
            let mut inbox = self.inbox.lock();
            inbox.shut = BOTH;
            inbox.is_closed = true;
            (inbox.queue.take(), inbox.lost.take(), inbox.senders.take())
        };
        if self.protocol == Protocol::Udp {
            self.stack.groups.forget(self);
        }
        if self.family == Family::Unix {
            unix::finish(self, peer, name);
        }
        self.room.notify(ANYTHING);
        senders.iter().for_each(|sender| sender.tell(ANYTHING));
        drop(queue);
        drop(lost);
        if self.host != 0 {
            outside::forget(self.host);
        }
    }

    // --- Asking -----------------------------------------------------------------------

    /// The ID of the process that uses it, as its container sees it. 0 if there is none.
    pub fn user(&self) -> i32 {
        self.user.load(SeqCst)
    }

    pub fn set_user(&self, pid: i32) {
        self.user.store(pid, SeqCst);
    }

    pub fn file_number(&self) -> u32 {
        self.file_number.load(SeqCst)
    }

    /// Linux's number for the state of a TCP connection.
    pub fn connection_state(&self) -> u8 {
        let Some(side) = self.side() else { return if self.is_listening() { 10 } else { 7 } };
        let ends = side.lock();
        let end = &ends[side.index];
        match (end.stage, end.shut) {
            (Stage::Connecting, _) => 2,
            (Stage::Over, _) => 7,
            (Stage::Open, _) if end.ended => 8,        // CLOSE_WAIT
            (Stage::Open, shut) if shut & 2 != 0 => 5, // FIN_WAIT2
            (Stage::Open, _) => 1,
        }
    }

    /// The address of the socket, and the one that it is connected to.
    pub fn endpoints(&self) -> (Endpoint, Option<Endpoint>) {
        if let Some(side) = self.side() {
            return (side.local_name(), Some(side.peer_name()));
        }
        let state = self.state.lock();
        (state.local, state.remote)
    }

    /// What was sent and is still on its way, and what has arrived and was not read yet.
    /// For a socket that listens, that is the number of connections.
    pub fn waiting_bytes(&self) -> [usize; 2] {
        if let Phase::Listening(listener) = &self.state.lock().phase {
            return [0, listener.ready.len()];
        }
        match self.side() {
            Some(side) => [self.unsent(), side.lock()[side.index].queue.bytes()],
            None => [0, self.inbox.lock().queue.bytes()],
        }
    }

    /// How many bytes the next call can receive, for FIONREAD.
    pub fn available(&self) -> usize {
        match self.side() {
            Some(side) => side.available(),
            None => self.inbox.lock().queue.first().map_or(0, |packet| packet.len()),
        }
    }

    /// How much is still on its way, for SIOCOUTQ. With TCP, that ends when it is in the
    /// other side's buffer. With Unix sockets, somebody has to read it.
    pub fn unsent(&self) -> usize {
        let Some(side) = self.side() else { return unix::unread_by_peer(self) };
        let count = side.unread_by_peer();
        if self.protocol == Protocol::Tcp { count.saturating_sub(side.peer().receive_part()) } else { count }
    }

    /// Reads and resets the error of a socket, for SO_ERROR.
    pub fn take_error(&self) -> i32 {
        let result = match self.side() {
            Some(side) => side.lock()[side.index].take_error(),
            None => self.inbox.lock().take_error(),
        };
        result.err().map_or(0, |error| error.0)
    }

    /// The buffers have a new size.
    pub fn update_limits(&self) {
        if let Some(side) = self.side() {
            let peer = side.peer().clone();
            let limits = [buffer_between(&peer, self), buffer_between(self, &peer)];
            let mut ends = side.lock();
            ends[side.index].limit = limits[0];
            ends[1 - side.index].limit = limits[1];
            drop(ends);
            self.tell(POLLOUT);
            peer.tell(POLLOUT);
        }
        self.inbox.lock().limit = self.receive_buffer();
    }

    /// As `getsockopt` returns it: twice what the program asked for.
    pub fn receive_buffer(&self) -> usize {
        match self.options.receive_buffer.load(SeqCst) {
            0 if self.protocol == Protocol::Tcp => 131_072,
            0 => USUAL_BUFFER,
            size => size as usize,
        }
    }

    pub fn send_buffer(&self) -> usize {
        match self.options.send_buffer.load(SeqCst) {
            0 if self.protocol == Protocol::Tcp && self.side().is_some() => 2_626_560,
            0 if self.protocol == Protocol::Tcp => 16_384,
            0 => USUAL_BUFFER,
            size => size as usize,
        }
    }

    fn poll_phase(&self) -> i32 {
        let side = {
            let state = self.state.lock();
            match &state.phase {
                Phase::Connected { side, .. } => side.clone(),
                Phase::Listening(listener) => {
                    let ready = if listener.ready.len() > 0 { POLLIN } else { 0 };
                    let shut = if listener.shut & READING != 0 { POLLIN | POLLRDHUP } else { 0 };
                    let gone = if listener.shut == BOTH { POLLHUP } else { 0 };
                    return ready | shut | gone;
                }
                Phase::Idle => {
                    let inbox = self.inbox.lock();
                    let error = if inbox.error != 0 { POLLERR } else { 0 };
                    let shut = if inbox.shut & READING != 0 { POLLIN | POLLRDHUP } else { 0 };
                    return POLLOUT | POLLHUP | error | shut;
                }
            }
        };
        side.poll()
    }

    fn poll_inbox(&self) -> i32 {
        let (has_error, shut, has_packets) = {
            let inbox = self.inbox.lock();
            (inbox.error != 0 || inbox.lost.packets() > 0, inbox.shut, inbox.queue.packets() > 0)
        };
        let mut events = 0;
        if has_error {
            events |= POLLERR;
        }
        if shut & READING != 0 {
            events |= POLLRDHUP | POLLIN;
        }
        if shut == BOTH {
            events |= POLLHUP;
        }
        if has_packets {
            events |= POLLIN;
        }
        if self.family != Family::Unix || unix::can_send(self) {
            events |= POLLOUT | POLLWRBAND;
        }
        events
    }

    /// Closes the files in the messages that wait here.
    pub fn throw_messages_away(&self) {
        // Only after the lock is released, because the socket itself can be in there.
        let unread = self.inbox.lock().queue.take();
        drop(unread);
        if let Some(side) = self.side() {
            side.empty();
        }
    }

    /// Closes everything that this socket holds on to, but not the socket itself, and gives
    /// back its port. For what is left when a container is removed.
    pub fn empty(&self) {
        if let Some(ports) = self.ports() {
            ports.lock().release(self);
        }
        self.throw_messages_away();
        let connections = match &mut self.state.lock().phase {
            Phase::Listening(listener) => listener.ready.take(),
            _ => List::EMPTY,
        };
        connections.iter().for_each(|connection| connection.finish(true));
    }
}

/// How much can wait between a sender and a receiver. If a program asked for a
/// certain size, it gets that.
pub fn buffer_between(sender: &Socket, receiver: &Socket) -> usize {
    let sent = sender.options.send_buffer.load(SeqCst) as usize;
    if sender.protocol != Protocol::Tcp {
        // Only the sender counts, as on Linux.
        return if sent == 0 { USUAL_BUFFER } else { sent };
    }
    part_of(sent) + receiver.receive_part()
}

/// What one side adds to the buffer of a TCP connection.
fn part_of(size: usize) -> usize {
    if size == 0 { 512 << 10 } else { size / 2 }
}

impl Socket {
    fn receive_part(&self) -> usize {
        part_of(self.options.receive_buffer.load(SeqCst) as usize)
    }
}

/// Tries something until it returns a value, and waits in between until something
/// tells these watchers.
pub fn wait_at<T>(
    watchers: &Watchers,
    events: i32,
    can_wait: bool,
    timeout: Option<Time>,
    mut attempt: impl FnMut() -> Result<Option<T>>,
) -> Result<T> {
    // Most calls do not have to wait, and need no clock.
    if !can_wait || timeout.is_some() {
        let result = attempt()?;
        if !can_wait || result.is_some() {
            return result.ok_or(Error(EAGAIN));
        }
    }
    let until = current().deadline_after(timeout);
    let result = watchers.wait(events, until, attempt);
    if timeout.is_some() && matches!(result, Err(Error(EINTR))) {
        current().never_restarts.set(true);
    }
    result?.ok_or(Error(EAGAIN))
}

/// For `read`, `write`, `poll` and `close`.
impl Special for Socket {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Socket
    }

    fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        if to.room() == 0 {
            return Ok(());
        }
        self.receive(to, Taking::Remove, false, can_wait).map(|_| ())
    }

    fn write(&self, from: &mut Input, can_wait: bool) -> Result<()> {
        self.send(from, &super::Destination::Usual, About::NOTHING, can_wait)
    }

    fn poll(&self) -> i32 {
        if self.has_connections() { self.poll_phase() } else { self.poll_inbox() }
    }

    fn watchers(&self) -> &Watchers {
        &self.watchers
    }

    fn note_number(&self, number: u32) {
        self.file_number.store(number, SeqCst);
    }

    fn set_owner(&self, owner: Signals) {
        *self.owner.lock() = owner;
    }

    fn control(&self, request: u32, argument: i64) -> Result<i64> {
        super::control(self, request, argument)
    }

    fn close(&'static self) {
        self.file_number.store(0, SeqCst);
        // With SO_LINGER and a time of 0, closing breaks the connection.
        self.finish(self.protocol == Protocol::Tcp && self.options.linger.load(SeqCst) == 0);
        let (family, stack) = (self.family, self.stack);
        // The use that `files` had.
        drop(unsafe { Shared::take_back(self) });
        if family == Family::Unix {
            garbage::collect(stack);
        }
    }
}

impl Socket {
    /// Receives whatever kind of data this socket has.
    pub fn receive(
        &self,
        to: &mut dyn file_system::Output,
        taking: Taking,
        wants_all: bool,
        can_wait: bool,
    ) -> Result<Received> {
        match self.style {
            Style::Stream => self.receive_stream(to, taking, wants_all, can_wait),
            Style::Records => self.receive_record(to, taking, can_wait),
            _ => self.receive_packet(to, taking, can_wait),
        }
    }

    /// Sends data, or fails without sending anything. How much of it was sent can be
    /// seen in `from`.
    pub fn send(
        &self,
        from: &mut dyn file_system::Input,
        to: &super::Destination,
        about: About,
        can_wait: bool,
    ) -> Result<()> {
        match self.protocol {
            Protocol::Tcp => self.send_stream(from, None, about.is_urgent, can_wait),
            Protocol::Udp => udp::send(self, from, to, &about),
            Protocol::Unix => unix::send(self, current().process(), from, to, about, can_wait),
            Protocol::Ping => ping::send(self, from, to),
            Protocol::Netlink => super::netlink::send(self, from),
        }
    }
}
