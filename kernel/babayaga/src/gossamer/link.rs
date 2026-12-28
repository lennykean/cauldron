//! A connection: two ends, each with a queue of what has arrived there.
//!
//! TCP and connected Unix sockets use this. They differ in what happens when one
//! side stops. Both sides change under one lock, so nobody ever sees half a
//! change.
//!
//! Small amounts are copied while the lock is held. For large ones that would keep
//! the other side waiting, so they are copied without it: a sender fills a new
//! packet before it takes the lock, and a receiver marks the first packet as its
//! own for that long.

use super::address::Endpoint;
use super::options::URGENT_INLINE;
use super::packet::{About, Packet, Queue};
use super::shared::Shared;
use super::socket::Socket;
use super::traffic::{self, Counter};
use super::unix;
use crate::abi::*;
use crate::file_system::{Input, Output, Time};
use crate::sync::{Guard, Lock, gap};
use crate::watchers::POLLRDHUP;
use crate::{Error, Result, host};
use core::mem::replace;
use core::sync::atomic::{AtomicI32, AtomicU32, Ordering::SeqCst};

/// The most to copy while holding the lock. This takes less than a microsecond.
const SMALL: usize = 4096;
/// The most to copy before the other side gets it. It can begin with one piece while the
/// sender copies the next.
const PIECE: usize = 128 << 10;
/// How much can wait on one side of a TCP connection at most, unless a program wants more.
const MOST_WAITING: usize = 6 << 20;

/// Everything that `poll` can report.
pub const ANYTHING: i32 = POLLIN | POLLOUT | POLLERR | POLLHUP | POLLRDHUP;

/// The two directions that a program can shut down.
pub const READING: u32 = 1;
pub const WRITING: u32 = 2;
pub const BOTH: u32 = READING | WRITING;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Rules {
    Tcp,
    UnixStream,
    /// Unix sockets of the type SOCK_SEQPACKET.
    UnixRecords,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Stage {
    /// The other side has not answered yet.
    Connecting,
    Open,
    /// The connection is gone. What has arrived before can still be read. Only for
    /// TCP: the end of a Unix socket stays open, with both directions shut.
    Over,
}

#[repr(C)]
pub struct End {
    /// What has arrived here.
    pub queue: Queue,
    /// How much may wait there. The buffers of the sender and the receiver together.
    pub limit: usize,
    /// The sender had to stop since the queue was empty the last time.
    was_full: bool,
    pub stage: Stage,
    /// The directions that no longer work, because of this side or the other one.
    pub shut: u32,
    /// TCP: the other side has said that it will not send any more.
    pub ended: bool,
    /// The program has closed the socket.
    pub is_closed: bool,
    /// The next call on the socket reports this, once.
    pub error: i32,
    /// Somebody copies out of the first packet without holding the lock.
    is_reading: bool,
    /// The byte that came with MSG_OOB, until a program takes it the same way. It is in
    /// the queue as well, in a packet of its own. No call reads over that place, and all
    /// but those with SO_OOBINLINE leave the byte out.
    urgent: Option<u8>,
}

impl End {
    fn new(stage: Stage, limit: usize) -> Self {
        Self {
            queue: Queue::EMPTY,
            limit,
            was_full: false,
            stage,
            shut: 0,
            ended: false,
            is_closed: false,
            error: 0,
            is_reading: false,
            urgent: None,
        }
    }

    /// Puts a packet into the queue. If it is an urgent byte, one that was there before
    /// becomes a part of the data. But with `skips`, it is left out if it is the next one to
    /// read. All this is as on Linux.
    fn push(&mut self, packet: Packet, skips: bool) {
        if packet.about.is_urgent {
            if skips && self.is_at_urgent() {
                self.queue.consume(1);
            }
            self.queue.forget_urgent();
            self.urgent = packet.data().first().copied();
        }
        self.queue.push(packet);
    }

    /// Is the urgent byte the next one?
    fn is_at_urgent(&mut self) -> bool {
        self.queue.first_with_data().is_some_and(|packet| packet.about.is_urgent)
    }

    pub fn take_error(&mut self) -> Result<()> {
        match replace(&mut self.error, 0) {
            0 => Ok(()),
            error => Err(Error(error)),
        }
    }

    /// The other side says that the connection does not exist.
    fn break_off(&mut self) {
        if self.stage != Stage::Over {
            self.error = if self.ended { EPIPE } else { ECONNRESET };
            self.stage = Stage::Over;
            self.shut = BOTH;
        }
    }
}

#[repr(C)]
pub struct Link {
    pub rules: Rules,
    /// A socket that is connected to itself has only the first end.
    is_circle: bool,
    /// For TCP: the address of each side.
    pub names: [Endpoint; 2],
    ends: Lock<[End; 2]>,
    /// Held by whoever has set `is_reading` for this end.
    reading: [Lock<()>; 2],
    /// The two sockets. They stay in memory as long as this does.
    pub sockets: [Shared<Socket>; 2],
    /// What each side has sent.
    pub counters: [Counter; 2],

    // The rest is for the picture of all connections. See traffic.rs.
    /// Different for every connection.
    pub id: u64,
    pub opened: Time,
    /// The numbers of the two containers. 0 is the outside.
    pub containers: [u32; 2],
    /// For a Unix socket: the name that the client has used.
    pub title: Option<Shared<unix::Name>>,
    /// Why there never was a connection, or 0.
    pub failure: AtomicI32,
    /// The port on the PC, if it came in through a published one.
    pub published: AtomicU32,
    /// What carries it to the outside, or from there. Only the host knows what the numbers mean. 0
    /// is nothing.
    pub through: AtomicU32,
}

/// Both sides have closed it.
impl Drop for Link {
    fn drop(&mut self) {
        traffic::note_end(self);
    }
}

impl Link {
    pub fn new(
        rules: Rules,
        stage: Stage,
        names: [Endpoint; 2],
        limits: [usize; 2],
        sockets: [Shared<Socket>; 2],
    ) -> Result<Shared<Link>> {
        let containers = sockets.each_ref().map(|socket| match socket.host {
            0 => socket.container.number(),
            _ => 0,
        });
        Self::between(containers, rules, stage, names, limits, sockets)
    }

    /// The same, but somebody else than the owners of the sockets counts as the two sides.
    pub fn between(
        containers: [u32; 2],
        rules: Rules,
        stage: Stage,
        names: [Endpoint; 2],
        limits: [usize; 2],
        sockets: [Shared<Socket>; 2],
    ) -> Result<Shared<Link>> {
        let title = sockets[1].state.lock().name.clone();
        let opened = host::now(CLOCK_REALTIME);
        Shared::new(Link {
            rules,
            is_circle: names[0] == names[1] && sockets[0].is(&sockets[1]) && rules == Rules::Tcp,
            names,
            ends: Lock::new(limits.map(|limit| End::new(stage, limit))),
            reading: [const { Lock::new(()) }; 2],
            sockets,
            counters: [const { Counter::NEW }; 2],
            id: traffic::next_number(opened),
            opened,
            containers,
            title,
            failure: AtomicI32::new(0),
            published: AtomicU32::new(0),
            through: AtomicU32::new(0),
        })
    }

    /// Does the socket on this side still have the connection?
    pub fn is_at(&self, index: usize) -> bool {
        self.sockets[index].side().is_some_and(|side| core::ptr::eq(&*side.link, self))
    }

    fn has_news(&self, end: &End) -> bool {
        // The last packet of a stream stays in the queue when it is empty.
        if self.rules == Rules::UnixRecords { end.queue.packets() > 0 } else { end.queue.bytes() > 0 }
    }

    fn used(&self, end: &End) -> usize {
        if self.rules == Rules::UnixRecords { end.queue.weight() } else { end.queue.bytes() }
    }

    /// How much a call can read now, without the urgent byte. For TCP.
    fn readable(&self, end: &End, is_inline: bool) -> usize {
        let is_next = end.queue.first().is_some_and(|packet| packet.about.is_urgent);
        end.queue.bytes() - usize::from(is_next && !is_inline)
    }

    /// Is there room for more, as `poll` sees it? That takes more than a few bytes,
    /// or two programs would take turns for every small piece. As on Linux.
    fn has_room(&self, end: &End) -> bool {
        match self.rules {
            Rules::Tcp => self.used(end) * 3 <= end.limit * 2,
            _ => self.used(end) * 4 <= end.limit,
        }
    }

    /// If a program reads all that there was, although the sender had to stop, both work
    /// quickly, but not at the same time. With more in the queue, they take turns less
    /// often. Linux does this too, for connections over long distances.
    fn let_more_wait(&self, end: &mut End) {
        if self.rules == Rules::Tcp && end.was_full && end.queue.bytes() == 0 {
            end.was_full = false;
            end.limit = end.limit.max((end.limit * 2).min(MOST_WAITING));
        }
    }
}

/// What came with the data that a program receives.
#[repr(C)]
pub struct Received {
    pub about: About,
    /// How many bytes there were. For a record that did not fit, this is more than
    /// the program got.
    pub len: usize,
    /// Files came with the data, so this must not go on with other data.
    is_complete: bool,
    /// Do not join data of different senders, for SO_PASSCRED.
    separates_senders: bool,
    /// Where looking begins, for SO_PEEK_OFF.
    pub skip: usize,
}

impl Received {
    pub fn new(separates_senders: bool) -> Self {
        Self { about: About::NOTHING, len: 0, is_complete: false, separates_senders, skip: 0 }
    }

    /// Does this data have to wait for the next call?
    fn is_unlike(&self, about: &About) -> bool {
        self.is_complete
            || self.separates_senders && self.len > 0 && self.about.credentials != about.credentials
    }
}

/// What to do with the data that is there.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Taking {
    Remove,
    /// For MSG_PEEK.
    Look,
}

/// One end of a connection, as a socket has it.
#[repr(C)]
pub struct Side {
    pub link: Shared<Link>,
    /// 0 for the side that connected, 1 for the one that accepted.
    pub index: usize,
}

impl Clone for Side {
    fn clone(&self) -> Self {
        Self { link: self.link.clone(), index: self.index }
    }
}

impl Side {
    fn other(&self) -> usize {
        if self.link.is_circle { self.index } else { 1 - self.index }
    }

    /// What has arrived at the other side and was not read there yet.
    pub fn unread_by_peer(&self) -> usize {
        self.link.used(&self.lock()[self.other()])
    }

    /// The socket that has this end.
    fn socket(&self) -> &Shared<Socket> {
        &self.link.sockets[self.index]
    }

    /// The connection from the other side.
    pub fn opposite(&self) -> Side {
        Side { link: self.link.clone(), index: self.other() }
    }

    pub fn lock(&self) -> Guard<'_, [End; 2]> {
        self.link.ends.lock()
    }

    /// The same, at a moment when nobody copies out of the first packet of this end. Only then
    /// may somebody take packets away.
    fn lock_to_take(&self) -> Guard<'_, [End; 2]> {
        loop {
            let ends = self.lock();
            if !ends[self.index].is_reading {
                return ends;
            }
            // Another thread is copying. It releases this when it is done.
            drop(ends);
            drop(self.link.reading[self.index].lock());
        }
    }

    pub fn peer(&self) -> &Shared<Socket> {
        &self.link.sockets[self.other()]
    }

    pub fn local_name(&self) -> Endpoint {
        self.link.names[self.index]
    }

    pub fn peer_name(&self) -> Endpoint {
        self.link.names[self.other()]
    }

    /// Tells the program that has this end. It must not hold the lock.
    fn tell(&self, events: i32) {
        self.socket().tell(events);
    }

    fn tell_peer(&self, events: i32) {
        self.peer().tell(events);
    }

    // --- Connecting ---------------------------------------------------------------

    /// Accepts the connection. Returns false if the other side has given up.
    pub fn open(&self) -> bool {
        let mut ends = self.lock();
        if ends.iter().any(|end| end.stage != Stage::Connecting) {
            return false;
        }
        ends.iter_mut().for_each(|end| end.stage = Stage::Open);
        drop(ends);
        self.tell_peer(ANYTHING);
        true
    }

    /// Makes the other side's attempt to connect fail.
    pub fn refuse(&self, error: i32) {
        let mut ends = self.lock();
        if ends[self.other()].stage != Stage::Connecting {
            return;
        }
        for end in ends.iter_mut() {
            end.stage = Stage::Over;
            end.shut = BOTH;
        }
        ends[self.other()].error = error;
        drop(ends);
        self.link.failure.store(error, SeqCst);
        self.tell_peer(ANYTHING);
    }

    // --- Sending ------------------------------------------------------------------

    /// Can this side send? Returns how much room there is, or `None` if the data
    /// would go nowhere. `has_sent` means that this call can still succeed.
    fn check_sending(&self, ends: &mut [End; 2], has_sent: bool) -> Result<Option<usize>> {
        let is_tcp = self.link.rules == Rules::Tcp;
        let other = &ends[self.other()];
        let room = other.limit.saturating_sub(self.link.used(other));
        let is_gone = other.is_closed || is_tcp && other.shut == BOTH;
        let end = &mut ends[self.index];
        let is_shut = end.shut & WRITING != 0;
        if has_sent && (is_shut || end.error != 0) {
            return Err(Error(EPIPE)); // Nobody sees this.
        }
        if !is_tcp && is_shut {
            return Err(Error(EPIPE));
        }
        end.take_error()?;
        if is_shut || !is_tcp && is_gone {
            return Err(Error(EPIPE));
        }
        if end.stage == Stage::Connecting {
            return Ok(Some(0));
        }
        Ok(if is_gone { None } else { Some(room) })
    }

    /// Sends as much of a stream as there is room for. Returns whether this is all
    /// that the call can do. `about` goes with the first piece. With `is_urgent`, the last
    /// byte is the urgent one.
    pub fn send(&self, from: &mut dyn Input, about: &mut Option<About>, is_urgent: bool) -> Result<bool> {
        let before = from.left();
        let result = self.send_pieces(from, about, is_urgent);
        let sent = before - from.left();
        if sent == 0 {
            return result;
        }
        self.link.counters[self.index].add(sent);
        if result.is_err() { Ok(true) } else { result }
    }

    fn send_pieces(&self, from: &mut dyn Input, about: &mut Option<About>, is_urgent: bool) -> Result<bool> {
        let before = from.left();
        loop {
            let mut ends = self.lock();
            let room = self.check_sending(&mut ends, from.left() < before)?;
            if from.left() == 0 {
                return Ok(true);
            }
            let Some(room) = room else {
                // Linux learns this from the answer to its packet. So this call
                // succeeds, and the next one fails.
                ends[self.index].break_off();
                ends[self.other()].break_off();
                drop(ends);
                from.advance(from.left());
                self.tell(ANYTHING);
                self.tell_peer(ANYTHING);
                return Ok(true);
            };
            let is_urgent_byte = is_urgent && from.left() == 1;
            let usual = from.left() - usize::from(is_urgent && !is_urgent_byte);
            let count = usual.min(room).min(PIECE);
            if count == 0 {
                ends[self.other()].was_full = true;
                return Ok(false);
            }
            if is_urgent_byte {
                drop(ends);
                let mut about = about.take().unwrap_or(About::NOTHING);
                about.is_urgent = true;
                self.deliver(Packet::with(from, about)?);
            } else if count <= SMALL && about.is_none() {
                let result = ends[self.other()].queue.append(from, count);
                drop(ends);
                self.tell_peer(POLLIN);
                result?;
            } else {
                drop(ends);
                let packet = Packet::for_stream(from, count, about.take().unwrap_or(About::NOTHING))?;
                self.deliver(packet);
            }
            if from.left() == 0 {
                return Ok(true);
            }
        }
    }

    /// Puts a packet into the other side's queue. If the connection has ended in the
    /// meantime, the packet is lost, as if it had been on its way.
    fn deliver(&self, packet: Packet) {
        let is_urgent = packet.about.is_urgent;
        let mut ends = self.lock();
        let other = &mut ends[self.other()];
        if other.is_closed || other.stage != Stage::Open {
            drop(ends);
            drop(packet);
            return;
        }
        other.push(packet, self.link.rules == Rules::Tcp && !self.peer().options.has(URGENT_INLINE));
        drop(ends);
        if is_urgent {
            self.peer().signal_urgent();
        }
        self.tell_peer(if is_urgent { POLLIN | POLLPRI } else { POLLIN });
    }

    /// Sends one record. Returns false if there is no room for more records.
    pub fn send_record(&self, from: &mut dyn Input, about: &mut Option<About>) -> Result<bool> {
        let mut ends = self.lock();
        ends[self.index].take_error()?;
        let room = self.check_sending(&mut ends, false)?;
        drop(ends);
        if room == Some(0) {
            return Ok(false);
        }
        let packet = Packet::with(from, about.take().unwrap_or(About::NOTHING))?;
        self.link.counters[self.index].add(packet.len());
        self.deliver(packet);
        Ok(true)
    }

    // --- Receiving ----------------------------------------------------------------

    /// Takes what has arrived, as far as it fits into `to`. Returns whether the call
    /// can end. `target` is how many bytes it wants at least.
    pub fn receive(
        &self,
        to: &mut dyn Output,
        target: usize,
        taking: Taking,
        received: &mut Received,
    ) -> Result<bool> {
        loop {
            let mut ends = self.lock_to_take();
            let end = &mut ends[self.index];
            if taking == Taking::Look {
                look_at_stream(&end.queue, self.socket().options.has(URGENT_INLINE), to, received)?;
                let has_enough = received.len >= target || received.is_complete;
                return if has_enough { Ok(true) } else { self.check_receiving(end, received.len) };
            }
            let Some(packet) = end.queue.first_with_data() else {
                return if received.len >= target || received.is_complete {
                    Ok(true)
                } else {
                    self.check_receiving(end, received.len)
                };
            };
            let is_urgent = packet.about.is_urgent;
            if to.room() == 0 || is_urgent && received.len > 0 || received.is_unlike(&packet.about) {
                return Ok(true);
            }
            if is_urgent {
                end.urgent = None;
                if !self.socket().options.has(URGENT_INLINE) {
                    self.consume(ends, 1, &mut Received::new(false));
                    continue;
                }
            }
            let count = packet.len().min(to.room());
            if count <= SMALL {
                to.write(&packet.data()[..count])?;
            } else {
                let data = core::ptr::from_ref(&packet.data()[..count]);
                end.is_reading = true;
                // It is free, or will be at once: whoever had it before has already
                // reset `is_reading`.
                let turn = self.link.reading[self.index].lock();
                drop(ends);
                gap();
                let result = to.write(unsafe { &*data });
                ends = self.lock();
                ends[self.index].is_reading = false;
                drop(turn);
                result?;
            }
            self.consume(ends, count, received);
        }
    }

    /// Takes the urgent byte, for MSG_OOB. This never waits.
    pub fn receive_urgent(&self, to: &mut dyn Output, taking: Taking) -> Result<usize> {
        let mut ends = self.lock();
        let end = &mut ends[self.index];
        let is_inline = self.socket().options.has(URGENT_INLINE);
        let byte = end.urgent.filter(|_| !is_inline).ok_or(Error(EINVAL))?;
        if taking == Taking::Remove {
            end.urgent = None;
        }
        drop(ends);
        let count = to.room().min(1);
        to.write(&[byte][..count])?;
        Ok(count)
    }

    /// Is the urgent byte the next one, for SIOCATMARK? Also if a program has taken it.
    pub fn is_at_urgent(&self) -> bool {
        self.lock()[self.index].is_at_urgent()
    }

    /// How many bytes the next call can receive, for FIONREAD.
    pub fn available(&self) -> usize {
        let end = &self.lock()[self.index];
        let before_urgent = match self.link.rules {
            Rules::Tcp if !self.socket().options.has(URGENT_INLINE) => end.queue.bytes_before_urgent(),
            _ => None,
        };
        before_urgent.unwrap_or(end.queue.bytes())
    }

    /// Removes data that was read from the first packet, with what came with it.
    fn consume(&self, mut ends: Guard<'_, [End; 2]>, count: usize, received: &mut Received) {
        let end = &mut ends[self.index];
        let mut is_whole = false;
        if let Some(packet) = end.queue.first_with_data() {
            is_whole = packet.len() == count;
            received.len += count;
            received.about.credentials = packet.about.credentials;
            if packet.about.files.count() > 0 {
                received.about.files = packet.about.files.take();
                received.is_complete = true;
            }
        }
        let had_room = self.link.has_room(end);
        end.queue.consume(count);
        self.link.let_more_wait(end);
        let is_news = self.is_news_for_sender(end, had_room, is_whole);
        drop(ends);
        if is_news {
            self.tell_peer(POLLOUT);
        }
    }

    /// Something was taken out of the queue. Does the sender have to know that there
    /// is room? With TCP, only if there was none before. A Unix socket says so for each
    /// whole packet, which matters for epoll with EPOLLET.
    fn is_news_for_sender(&self, end: &End, had_room: bool, is_whole: bool) -> bool {
        self.link.has_room(end) && (!had_room || is_whole && self.link.rules != Rules::Tcp)
    }

    /// There is not enough data. Returns true if there will be no more, or false if
    /// it is worth waiting. `len` is what the call already has.
    fn check_receiving(&self, end: &mut End, len: usize) -> Result<bool> {
        if len > 0 {
            return Ok(end.error != 0 || end.shut & READING != 0 || end.stage == Stage::Over);
        }
        if end.ended {
            return Ok(true);
        }
        end.take_error()?;
        if end.shut & READING != 0 {
            return Ok(true);
        }
        if end.stage == Stage::Over { Err(Error(ENOTCONN)) } else { Ok(false) }
    }

    /// Takes the next record. Returns false if there is none yet.
    pub fn receive_record(
        &self,
        to: &mut dyn Output,
        taking: Taking,
        received: &mut Received,
    ) -> Result<bool> {
        let mut ends = self.lock();
        let end = &mut ends[self.index];
        end.take_error()?;
        if taking == Taking::Look && end.queue.packets() > 0 {
            return look_at_record(&end.queue, to, received).map(|()| true);
        }
        let had_room = self.link.has_room(end);
        let Some(packet) = end.queue.pop() else { return Ok(end.shut & READING != 0) };
        let is_news = self.is_news_for_sender(end, had_room, true);
        drop(ends);
        if is_news {
            self.tell_peer(POLLOUT);
        }
        take_record(packet, to, received).map(|()| true)
    }

    // --- For the host, which copies by itself --------------------------------------

    /// The data that is next. It stays where it is until `skip`, because nobody else
    /// receives here.
    pub fn next_data(&self) -> Option<&'static [u8]> {
        let mut ends = self.lock();
        let packet = ends[self.index].queue.first_with_data()?;
        Some(unsafe { &*core::ptr::from_ref(packet.data()) })
    }

    pub fn skip(&self, len: usize) {
        self.consume(self.lock(), len, &mut Received::new(false));
    }

    /// How much can be sent now. Fails if nothing can be sent any more, or if nobody
    /// would get it.
    pub fn room(&self) -> Result<usize> {
        let mut ends = self.lock();
        self.check_sending(&mut ends, true)?.ok_or(Error(EPIPE))
    }

    /// Whether no more data comes, and if so, whether that is because the connection
    /// broke.
    pub fn has_ended(&self) -> Option<Result<()>> {
        let end = &mut self.lock()[self.index];
        let is_broken = end.error != 0 || end.stage == Stage::Over && !end.ended;
        if is_broken {
            return Some(Err(Error(ECONNRESET)));
        }
        (end.shut & READING != 0).then_some(Ok(()))
    }

    /// Sends a packet that the host has filled, whether or not there is room.
    pub fn send_packet(&self, packet: Packet) {
        self.link.counters[self.index].add(packet.len());
        self.deliver(packet);
    }

    // --- Ending -------------------------------------------------------------------

    /// The program will not read, or not write, any more.
    pub fn shut_down(&self, how: u32) {
        let mut ends = self.lock();
        self.shut(&mut ends, how);
        drop(ends);
        self.tell(ANYTHING);
        self.tell_peer(ANYTHING);
    }

    fn shut(&self, ends: &mut [End; 2], how: u32) {
        let end = &mut ends[self.index];
        let is_new = !end.shut & how;
        end.shut |= how;
        let (stage, ended) = (end.stage, end.ended);
        let other = &mut ends[self.other()];
        if self.link.rules != Rules::Tcp {
            // What one side does not read, the other one cannot write.
            other.shut |= (how & READING) << 1 | (how & WRITING) >> 1;
            return;
        }
        // With TCP, the other side only learns about the end of the data.
        if is_new & WRITING == 0 || stage != Stage::Open {
            return;
        }
        other.ended = true;
        other.shut |= READING;
        if ended {
            for end in ends {
                end.stage = Stage::Over;
                end.shut = BOTH;
            }
        }
    }

    /// The program has closed its socket. With `abort`, the other side gets an error
    /// and not just the end of the data.
    pub fn close(&self, abort: bool) {
        // Another thread can be receiving if the program disconnects the socket.
        let mut ends = self.lock_to_take();
        let abort = abort || self.link.has_news(&ends[self.index]);
        ends[self.index].is_closed = true;
        if self.link.rules != Rules::Tcp {
            let other = &mut ends[self.other()];
            other.shut = BOTH;
            if abort {
                other.error = ECONNRESET;
            }
        } else if abort || ends[self.index].stage != Stage::Open {
            // Also if the other side has not answered yet. Then it does not have to.
            if ends[self.index].stage != Stage::Over {
                ends[self.other()].break_off();
            }
            ends[self.index].stage = Stage::Over;
        } else {
            self.shut(&mut ends, BOTH);
        }
        // There can be files in it, and nobody may hold the lock when they are closed.
        let unread = ends[self.index].queue.take();
        drop(ends);
        self.tell_peer(ANYTHING);
        drop(unread);
    }

    /// Throws away what has arrived here.
    pub fn empty(&self) {
        // Not while this is locked, as above.
        let unread = self.lock_to_take()[self.index].queue.take();
        drop(unread);
    }

    /// Ends the connection for both sides, with an error for this one.
    pub fn abort(&self, error: i32) {
        let mut ends = self.lock();
        if ends[self.index].stage == Stage::Over {
            return;
        }
        ends[self.other()].break_off();
        let end = &mut ends[self.index];
        end.break_off();
        end.error = error;
        drop(ends);
        self.tell(ANYTHING);
        self.tell_peer(ANYTHING);
    }

    // --- Asking -------------------------------------------------------------------

    /// Does the connection exist, for `getpeername`? With TCP, that ends when both
    /// sides have ended it.
    pub fn is_connected(&self) -> bool {
        self.lock()[self.index].stage == Stage::Open
    }

    /// How much has to be there before `poll` reports it, SO_RCVLOWAT. If that is more
    /// than the sender can send, half of the room is enough.
    fn low_water(&self, end: &End) -> usize {
        let wanted = self.socket().options.low_water.load(SeqCst);
        (wanted as usize).min(end.limit / 2)
    }

    pub fn poll(&self) -> i32 {
        let ends = self.lock();
        let end = &ends[self.index];
        let mut events = 0;
        if end.error != 0 {
            events |= POLLERR;
        }
        if end.shut == BOTH || end.stage == Stage::Over {
            events |= POLLHUP;
        }
        if end.shut & READING != 0 {
            events |= POLLIN | POLLRDHUP;
        }
        let has_enough = || {
            let readable = self.link.readable(end, self.socket().options.has(URGENT_INLINE));
            readable > 0 && readable >= self.low_water(end)
        };
        if self.link.has_news(end) && (self.link.rules != Rules::Tcp || has_enough()) {
            events |= POLLIN;
        }
        if end.urgent.is_some() {
            events |= POLLPRI;
        }
        let can_write = match self.link.rules {
            Rules::Tcp => end.shut & WRITING != 0 || self.link.has_room(&ends[self.other()]),
            _ => self.link.has_room(&ends[self.other()]),
        };
        if can_write && end.stage != Stage::Connecting {
            events |= POLLOUT;
        }
        events
    }
}

/// Copies one record. What does not fit is lost, and `received.len` tells.
pub fn take_record(mut packet: Packet, to: &mut dyn Output, received: &mut Received) -> Result<()> {
    received.len = packet.len();
    received.about = replace(&mut packet.about, About::NOTHING);
    to.write(&packet.data()[..packet.len().min(to.room())])
}

/// Copies the first record of a queue, and leaves it there.
pub fn look_at_record(queue: &Queue, to: &mut dyn Output, received: &mut Received) -> Result<()> {
    let Some(packet) = queue.first() else { return Ok(()) };
    received.len = packet.len();
    received.about = packet.about.again()?;
    to.write(&packet.data()[..packet.len().min(to.room())])
}

/// Copies what is in a stream, and leaves it there. If the call already did this
/// and waited for more, it only copies what is new.
fn look_at_stream(
    queue: &Queue,
    urgent_is_inline: bool,
    to: &mut dyn Output,
    received: &mut Received,
) -> Result<()> {
    let mut skip = received.skip + received.len;
    queue.each_piece(|packet| {
        if packet.about.is_urgent {
            if received.len > 0 {
                return Ok(false);
            }
            if !urgent_is_inline {
                return Ok(true);
            }
        }
        if packet.len() <= skip {
            skip -= packet.len();
            return Ok(true);
        }
        if to.room() == 0 || received.is_unlike(&packet.about) {
            return Ok(false);
        }
        let data = &packet.data()[replace(&mut skip, 0)..];
        let count = data.len().min(to.room());
        to.write(&data[..count])?;
        received.len += count;
        received.about.credentials = packet.about.credentials;
        if packet.about.files.count() > 0 {
            received.about.files = packet.about.files.again()?;
            received.is_complete = true;
        }
        Ok(true)
    })
}
