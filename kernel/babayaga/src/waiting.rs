//! Calls that wait for time to pass, for signals, or for one of several files.

use crate::abi::*;
use crate::clock::{self, Clock};
use crate::file_system::Time;
use crate::files::OpenFile;
use crate::process;
use crate::program::Address;
use crate::signals::{self, Origin, UNSTOPPABLE};
use crate::thread::Thread;
use crate::watchers::ALWAYS;
use crate::{Error, Result};
use alloc::vec::Vec;
use core::ops::Deref;
use core::ptr;

/// For wosix's `clock_nanosleep`.
pub fn sleep(thread: &'static Thread, clock: i32, flags: u32, time: Address, left: Address) -> Result<()> {
    if !matches!(clock, CLOCK_REALTIME | CLOCK_MONOTONIC) || flags & !TIMER_ABSTIME != 0 {
        return Err(Error(EINVAL));
    }
    let time = time.read::<Timespec>()?.nanoseconds()?;
    if flags & TIMER_ABSTIME == 0 {
        return sleep_for(thread, time, left);
    }
    sleep_until(thread, if clock == CLOCK_REALTIME { Clock::Date } else { Clock::Monotonic }, time)
}

/// Sleeps for a time. If a signal ends that earlier, writes how much is left.
pub fn sleep_for(thread: &'static Thread, time: Time, left: Address) -> Result<()> {
    let moment = thread.deadline(|| clock::now().saturating_add(time));
    let result = sleep_until(thread, Clock::Monotonic, moment);
    if result == Err(Error(EINTR)) {
        left.write_optional(&Timespec::from_nanoseconds((moment - clock::now()).max(0)))?;
    }
    result
}

pub fn sleep_until(thread: &'static Thread, clock: Clock, moment: Time) -> Result<()> {
    loop {
        let seen = thread.wakeups();
        let Some(next_look) = clock.next_look(moment) else { return Ok(()) };
        if thread.has_signal() || thread.sleep_or_park(seen, Some(next_look)) {
            return Err(Error(EINTR));
        }
    }
}

/// `sigtimedwait`: takes one of these signals, which the program usually blocks.
pub fn take_signal(thread: &'static Thread, wanted: u64, timeout: Option<Time>) -> Result<(i32, Origin)> {
    let wanted = wanted & !UNSTOPPABLE;
    let until = thread.deadline_after(timeout);
    loop {
        let seen = thread.wakeups();
        let is_over = until.is_some_and(|until| clock::now() >= until);
        let is_last = is_over || thread.has_signal();
        {
            // Whoever sends one of them from now on chooses this thread, if it says that it
            // waits. So it looks a last time in the same step in which it stops waiting:
            // otherwise a signal could be left that another thread would have taken.
            let _table = process::lock();
            let process = thread.process();
            let found = signals::next(&thread.pending, &process.signals.pending, wanted);
            thread.awaited.set(if is_last || found.is_some() { 0 } else { wanted });
            if let Some(signal) = found {
                let origin = process::take_signal(thread, process, signal);
                // Whoever has sent more of them until now has told only this thread.
                process.pass_on_signals(wanted);
                return Ok((signal, origin));
            }
        }
        if is_last {
            return Err(Error(if is_over { EAGAIN } else { EINTR }));
        }
        thread.sleep(seen, until);
    }
}

/// `sigsuspend`. The signal that ends this is handled at the end of the call, and
/// so is going back to the signals that were blocked before.
pub fn wait_for_signal(thread: &'static Thread, mask: u64) -> Result<i32> {
    thread.block_for_now(mask);
    loop {
        let seen = thread.wakeups();
        // The first process of nginx and of many others does nothing else.
        if thread.has_signal() || thread.sleep_or_park(seen, None) {
            return Err(Error(EINTR));
        }
    }
}

/// Makes a call while other signals are blocked than usual, if there is a mask.
pub fn with_mask<T>(
    thread: &'static Thread,
    mask: Option<u64>,
    call: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let Some(mask) = mask else { return call() };
    thread.block_for_now(mask);
    let result = call();
    // After a signal, its handler runs first. The kernel then goes back to the usual
    // mask by itself.
    if !matches!(result, Err(Error(EINTR))) {
        thread.block_as_before();
    }
    result
}

// --- Files --------------------------------------------------------------------

/// A list with this many times the same value.
pub fn list<T: Copy>(value: T, len: usize) -> Result<Vec<T>> {
    let mut list = Vec::new();
    list.try_reserve_exact(len).map_err(|_| Error(ENOMEM))?;
    list.resize(len, value);
    Ok(list)
}

/// A file that a call waits for.
#[derive(Clone, Copy)]
pub struct Item {
    /// Null if there is no such file. Then `found` stays as it is.
    file: *const OpenFile,
    fd: i32,
    /// What the program wants to know, and what ends the wait.
    wanted: i32,
    counts: i32,
    /// What is the case, out of what counts.
    pub found: i32,
}

/// The files that a call waits for. While this exists, nobody can close them for
/// good, even if another thread closes their numbers.
pub struct Items(Vec<Item>);

impl Items {
    /// Prepares a list that has nothing to report.
    pub fn new(len: usize) -> Result<Items> {
        list(Item { file: ptr::null(), fd: -1, wanted: 0, counts: 0, found: 0 }, len).map(Items)
    }

    /// Sets an item to the file with a number of the calling process. Each item can
    /// only be set once. Fails if there is no such file.
    pub fn set(&mut self, index: usize, thread: &Thread, fd: i32, wanted: i32, counts: i32) -> Result<()> {
        let file = thread.process().files.get(fd)?.keep();
        self.0[index] = Item { file, fd, wanted, counts, found: 0 };
        Ok(())
    }

    /// Waits until one of the files has something to report, or until a moment on the
    /// monotonic clock. Fills in `found`. Returns how many have something.
    ///
    /// As in Linux, a signal ends this even if the time is up.
    pub fn wait(&mut self, thread: &'static Thread, until: Option<Time>) -> Result<usize> {
        loop {
            let is_over = until.is_some_and(|until| clock::now() >= until);
            let seen = thread.wakeups();
            let (ready, registered) = self.look(thread, !is_over);
            let has_signal = thread.has_signal();
            if ready == 0 && !is_over && !has_signal && thread.sleep_or_park_alone(seen, until) {
                return Err(Error(EINTR));
            }
            for item in &self.0[..registered] {
                if let Some(watchers) = item.file().and_then(OpenFile::watchers) {
                    watchers.remove(thread);
                }
            }
            if ready > 0 {
                return Ok(ready);
            }
            if has_signal {
                return Err(Error(EINTR));
            }
            if is_over {
                return Ok(0);
            }
        }
    }

    /// Asks all files. Until one of them has something, makes them wake the thread
    /// when that changes. Returns how many have something, and how many items at the
    /// start of the list know about the thread.
    fn look(&mut self, thread: &Thread, will_wait: bool) -> (usize, usize) {
        let mut ready = 0;
        let mut registered = 0;
        for (index, item) in self.0.iter_mut().enumerate() {
            if let Some(file) = item.file() {
                if will_wait && ready == 0 {
                    if let Some(watchers) = file.watchers() {
                        watchers.add(thread, item.wanted);
                    }
                    registered = index + 1;
                }
                item.found = file.poll(item.wanted) & item.counts;
            }
            ready += (item.found != 0) as usize;
        }
        (ready, registered)
    }
}

impl Item {
    fn file(&self) -> Option<&'static OpenFile> {
        unsafe { self.file.as_ref() }
    }

    pub fn fd(&self) -> i32 {
        self.fd
    }
}

impl Deref for Items {
    type Target = [Item];
    fn deref(&self) -> &[Item] {
        &self.0
    }
}

impl Drop for Items {
    fn drop(&mut self) {
        self.0.iter().filter_map(Item::file).for_each(OpenFile::release);
    }
}

/// `poll` with everything that `ppoll` can do, but without the time that is left.
pub fn poll(
    thread: &'static Thread,
    list: Address,
    count: usize,
    timeout: Option<Time>,
    mask: Option<u64>,
) -> Result<i32> {
    if count > thread.process().files.limit() as usize {
        return Err(Error(EINVAL));
    }
    let place = |index: usize| list.add((index * size_of::<Pollfd>()) as u32);
    let mut items = Items::new(count)?;
    for index in 0..count {
        let Pollfd { fd, events, .. } = place(index).read()?;
        let events = events as i32;
        // A negative number has nothing to report.
        if fd >= 0 && items.set(index, thread, fd, events, events | ALWAYS).is_err() {
            items.0[index].found = POLLNVAL;
        }
    }
    let until = thread.deadline_after(timeout);
    let ready = with_mask(thread, mask, || items.wait(thread, until))?;
    for (index, item) in items.iter().enumerate() {
        const FOUND: usize = core::mem::offset_of!(Pollfd, revents);
        place(index).add(FOUND as u32).write(&(item.found as i16))?;
    }
    Ok(ready as i32)
}
