//! Unix sockets that only wait in messages, where nobody can get at them any more.
//!
//! A socket that was sent to another one stays open until somebody receives it. If the way
//! there leads only through sockets that wait in the same way, such as through the socket
//! itself, all of them would stay for ever. So when a Unix socket is closed, this looks for
//! them and throws away their messages, which closes them. Linux does the same.
//!
//! Nobody has to stop for that. A program that holds a socket is one more user of it than
//! there are messages with it. So it is enough to count both, and then to follow the messages
//! from all sockets that have such users. Programs can send and close as they like in the
//! meantime. Only if somebody takes files out of a message, what was counted before may be
//! wrong, and this starts again. But once something is garbage, it stays that way.

use super::packet::Queue;
use super::shared::{List, Shared};
use super::socket::{Family, Socket};
use super::stack::Stack;
use crate::Result;
use crate::files::{OpenFile, SpecialKind};
use crate::sync::Field;
use core::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};

/// How often it starts again before it leaves this to the next socket that is closed.
const ATTEMPTS: usize = 10;
/// How often a thread looks because others have closed sockets in the meantime.
const ROUNDS: usize = 3;

/// How often somebody took files out of a message.
static TAKEN: AtomicU32 = AtomicU32::new(0);

/// Files leave a message. The queue is still locked.
pub fn note_taken() {
    TAKEN.fetch_add(1, SeqCst);
}

/// This file goes into a queue with a message. The queue is still locked.
pub fn note_sent(file: &OpenFile) {
    if let Some(socket) = unix_socket(file) {
        socket.stack.garbage.is_possible.store(true, SeqCst);
    }
}

/// What a network has for this.
#[repr(C)]
pub struct Collector {
    /// There may be sockets in messages.
    is_possible: AtomicBool,
    /// 0 while nobody looks, 1 while somebody does, and more if that is too early.
    wanted: AtomicU32,
}

impl Collector {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self = Self { is_possible: AtomicBool::new(false), wanted: AtomicU32::new(0) };
}

/// What a socket has for this. Only the thread that looks uses it.
#[repr(C)]
pub struct Mark {
    /// Is it one of those that the thread knows? New ones do not count yet.
    is_known: Field<bool>,
    /// The file of the socket if it is in any message, with a use of its own.
    file: Field<Option<&'static OpenFile>>,
    /// In how many messages it is.
    messages: Field<u32>,
    is_reachable: Field<bool>,
}

impl Mark {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NONE: Self = Self {
        is_known: Field::new(false),
        file: Field::new(None),
        messages: Field::new(0),
        is_reachable: Field::new(false),
    };

    /// Is there nobody but messages who has it?
    fn is_only_in_messages(&self) -> bool {
        self.file.get().is_some_and(|file| file.users() == self.messages.get() + 1)
    }
}

/// A Unix socket was closed. This may have been the way to others.
pub fn collect(stack: &Stack) {
    let Collector { is_possible, wanted } = &stack.garbage;
    if !is_possible.load(SeqCst) || wanted.fetch_add(1, SeqCst) > 0 {
        return;
    }
    for _ in 0..ROUNDS {
        let before = wanted.load(SeqCst);
        is_possible.store(false, SeqCst);
        // Without memory, it has to wait for the next time.
        if look(stack).unwrap_or(true) {
            is_possible.store(true, SeqCst);
        }
        // Closing what it found may have been the way to more.
        if wanted.compare_exchange(before, 0, SeqCst, SeqCst).is_ok() {
            return;
        }
    }
    wanted.store(0, SeqCst);
}

/// Closes what is garbage. Returns whether there were any sockets in messages.
fn look(stack: &Stack) -> Result<bool> {
    let mut sockets = List::EMPTY;
    let mut last: Option<Shared<Socket>> = None;
    while let Some(socket) = stack.sockets.next(last.as_deref()) {
        if socket.family == Family::Unix {
            sockets.push(socket.clone())?;
        }
        last = Some(socket);
    }
    let marks = || sockets.iter().map(|socket| &socket.mark);
    marks().for_each(|mark| mark.is_known.set(true));
    let mut result = Ok(true);
    for _ in 0..ATTEMPTS {
        let taken = TAKEN.load(SeqCst);
        let found = find_reachable(&sockets);
        let is_certain = TAKEN.load(SeqCst) == taken;
        if found.is_ok() && is_certain {
            let garbage = sockets.iter().filter(|socket| !socket.mark.is_reachable.get());
            garbage.for_each(|socket| socket.throw_messages_away());
        }
        result = found.map(|()| marks().any(|mark| mark.file.get().is_some()));
        marks().filter_map(|mark| mark.file.replace(None)).for_each(OpenFile::release);
        if result.is_err() || is_certain {
            break;
        }
    }
    marks().for_each(|mark| mark.is_known.set(false));
    result
}

/// Marks all sockets that a program can get at, now or by receiving others first.
fn find_reachable(sockets: &List<Shared<Socket>>) -> Result<()> {
    for Mark { messages, is_reachable, .. } in sockets.iter().map(|socket| &socket.mark) {
        messages.set(0);
        is_reachable.set(false);
    }
    for socket in sockets.iter() {
        each_sent(socket, |file, Mark { file: known, messages, .. }| {
            messages.set(messages.get() + 1);
            if known.get().is_none() {
                known.set(Some(file.share()));
            }
        });
    }
    let mut next = List::EMPTY;
    for socket in sockets.iter().filter(|socket| !socket.mark.is_only_in_messages()) {
        socket.mark.is_reachable.set(true);
        next.push(socket.clone())?;
    }
    while let Some(socket) = next.pop() {
        let mut result = Ok(());
        each_sent(&socket, |file, mark| {
            if !mark.is_reachable.replace(true)
                && let Some(socket) = unix_socket(file)
            {
                // It is in a message, so it exists.
                let push = next.push(unsafe { Shared::again(socket) });
                result = result.and(push);
            }
        });
        result?;
    }
    Ok(())
}

/// Calls `each` for all known sockets in the messages that wait for this one.
fn each_sent(socket: &Socket, mut each: impl FnMut(&'static OpenFile, &Mark)) {
    let mut look = |queue: &Queue| {
        for file in queue.iter().flat_map(|packet| packet.about.files.iter()) {
            // Another thread can look at those of another network right now.
            let is_ours = |sent: &&Socket| sent.stack.is(socket.stack);
            if let Some(sent) = unix_socket(file).filter(is_ours).filter(|sent| sent.mark.is_known.get()) {
                each(file, &sent.mark);
            }
        }
    };
    look(&socket.inbox.lock().queue);
    if let Some(side) = socket.side() {
        look(&side.lock()[side.index].queue);
    }
}

fn unix_socket(file: &OpenFile) -> Option<&Socket> {
    let special = file.special().filter(|special| special.kind() == SpecialKind::Socket)?;
    let socket: &Socket = unsafe { &*core::ptr::from_ref(special).cast() };
    (socket.family == Family::Unix).then_some(socket)
}
