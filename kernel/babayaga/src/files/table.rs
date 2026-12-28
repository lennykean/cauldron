//! The numbers of open files.

use super::{OpenFile, SpecialKind};
use crate::abi::*;
use crate::queues::OpenQueue;
use crate::sync::Lock;
use crate::{Error, Result, heap, locks};
use core::ops::Deref;
use core::ptr;

/// The most files that a process can have open, whatever its limit is.
pub const MAX_FILES: u32 = 1 << 20;

/// The table of a process starts with room for this many, and doubles.
const FIRST_SLOTS: usize = 32;

/// An open file that a call uses. It stays open until this goes away, even if
/// another thread of the process closes its number in the meantime.
pub struct InUse(&'static OpenFile);

impl InUse {
    /// Takes over one use of the file. When this goes away, it ends.
    pub fn new(file: &'static OpenFile) -> Self {
        InUse(file)
    }

    /// Passes the use on. Whoever gets it has to call `release` at some point.
    pub fn keep(self) -> &'static OpenFile {
        core::mem::ManuallyDrop::new(self).0
    }
}

impl Deref for InUse {
    type Target = OpenFile;

    #[inline(always)]
    fn deref(&self) -> &OpenFile {
        self.0
    }
}

impl Drop for InUse {
    #[inline(always)]
    fn drop(&mut self) {
        self.0.release();
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Slot {
    file: *const OpenFile,
    close_on_exec: bool,
}

const NO_FILE: Slot = Slot { file: ptr::null(), close_on_exec: false };

/// The open files of a process, by their numbers. All its threads use it, so it
/// has a lock. That is only held to look at the table or to change it, and never
/// while a file is opened, closed, read or written.
#[repr(C)]
pub struct FileTable(Lock<Slots>);

#[repr(C)]
struct Slots {
    /// In the kernel's heap. It grows when somebody needs a higher number.
    list: *mut Slot,
    count: usize,
    /// All numbers below this one are in use.
    first_free: usize,
    /// As set by RLIMIT_NOFILE.
    limit: u32,
}

impl Slots {
    fn all(&mut self) -> &mut [Slot] {
        if self.count == 0 {
            &mut []
        } else {
            unsafe { core::slice::from_raw_parts_mut(self.list, self.count) }
        }
    }

    #[inline(always)]
    fn get(&mut self, fd: i32) -> Result<&mut Slot> {
        if (fd as u32 as usize) < self.count {
            let slot = unsafe { &mut *self.list.add(fd as usize) };
            if !slot.file.is_null() {
                return Ok(slot);
            }
        }
        Err(Error(EBADF))
    }

    /// Makes sure that the list has this number.
    fn grow_to(&mut self, fd: usize) -> Result<()> {
        if fd >= self.limit as usize {
            return Err(Error(EMFILE));
        }
        if fd < self.count {
            return Ok(());
        }
        let count = (fd + 1).next_power_of_two().max(FIRST_SLOTS);
        let list = heap::allocate(count * size_of::<Slot>())?.cast::<Slot>();
        let new = unsafe { core::slice::from_raw_parts_mut(list, count) };
        new.fill(NO_FILE);
        new[..self.count].copy_from_slice(self.all());
        self.release_list();
        self.list = list;
        self.count = count;
        Ok(())
    }

    fn release_list(&mut self) {
        if self.count > 0 {
            heap::release(self.list.cast(), self.count * size_of::<Slot>());
            self.count = 0;
        }
    }

    /// The lowest free number from this one on. It can be too high for the limit.
    fn free_from(&mut self, start: usize) -> usize {
        let free = self.all().iter().skip(start).position(|slot| slot.file.is_null());
        free.map_or(self.count.max(start), |free| start + free)
    }

    /// Puts something in the lowest free place that is at least `from`.
    fn add(&mut self, slot: Slot, from: usize) -> Result<i32> {
        let start = from.max(self.first_free);
        let fd = self.free_from(start);
        self.grow_to(fd)?;
        self.all()[fd] = slot;
        if start == self.first_free {
            self.first_free = fd + 1;
        }
        Ok(fd as i32)
    }

    fn take(&mut self, fd: i32) -> Result<&'static OpenFile> {
        let slot = core::mem::replace(self.get(fd)?, NO_FILE);
        self.first_free = self.first_free.min(fd as usize);
        Ok(unsafe { &*slot.file })
    }
}

impl FileTable {
    /// Everything here is 0. Otherwise the process table, which is large, would be a part
    /// of the module.
    #[allow(clippy::declare_interior_mutable_const)] // Only used to create the process table.
    pub const EMPTY: Self =
        Self(Lock::new(Slots { list: ptr::null_mut(), count: 0, first_free: 0, limit: 0 }));

    /// Finds an open file. It cannot go away while the caller uses it. This is not for
    /// files that were opened with O_PATH.
    #[inline(always)]
    pub fn get(&self, fd: i32) -> Result<InUse> {
        let file = self.get_any(fd)?;
        if file.is_only_place() { Err(Error(EBADF)) } else { Ok(file) }
    }

    /// Finds an open file, for the few calls that also work with one that was opened
    /// with O_PATH. They use its place in the tree, and not its contents.
    #[inline(always)]
    pub fn get_any(&self, fd: i32) -> Result<InUse> {
        let mut slots = self.0.lock();
        let file = unsafe { &*slots.get(fd)?.file };
        Ok(InUse(file.share()))
    }

    /// Fails if no number is free. Whoever opens a file asks this first. Otherwise it could
    /// create a file, and then have no number for it.
    pub fn check_room(&self) -> Result<()> {
        let mut slots = self.0.lock();
        let start = slots.first_free;
        let fd = slots.free_from(start);
        slots.first_free = fd;
        if fd < slots.limit as usize { Ok(()) } else { Err(Error(EMFILE)) }
    }

    /// Gives an open file the lowest free number that is at least `from`. The table
    /// takes over the caller's use of the file. If this fails, the caller keeps it.
    pub fn add(&self, file: &'static OpenFile, close_on_exec: bool, from: usize) -> Result<i32> {
        self.0.lock().add(Slot { file, close_on_exec }, from)
    }

    /// Like `add`. If there is no free number, this closes the file.
    pub fn insert(&self, file: InUse, close_on_exec: bool) -> Result<i32> {
        let file = file.keep();
        self.add(file, close_on_exec, 0).inspect_err(|_| file.release())
    }

    pub fn close(&self, fd: i32) -> Result<()> {
        let file = self.0.lock().take(fd)?;
        self.forget(file);
        Ok(())
    }

    /// A number that the process had for this file is gone.
    fn forget(&self, file: &'static OpenFile) {
        locks::closed(&file.file, locks::Owner::process(self));
        if let Some(open) = file.special_of::<OpenQueue>(SpecialKind::Queue) {
            open.queue.remove_notice(self);
        }
        file.release();
    }

    pub fn duplicate(&self, fd: i32, new_fd: i32, close_on_exec: bool) -> Result<()> {
        let mut slots = self.0.lock();
        let index = usize::try_from(new_fd).map_err(|_| Error(EBADF))?;
        if index >= slots.limit as usize {
            return Err(Error(EBADF));
        }
        let file = unsafe { &*slots.get(fd)?.file };
        slots.grow_to(index)?;
        let old = core::mem::replace(&mut slots.all()[index], Slot { file: file.share(), close_on_exec });
        drop(slots);
        if let Some(old) = unsafe { old.file.as_ref() } {
            self.forget(old);
        }
        Ok(())
    }

    /// Gives a new process the same open files.
    pub fn copy_to(&self, other: &FileTable) -> Result<()> {
        let mut slots = self.0.lock();
        let mut others = other.0.lock();
        others.limit = u32::MAX;
        let used = slots.all().iter().rposition(|slot| !slot.file.is_null()).map_or(0, |last| last + 1);
        if used > 0 {
            others.grow_to(used - 1)?;
        }
        for (from, to) in slots.all()[..used].iter().zip(others.all()) {
            if let Some(file) = unsafe { from.file.as_ref() } {
                file.share();
                *to = *from;
            }
        }
        others.first_free = slots.first_free;
        others.limit = slots.limit;
        Ok(())
    }

    /// Closes everything, for the end of the process.
    pub fn close_all(&self) {
        self.close_range(0, u32::MAX);
        let mut slots = self.0.lock();
        slots.release_list();
        slots.first_free = 0;
        slots.limit = 0;
    }

    pub fn close_range(&self, first: u32, last: u32) {
        let mut from = first;
        while let Some(fd) = self.next(from).filter(|&fd| fd <= last) {
            let _ = self.close(fd as i32);
            from = fd + 1;
        }
    }

    /// Closes what a new program does not get.
    pub fn close_on_exec(&self) {
        let mut from = 0;
        while let Some(fd) = self.next(from) {
            if self.closes_on_exec(fd as i32) == Ok(true) {
                let _ = self.close(fd as i32);
            }
            from = fd + 1;
        }
    }

    /// Does the process have a number for this file?
    pub fn has(&self, file: &OpenFile) -> bool {
        self.0.lock().all().iter().any(|slot| ptr::eq(slot.file, file))
    }

    /// The next number that is in use, from this one on. For lists of all files.
    pub fn next(&self, from: u32) -> Option<u32> {
        let mut slots = self.0.lock();
        let next = slots.all().iter().skip(from as usize).position(|slot| !slot.file.is_null())?;
        Some(from + next as u32)
    }

    pub fn closes_on_exec(&self, fd: i32) -> Result<bool> {
        Ok(self.0.lock().get(fd)?.close_on_exec)
    }

    pub fn set_close_on_exec(&self, fd: i32, close_on_exec: bool) -> Result<()> {
        self.0.lock().get(fd)?.close_on_exec = close_on_exec;
        Ok(())
    }

    /// No file has a number that is this high, or higher. `select` fails for lower
    /// ones that are not open. Linux's tables are never smaller than this.
    pub fn size(&self) -> usize {
        self.0.lock().count.max(64)
    }

    /// The first number that is too high, as in RLIMIT_NOFILE.
    pub fn limit(&self) -> u32 {
        self.0.lock().limit
    }

    pub fn set_limit(&self, limit: u64) {
        self.0.lock().limit = limit.min(MAX_FILES as u64) as u32;
    }

    /// Returns the numbers of the reading end and the writing end.
    pub fn create_pipe(&self, flags: u32) -> Result<[i32; 2]> {
        let close_on_exec = flags & O_CLOEXEC != 0;
        let [reader, writer] = OpenFile::for_pipe(flags & !O_CLOEXEC)?;
        let reader = self.insert(reader, close_on_exec)?;
        let writer = self.insert(writer, close_on_exec).inspect_err(|_| {
            let _ = self.close(reader);
        })?;
        Ok([reader, writer])
    }

    /// F_DUPFD.
    pub fn duplicate_from(&self, fd: i32, from: i32, close_on_exec: bool) -> Result<i32> {
        let file = self.get_any(fd)?;
        if from as u32 >= self.limit() {
            return Err(Error(EINVAL));
        }
        let file = file.keep();
        self.add(file, close_on_exec, from as usize).inspect_err(|_| file.release())
    }
}
