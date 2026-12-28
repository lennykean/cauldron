//! Files that programs have mapped with `MAP_SHARED`.
//!
//! While a part of a file is mapped, there are two copies of it: one in the shared memory,
//! and one in the file system. Everything that a call changes is changed in both, see the
//! functions of `Location` at the end. What a program stores in the memory gets to the file
//! system on `msync` and `fsync`, and when nobody maps that part any more.
//!
//! Nobody notices when a program stores something. So for each page there is a sum over its
//! contents, from when it was the same in both copies. If the sum of the memory differs, the
//! page has changed. Sums are always made from what the file system has or gets, and never
//! from the shared memory: another thread could store something there just before that, and
//! it would be lost.
//!
//! Two containers that map the same file of a volume each have a memory of their own. They
//! see each other's changes when those reach the file system, and only in parts that they
//! have not mapped yet. The same is true for the host.

use super::space::{Owner, Pages, Room};
use super::{Mapping, PAGE, SharedMemory, address_of, is_in_container, pages_at};
use crate::abi::{CLOCK_REALTIME, EFAULT, EIO, ENOMEM};
use crate::file_system::{Changes, FileSystem, Node, Position, Region, Time};
use crate::heap::Buffer;
use crate::mounts::Location;
use crate::process;
use crate::program::{Address, Input, Output, shared};
use crate::sync::Lock;
use crate::{Error, Result, host, thread};
use alloc::{sync::Arc, vec::Vec};
use core::ops::Range;
use core::sync::atomic::Ordering::SeqCst;

/// The same for positions in files.
const PAGE_SIZE: u64 = PAGE as u64;

/// How many pages go through the kernel's memory at once.
const STEP: u32 = 32;

/// Pages that stay free around a part of a file, in case that somebody maps more of it later.
const LEAST_ROOM: u32 = 64;
const MOST_ROOM: u32 = 16384; // 64 MB

/// All pages of the shared memory.
const EVERYWHERE: Pages = 0..u32::MAX;

/// The files that a container has mapped.
#[repr(C)]
pub struct Files {
    /// By number. Empty places can be used again.
    pub list: Vec<Option<Arc<MappedFile>>>,
    /// Finds the number of a file, by its file system and its number there. Sorted.
    index: Vec<(u64, Node, u32)>,
    /// How many files belong to each bit of `SharedMemory::mapped`.
    counts: [u32; 64],
}

/// A file with parts in the shared memory.
#[repr(C)]
pub struct MappedFile {
    /// Counts as a use of the file.
    file: Location,
    /// For `Owner::File`.
    number: u32,
    /// Locked for as long as data moves between the two copies, so that they stay the same.
    contents: Lock<Contents>,
}

#[repr(C)]
struct Contents {
    /// Sorted by their place in the file. They do not overlap.
    pieces: Vec<Piece>,
    /// Somebody could store something in the memory. Otherwise, there are no sums.
    can_change: bool,
    /// Nobody can find the file here any more. Whoever has waited for the lock has to look for
    /// it again.
    is_gone: bool,
}

/// Pages that follow each other, in the file and in the memory.
#[repr(C)]
struct Piece {
    /// The first one in the file, counted in pages.
    first: u64,
    pages: Pages,
    /// One for each page, or none at all.
    sums: Vec<u64>,
}

fn bit_of(node: Node) -> usize {
    let mixed = (node as u32 ^ (node >> 32) as u32).wrapping_mul(0x9e37_79b1);
    (mixed >> 26) as usize
}

impl Files {
    pub const EMPTY: Self = Self { list: Vec::new(), index: Vec::new(), counts: [0; 64] };

    /// Where the file is in the index, or where it would be.
    fn place_of(&self, file: &Location) -> core::result::Result<usize, usize> {
        let key = (file.device(), file.node);
        self.index.binary_search_by_key(&key, |&(device, node, _)| (device, node))
    }

    fn find(&self, file: &Location) -> Option<Arc<MappedFile>> {
        self.get(self.index[self.place_of(file).ok()?].2)
    }

    pub fn get(&self, number: u32) -> Option<Arc<MappedFile>> {
        self.list.get(number as usize)?.clone()
    }

    /// Whether a mapped file lives in an in-memory file system (tmpfs / `/dev/shm`), whose pages
    /// cannot be dropped back to disk.
    pub fn is_in_memory(&self, number: u32) -> bool {
        self.get(number).is_some_and(|mapped| mapped.file.mount.instance.kind == crate::mounts::Type::MEMORY)
    }

    fn insert(&mut self, file: Location) -> Result<Arc<MappedFile>> {
        self.index.try_reserve(1).map_err(|_| Error(ENOMEM))?;
        self.list.try_reserve(1).map_err(|_| Error(ENOMEM))?;
        let number = self.list.iter().position(Option::is_none).unwrap_or(self.list.len());
        if let Err(place) = self.place_of(&file) {
            self.index.insert(place, (file.device(), file.node, number as u32));
        }
        self.counts[bit_of(file.node)] += 1;
        let contents = Contents { pieces: Vec::new(), can_change: false, is_gone: false };
        let mapped = Arc::new(MappedFile { file, number: number as u32, contents: Lock::new(contents) });
        if number == self.list.len() {
            self.list.push(None);
        }
        self.list[number] = Some(mapped.clone());
        Ok(mapped)
    }

    fn remove(&mut self, mapped: &MappedFile) -> Option<Arc<MappedFile>> {
        let place = self.place_of(&mapped.file).ok()?;
        self.index.remove(place);
        self.counts[bit_of(mapped.file.node)] -= 1;
        self.list[mapped.number as usize].take()
    }

    fn bits(&self) -> u64 {
        (0..64).filter(|&bit| self.counts[bit] > 0).fold(0, |bits, bit| bits | 1 << bit)
    }
}

// --- Mapping --------------------------------------------------------------------------------

impl SharedMemory {
    /// Maps a part of a file, beginning with the page `first`. Returns where it is. Nobody can
    /// store anything through this mapping if `can_store` is false.
    pub fn map_file(
        &self,
        memory: u32,
        file: &Location,
        first: u64,
        count: u32,
        can_store: bool,
    ) -> Result<Address> {
        self.tidy();
        loop {
            let mapped = self.find_or_add(file)?;
            let mut contents = mapped.contents.lock();
            if contents.is_gone {
                continue;
            }
            let pages = contents.place(self, &mapped, first, count, can_store);
            let result = pages.and_then(|pages| {
                self.state.lock().add(Mapping { memory, pages: pages.clone(), can_store })?;
                Ok(address_of(pages.start))
            });
            if result.is_err() {
                // Some of it may be there already.
                contents.free_unused(self, &mapped, &EVERYWHERE);
            }
            mapped.forget_if_empty(self, &mut contents);
            return result;
        }
    }

    /// Makes the mapping of a file longer, for `mremap`. It stays where it is.
    pub fn extend(&self, memory: u32, address: Address, old_length: u32, new_length: u32) -> Result<()> {
        let old = pages_at(address, old_length)?;
        let more = new_length.div_ceil(PAGE).checked_sub(old.end - old.start).ok_or(Error(ENOMEM))?;
        let (mapped, can_store) = {
            let state = self.state.lock();
            let own = &state.mappings[state.mappings_of(memory)];
            let mapping = own.iter().find(|mapping| mapping.pages.contains(&(old.end - 1)));
            let can_store = mapping.ok_or(Error(EFAULT))?.can_store;
            let Some(Owner::File(number)) = state.space.owner(old.end - 1) else {
                return Err(Error(ENOMEM));
            };
            (state.files.get(number).ok_or(Error(EFAULT))?, can_store)
        };
        let mut contents = mapped.contents.lock();
        let piece = contents.pieces.iter().find(|piece| piece.pages.contains(&(old.end - 1)));
        let base = piece.ok_or(Error(EFAULT))?.base();
        let first = (old.end as i64 - base) as u64;
        let result = contents
            .fill(self, &mapped, first..first + more as u64, base)
            .and_then(|pages| self.state.lock().add(Mapping { memory, pages, can_store }));
        if result.is_err() {
            contents.free_unused(self, &mapped, &EVERYWHERE);
        }
        result
    }

    fn find_or_add(&self, file: &Location) -> Result<Arc<MappedFile>> {
        if let Some(mapped) = self.state.lock().files.find(file) {
            return Ok(mapped);
        }
        // Not with the lock, because this calls the file system.
        let file = file.clone();
        let mut state = self.state.lock();
        if let Some(mapped) = state.files.find(&file) {
            drop(state);
            return Ok(mapped); // Another thread was faster.
        }
        let mapped = state.files.insert(file)?;
        self.mapped.store(state.files.bits(), SeqCst);
        // Whoever writes to the file and has not found it here looks again after that.
        self.added.fetch_add(1, SeqCst);
        Ok(mapped)
    }

    /// Has somebody mapped the file in a way that lets them store something in it?
    fn can_store_in(&self, file: &Location) -> bool {
        let state = self.state.lock();
        let Some(mapped) = state.files.find(file) else { return false };
        let is_in_file =
            |mapping: &Mapping| state.space.owner(mapping.pages.start) == Some(Owner::File(mapped.number));
        state.mappings.iter().any(|mapping| mapping.can_store && is_in_file(mapping))
    }

    /// Writes back what is mapped from files in these pages. If `is_safe` is set, it is on the
    /// disk after that. Goes on after an error, and returns the first one.
    pub fn write_back(&self, pages: &Pages, is_safe: bool) -> Result<()> {
        let mut files: Vec<Arc<MappedFile>> = Vec::new();
        {
            let state = self.state.lock();
            for (_, owner, _) in state.space.parts(pages) {
                if let Owner::File(number) = owner
                    && files.iter().all(|file| file.number != number)
                {
                    files.extend(state.files.get(number));
                }
            }
        }
        files.iter().fold(Ok(()), |result, mapped| {
            let written = mapped.contents.lock().write_back(&mapped.file, pages);
            let safe = if is_safe { mapped.file.files().sync(mapped.file.node) } else { Ok(()) };
            result.and(written).and(safe)
        })
    }
}

impl MappedFile {
    /// Writes back what nobody has mapped any more in these pages, and gives them back.
    pub fn free_unused(&self, shared: &SharedMemory, within: &Pages) {
        let mut contents = self.contents.lock();
        contents.free_unused(shared, self, within);
        self.forget_if_empty(shared, &mut contents);
    }

    fn forget_if_empty(&self, shared: &SharedMemory, contents: &mut Contents) {
        if !contents.pieces.is_empty() || contents.is_gone {
            return;
        }
        contents.is_gone = true;
        let gone = {
            let mut state = shared.state.lock();
            let gone = state.files.remove(self);
            shared.mapped.store(state.files.bits(), SeqCst);
            gone
        };
        // The caller has a use of its own, so this does not free it yet.
        drop(gone);
    }
}

impl Contents {
    /// Makes sure that a part of the file is in the memory. Returns where.
    fn place(
        &mut self,
        shared: &SharedMemory,
        mapped: &MappedFile,
        first: u64,
        count: u32,
        can_store: bool,
    ) -> Result<Pages> {
        if can_store && !self.can_change {
            // Until now, both copies were the same.
            for piece in &mut self.pieces {
                piece.sums = sums_of(&mapped.file, piece.first, piece.count())?;
            }
            self.can_change = true;
        }
        let wanted = first..first + count as u64;
        let mut there = self.pieces.iter().filter(|piece| piece.first < wanted.end && first < piece.end());
        if let Some(base) = there.next().map(Piece::base) {
            // What is mapped already cannot move, so the rest has to fit to it.
            let fits = there.all(|piece| piece.base() == base);
            return if fits { self.fill(shared, mapped, wanted, base) } else { Err(Error(ENOMEM)) };
        }
        // If possible, everything is where it would be if somebody had mapped the whole file.
        // Then that can still happen.
        let nearest = self.pieces.iter().min_by_key(|piece| piece.first.abs_diff(first));
        if let Some(base) = nearest.map(Piece::base)
            && let Ok(pages) = self.fill(shared, mapped, wanted, base)
        {
            return Ok(pages);
        }
        let size = size_of_file(&mapped.file)?.div_ceil(PAGE_SIZE);
        let pages = shared.take(count, room_for(size, first, count), Owner::File(mapped.number))?;
        self.add(shared, &mapped.file, first, pages.clone())?;
        Ok(pages)
    }

    /// Adds all pages of a part that are not in the memory yet. `base` is where the first page
    /// of the file would be.
    fn fill(
        &mut self,
        shared: &SharedMemory,
        mapped: &MappedFile,
        wanted: Range<u64>,
        base: i64,
    ) -> Result<Pages> {
        let place = |page: u64| u32::try_from(page as i64 + base).map_err(|_| Error(ENOMEM));
        let pages = place(wanted.start)?..place(wanted.end)?;
        if pages.end > super::end_of_reach() {
            return Err(Error(ENOMEM));
        }
        let mut at = wanted.start;
        while at < wanted.end {
            let index = self.index_of(at);
            let next = self.pieces.get(index).map_or(u64::MAX, |piece| piece.first);
            if next <= at {
                at = self.pieces[index].end();
                continue;
            }
            let end = next.min(wanted.end);
            let gap = place(at)?..place(end)?;
            shared.take_at(&gap, Owner::File(mapped.number))?;
            self.add(shared, &mapped.file, at, gap)?;
            at = end;
        }
        Ok(pages)
    }

    /// The index of the first piece that ends behind this page of the file.
    fn index_of(&self, page: u64) -> usize {
        self.pieces.partition_point(|piece| piece.end() <= page)
    }

    /// Adds a piece, and reads it from the file. Its place is taken already, and empty.
    fn add(&mut self, shared: &SharedMemory, file: &Location, first: u64, pages: Pages) -> Result<()> {
        let mut piece = Piece { first, pages, sums: Vec::new() };
        let has_room = self.pieces.try_reserve(1).map_err(|_| Error(ENOMEM));
        let result = has_room.and_then(|()| {
            if let Some(files) = file.memory_files() {
                files.reserve_mapping(file.node, first..piece.end())?;
            }
            piece.load(file, self.can_change)
        });
        if result.is_err() {
            shared.free(&piece.pages);
            return result;
        }
        self.pieces.insert(self.index_of(first), piece);
        Ok(())
    }

    fn free_unused(&mut self, shared: &SharedMemory, mapped: &MappedFile, within: &Pages) {
        let unused: Vec<Pages> = {
            let state = shared.state.lock();
            let is_own = |owner| owner == Owner::File(mapped.number);
            let parts = state.space.parts(within).filter(|&(_, owner, uses)| is_own(owner) && uses == 0);
            parts.map(|(pages, ..)| pages).collect()
        };
        if unused.is_empty() {
            return;
        }
        // Many programs remove a file before they use it, and then nobody can read it later.
        let files = mapped.file.memory_files();
        let is_wanted = !files.is_some_and(|files| files.is_last_use(mapped.file.node));
        for pages in unused {
            if is_wanted {
                // There is nobody left to tell that it failed.
                let _ = self.write_back(&mapped.file, &pages);
            }
            self.remove(&pages);
            shared.free(&pages);
        }
    }

    /// Forgets some pages of the memory.
    fn remove(&mut self, pages: &Pages) {
        while let Some(index) = self.pieces.iter().position(|piece| piece.part_in(pages).is_some()) {
            let mut before = self.pieces.remove(index);
            let after = before.split_off(pages.end);
            drop(before.split_off(pages.start));
            for piece in [after, before] {
                // There is room for the first one, because one was just removed.
                if !piece.pages.is_empty() && self.pieces.try_reserve(1).is_ok() {
                    self.pieces.insert(index, piece);
                }
            }
        }
    }
}

/// How much room a part of a file should have: for the rest of the file, and for growing.
fn room_for(size: u64, first: u64, count: u32) -> Room {
    let before = if first <= MOST_ROOM as u64 { first as u32 } else { 0 };
    let rest = size.saturating_sub(first + count as u64).min(MOST_ROOM as u64) as u32;
    Room { before, behind: rest.max(count).clamp(LEAST_ROOM, MOST_ROOM) }
}

impl Piece {
    fn count(&self) -> u32 {
        self.pages.end - self.pages.start
    }

    /// The first page of the file behind it.
    fn end(&self) -> u64 {
        self.first + self.count() as u64
    }

    /// Where the first page of the file would be. This can also be before the memory begins.
    fn base(&self) -> i64 {
        self.pages.start as i64 - self.first as i64
    }

    /// Which of its pages are in a range of the memory.
    fn part_in(&self, pages: &Pages) -> Option<Pages> {
        let part = self.pages.start.max(pages.start)..self.pages.end.min(pages.end);
        (!part.is_empty()).then_some(part)
    }

    /// Takes away everything from a page of the memory on.
    fn split_off(&mut self, from: u32) -> Piece {
        let from = from.clamp(self.pages.start, self.pages.end);
        let count = from - self.pages.start;
        let sums = if self.sums.is_empty() { Vec::new() } else { self.sums.split_off(count as usize) };
        let rest = Piece { first: self.first + count as u64, pages: from..self.pages.end, sums };
        self.pages.end = from;
        rest
    }

    /// Where a byte of the file is in the memory.
    fn place_of(&self, position: u64) -> u32 {
        self.pages.start * PAGE + (position - self.first * PAGE_SIZE) as u32
    }

    /// Reads all of it. The memory has only zeros.
    fn load(&mut self, file: &Location, with_sums: bool) -> Result<()> {
        if with_sums {
            self.sums.try_reserve_exact(self.count() as usize).map_err(|_| Error(ENOMEM))?;
            self.sums.resize(self.count() as usize, sum_of(&[0; PAGE as usize]));
        }
        let end = size_of_file(file)?.min(self.end() * PAGE_SIZE);
        let mut at = self.first * PAGE_SIZE;
        // Large files are often mostly empty.
        while at < end {
            let data = file.files().find(file.node, at, Region::Data)?.filter(|&data| data < end);
            let Some(data) = data else { break };
            let hole = file.files().find(file.node, data, Region::Hole)?.unwrap_or(end);
            at = hole.clamp(data + 1, end);
            self.refresh(file, data, at)?;
        }
        Ok(())
    }

    /// The file has changed. Brings a range of bytes to the memory, all of which are in this
    /// piece.
    fn refresh(&mut self, file: &Location, from: u64, to: u64) -> Result<()> {
        let end = to.div_ceil(PAGE_SIZE);
        let mut page = from / PAGE_SIZE;
        let mut buffer = buffer_for(end - page)?;
        while page < end {
            let count = (end - page).min(STEP as u64) as u32;
            let bytes = &mut buffer[..(count * PAGE) as usize];
            read_pages(file, page, bytes)?;
            if !self.sums.is_empty() {
                let sums = &mut self.sums[(page - self.first) as usize..];
                sums.iter_mut()
                    .zip(bytes.chunks_exact(PAGE as usize))
                    .for_each(|(sum, page)| *sum = sum_of(page));
            }
            let start = page * PAGE_SIZE;
            let part = from.max(start)..to.min(start + bytes.len() as u64);
            shared::write(
                self.place_of(part.start),
                &bytes[(part.start - start) as usize..(part.end - start) as usize],
            )?;
            page += count as u64;
        }
        Ok(())
    }
}

/// Room for some pages, but not for more than go through the kernel at once.
fn buffer_for(pages: u64) -> Result<Buffer> {
    Buffer::new(pages.min(STEP as u64) as usize * PAGE as usize)
}

/// Reads whole pages of a file. Behind its end, there are zeros.
fn read_pages(file: &Location, first: u64, to: &mut [u8]) -> Result<()> {
    let mut output = Output::to_kernel(to);
    file.files().read(file.node, first * PAGE_SIZE, &mut output)?;
    let written = output.written() as usize;
    to[written..].fill(0);
    Ok(())
}

fn size_of_file(file: &Location) -> Result<u64> {
    file.files().attributes(file.node).map(|attributes| attributes.size)
}

// --- Sums -----------------------------------------------------------------------------------

/// A number that depends on every byte of a page. It is not made to keep anybody from finding
/// two pages with the same one: a program could only harm its own files.
fn sum_of(page: &[u8]) -> u64 {
    const FACTOR: u64 = 0x9e37_79b9_7f4a_7c15;
    // Four of them side by side are faster than one after the other.
    let mut sums = [FACTOR, FACTOR ^ 1, FACTOR ^ 2, FACTOR ^ 3];
    for part in page.as_chunks::<32>().0 {
        for (sum, word) in sums.iter_mut().zip(part.as_chunks::<8>().0) {
            *sum = (*sum ^ u64::from_le_bytes(*word)).rotate_left(27).wrapping_mul(FACTOR);
        }
    }
    sums.iter().fold(0, |all, sum| {
        let all = (all ^ sum).wrapping_mul(FACTOR);
        all ^ all >> 32
    })
}

/// The sums of a part of a file, as the file system has it.
fn sums_of(file: &Location, first: u64, count: u32) -> Result<Vec<u64>> {
    let mut sums = Vec::new();
    sums.try_reserve_exact(count as usize).map_err(|_| Error(ENOMEM))?;
    let mut buffer = buffer_for(count as u64)?;
    for start in (0..count).step_by(STEP as usize) {
        let bytes = &mut buffer[..((count - start).min(STEP) * PAGE) as usize];
        read_pages(file, first + start as u64, bytes)?;
        sums.extend(bytes.chunks_exact(PAGE as usize).map(sum_of));
    }
    Ok(sums)
}

// --- Writing back ---------------------------------------------------------------------------

impl Contents {
    /// Writes what programs have changed in these pages of the memory to the file. Goes on
    /// after an error, and returns the first one.
    fn write_back(&mut self, file: &Location, within: &Pages) -> Result<()> {
        if !self.can_change || self.pieces.is_empty() {
            return Ok(());
        }
        let size = size_of_file(file)?;
        let mut buffer = buffer_for(STEP as u64)?;
        let mut result = Ok(());
        for piece in &mut self.pieces {
            let Some(part) = piece.part_in(within) else { continue };
            for start in part.clone().step_by(STEP as usize) {
                let pages = start..part.end.min(start + STEP);
                result = result.and(piece.write_back(file, size, &pages, &mut buffer));
            }
        }
        result
    }
}

impl Piece {
    /// Writes back the changes in a few pages.
    fn write_back(&mut self, file: &Location, size: u64, pages: &Pages, buffer: &mut [u8]) -> Result<()> {
        let index = (pages.start - self.pages.start) as usize;
        let first = self.first + index as u64;
        // What programs store behind the end of a file never gets there.
        let whole = size.div_ceil(PAGE_SIZE).saturating_sub(first);
        let count = whole.min((pages.end - pages.start) as u64) as usize;
        if count == 0 {
            return Ok(());
        }
        let bytes = &mut buffer[..count * PAGE as usize];
        shared::read(pages.start * PAGE, bytes)?;
        let sums = &mut self.sums[index..index + count];
        let mut result = Ok(());
        let mut at = 0;
        while at < count {
            let start = at;
            // As many changed pages as there are in a row.
            while at < count {
                let new = sum_of(&bytes[at * PAGE as usize..][..PAGE as usize]);
                if core::mem::replace(&mut sums[at], new) == new {
                    break;
                }
                at += 1;
            }
            let from = (first + start as u64) * PAGE_SIZE;
            let to = size.min((first + at as u64) * PAGE_SIZE);
            if from < to {
                let written = write_all(file, from, &bytes[start * PAGE as usize..][..(to - from) as usize]);
                if written.is_err() {
                    // Somebody has to try it again.
                    sums[start..at].iter_mut().for_each(|sum| *sum = !*sum);
                }
                result = result.and(written);
            }
            at += 1;
        }
        result
    }
}

fn write_all(file: &Location, position: u64, bytes: &[u8]) -> Result<()> {
    let now = host::now(CLOCK_REALTIME);
    let mut input = Input::from_kernel(bytes);
    while input.left() > 0 {
        let left = input.left();
        let at = position + input.taken() as u64;
        let mut data = input.clone();
        let written = match file.memory_files() {
            // It was allowed to store something before the file was sealed.
            Some(files) => files.write_anyway(file.node, Position::At(at), &mut data, now)?,
            None => file.files().write(file.node, Position::At(at), &mut data, now)?,
        };
        input.skip((written.end - written.start) as usize);
        if input.left() == left {
            return Err(Error(EIO));
        }
    }
    Ok(())
}

// --- What calls do with the data of a file ----------------------------------------------------

/// The shared memory of whoever makes the current call. The kernel thread has none.
#[inline(always)]
fn of_caller() -> Option<&'static SharedMemory> {
    let is_in_process = is_in_container() && thread::current().process.get() != 0;
    is_in_process.then(|| &process::current().container().shared)
}

impl SharedMemory {
    /// Finds a file if somebody in this container has mapped it.
    #[inline(always)]
    fn find(&self, file: &Location) -> Option<Arc<MappedFile>> {
        // Nearly always, nobody has mapped anything.
        if self.mapped.load(SeqCst) & 1 << bit_of(file.node) == 0 { None } else { self.look_for(file) }
    }

    #[inline(never)]
    fn look_for(&self, file: &Location) -> Option<Arc<MappedFile>> {
        self.state.lock().files.find(file)
    }

    /// Does something with the parts of a file in the memory, if there are any.
    fn with_contents<T>(&self, file: &Location, act: impl FnOnce(&mut Contents) -> T) -> Option<T> {
        while let Some(mapped) = self.find(file) {
            let mut contents = mapped.contents.lock();
            if !contents.is_gone {
                return Some(act(&mut contents));
            }
        }
        None
    }

    /// Changes the data of a file, also where it is in the memory. `act` changes it in the file
    /// system, and runs once. It returns a result, and which bytes it has written. `again`
    /// writes the same bytes once more.
    fn change<T>(
        &self,
        file: &Location,
        mut act: impl FnMut() -> Result<(T, Range<u64>)>,
        again: impl Fn(&Range<u64>),
    ) -> Result<T> {
        let mut seen = self.added.load(SeqCst);
        let changed = self.with_contents(file, |contents| {
            let old = size_of_file(file)?;
            let (result, written) = act()?;
            let new = size_of_file(file)?;
            contents.refresh(file, written)?;
            contents.refresh(file, old.min(new)..old.max(new))?;
            Ok(result)
        });
        if let Some(changed) = changed {
            return changed;
        }
        let (result, written) = act()?;
        loop {
            let added = self.added.load(SeqCst);
            if added == seen {
                return Ok(result);
            }
            // Somebody has mapped a file in the meantime. If it was this one, the memory may have
            // what was there before. Somebody else may even have changed the same page there, and
            // brought all of it back to the file, over the new bytes.
            seen = added;
            let refreshed = self.with_contents(file, |contents| {
                again(&written);
                contents.refresh(file, written.clone())?;
                contents.refresh(file, size_of_file(file)?..u64::MAX)
            });
            match refreshed {
                Some(refreshed) => return refreshed.map(|()| result),
                None => again(&written),
            }
        }
    }
}

impl Contents {
    /// Some bytes of the file have changed. Brings them to the memory.
    fn refresh(&mut self, file: &Location, bytes: Range<u64>) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let first = self.index_of(bytes.start / PAGE_SIZE);
        for piece in &mut self.pieces[first..] {
            let from = bytes.start.max(piece.first * PAGE_SIZE);
            let to = bytes.end.min(piece.end() * PAGE_SIZE);
            if from >= to {
                break;
            }
            piece.refresh(file, from, to)?;
        }
        Ok(())
    }
}

impl MappedFile {
    fn read(&self, position: u64, to: &mut Output) -> Result<()> {
        let contents = self.contents.lock();
        let end = size_of_file(&self.file)?.min(position.saturating_add(to.room() as u64));
        let mut at = position;
        while at < end {
            let next = contents.pieces.get(contents.index_of(at / PAGE_SIZE));
            let start = next.map_or(end, |piece| piece.first * PAGE_SIZE);
            if let Some(piece) = next.filter(|_| start <= at) {
                let part = end.min(piece.end() * PAGE_SIZE) - at;
                to.write_shared(piece.place_of(at), part as usize)?;
                at += part;
            } else {
                let mut part = to.part((start.min(end) - at) as usize);
                let result = self.file.files().read(self.file.node, at, &mut part);
                let written = part.written();
                to.skip(written as usize);
                at += written as u64;
                result?;
                if written == 0 {
                    break; // Somebody has made the file shorter.
                }
            }
        }
        Ok(())
    }
}

/// These come in place of the functions of the file system with the same names, because a
/// part of the file can be in the shared memory.
impl Location {
    /// The file system itself.
    fn files(&self) -> &dyn FileSystem {
        &**self
    }

    fn mapped(&self) -> Option<Arc<MappedFile>> {
        of_caller()?.find(self)
    }

    fn change<T>(
        &self,
        mut act: impl FnMut() -> Result<(T, Range<u64>)>,
        again: impl Fn(&Range<u64>),
    ) -> Result<T> {
        match of_caller() {
            Some(shared) => shared.change(self, act, again),
            None => act().map(|(result, _)| result),
        }
    }

    pub fn read(&self, position: u64, to: &mut Output) -> Result<()> {
        match self.mapped() {
            Some(mapped) => mapped.read(position, to),
            None => self.files().read(self.node, position, to),
        }
    }

    /// Takes exactly those bytes that it has written. Returns where they end.
    pub fn write(&self, position: Position, from: &mut Input, now: Time) -> Result<u64> {
        let copy = from.clone();
        let act = || {
            // After an error in the middle, the file system may have taken more than it has written.
            let mut data = from.clone();
            let written = self.files().write(self.node, position, &mut data, now)?;
            from.skip((written.end - written.start) as usize);
            Ok((written.end, written))
        };
        self.change(act, |written| {
            let mut from = copy.clone();
            from.limit((written.end - written.start) as usize);
            // The first time has worked, and that counts.
            let _ = self.files().write(self.node, Position::At(written.start), &mut from, now);
        })
    }

    /// Gives the file other contents, if possible in one step.
    pub fn replace(&self, data: &[u8], now: Time) -> Result<()> {
        let replace = || self.files().replace(self.node, &mut &*data, now);
        self.change(
            || replace().map(|()| ((), 0..data.len() as u64)),
            |_| {
                let _ = replace();
            },
        )
    }

    pub fn set_attributes(&self, changes: &Changes) -> Result<()> {
        if changes.size.is_none() {
            return self.files().set_attributes(self.node, changes);
        }
        self.change(|| self.files().set_attributes(self.node, changes).map(|()| ((), 0..0)), |_| ())
    }

    pub fn punch(&self, start: u64, end: u64, now: Time) -> Result<()> {
        let punch = || self.files().punch(self.node, start, end, now);
        self.change(
            || punch().map(|()| ((), start..end)),
            |_| {
                let _ = punch();
            },
        )
    }

    pub fn allocate(&self, start: u64, end: u64, grows: bool, now: Time) -> Result<()> {
        self.change(|| self.files().allocate(self.node, start, end, grows, now).map(|()| ((), 0..0)), |_| ())
    }

    /// The next part with data, or without.
    pub fn find(&self, position: u64, wanted: Region) -> Result<Option<u64>> {
        self.write_back()?; // What a program has stored in a hole is data.
        self.files().find(self.node, position, wanted)
    }

    pub fn sync(&self) -> Result<()> {
        self.write_back()?;
        self.files().sync(self.node)
    }

    /// Brings what programs have stored in the shared memory to the file.
    fn write_back(&self) -> Result<()> {
        match self.mapped() {
            Some(mapped) => mapped.contents.lock().write_back(self, &EVERYWHERE),
            None => Ok(()),
        }
    }

    /// Has somebody mapped the file in a way that lets them store something in it?
    pub fn is_mapped_to_store(&self) -> bool {
        of_caller().is_some_and(|shared| shared.can_store_in(self))
    }
}

/// Brings everything that programs have stored in the shared memory to the files. This is part
/// of `sync`.
pub fn write_back_all() {
    if let Some(shared) = of_caller()
        && shared.mapped.load(SeqCst) != 0
    {
        // `sync` does not say whether it worked.
        let _ = shared.write_back(&EVERYWHERE, false);
    }
}
