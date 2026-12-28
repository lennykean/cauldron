//! Memory that several processes of a container share.
//!
//! It is a wasm memory of its own, see docs/machine.md. All processes see a part of it
//! at the same address, so nothing in it can ever move, and whoever maps something that
//! is there already gets the same address again.
//!
//! - space.rs finds places in it, and counts how often each page is mapped.
//! - segments.rs has the segments of `shmget`.
//! - files.rs keeps mapped files and their copies in the memory the same.
//!
//! Only threads of the container can reach the memory, and not the kernel thread. When
//! that one ends a process, it leaves the rest of the work to the next thread of the
//! container that comes by, see `tidy`.

use crate::abi::{EINVAL, ENOMEM};
use crate::program::{Address, SHARED_WINDOW, shared, shared_window_end};
use crate::sync::Lock;
use crate::system_v::Table;
use crate::thread::{self, HOST, Thread};
use crate::{Error, Result};
use alloc::{sync::Arc, vec::Vec};
use core::ptr;
use core::sync::atomic::{AtomicU32, AtomicU64, Ordering::SeqCst};

pub mod files;
pub mod segments;
mod space;

use files::{Files, MappedFile};
use segments::Segment;
use space::{Full, Owner, Pages, Room, Space};

pub const PAGE: u32 = 4096;
/// The pages of wasm are larger.
const PAGES_PER_WASM_PAGE: u32 = 16;

/// How much memory a container gets at first, in pages of wasm. Every further step
/// doubles it. Growing takes a while, and all threads have to notice it.
const FIRST_GROWTH: u32 = 1024; // 64 MB

/// How many mappings one process can have, as on Linux.
const MOST_OF_PROCESS: usize = 65_530;
/// The same for all processes of a container together.
const MOST_MAPPINGS: usize = 1 << 20;

/// Stands for processes that have ended, but whose mappings are still there.
const GONE: u32 = 0;

/// What a container has in its shared memory.
#[repr(C)]
pub struct SharedMemory {
    state: Lock<State>,
    /// For each mapped file a bit that depends on its number. So `read` and `write` can nearly
    /// always tell without the lock that a file is not mapped.
    mapped: AtomicU64,
    /// How many files were added. See `SharedMemory::change`.
    added: AtomicU32,
}

#[repr(C)]
struct State {
    space: Space,
    /// Who has mapped what. Sorted by `memory` and then by the first page. If a process
    /// maps something twice, it is in the list twice.
    mappings: Vec<Mapping>,
    segments: Table<Segment>,
    files: Files,
    /// Files that were mapped when the container ended. Whoever comes next lets go of them.
    left_over: Vec<Option<Arc<MappedFile>>>,
    /// How many unreclaimable bytes (anonymous `MAP_SHARED`, SysV shm) really take up memory.
    in_use: u64,
    /// How many disk-backed `MAP_SHARED` file bytes really take up memory (reclaimable page cache).
    files_in_use: u64,
    /// How many in-memory file system (`tmpfs` / `/dev/shm`) `MAP_SHARED` bytes really take up memory.
    memory_files_in_use: u64,
}

/// Which kind of shared-memory range the host should count.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RangeKind {
    Anonymous = 0,
    DiskFile = 1,
    MemoryFile = 2,
}

#[derive(Clone)]
#[repr(C)]
struct Mapping {
    /// See `Process::memory`.
    memory: u32,
    pages: Pages,
    /// For a file: the program may store something in it.
    can_store: bool,
}

impl Mapping {
    fn key(&self) -> (u32, u32) {
        (self.memory, self.pages.start)
    }
}

/// Makes sure that the memory has all pages before this one.
fn grow(end: u32) -> Result<()> {
    let needed = end.div_ceil(PAGES_PER_WASM_PAGE);
    if shared::pages() >= needed {
        return Ok(());
    }
    // This is the right size, also if another thread has just changed it.
    let has = shared::grow(0)?;
    if has >= needed {
        return Ok(());
    }
    let most = space::END / PAGES_PER_WASM_PAGE;
    let wanted = needed.max(2 * has).max(FIRST_GROWTH).min(most);
    shared::grow(wanted - has).or_else(|_| shared::grow(needed - has)).map(drop)
}

fn clear(pages: &Pages) {
    let result = shared::clear(pages.start * PAGE, (pages.end - pages.start) * PAGE);
    debug_assert!(result.is_ok());
}

/// Can the current thread reach the shared memory of a container?
fn is_in_container() -> bool {
    !ptr::eq(thread::current(), HOST)
}

/// The address of a page for programs.
fn address_of(page: u32) -> Address {
    Address(SHARED_WINDOW + page * PAGE)
}

/// The first page that the current program cannot see any more.
fn end_of_reach() -> u32 {
    ((shared_window_end() - SHARED_WINDOW) / PAGE).min(space::END)
}

/// The pages of a range that a program has named.
pub fn pages_at(address: Address, length: u32) -> Result<Pages> {
    let start = address.0.checked_sub(SHARED_WINDOW).filter(|start| start.is_multiple_of(PAGE));
    let start = start.ok_or(Error(EINVAL))? / PAGE;
    let end = start + length.div_ceil(PAGE);
    if start >= space::FIRST && start < end && end <= space::END {
        Ok(start..end)
    } else {
        Err(Error(EINVAL))
    }
}

fn is_overlap(one: &Pages, other: &Pages) -> bool {
    one.start < other.end && other.start < one.end
}

impl State {
    const EMPTY: Self = Self {
        space: Space::EMPTY,
        mappings: Vec::new(),
        segments: Table::EMPTY,
        files: Files::EMPTY,
        left_over: Vec::new(),
        in_use: u64::MAX,
        files_in_use: u64::MAX,
        memory_files_in_use: u64::MAX,
    };

    /// The indexes of the mappings of a process.
    fn mappings_of(&self, memory: u32) -> core::ops::Range<usize> {
        let first = self.mappings.partition_point(|mapping| mapping.memory < memory);
        let count = self.mappings[first..].partition_point(|mapping| mapping.memory == memory);
        first..first + count
    }

    fn has_mapping(&self, memory: u32, pages: &Pages) -> bool {
        self.mappings[self.mappings_of(memory)].iter().any(|mapping| is_overlap(&mapping.pages, pages))
    }

    fn add(&mut self, mapping: Mapping) -> Result<()> {
        if self.mappings_of(mapping.memory).len() >= MOST_OF_PROCESS {
            return Err(Error(ENOMEM));
        }
        self.reserve(1)?;
        self.space.retain(&mapping.pages).map_err(|_| Error(ENOMEM))?;
        let index = self.mappings.partition_point(|other| other.key() <= mapping.key());
        self.mappings.insert(index, mapping);
        Ok(())
    }

    /// Makes sure that this many mappings can be added.
    fn reserve(&mut self, count: usize) -> Result<()> {
        let fits = self.mappings.len() + count <= MOST_MAPPINGS && self.mappings.try_reserve(count).is_ok();
        if fits { Ok(()) } else { Err(Error(ENOMEM)) }
    }

    /// Takes one mapping of each of these pages out of the list. Returns those that were in
    /// it.
    fn cut(&mut self, memory: u32, pages: &Pages) -> Vec<Pages> {
        let mut gone = Vec::new();
        let mut at = pages.start;
        let mut rest = None;
        let range = self.mappings_of(memory);
        for mapping in &mut self.mappings[range] {
            let part = mapping.pages.start.max(at)..mapping.pages.end.min(pages.end);
            if part.is_empty() {
                continue;
            }
            at = part.end;
            if part.end < mapping.pages.end {
                // This can only be the last one.
                rest = Some(Mapping { pages: part.end..mapping.pages.end, ..*mapping });
            }
            mapping.pages.end = part.start;
            gone.push(part);
        }
        self.mappings.retain(|mapping| !mapping.pages.is_empty());
        if let Some(rest) = rest {
            let index = self.mappings.partition_point(|other| other.key() <= rest.key());
            self.mappings.insert(index, rest);
        }
        gone
    }

    /// Takes all mappings of a process out of the list.
    fn cut_all(&mut self, memory: u32) -> Vec<Pages> {
        let range = self.mappings_of(memory);
        self.mappings.drain(range).map(|mapping| mapping.pages).collect()
    }
}

impl SharedMemory {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self =
        Self { state: Lock::new(State::EMPTY), mapped: AtomicU64::new(0), added: AtomicU32::new(0) };

    /// Maps new anonymous memory. Returns where it is.
    pub fn map_nameless(&self, memory: u32, length: u32) -> Result<Address> {
        self.tidy();
        let pages = self.take(length.div_ceil(PAGE), Room::default(), Owner::Nobody)?;
        let mapping = Mapping { memory, pages: pages.clone(), can_store: true };
        // The lock is free again when this fails.
        let result = self.state.lock().add(mapping);
        result.inspect_err(|_| self.free(&pages)).map(|()| address_of(pages.start))
    }

    /// Ends one mapping of each of these pages. What nobody else has mapped is gone then.
    pub fn unmap(&self, thread: &Thread, memory: u32, pages: &Pages) {
        let gone = self.state.lock().cut(memory, pages);
        self.end(gone, Some(thread.pid.get()));
    }

    /// `munmap` for a range that a program has named.
    pub fn unmap_range(&self, thread: &Thread, memory: u32, address: Address, length: u32) -> Result<()> {
        self.unmap(thread, memory, &pages_at(address, length)?);
        Ok(())
    }

    /// How many of the bytes from an address on a process has mapped without a gap. For writing,
    /// it has to be memory that the process may store something in.
    pub fn mapped_from(&self, memory: u32, address: Address, length: u32, is_write: bool) -> u32 {
        let Some(start) = address.0.checked_sub(SHARED_WINDOW) else { return 0 };
        let end = start.saturating_add(length);
        let state = self.state.lock();
        let mut at = start;
        for Mapping { pages, can_store, .. } in &state.mappings[state.mappings_of(memory)] {
            let is_usable = *can_store || !is_write;
            if is_usable && (pages.start * PAGE..pages.end * PAGE).contains(&at) {
                at = end.min(pages.end * PAGE);
            }
        }
        at - start
    }

    /// The child of a `fork` shares everything that its parent does. `pid` is the parent's.
    pub fn inherit(&self, parent: u32, child: u32, pid: i32) -> Result<()> {
        let mut state = self.state.lock();
        let range = state.mappings_of(parent);
        if range.is_empty() {
            return Ok(());
        }
        state.reserve(range.len())?;
        let mut copies = Vec::new();
        copies.try_reserve_exact(range.len()).map_err(|_| Error(ENOMEM))?;
        copies.extend(
            state.mappings[range].iter().map(|old| Mapping { memory: child, ..old.clone() }),
        );
        for (index, copy) in copies.iter().enumerate() {
            if state.space.retain(&copy.pages).is_err() {
                for copy in &copies[..index] {
                    state.space.release(&copy.pages, |_, _, _| {});
                }
                return Err(Error(ENOMEM));
            }
        }
        for copy in &copies {
            if let Some(Owner::Segment(id)) = state.space.owner(copy.pages.start) {
                state.note_attaching(id, pid);
            }
        }
        let place = state.mappings.partition_point(|mapping| mapping.memory < child);
        state.mappings.splice(place..place, copies);
        Ok(())
    }

    /// A process ends, or gets a new memory with a new program.
    pub fn release(&self, memory: u32, pid: i32) {
        let gone = {
            let mut state = self.state.lock();
            let range = state.mappings_of(memory);
            if range.is_empty() {
                return;
            }
            if !is_in_container() {
                state.mappings[range].iter_mut().for_each(|mapping| mapping.memory = GONE);
                state.mappings.sort_unstable_by_key(Mapping::key);
                return;
            }
            state.cut_all(memory)
        };
        self.end(gone, Some(pid));
    }

    /// Does what the kernel thread has left over.
    fn tidy(&self) {
        let (gone, left_over) = {
            let mut state = self.state.lock();
            (state.cut_all(GONE), core::mem::take(&mut state.left_over))
        };
        drop(left_over);
        self.end(gone, None);
    }

    /// Does what follows from the end of mappings.
    fn end(&self, gone: Vec<Pages>, pid: Option<i32>) {
        let mut unused = Vec::new();
        for pages in gone {
            let mut state = self.state.lock();
            let mut parts = Vec::new();
            state.space.release(&pages, |pages, owner, uses| parts.push((pages, owner, uses)));
            for (pages, owner, uses) in parts {
                match owner {
                    Owner::Nobody if uses == 0 => state.space.free(&pages),
                    Owner::Segment(id) => state.after_detaching(id, pid),
                    Owner::File(number) if uses == 0 => {
                        unused.extend(state.files.get(number).map(|file| (file, pages)));
                    }
                    _ => {}
                }
            }
        }
        // Not with the lock, because this can take a while.
        for (file, pages) in unused {
            file.free_unused(self, &pages);
        }
    }

    /// Nothing is left of the last run of the container, except for what it had in memory. The
    /// host may use the same memory for the next run, or a new one. So nobody can write back
    /// any more what the kernel thread has left over.
    pub fn begin_again(&self) {
        let mut state = self.state.lock();
        state.space.free(&(space::FIRST..space::END));
        state.mappings = Vec::new();
        state.segments = Table::EMPTY;
        state.in_use = u64::MAX;
        state.files_in_use = u64::MAX;
        state.memory_files_in_use = u64::MAX;
        // The caller has the process table locked, which is no time to call a file system.
        let mut files = core::mem::replace(&mut state.files, Files::EMPTY).list;
        if state.left_over.try_reserve(files.len()).is_ok() {
            state.left_over.append(&mut files);
        }
        self.mapped.store(0, SeqCst);
    }

    /// Forgets everything, because the container goes away, and its memory with it.
    pub fn clear(&self) {
        let old = core::mem::replace(&mut *self.state.lock(), State::EMPTY);
        self.mapped.store(0, SeqCst);
        drop(old);
    }

    /// Takes a place for something new, filled with zeros.
    fn take(&self, count: u32, room: Room, owner: Owner) -> Result<Pages> {
        self.prepare(|space| space.take(count, room, owner, end_of_reach()))
    }

    /// The same for exactly these pages.
    fn take_at(&self, pages: &Pages, owner: Owner) -> Result<()> {
        self.prepare(|space| space.take_at(pages, owner).map(|()| pages.clone())).map(drop)
    }

    /// Makes sure that the memory is large enough for new pages, and has only zeros there.
    fn prepare(&self, take: impl FnOnce(&mut Space) -> core::result::Result<Pages, Full>) -> Result<Pages> {
        let mut dirty = Vec::new();
        let pages = {
            let space = &mut self.state.lock().space;
            let pages = take(space).map_err(|_| Error(ENOMEM))?;
            // Anonymous mappings and new System V segments start without an owner.
            // Mapped files count only the pages missing from their backing store.
            if space.owner(pages.start) == Some(Owner::Nobody) {
                crate::machine_limits::reserve(pages.len() as u64 * PAGE as u64)
                    .inspect_err(|_| space.free(&pages))?;
            }
            grow(pages.end).inspect_err(|_| space.free(&pages))?;
            space.each_dirty(&pages, |pages| dirty.push(pages));
            pages
        };
        // Nobody else knows about these pages yet, and this can take a while.
        dirty.iter().for_each(clear);
        Ok(pages)
    }

    fn free(&self, pages: &Pages) {
        self.state.lock().space.free(pages);
    }

    fn range_kind(state: &State, owner: Owner) -> RangeKind {
        match owner {
            Owner::File(number) if state.files.is_in_memory(number) => RangeKind::MemoryFile,
            Owner::File(_) => RangeKind::DiskFile,
            Owner::Nobody | Owner::Segment(_) => RangeKind::Anonymous,
        }
    }

    fn bytes_of(state: &State, kind: RangeKind) -> u64 {
        let mut pages = 0u64;
        state.space.each_part(|range, owner| {
            if Self::range_kind(state, owner) == kind {
                pages += (range.end - range.start) as u64;
            }
        });
        pages * PAGE as u64
    }

    /// How much of it is in use, in bytes.
    pub fn size(&self) -> u64 {
        self.state.lock().space.len() as u64 * PAGE as u64
    }

    /// How much anonymous shared memory (`MAP_SHARED`, SysV shm) really takes up memory.
    pub fn in_use(&self) -> u64 {
        let state = self.state.lock();
        state.in_use.min(Self::bytes_of(&state, RangeKind::Anonymous))
    }

    /// How much disk-backed `MAP_SHARED` file cache really takes up memory.
    pub fn files_in_use(&self) -> u64 {
        let state = self.state.lock();
        state.files_in_use.min(Self::bytes_of(&state, RangeKind::DiskFile))
    }

    /// How much `tmpfs` / `/dev/shm` `MAP_SHARED` memory really takes up memory.
    pub fn memory_files_in_use(&self) -> u64 {
        let state = self.state.lock();
        state.memory_files_in_use.min(Self::bytes_of(&state, RangeKind::MemoryFile))
    }

    pub fn set_in_use(&self, bytes: u64, files: u64, memory_files: u64) {
        let mut state = self.state.lock();
        state.in_use = bytes;
        state.files_in_use = files;
        state.memory_files_in_use = memory_files;
    }

    /// Calls `each` with the start and the length of every part matching `kind`, in bytes.
    pub fn each_range(&self, kind: RangeKind, mut each: impl FnMut(u32, u32)) {
        let state = self.state.lock();
        state.space.each_part(|pages, owner| {
            if Self::range_kind(&state, owner) == kind {
                each(pages.start * PAGE, (pages.end - pages.start) * PAGE);
            }
        });
    }
}
