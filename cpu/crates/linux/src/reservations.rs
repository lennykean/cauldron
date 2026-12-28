//! Reservations, and what glibc reserves for `malloc`. What does not fit in the first 4 GB of addresses gets far
//! ones, see `far.rs`.
//!
//! # What makes a memory large
//!
//! The memory of a process has no holes, so it reaches up to the last page that the program has opened. The
//! browser counts all of that: Chromium on Linux has 16 GB for all processes of a page together, no matter
//! how much of them is used. So what is opened has to be far down.
//!
//! **A large reservation leaves room in front of it.** Programs open little of one, mostly at its beginning:
//! Go reserves 1.1 GB and uses less than 100 MB, .NET 2 GB. What they map afterwards is in this room.
//!
//! **A wish for an address further up is not fulfilled.** V8 takes random addresses, and one of 64 is below
//! 4 GB. `mmap` may choose another place, and programs have to look at the answer. Who wishes for the same
//! address again gets it. With `MAP_FIXED_NOREPLACE`, `mmap` cannot choose, and the program may have no other
//! way. So only large reservations are refused, and only at first, as with far addresses: Java tries a few
//! places between 2 and 4 GB for its heap, and then takes any.
//!
//! # The heaps of glibc
//!
//! glibc's `malloc` begins a heap for nearly every new thread, up to eight for each processor, and
//! reserves 64 MB for each. Most of them never use more than the first 132 KB, but 40 heaps have
//! all the addresses of a process. Then not even the stack of a new thread finds a place.
//!
//! When that happens, the heaps give back what they have never opened. From then on, the rest of
//! such a heap only exists on paper. It can still grow if there is room behind it. If not, glibc
//! begins another heap for this thread, as it does when the 64 MB are full.
//!
//! **A thread has to get a heap.** Without one, glibc asks twice for it in each `malloc`, and then maps
//! pages for this block alone. So when there is no place left, new heaps are small and behind the shared
//! window, see `beyond.rs`.

use crate::beyond::end_of_places;
use crate::far::LARGE;
use crate::kernel::errno::*;
use crate::kernel::{Error, Result};
use crate::layout::{BEHIND_END, END, area, area_behind_heap, room_below};
use crate::mappings::*;
use crate::memory::{Memory, Request};
use core::ops::Range;
use guest::memory;

/// The room in front of a large reservation.
const ROOM_IN_FRONT: u32 = 256 << 20;

/// What glibc reserves for a heap. It begins at a multiple of this, so glibc can calculate from
/// the address of a block in which heap it is.
pub const HEAP: u32 = 64 << 20;

/// What a heap keeps at least, and how large a new one is.
const SMALL_HEAP: u32 = 4 << 20;

/// A new heap is not worth it if there is less room. glibc opens 132 KB at first.
pub const SMALLEST_HEAP: u32 = 512 << 10;

/// What a heap begins with: glibc's `heap_info`.
struct HeapInfo {
    arena: u64,
    /// The heap that this thread has filled before, or 0.
    previous: u64,
    /// How much of it is in use.
    size: u64,
    /// How much of it glibc has made accessible.
    opened: u64,
}

impl HeapInfo {
    fn at(start: u32) -> Self {
        let number = |index: u64| guest::memory::read_own(start as u64 + index * 8);
        Self { arena: number(0), previous: number(1), size: number(2), opened: number(3) }
    }

    /// Other programs have reservations as well, and may count on every address of them.
    fn is_right(&self, opened: u32) -> bool {
        self.opened == opened as u64
            && (1..=self.opened).contains(&self.size)
            && self.previous % HEAP as u64 == 0
            && self.arena != 0
    }
}

/// Heaps can only begin at a few places, and other mappings anywhere. So those stay away from the
/// places as long as they can. A mapping that does not fit between two of them can be anywhere.
/// Returns where the beginning of the heap ends that is between two addresses.
pub fn start_of_heap(range: Range<u32>) -> Option<u32> {
    let start = range.start / HEAP * HEAP;
    let start = if range.start < start + SMALL_HEAP { start } else { start.checked_add(HEAP)? };
    let is_small = range.end - range.start <= HEAP - SMALL_HEAP;
    (is_small && start < range.end).then_some(start + SMALL_HEAP)
}

impl Request {
    /// Can this be what `malloc` maps for one block, after it got no heap? For a block that is as large
    /// as a heap, it does not ask for one.
    pub fn is_for_block(&self) -> bool {
        let is_usual = self.protection == (READ | WRITE) as u32 && self.address == 0;
        is_usual && self.length < HEAP as u64 / 2 && self.is_for_new_pages() && !self.is_fixed()
    }

    /// Is this what glibc asks for to get a heap? First it wants twice the length, so that there
    /// is a multiple of 64 MB in it. If it does not get that, it tries whether it is lucky.
    pub fn is_for_heap(&self, length: u32) -> bool {
        self.is_reservation() && self.address == 0 && self.length == length as u64
    }
}

impl Memory {
    /// What is real of a heap, from an address in it on.
    fn real_part(&self, start: u32) -> Option<Range<u32>> {
        let mut end = start;
        for mapping in self.table.within(start..end_of_places(start)) {
            if mapping.start > end || mapping.flags & IS_HEAP == 0 {
                break;
            }
            end = mapping.end;
        }
        (end > start).then_some(start..end)
    }

    /// `munmap` for a range that begins in a heap. What else is at its addresses does not belong to it. Returns
    /// false if there is no heap.
    pub fn unmap_heap(&mut self, range: Range<u64>) -> Result<bool> {
        let Some(part) = self.heap_part(range.start) else { return Ok(false) };
        let start = part.start.max(range.start as u32);
        let end = range.end.next_multiple_of(PAGE as u64).min(part.end as u64) as u32;
        if start < end {
            self.unmap(start..end)?;
        }
        Ok(true)
    }

    /// Free addresses for something that can be anywhere. If there are none, windows with far addresses and the
    /// heaps of glibc have to give back what they do not use.
    pub fn find_room(&mut self, length: u32, align: u32) -> Option<u32> {
        /// How much windows keep at first, so that they can grow.
        const KEPT: [u32; 3] = [16 << 20, 1 << 20, 0];
        for kept in KEPT {
            let place = self.find_gap(length, align, start_of_heap);
            if place.is_some() || !self.shrink_windows(kept) && kept == 0 {
                break;
            }
        }
        self.find_gap(length, align, start_of_heap)
            .or_else(|| {
                if self.shrink_heaps() { self.find_gap(length, align, start_of_heap) } else { None }
            })
            .or_else(|| self.find_gap(length, align, |_| None))
    }

    /// The same, but nobody has to give anything back.
    pub fn find_gap(
        &self,
        length: u32,
        align: u32,
        kept: fn(Range<u32>) -> Option<u32>,
    ) -> Option<u32> {
        let place = |area| self.table.find_room_beside(area, length, align, kept);
        place(self.room_below())
            .or_else(|| place(area_behind_heap(self.heap.end)))
            .or_else(|| place(area()))
    }

    /// Where a large reservation can be, with room in front of it.
    pub fn place_for_reservation(&self, request: &Request, length: u32) -> Option<u32> {
        if !request.is_reservation() || request.length < LARGE {
            return None;
        }
        let room = area_behind_heap(self.heap.end);
        let start = room.start.saturating_add(ROOM_IN_FRONT);
        self.table.find_room_beside(start..room.end, length, PAGE, start_of_heap)
    }

    /// Would the memory have to get larger than it is or will be soon, if something ends here?
    fn is_far_up(&self, end: u32) -> bool {
        let is_open = |mapping: &&Mapping| mapping.start < END && mapping.protection != 0;
        let highest = self.table.all().iter().rev().find(is_open).map_or(0, |mapping| mapping.end);
        end > highest.max(area().start + ROOM_IN_FRONT)
    }

    /// Does the program only wish for an address, and should it get another one?
    pub fn is_wish_too_far_up(&mut self, start: u32, end: u32) -> bool {
        let is_refused = self.is_far_up(end) && self.refused != start as u64;
        self.refused = if is_refused { start as u64 } else { 0 };
        is_refused
    }

    /// The same for a reservation that can only be there. Who insists gets it.
    pub fn is_too_far_up(&mut self, request: &Request, end: u32) -> bool {
        let is_large =
            request.is_for_new_pages() && request.protection == 0 && request.length >= LARGE;
        is_large && self.is_far_up(end) && !self.far.insists_on(request.length)
    }

    /// How many addresses are free where `mmap` looks first.
    pub fn free_addresses(&self) -> u32 {
        let area = area();
        let within = self.table.within(area.clone()).iter();
        let used = |mapping: &Mapping| mapping.end.min(area.end) - mapping.start.max(area.start);
        area.end - area.start - within.map(used).sum::<u32>()
    }

    /// What a large program leaves below its emulator.
    fn room_below(&self) -> Range<u32> {
        // Before a program is loaded, nobody knows yet what that is.
        if self.heap.end == 0 { 0..0 } else { room_below(self.heap.end) }
    }

    /// The first address where `mmap` looks.
    fn start_of_room(&self) -> u32 {
        let below = self.room_below();
        if below.is_empty() { area().start } else { below.start }
    }

    /// Where heaps can begin.
    fn heaps(&self) -> impl Iterator<Item = u32> + use<> {
        (self.start_of_room().next_multiple_of(HEAP)..END).step_by(HEAP as usize)
    }

    /// Are there few places left for something that is as large as a heap, and is there another way?
    /// Even a small heap takes such a place from everybody, because it is at its beginning.
    pub fn should_heaps_be_far(&self) -> bool {
        const KEPT: usize = 16;
        let is_free = |&start: &u32| start <= END - HEAP && self.table.is_free(start..start + HEAP);
        memory::has_far() && self.heaps().filter(is_free).take(KEPT).count() < KEPT
    }

    /// Returns false if no heap can give anything back.
    fn shrink_heaps(&mut self) -> bool {
        let mut has_shrunk = false;
        for start in self.heaps() {
            let Some(rest) = self.unused_part(start) else { continue };
            let is_heap = |mapping: &mut Mapping| mapping.flags |= IS_HEAP;
            let is_marked =
                self.table.has_room() && self.table.change(start..rest.end, is_heap).is_ok();
            has_shrunk |= is_marked && self.unmap(rest).is_ok();
        }
        has_shrunk
    }

    /// If a heap begins here, and all of it is real: the part that it can do without.
    fn unused_part(&self, start: u32) -> Option<Range<u32>> {
        let is_plain = |mapping: &&Mapping| mapping.kind == Kind::Private && mapping.file == 0;
        let end = start + HEAP;
        let opened = self.table.at(start).filter(is_plain)?;
        let rest = self.table.at(opened.end).filter(is_plain)?;
        if opened.protection != READ | WRITE || rest.protection != 0 || rest.end < end {
            return None;
        }
        let length = opened.end - start;
        let kept = start + length.saturating_mul(2).max(SMALL_HEAP);
        (kept < end && HeapInfo::at(start).is_right(length)).then_some(kept..end)
    }

    /// Reserves a heap that is small from the beginning, where the most room is behind it.
    pub fn reserve_heap(&mut self) -> Result<u32> {
        self.reserve_heap_at(self.heaps())
    }

    /// The same behind the shared window. Returns its place.
    pub fn reserve_heap_behind(&mut self) -> Result<u32> {
        self.open_places_behind(HEAP)?;
        self.window_behind()?;
        let first = guest::memory::shared_end().next_multiple_of(HEAP);
        self.reserve_heap_at((first..BEHIND_END).step_by(HEAP as usize))
    }

    fn reserve_heap_at(&mut self, starts: impl Iterator<Item = u32>) -> Result<u32> {
        let limit = |start: u32| end_of_places(start).min(start.saturating_add(HEAP));
        let room = |&start: &u32| self.table.free_after(start, limit(start));
        let start = starts.max_by_key(room).ok_or(Error(ENOMEM))?;
        let length = room(&start).min(SMALL_HEAP);
        if length < SMALLEST_HEAP {
            return Err(Error(ENOMEM));
        }
        self.add_heap_pages(start..start + length)?;
        Ok(start)
    }

    fn add_heap_pages(&mut self, range: Range<u32>) -> Result<()> {
        let new = if range.start < END {
            Mapping::new(range, 0, Kind::Private)
        } else {
            Mapping { uses: self.window_behind()?, ..Mapping::new(range, 0, Kind::Far) }
        };
        self.add_pages(Mapping { flags: IS_HEAP | NO_RESERVE, ..new }, None)
    }

    /// The heap with this address, as far as it is real.
    fn heap_part(&self, address: u64) -> Option<Range<u32>> {
        self.heap_at(u32::try_from(address).ok()?)
    }

    /// The same for a place, which can also be behind the shared window.
    pub fn heap_at(&self, place: u32) -> Option<Range<u32>> {
        let start = place / HEAP * HEAP;
        let part = self.real_part(start)?;
        Some(start..part.end.min(start.saturating_add(HEAP))).filter(|part| part.contains(&place))
    }

    /// glibc can give back the end of a heap with a new mapping without access, and open it again
    /// later. That is still a part of the heap: otherwise, nobody would look whether the heap grows
    /// into the memory of somebody else.
    pub fn flags_of_heap(&self, range: Range<u32>) -> u16 {
        let is_inside = |part: &Range<u32>| range.end <= part.end;
        let heap = self.heap_part(range.start as u64).filter(is_inside);
        let first = heap.and_then(|_| self.table.at(range.start));
        first.map_or(0, |first| first.flags & IS_HEAP)
    }

    /// One page more than glibc has opened is always real. That is where its next call begins, so
    /// it is certain that this is about the heap, and not about something else behind it.
    pub fn extend_heap(&mut self, range: &Range<u32>) -> Result<()> {
        let Some(part) = self.heap_at(range.start) else { return Ok(()) };
        let limit = end_of_places(part.start).min(part.start.saturating_add(HEAP));
        let end = range.end.saturating_add(PAGE).min(limit);
        if end <= part.end {
            return Ok(());
        }
        if self.table.free_after(part.end, limit) < end - part.end {
            return Err(Error(ENOMEM));
        }
        self.add_heap_pages(part.end..end)
    }
}
