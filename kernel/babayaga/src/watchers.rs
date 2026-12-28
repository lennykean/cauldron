//! Who wants to know when an open file becomes ready: threads in `poll`, in
//! `select` or in a call that waits for the file, and epoll sets.
//!
//! Every file that a program can wait for has a `Watchers`, and follows two rules:
//!
//! 1. Its `poll` says what is the case now, and does nothing else.
//! 2. After a change that `poll` may report, it calls `notify`. It does that for
//!    every change, also if `poll` would have reported the same before it: an
//!    edge-triggered epoll set reports each write to a pipe, and not only the
//!    first one.
//!
//! Nobody can miss a change. Whoever wants to know first adds itself here, and
//! looks at the file after that. Whoever changes the file does it the other way
//! around: first the change, then `notify`. So if `notify` came too early to find
//! somebody, then the change came before they looked, and they have seen it.

use crate::abi::*;
use crate::epoll::{EXCLUSIVE, Entry, Watching};
use crate::file_system::Time;
use crate::list;
use crate::sync::Lock;
use crate::thread::{Thread, ThreadSet, current};
use crate::{Error, Result, clock};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// Linux has more names for some events. Programs may ask for either.
pub const POLLRDNORM: i32 = 0x40;
pub const POLLRDBAND: i32 = 0x80;
pub const POLLWRNORM: i32 = 0x100;
pub const POLLWRBAND: i32 = 0x200;
/// The other side of a connection will not send any more.
pub const POLLRDHUP: i32 = 0x2000;

/// What `poll` reports whether or not a program asked for it.
pub const ALWAYS: i32 = POLLERR | POLLHUP;

/// What a thread waits for if it wants to write. Everything else counts as reading.
const WRITING: i32 = POLLOUT | POLLWRNORM | POLLWRBAND;

/// Adds the other names of the events that a file reported.
#[inline(always)]
pub const fn with_other_names(events: i32) -> i32 {
    let mut all = events;
    if events & POLLIN != 0 {
        all |= POLLRDNORM;
    }
    if events & POLLOUT != 0 {
        all |= POLLWRNORM;
    }
    all
}

#[repr(C)]
pub struct Watchers {
    /// Every event that somebody here waits for, and maybe others. 0 if there is
    /// nobody, which is the usual case: a change then only costs one look at this.
    wanted: AtomicU32,
    list: Lock<List>,
}

#[repr(C)]
struct List {
    readers: ThreadSet,
    writers: ThreadSet,
    /// Files in epoll sets. Those with EPOLLEXCLUSIVE are at the end.
    entries: list::List<Entry, Watching>,
}

impl Watchers {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self = Self {
        wanted: AtomicU32::new(0),
        list: Lock::new(List {
            readers: ThreadSet::EMPTY,
            writers: ThreadSet::EMPTY,
            entries: list::List::EMPTY,
        }),
    };

    /// Tells everybody who waits for one of these events that it may be the case.
    ///
    /// The caller may hold the lock of the file. It is faster not to, but the file
    /// must not go away in the meantime: when one side of it is being closed, only
    /// the lock keeps the other side from releasing all of it.
    #[inline(always)]
    pub fn notify(&self, events: i32) {
        let events = with_other_names(events);
        if self.wanted.load(SeqCst) & events as u32 != 0 {
            self.notify_all(events);
        }
    }

    #[inline(never)]
    fn notify_all(&self, events: i32) {
        let mut woken = ThreadSet::EMPTY;
        self.find(events, &mut woken);
        woken.wake();
    }

    /// Tells epoll sets, and adds the threads that have to wake up to `woken`. Then
    /// the caller can wake them after it has released its locks.
    pub fn find(&self, events: i32, woken: &mut ThreadSet) {
        let events = with_other_names(events);
        if self.wanted.load(SeqCst) & events as u32 == 0 {
            return;
        }
        let mut list = self.list.lock();
        // A thread that is woken adds itself again if it goes on waiting.
        let for_all = events & ALWAYS != 0;
        if for_all || events & !WRITING != 0 {
            woken.insert_all(list.readers.take());
        }
        if for_all || events & WRITING != 0 {
            woken.insert_all(list.writers.take());
        }
        for entry in list.entries.iter() {
            if entry.events() & events as u32 != 0 && entry.note(woken) && entry.events() & EXCLUSIVE != 0 {
                // One of these is enough. Next time, it is somebody else's turn.
                list.entries.remove(entry);
                list.entries.push(entry);
                break;
            }
        }
        self.update(&list);
    }

    /// Makes `notify` wake the thread, once. The caller has read `Thread::wakeups`
    /// before, looks at the file after this, and calls `remove` in the end.
    pub fn add(&self, thread: &Thread, events: i32) {
        let mut list = self.list.lock();
        if events & WRITING != 0 {
            list.writers.insert(thread);
        }
        if events & !WRITING != 0 || events & WRITING == 0 {
            list.readers.insert(thread);
        }
        self.wanted.fetch_or((events | ALWAYS) as u32, SeqCst);
    }

    pub fn remove(&self, thread: &Thread) {
        let mut list = self.list.lock();
        list.readers.remove(thread);
        list.writers.remove(thread);
        self.update(&list);
    }

    /// Forgets the events that nobody waits for any more. With many epoll sets, this
    /// is not worth the time.
    fn update(&self, list: &List) {
        if list.readers.is_empty() && list.writers.is_empty() {
            let first = list.entries.first();
            if first.is_none_or(|first| list.entries.last().is_some_and(|last| core::ptr::eq(first, last))) {
                self.wanted.store(first.map_or(0, Entry::events), SeqCst);
            }
        }
    }

    /// Tries something until it returns a value, and waits for one of the events
    /// in between. This is all that a file needs for its calls that wait. Fails with
    /// EINTR when a signal comes in, and returns `None` at a moment on the monotonic
    /// clock, if there is one.
    pub fn wait<T>(
        &self,
        events: i32,
        until: Option<Time>,
        attempt: impl FnMut() -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        self.wait_with(events, until, Thread::sleep_and_stay, attempt)
    }

    /// The same for calls that threads often wait in for long. The thread can leave its worker, see
    /// parking.rs. So nobody may miss anything about a call that has failed with EINTR.
    pub fn wait_long<T>(
        &self,
        events: i32,
        until: Option<Time>,
        attempt: impl FnMut() -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        self.wait_with(events, until, Thread::sleep_or_park_alone, attempt)
    }

    fn wait_with<T>(
        &self,
        events: i32,
        until: Option<Time>,
        sleep: fn(&'static Thread, u32, Option<Time>) -> bool,
        mut attempt: impl FnMut() -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        // Usually there is no need to wait.
        if let Some(value) = attempt()? {
            return Ok(Some(value));
        }
        let thread = current();
        loop {
            let seen = thread.wakeups();
            self.add(thread, events);
            let mut result = attempt();
            if matches!(result, Ok(None)) {
                if sleep(thread, seen, until) {
                    return Err(Error(EINTR));
                }
                result = attempt();
            }
            self.remove(thread);
            if !matches!(result, Ok(None)) {
                return result;
            }
            if thread.has_signal() {
                return Err(Error(EINTR));
            }
            if until.is_some_and(|until| clock::now() >= until) {
                return Ok(None);
            }
        }
    }

    /// The same without a limit of time. If it may not wait, it fails with EAGAIN.
    pub fn wait_or_fail<T>(
        &self,
        events: i32,
        can_wait: bool,
        mut attempt: impl FnMut() -> Result<Option<T>>,
    ) -> Result<T> {
        let result = if can_wait { self.wait(events, None, attempt)? } else { attempt()? };
        result.ok_or(Error(EAGAIN))
    }

    // --- For epoll sets ---------------------------------------------------------

    /// From here on, the entry gets to know what happens. Look at the file after this.
    pub fn add_entry(&self, entry: &Entry) {
        let mut list = self.list.lock();
        if entry.events() & EXCLUSIVE != 0 {
            list.entries.push(entry);
        } else {
            list.entries.push_first(entry);
        }
        self.wanted.fetch_or(entry.events(), SeqCst);
    }

    /// The entry has other events than before.
    pub fn change_entry(&self, entry: &Entry) {
        let _list = self.list.lock();
        self.wanted.fetch_or(entry.events(), SeqCst);
    }

    pub fn remove_entry(&self, entry: &Entry) {
        let mut list = self.list.lock();
        list.entries.remove(entry);
        self.update(&list);
    }

    /// The thing that these watchers are about goes away, although files that are
    /// open refer to it.
    pub fn end(&self) {
        let mut list = self.list.lock();
        while list.entries.pop().is_some() {}
        self.update(&list);
    }
}
