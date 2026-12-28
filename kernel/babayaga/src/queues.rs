//! POSIX message queues: files in `/dev/mqueue` that hold messages.
//!
//! A queue belongs to its file, and goes away when that has neither a name nor a user
//! left. Programs reach the files through calls of their own, which also work if
//! `/dev/mqueue` is not mounted. But they can open them like others too, and `cat` shows
//! how many bytes are waiting.

use crate::abi::*;
use crate::container::Container;
use crate::file_system::{Input, Time};
use crate::files::{FileTable, Special, SpecialKind};
use crate::generated::Text;
use crate::gossamer::packet::{About, Packet};
use crate::gossamer::shared::Shared;
use crate::gossamer::socket::Socket;
use crate::mounts::Location;
use crate::process::{self, Process};
use crate::program::Output;
use crate::settings::limit;
use crate::signals::{Origin, SI_MESGQ};
use crate::sync::Lock;
use crate::thread::{Thread, ThreadSet};
use crate::users::SYS_RESOURCE;
use crate::watchers::Watchers;
use crate::{Error, Result};
use alloc::boxed::Box;
use alloc::collections::VecDeque;
use alloc::sync::Arc;
use alloc::vec::Vec;
use core::cell::Cell;
use core::ptr;

/// Every priority is below this.
pub const PRIORITIES: u32 = 32_768;

/// How many queues a container can have, unless a program has the right to exceed this.
const MOST_QUEUES: usize = 256;

/// The size that Linux gives to the files, whatever is in them.
pub const FILE_SIZE: u64 = 80;

/// What a queue has room for.
#[derive(Clone, Copy)]
pub struct Room {
    pub messages: i64,
    /// The most bytes in one message.
    pub bytes: i64,
}

/// If a program does not ask for anything else. More needs a right.
const USUAL: Room = Room { messages: 10, bytes: 8192 };
/// The most with that right.
const MOST: Room = Room { messages: 65_536, bytes: 16 << 20 };

impl Room {
    fn fits(self, limits: Room) -> bool {
        (1..=limits.messages).contains(&self.messages) && (1..=limits.bytes).contains(&self.bytes)
    }

    /// What this counts for RLIMIT_MSGQUEUE: the data, and two structures of Linux for each
    /// message, although there are never more of the second one than priorities.
    fn weight(self) -> u64 {
        const STRUCTURE: i64 = 48;
        let structures = self.messages + self.messages.min(PRIORITIES as i64);
        (self.messages * self.bytes + structures * STRUCTURE) as u64
    }
}

// --- What all queues of a container share ---------------------------------------------------

#[repr(C)]
pub struct Queues(Lock<Counts>);

#[repr(C)]
struct Counts {
    /// The directory with their files.
    directory: Option<Location>,
    count: usize,
    /// The weight of the queues of each user who has some.
    users: Vec<(u32, u64)>,
}

impl Queues {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self = Self(Lock::new(Counts { directory: None, count: 0, users: Vec::new() }));

    pub fn set_directory(&self, directory: Location) {
        let old = self.0.lock().directory.replace(directory);
        drop(old);
    }

    pub fn directory(&self) -> Option<Location> {
        self.0.lock().directory.clone()
    }

    /// The container goes away. Without the lock, because the queues use it when they end.
    pub fn clear(&self) {
        let directory = self.0.lock().directory.take();
        drop(directory);
    }
}

/// The part of a queue in that.
struct Share {
    container: &'static Container,
    user: u32,
    weight: u64,
}

impl Share {
    /// Counts one more queue for a process.
    fn take(who: &Process, room: Option<Room>) -> Result<(Self, Room)> {
        let container = who.container();
        let has_right = who.can(SYS_RESOURCE);
        let limit = who.settings.lock().limits[limit::QUEUES].soft;
        let user = who.user.get().uid;
        let mut counts = container.queues.0.lock();
        if counts.count >= MOST_QUEUES && !has_right {
            return Err(Error(ENOSPC));
        }
        let room = room.unwrap_or(USUAL);
        if !room.fits(if has_right { MOST } else { USUAL }) {
            return Err(Error(EINVAL));
        }
        let weight = room.weight();
        let index = match counts.users.iter().position(|(other, _)| *other == user) {
            Some(index) => index,
            None => {
                counts.users.push((user, 0));
                counts.users.len() - 1
            }
        };
        let sum = counts.users[index].1 + weight;
        if sum > limit {
            return Err(Error(EMFILE));
        }
        counts.users[index].1 = sum;
        counts.count += 1;
        Ok((Self { container, user, weight }, room))
    }
}

impl Drop for Share {
    fn drop(&mut self) {
        let mut counts = self.container.queues.0.lock();
        counts.count -= 1;
        for (user, weight) in &mut counts.users {
            if *user == self.user {
                *weight -= self.weight;
            }
        }
        counts.users.retain(|(_, weight)| *weight > 0);
    }
}

// --- A queue --------------------------------------------------------------------------------

pub struct Queue {
    pub room: Room,
    state: Lock<State>,
    watchers: Watchers,
    _share: Share,
}

struct State {
    /// The next one is the first. Those with the same priority come in their order.
    messages: VecDeque<Message>,
    /// Threads that wait for one.
    receivers: ThreadSet,
    notice: Option<Notice>,
}

// All that changes is behind locks.
unsafe impl Send for Queue {}
unsafe impl Sync for Queue {}

pub struct Message {
    pub priority: u32,
    pub data: Vec<u8>,
}

/// Somebody wants to know once when there is a message again.
struct Notice {
    process: &'static Process,
    /// The structure may belong to another process one day.
    pid: i32,
    way: Way,
}

pub enum Way {
    Nothing,
    Signal {
        signal: i32,
        value: u64,
    },
    /// Bytes for a socket. A thread of the C library waits for them there.
    Bytes(Shared<Socket>, [u8; COOKIE]),
}

pub const COOKIE: usize = 32;

/// What the last byte says.
const ARRIVED: u8 = 1;
const REMOVED: u8 = 2;

impl Way {
    /// The number in `sigev_notify`.
    fn number(&self) -> i32 {
        match self {
            Way::Signal { .. } => 0,
            Way::Nothing => 1,
            Way::Bytes(..) => 2,
        }
    }

    fn send_bytes(self, what: u8) {
        let Way::Bytes(socket, mut bytes) = self else { return };
        bytes[COOKIE - 1] = what;
        let mut from: &[u8] = &bytes;
        if let Ok(packet) = Packet::with(&mut from as &mut dyn Input, About::NOTHING) {
            socket.deliver(packet);
        }
    }
}

impl Notice {
    /// There is a message, from this process.
    fn send(self, sender: &Process) {
        let Way::Signal { signal, value } = self.way else { return self.way.send_bytes(ARRIVED) };
        // Linux takes 0 as well, and then does nothing.
        if signal == 0 {
            return;
        }
        let uid = sender.user.get().uid;
        let origin = Origin { code: SI_MESGQ, pid: sender.pid.get(), uid, value, ..Origin::default() };
        let mut table = process::lock();
        if self.process.pid.get() == self.pid {
            let _ = table.send(self.process, None, signal, origin);
        }
    }
}

impl Queue {
    /// Creates an empty one for a process. Without `room`, it gets as much as most others.
    pub fn new(who: &Process, room: Option<Room>) -> Result<Arc<Self>> {
        let (share, room) = Share::take(who, room)?;
        let state = State { messages: VecDeque::new(), receivers: ThreadSet::EMPTY, notice: None };
        Ok(Arc::new(Self { room, state: Lock::new(state), watchers: Watchers::NEW, _share: share }))
    }

    pub fn count(&self) -> usize {
        self.state.lock().messages.len()
    }

    /// Adds a message, and waits if there is no room for it. `until` is a moment on the
    /// monotonic clock.
    pub fn send(&self, thread: &Thread, message: Message, can_wait: bool, until: Option<Time>) -> Result<()> {
        let message = Cell::new(Some(message));
        let sent = self.watchers.wait(POLLOUT, until, || {
            let mut state = self.state.lock();
            if state.messages.len() as i64 >= self.room.messages {
                return if can_wait { Ok(None) } else { Err(Error(EAGAIN)) };
            }
            state.messages.try_reserve(1).map_err(|_| Error(ENOMEM))?;
            if let Some(message) = message.take() {
                let place = state.messages.partition_point(|other| other.priority >= message.priority);
                state.messages.insert(place, message);
            }
            Ok(Some(state.news()))
        })?;
        let notice = sent.ok_or(Error(ETIMEDOUT))?;
        self.watchers.notify(POLLIN);
        if let Some(notice) = notice {
            notice.send(thread.process());
        }
        Ok(())
    }

    /// Takes the next message, and waits for one if there is none.
    pub fn receive(&self, thread: &Thread, can_wait: bool, until: Option<Time>) -> Result<Message> {
        let waits = Cell::new(false);
        let received = self.watchers.wait(POLLIN, until, || {
            let mut state = self.state.lock();
            if let Some(message) = state.messages.pop_front() {
                return Ok(Some(message));
            }
            if !can_wait {
                return Err(Error(EAGAIN));
            }
            state.receivers.insert(thread);
            waits.set(true);
            Ok(None)
        });
        if waits.get() {
            self.state.lock().receivers.remove(thread);
        }
        let message = received?.ok_or(Error(ETIMEDOUT))?;
        self.watchers.notify(POLLOUT);
        Ok(message)
    }

    /// Makes the calling process the one that gets to know about the next message in an
    /// empty queue.
    pub fn set_notice(&self, process: &'static Process, way: Way) -> Result<()> {
        let mut state = self.state.lock();
        if state.notice.is_some() {
            return Err(Error(EBUSY));
        }
        state.notice = Some(Notice { process, pid: process.pid.get(), way });
        Ok(())
    }

    /// The process with these files does not want to know any more.
    pub fn remove_notice(&self, files: &FileTable) {
        let is_own = |notice: &mut Notice| ptr::eq(&notice.process.files, files);
        let removed = self.state.lock().notice.take_if(is_own);
        if let Some(notice) = removed {
            notice.way.send_bytes(REMOVED);
        }
    }

    /// What `cat` shows.
    fn describe(&self) -> Text {
        let state = self.state.lock();
        let bytes: usize = state.messages.iter().map(|message| message.data.len()).sum();
        let (notify, signal, pid) = match &state.notice {
            Some(Notice { way: Way::Signal { signal, .. }, pid, .. }) => (0, *signal, *pid),
            Some(Notice { way, pid, .. }) => (way.number(), 0, *pid),
            None => (0, 0, 0),
        };
        let mut text = Text::new();
        text.put(format_args!(
            "QSIZE:{bytes:<10} NOTIFY:{notify:<5} SIGNO:{signal:<5} NOTIFY_PID:{pid:<6}\n"
        ));
        text
    }
}

impl State {
    /// After a new message: whom to tell. Nobody if somebody waits for it already, or if it
    /// is not the only one.
    fn news(&mut self) -> Option<Notice> {
        if self.messages.len() == 1 && self.receivers.is_empty() { self.notice.take() } else { None }
    }
}

// --- As an open file ------------------------------------------------------------------------

pub struct OpenQueue {
    pub queue: Arc<Queue>,
    /// How far somebody has read the description.
    position: Lock<usize>,
}

impl OpenQueue {
    pub fn new(queue: Arc<Queue>) -> &'static Self {
        Box::leak(Box::new(Self { queue, position: Lock::new(0) }))
    }
}

impl Special for OpenQueue {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Queue
    }

    fn read(&self, to: &mut Output, _can_wait: bool) -> Result<()> {
        let text = self.queue.describe();
        let mut position = self.position.lock();
        let rest = text.bytes().get(*position..).unwrap_or_default();
        let count = rest.len().min(to.room());
        to.write(&rest[..count])?;
        *position += count;
        Ok(())
    }

    fn poll(&self) -> i32 {
        let count = self.queue.count();
        let mut state = 0;
        if count > 0 {
            state |= POLLIN;
        }
        if (count as i64) < self.queue.room.messages {
            state |= POLLOUT;
        }
        state
    }

    fn watchers(&self) -> &Watchers {
        &self.queue.watchers
    }

    fn close(&'static self) {
        drop(unsafe { Box::from_raw(ptr::from_ref(self).cast_mut()) });
    }
}

/// The directory with the queues of a process.
pub fn directory_of(who: &Process) -> Result<Location> {
    who.container().queues.directory().ok_or(Error(ENOSYS))
}
