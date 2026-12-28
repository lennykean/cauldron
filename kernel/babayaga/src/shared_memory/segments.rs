//! The segments of System V shared memory. They are part of the shared memory of the
//! container, and need no copy anywhere else.

use super::{Mapping, Owner, PAGE, Pages, Room, SharedMemory, State, address_of};
use crate::abi::{EINVAL, ENOMEM, EPERM};
use crate::clock;
use crate::program::Address;
use crate::system_v::{IPC_CREAT, IPC_PRIVATE, MAY_READ, MAY_RUN, MAY_WRITE, Rights};
use crate::thread::Thread;
use crate::users::{IPC_LOCK, User};
use crate::{Error, Result};

/// The most segments in a container.
pub const MOST_SEGMENTS: usize = 4096;
/// The longest one, and the most pages in all together. Linux has these limits, and here
/// there is no room for that anyway.
pub const LONGEST: u64 = u64::MAX - (1 << 24);

// Bits of the mode that programs can see, but not set.
/// Goes away when nobody has it attached any more.
const REMOVED: u32 = 0o1000;
const LOCKED: u32 = 0o2000;

// Flags of `shmget` and `shmat`.
const HUGE_PAGES: i32 = 0o4000;
const READ_ONLY: i32 = 0o10000;
const ROUND: i32 = 0o20000;
const REPLACE: i32 = 0o40000;
const RUN: i32 = 0o100000;

#[repr(C)]
pub struct Segment {
    pages: Pages,
    /// In bytes, as the program asked for it.
    size: u64,
    /// In seconds since 1970.
    attached: i64,
    detached: i64,
    changed: i64,
    creator: i32,
    /// Who attached or detached it last.
    last: i32,
}

/// `struct shmid64_ds`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Description {
    pub rights: Rights,
    pub size: u64,
    pub attached: i64,
    pub detached: i64,
    pub changed: i64,
    pub creator: i32,
    pub last: i32,
    pub uses: u64,
    unused: [u64; 2],
}

fn seconds() -> i64 {
    clock::date().div_euclid(clock::SECOND)
}

impl State {
    /// Somebody has one more mapping of a segment.
    pub(super) fn note_attaching(&mut self, id: i32, pid: i32) {
        if let Ok(object) = self.segments.get(id) {
            object.value.attached = seconds();
            object.value.last = pid;
        }
    }

    /// Somebody has ended a mapping of a segment.
    pub(super) fn after_detaching(&mut self, id: i32, pid: Option<i32>) {
        let Ok(object) = self.segments.get(id) else { return };
        object.value.detached = seconds();
        if let Some(pid) = pid {
            object.value.last = pid;
        }
        if object.rights.mode & REMOVED != 0 {
            self.remove_if_unused(id);
        }
    }

    fn remove_if_unused(&mut self, id: i32) -> bool {
        let Ok(object) = self.segments.get(id) else { return false };
        let pages = object.value.pages.clone();
        if self.space.most_uses(&pages) > 0 {
            return false;
        }
        self.segments.remove(id);
        self.space.free(&pages);
        true
    }

    fn describe(&mut self, id: i32, by_index: bool) -> Result<(i32, Description)> {
        let object = if by_index { self.segments.at(id)? } else { self.segments.get(id)? };
        let (id, rights) = (object.id, object.rights);
        let Segment { ref pages, size, attached, detached, changed, creator, last } = object.value;
        let uses = self.space.most_uses(pages) as u64;
        let unused = [0; 2];
        Ok((id, Description { rights, size, attached, detached, changed, creator, last, uses, unused }))
    }
}

impl SharedMemory {
    /// `shmget`.
    pub fn get_segment(&self, thread: &Thread, key: i32, size: u64, flags: i32) -> Result<i32> {
        self.tidy();
        let user = thread.process().user.get();
        let creator = thread.pid.get();
        // New memory is cleared first, because that can take too long to do it with the lock.
        let new =
            if self.will_create(key, flags) { self.memory_for(size, flags).map(Some) } else { Ok(None) };
        let mut state = self.state.lock();
        let State { space, segments, .. } = &mut *state;
        let fits = |segment: &Segment| if size <= segment.size { Ok(()) } else { Err(Error(EINVAL)) };
        let mut unused = new.as_ref().ok().cloned().flatten();
        let id = segments.find_or_create(&user, key, flags, MOST_SEGMENTS, fits, |id| {
            // If there was one a moment ago, the caller may as well have come later.
            let pages = new?.ok_or(Error(ENOMEM))?;
            space.give(&pages, Owner::Segment(id)).map_err(|_| Error(ENOMEM))?;
            unused = None;
            Ok(Segment { pages, size, attached: 0, detached: 0, changed: seconds(), creator, last: 0 })
        });
        if let Some(pages) = unused {
            space.free(&pages);
        }
        id
    }

    fn will_create(&self, key: i32, flags: i32) -> bool {
        let is_there = || self.state.lock().segments.iter().any(|object| object.rights.key == key);
        key == IPC_PRIVATE || flags & IPC_CREAT != 0 && !is_there()
    }

    fn memory_for(&self, size: u64, flags: i32) -> Result<Pages> {
        if size == 0 || size > LONGEST {
            return Err(Error(EINVAL));
        }
        // There are no huge pages, as on most machines.
        let count = u32::try_from(size.div_ceil(PAGE as u64)).ok().filter(|_| flags & HUGE_PAGES == 0);
        self.take(count.ok_or(Error(ENOMEM))?, Room::default(), Owner::Nobody)
    }

    /// `shmat`. All processes have a segment at the same address, so it cannot be anywhere else.
    pub fn attach(&self, thread: &Thread, memory: u32, id: i32, address: u64, flags: i32) -> Result<Address> {
        let page = PAGE as u64;
        let is_rounded = address.is_multiple_of(page) || flags & ROUND != 0;
        let address = address - address % page;
        if !is_rounded || address == 0 && flags & REPLACE != 0 {
            return Err(Error(EINVAL));
        }
        let user = thread.process().user.get();
        let mut wanted = if flags & READ_ONLY != 0 { MAY_READ } else { MAY_READ | MAY_WRITE };
        if flags & RUN != 0 {
            wanted |= MAY_RUN;
        }
        self.tidy();
        let mut state = self.state.lock();
        let object = state.segments.get(id)?;
        object.rights.check(&user, wanted)?;
        let pages = object.value.pages.clone();
        let place = address_of(pages.start);
        if address != 0 && (address != place.0 as u64 || state.has_mapping(memory, &pages)) {
            return Err(Error(EINVAL));
        }
        state.add(Mapping { memory, pages, can_store: true })?;
        state.note_attaching(id, thread.pid.get());
        Ok(place)
    }

    /// `shmdt`.
    pub fn detach(&self, thread: &Thread, memory: u32, address: u64) -> Result<()> {
        let pages = {
            let state = self.state.lock();
            let is_here = |pages: &Pages| address_of(pages.start).0 as u64 == address;
            let segment = state.segments.iter().find(|object| is_here(&object.value.pages));
            let pages = segment.ok_or(Error(EINVAL))?.value.pages.clone();
            if !state.has_mapping(memory, &(pages.start..pages.start + 1)) {
                return Err(Error(EINVAL));
            }
            pages
        };
        self.unmap(thread, memory, &pages);
        Ok(())
    }

    // --- shmctl ---------------------------------------------------------------------------

    /// Describes the segment with this ID, or with `by_index` this index. Also returns the ID.
    pub fn describe_segment(
        &self,
        user: &User,
        id: i32,
        by_index: bool,
        checks: bool,
    ) -> Result<(i32, Description)> {
        self.tidy();
        let (id, description) = self.state.lock().describe(id, by_index)?;
        if checks {
            description.rights.check(user, MAY_READ)?;
        }
        Ok((id, description))
    }

    /// The highest index of a segment, how many there are, and how many pages they have.
    pub fn segment_totals(&self) -> (i64, usize, u64) {
        let state = self.state.lock();
        let pages = state.segments.iter().map(|object| object.value.pages.len() as u64).sum();
        (state.segments.last_index(), state.segments.len(), pages)
    }

    pub fn change_segment(&self, user: &User, id: i32, rights: &Rights) -> Result<()> {
        let mut state = self.state.lock();
        let object = state.segments.owned(id, user)?;
        object.rights.change(rights)?;
        object.value.changed = seconds();
        Ok(())
    }

    pub fn remove_segment(&self, user: &User, id: i32) -> Result<()> {
        self.tidy();
        let mut state = self.state.lock();
        state.segments.owned(id, user)?;
        if !state.remove_if_unused(id) {
            // Whoever has the ID can still attach it, but nobody finds it by the key.
            let rights = &mut state.segments.get(id)?.rights;
            rights.mode |= REMOVED;
            rights.key = IPC_PRIVATE;
        }
        Ok(())
    }

    /// Keeps a segment from being swapped out. There is nothing to do, but it can be seen.
    pub fn lock_segment(&self, thread: &Thread, id: i32, is_locked: bool) -> Result<()> {
        let process = thread.process();
        let user = process.user.get();
        let mut state = self.state.lock();
        let rights = &mut state.segments.get(id)?.rights;
        if !user.can(IPC_LOCK) {
            let is_owner = user.euid == rights.uid || user.euid == rights.cuid;
            let limit = process.settings.lock().limits[crate::settings::limit::LOCKED_MEMORY].soft;
            if !is_owner || is_locked && limit == 0 {
                return Err(Error(EPERM));
            }
        }
        rights.mode = if is_locked { rights.mode | LOCKED } else { rights.mode & !LOCKED };
        Ok(())
    }

    /// For /proc/sysvipc/shm.
    pub fn each_segment(&self, mut each: impl FnMut(i32, Description)) {
        let mut state = self.state.lock();
        for index in 0..=state.segments.last_index() as i32 {
            if let Ok((id, description)) = state.describe(index, true) {
                each(id, description);
            }
        }
    }
}
