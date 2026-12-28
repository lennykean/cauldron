//! Message queues.

use super::{IPC_NOWAIT, MAY_READ, MAY_WRITE, Rights, Table};
use crate::abi::{E2BIG, EAGAIN, EIDRM, EINVAL, ENOMEM, ENOMSG, EPERM};
use crate::clock;
use crate::program::Address;
use crate::sync::Lock;
use crate::thread::{Thread, ThreadSet, wait};
use crate::users::{SYS_RESOURCE, User};
use crate::{Error, Result};
use alloc::collections::VecDeque;
use alloc::vec::Vec;

/// The most bytes in a message.
pub const LONGEST: usize = 8192;
/// The most bytes in a queue, unless somebody with the right for that wants more.
pub const MOST_BYTES: u64 = 16_384;
pub const MOST_QUEUES: usize = 32_000;
/// The most bytes in all queues of a container. Linux has no such limit, but this is
/// memory of the kernel.
const MOST_IN_ALL: usize = 64 << 20;

// Flags of `msgrcv`.
/// Cuts off a message that is too long.
const NO_ERROR: i32 = 0o10000;
/// Any message but one of this type.
const EXCEPT: i32 = 0o20000;
/// Copies the message with this index, and leaves it in the queue.
const COPY: i32 = 0o40000;

/// Is this a copy? Then Linux first reads the buffer, although it needs nothing of it.
pub fn is_copy(flags: i32) -> Result<bool> {
    let is_wrong = flags & EXCEPT != 0 || flags & IPC_NOWAIT == 0;
    if flags & COPY != 0 && is_wrong { Err(Error(EINVAL)) } else { Ok(flags & COPY != 0) }
}

#[repr(C)]
struct Message {
    kind: i64,
    data: Vec<u8>,
}

#[repr(C)]
struct Queue {
    messages: VecDeque<Message>,
    /// How many bytes there are in all messages, and how many there can be.
    bytes: u64,
    most_bytes: u64,
    /// In seconds since 1970.
    sent: i64,
    received: i64,
    changed: i64,
    last_sender: i32,
    last_receiver: i32,
}

#[repr(C)]
struct State {
    queues: Table<Queue>,
    /// The size of all messages in all queues.
    bytes: usize,
    /// Who waits for a message, and who for room. Queues come and go, so these are for all of
    /// them.
    receivers: ThreadSet,
    senders: ThreadSet,
}

#[repr(C)]
pub struct Messages(Lock<State>);

/// `struct msqid64_ds`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Description {
    pub rights: Rights,
    pub sent: i64,
    pub received: i64,
    pub changed: i64,
    pub bytes: u64,
    pub count: u64,
    pub most_bytes: u64,
    pub last_sender: i32,
    pub last_receiver: i32,
    unused: [u64; 2],
}

fn seconds() -> i64 {
    clock::date().div_euclid(clock::SECOND)
}

/// Which messages `msgrcv` takes.
#[derive(Clone, Copy)]
enum Wanted {
    Any,
    Only(i64),
    AllBut(i64),
    /// The one with the lowest type, if that is not above this.
    LowestUpTo(i64),
    AtIndex(i64),
}

impl Wanted {
    fn new(kind: i64, flags: i32) -> Self {
        match kind {
            _ if flags & COPY != 0 => Wanted::AtIndex(kind),
            0 => Wanted::Any,
            ..0 => Wanted::LowestUpTo(kind.checked_neg().unwrap_or(i64::MAX)),
            _ if flags & EXCEPT != 0 => Wanted::AllBut(kind),
            _ => Wanted::Only(kind),
        }
    }

    fn find(self, messages: &VecDeque<Message>) -> Option<usize> {
        match self {
            Wanted::Any => (!messages.is_empty()).then_some(0),
            Wanted::Only(kind) => messages.iter().position(|message| message.kind == kind),
            Wanted::AllBut(kind) => messages.iter().position(|message| message.kind != kind),
            Wanted::LowestUpTo(kind) => {
                let lowest =
                    messages.iter().map(|message| message.kind).min().filter(|&lowest| lowest <= kind)?;
                messages.iter().position(|message| message.kind == lowest)
            }
            Wanted::AtIndex(index) => usize::try_from(index).ok().filter(|&index| index < messages.len()),
        }
    }
}

impl Queue {
    fn has_room(&self, len: usize) -> bool {
        self.bytes + len as u64 <= self.most_bytes && (self.messages.len() as u64) < self.most_bytes
    }

    fn describe(&self, rights: Rights) -> Description {
        Description {
            rights,
            sent: self.sent,
            received: self.received,
            changed: self.changed,
            bytes: self.bytes,
            count: self.messages.len() as u64,
            most_bytes: self.most_bytes,
            last_sender: self.last_sender,
            last_receiver: self.last_receiver,
            unused: [0; 2],
        }
    }
}

/// Copies bytes into memory of the kernel.
fn copy(from: &[u8]) -> Result<Vec<u8>> {
    let mut copy = Vec::new();
    copy.try_reserve_exact(from.len()).map_err(|_| Error(ENOMEM))?;
    copy.extend_from_slice(from);
    Ok(copy)
}

impl State {
    const EMPTY: Self =
        Self { queues: Table::EMPTY, bytes: 0, receivers: ThreadSet::EMPTY, senders: ThreadSet::EMPTY };
}

/// The error for a queue that was there before the caller slept.
fn gone(is_first_look: bool) -> impl Fn(Error) -> Error {
    move |error| if is_first_look { error } else { Error(EIDRM) }
}

impl Messages {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self = Self(Lock::new(State::EMPTY));

    /// Forgets everything.
    pub fn clear(&self) {
        let old = core::mem::replace(&mut *self.0.lock(), State::EMPTY);
        drop(old);
    }

    /// `msgget`.
    pub fn get(&self, user: &User, key: i32, flags: i32) -> Result<i32> {
        let mut state = self.0.lock();
        state.queues.find_or_create(
            user,
            key,
            flags,
            MOST_QUEUES,
            |_| Ok(()),
            |_| {
                Ok(Queue {
                    messages: VecDeque::new(),
                    bytes: 0,
                    most_bytes: MOST_BYTES,
                    sent: 0,
                    received: 0,
                    changed: seconds(),
                    last_sender: 0,
                    last_receiver: 0,
                })
            },
        )
    }

    /// `msgsnd`.
    pub fn send(
        &self,
        thread: &Thread,
        user: &User,
        id: i32,
        kind: i64,
        data: Vec<u8>,
        flags: i32,
    ) -> Result<()> {
        let len = data.len();
        let mut state = self.0.lock();
        let mut is_first_look = true;
        loop {
            let bytes = state.bytes;
            let object = state.queues.get(id).map_err(gone(is_first_look))?;
            object.rights.check(user, MAY_WRITE)?;
            let queue = &mut object.value;
            if queue.has_room(len) {
                if bytes + len > MOST_IN_ALL || queue.messages.try_reserve(1).is_err() {
                    return Err(Error(ENOMEM));
                }
                queue.messages.push_back(Message { kind, data });
                queue.bytes += len as u64;
                queue.sent = seconds();
                queue.last_sender = thread.pid.get();
                state.bytes += len;
                let receivers = state.receivers.take();
                drop(state);
                receivers.wake();
                return Ok(());
            }
            if flags & IPC_NOWAIT != 0 {
                return Err(Error(EAGAIN));
            }
            state = wait(state, ThreadSet::EMPTY, |state| &mut state.senders)?;
            is_first_look = false;
        }
    }

    /// `msgrcv`. Returns the type of the message, and its data.
    pub fn receive(
        &self,
        thread: &Thread,
        user: &User,
        id: i32,
        room: usize,
        kind: i64,
        flags: i32,
    ) -> Result<(i64, Vec<u8>)> {
        let wanted = Wanted::new(kind, flags);
        let mut state = self.0.lock();
        let mut is_first_look = true;
        loop {
            let object = state.queues.get(id).map_err(gone(is_first_look))?;
            object.rights.check(user, MAY_READ)?;
            let queue = &mut object.value;
            if let Some(index) = wanted.find(&queue.messages) {
                let message = &queue.messages[index];
                if message.data.len() > room && flags & NO_ERROR == 0 {
                    return Err(Error(E2BIG));
                }
                if flags & COPY != 0 {
                    return Ok((message.kind, copy(&message.data)?));
                }
                let Some(message) = queue.messages.remove(index) else { continue };
                queue.bytes -= message.data.len() as u64;
                queue.received = seconds();
                queue.last_receiver = thread.pid.get();
                state.bytes -= message.data.len();
                let senders = state.senders.take();
                drop(state);
                senders.wake();
                return Ok((message.kind, message.data));
            }
            if flags & IPC_NOWAIT != 0 {
                return Err(Error(ENOMSG));
            }
            state = wait(state, ThreadSet::EMPTY, |state| &mut state.receivers)?;
            is_first_look = false;
        }
    }

    // --- msgctl ---------------------------------------------------------------------------

    /// Describes the queue with this ID, or with `by_index` this index. Also returns the ID.
    pub fn describe(&self, user: &User, id: i32, by_index: bool, checks: bool) -> Result<(i32, Description)> {
        let mut state = self.0.lock();
        let object = if by_index { state.queues.at(id)? } else { state.queues.get(id)? };
        if checks {
            object.rights.check(user, MAY_READ)?;
        }
        Ok((object.id, object.value.describe(object.rights)))
    }

    /// The highest index of a queue, how many queues there are, and how many messages with how
    /// many bytes.
    pub fn totals(&self) -> (i64, usize, usize, usize) {
        let state = self.0.lock();
        let messages = state.queues.iter().map(|object| object.value.messages.len()).sum();
        (state.queues.last_index(), state.queues.len(), messages, state.bytes)
    }

    pub fn change(&self, user: &User, id: i32, new: &Description) -> Result<()> {
        let mut state = self.0.lock();
        let object = state.queues.owned(id, user)?;
        // Linux keeps this in an `int` on the way.
        let most_bytes = new.most_bytes as i32 as u32 as u64;
        if most_bytes > MOST_BYTES && !user.can(SYS_RESOURCE) {
            return Err(Error(EPERM));
        }
        object.rights.change(&new.rights)?;
        object.value.most_bytes = most_bytes;
        object.value.changed = seconds();
        self.wake_all(state);
        Ok(())
    }

    pub fn remove(&self, user: &User, id: i32) -> Result<()> {
        let mut state = self.0.lock();
        state.queues.owned(id, user)?;
        if let Some(queue) = state.queues.remove(id) {
            state.bytes -= queue.bytes as usize;
        }
        self.wake_all(state);
        Ok(())
    }

    /// Everybody has to look again, because they may not be allowed to wait any more.
    fn wake_all(&self, mut state: crate::sync::Guard<State>) {
        let mut woken = state.receivers.take();
        woken.insert_all(state.senders.take());
        drop(state);
        woken.wake();
    }

    /// For /proc/sysvipc/msg.
    pub fn each(&self, mut each: impl FnMut(i32, Description)) {
        let state = self.0.lock();
        for object in state.queues.iter() {
            each(object.id, object.value.describe(object.rights));
        }
    }
}

/// Reads the data of a message from the program.
pub fn read_data(from: Address, len: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    data.try_reserve_exact(len).map_err(|_| Error(ENOMEM))?;
    data.resize(len, 0);
    from.read_bytes(&mut data)?;
    Ok(data)
}
