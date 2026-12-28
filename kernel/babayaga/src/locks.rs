//! Locks on files. Programs use them to agree with each other: nothing stops
//! somebody who does not ask.
//!
//! There are two kinds, and they know nothing of each other. `flock` locks a whole
//! file, for an open file. `fcntl` locks ranges of bytes, for a process, or for an
//! open file with the commands that begin with F_OFD.

use crate::abi::*;
use crate::file_system::Node;
use crate::files::{FileTable, OpenFile};
use crate::mounts::Location;
use crate::sync::Lock;
use crate::thread::{Thread, current};
use crate::watchers::Watchers;
use crate::{Error, Result};
use alloc::vec::Vec;
use core::ptr;
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// The last byte that a file can have.
pub const LAST: u64 = i64::MAX as u64;

/// Who a lock belongs to: a process, known by its table of files, or an open file.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Owner(usize);

impl Owner {
    pub fn process(files: &FileTable) -> Self {
        Self(ptr::from_ref(files) as usize)
    }

    pub fn file(file: &OpenFile) -> Self {
        Self(ptr::from_ref(file) as usize)
    }
}

/// A lock on the bytes from `start` to `end`, both included.
#[derive(Clone, Copy)]
pub struct Range {
    pub owner: Owner,
    /// The number of the process, or -1 if the lock belongs to an open file.
    pub pid: i32,
    /// Nobody else can have a lock at the same time, also not for reading.
    pub is_exclusive: bool,
    pub start: u64,
    pub end: u64,
}

impl Range {
    fn conflicts_with(&self, other: &Range) -> bool {
        self.owner != other.owner
            && (self.is_exclusive || other.is_exclusive)
            && self.start <= other.end
            && other.start <= self.end
    }
}

#[derive(Clone, Copy)]
struct Whole {
    owner: Owner,
    is_exclusive: bool,
}

/// The device of a file, and its number there.
type Key = (u64, Node);

fn key_of(file: &Location) -> Key {
    (file.device(), file.node)
}

/// All locks on one file. There is only one of these while there are any.
struct Locks {
    file: Key,
    ranges: Vec<Range>,
    whole: Vec<Whole>,
}

/// A thread that waits for a range that somebody else has. Who that is can change while
/// it waits, so whoever wants to know that has to look it up.
struct Waiter {
    thread: &'static Thread,
    file: Key,
    wanted: Range,
}

struct Table {
    files: Vec<Locks>,
    /// To notice when processes wait for each other.
    waiting: Vec<Waiter>,
}

static TABLE: Lock<Table> = Lock::new(Table { files: Vec::new(), waiting: Vec::new() });

/// How many files have locks on ranges. Closing a file has to look for them, so it
/// should be quick to see that there are none.
static WITH_RANGES: AtomicU32 = AtomicU32::new(0);

/// Everybody who waits for a lock. There are rarely any, and never many.
static WATCHERS: Watchers = Watchers::NEW;

fn no_locks_left<T>(_: T) -> Error {
    Error(ENOLCK)
}

impl Table {
    /// Runs `act` with the locks of a file, and forgets the file if none are left.
    fn with<T>(&mut self, file: &Location, act: impl FnOnce(&mut Locks) -> T) -> Result<T> {
        let key = key_of(file);
        let index = match self.files.iter().position(|locks| locks.file == key) {
            Some(index) => index,
            None => {
                self.files.try_reserve(1).map_err(no_locks_left)?;
                self.files.push(Locks { file: key, ranges: Vec::new(), whole: Vec::new() });
                self.files.len() - 1
            }
        };
        let locks = &mut self.files[index];
        let had_ranges = !locks.ranges.is_empty();
        let result = act(locks);
        let has_ranges = !locks.ranges.is_empty();
        if !has_ranges && locks.whole.is_empty() {
            self.files.swap_remove(index);
        }
        match (had_ranges, has_ranges) {
            (false, true) => WITH_RANGES.fetch_add(1, SeqCst),
            (true, false) => WITH_RANGES.fetch_sub(1, SeqCst),
            _ => 0,
        };
        Ok(result)
    }

    /// Who has what a thread of this owner waits for.
    fn blocker_of(&self, owner: Owner) -> Option<Owner> {
        let waiter = self.waiting.iter().find(|waiter| waiter.wanted.owner == owner)?;
        let locks = self.files.iter().find(|locks| locks.file == waiter.file)?;
        locks.in_the_way_of(&waiter.wanted).map(|range| range.owner)
    }

    /// Would these two wait for each other, also if there are others in between?
    fn is_deadlock(&self, waiter: Owner, blocker: Owner) -> bool {
        let mut next = Some(blocker);
        // Linux gives up after ten steps too.
        for _ in 0..10 {
            match next {
                Some(owner) if owner == waiter => return true,
                Some(owner) => next = self.blocker_of(owner),
                None => return false,
            }
        }
        false
    }

    fn begin_wait(&mut self, file: &Location, wanted: Range) -> Result<()> {
        self.end_wait();
        self.waiting.try_reserve(1).map_err(no_locks_left)?;
        self.waiting.push(Waiter { thread: current(), file: key_of(file), wanted });
        Ok(())
    }

    fn end_wait(&mut self) {
        self.waiting.retain(|waiter| !ptr::eq(waiter.thread, current()));
    }
}

impl Locks {
    /// A lock that keeps somebody from getting a new one.
    fn in_the_way_of(&self, new: &Range) -> Option<&Range> {
        self.ranges.iter().find(|range| range.conflicts_with(new))
    }

    /// Takes a range away from its owner. What is left of a lock on either side stays.
    fn cut(&mut self, owner: Owner, start: u64, end: u64) -> Result<()> {
        // Cutting one lock in the middle makes two.
        self.ranges.try_reserve(1).map_err(no_locks_left)?;
        let mut index = 0;
        while index < self.ranges.len() {
            let old = self.ranges[index];
            if old.owner != owner || old.start > end || old.end < start {
                index += 1;
                continue;
            }
            self.ranges.swap_remove(index);
            if old.start < start {
                self.ranges.push(Range { end: start - 1, ..old });
            }
            if old.end > end {
                self.ranges.push(Range { start: end + 1, ..old });
            }
            // The new ones are behind the others, and do not overlap any more.
        }
        Ok(())
    }

    /// Adds a lock, and joins it with those of the same kind next to it.
    fn add(&mut self, mut new: Range) -> Result<()> {
        self.cut(new.owner, new.start, new.end)?;
        self.ranges.retain(|old| {
            let touches =
                old.end.checked_add(1) == Some(new.start) || new.end.checked_add(1) == Some(old.start);
            if old.owner != new.owner || old.is_exclusive != new.is_exclusive || !touches {
                return true;
            }
            new.start = new.start.min(old.start);
            new.end = new.end.max(old.end);
            false
        });
        self.ranges.push(new);
        Ok(())
    }
}

/// Finds a lock that is in the way of a new one, or one that the owner itself has there.
pub fn find(file: &Location, wanted: &Range, own: bool) -> Result<Option<Range>> {
    let is_wanted = |range: &&Range| match own {
        true => range.owner == wanted.owner && range.start <= wanted.end && wanted.start <= range.end,
        false => range.conflicts_with(wanted),
    };
    // Linux reports the first one in the file.
    TABLE
        .lock()
        .with(file, |locks| locks.ranges.iter().filter(is_wanted).min_by_key(|range| range.start).copied())
}

/// Locks a range, and waits for it if that is allowed.
pub fn lock(file: &Location, new: Range, can_wait: bool) -> Result<()> {
    let is_for_process = new.pid >= 0;
    let result = WATCHERS.wait(POLLIN, None, || {
        let mut table = TABLE.lock();
        let blocker = table.with(file, |locks| match locks.in_the_way_of(&new) {
            Some(blocker) => Ok(Some(blocker.owner)),
            None => locks.add(new).map(|_| None),
        })??;
        let Some(blocker) = blocker else { return Ok(Some(())) };
        if !can_wait {
            return Err(Error(EAGAIN));
        }
        if is_for_process {
            if table.is_deadlock(new.owner, blocker) {
                return Err(Error(EDEADLK));
            }
            table.begin_wait(file, new)?;
        }
        Ok(None)
    });
    if can_wait && is_for_process {
        TABLE.lock().end_wait();
    }
    // A lock that became one for reading may be what somebody waits for.
    WATCHERS.notify(POLLIN);
    result.map(drop)
}

pub fn unlock(file: &Location, owner: Owner, start: u64, end: u64) -> Result<()> {
    if WITH_RANGES.load(SeqCst) == 0 {
        return Ok(());
    }
    TABLE.lock().with(file, |locks| locks.cut(owner, start, end))??;
    WATCHERS.notify(POLLIN);
    Ok(())
}

/// A process has closed one of its numbers for a file. As POSIX says, all of its
/// locks on that file end, also if it has the file open a second time.
#[inline(always)]
pub fn closed(file: &Location, owner: Owner) {
    if WITH_RANGES.load(SeqCst) > 0 {
        let _ = unlock(file, owner, 0, LAST);
    }
}

/// `flock`. `None` unlocks the file.
pub fn lock_whole(file: &Location, owner: Owner, is_exclusive: Option<bool>, can_wait: bool) -> Result<()> {
    let result = WATCHERS.wait(POLLIN, None, || {
        let mut has_freed = false;
        let result = TABLE.lock().with(file, |locks| {
            let old = locks.whole.iter().position(|lock| lock.owner == owner);
            if let Some(index) = old {
                if Some(locks.whole[index].is_exclusive) == is_exclusive {
                    return Ok(Some(()));
                }
                // Changing the kind is not one step. Linux does the same.
                locks.whole.swap_remove(index);
                has_freed = true;
            }
            let Some(is_exclusive) = is_exclusive else { return Ok(Some(())) };
            if locks.whole.iter().any(|other| other.is_exclusive || is_exclusive) {
                return if can_wait { Ok(None) } else { Err(Error(EAGAIN)) };
            }
            locks.whole.try_reserve(1).map_err(no_locks_left)?;
            locks.whole.push(Whole { owner, is_exclusive });
            Ok(Some(()))
        })?;
        if has_freed {
            WATCHERS.notify(POLLIN);
        }
        result
    });
    result.map(drop)
}

/// An open file is being closed for good, and with it all locks that belong to it.
pub fn remove_all_of(file: &Location, owner: Owner) {
    let _ = TABLE.lock().with(file, |locks| {
        locks.ranges.retain(|range| range.owner != owner);
        locks.whole.retain(|lock| lock.owner != owner);
    });
    WATCHERS.notify(POLLIN);
}
