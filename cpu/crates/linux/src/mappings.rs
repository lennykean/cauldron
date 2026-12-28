//! The table of mappings: which addresses are in use, and for what.
//!
//! This is only bookkeeping. It never touches the memory that it describes, so the
//! tests run on the PC. `memory.rs` does the rest.

use crate::far::address_of;
use crate::layout::pages;
use crate::memory::USED;
use core::ops::Range;

pub const PAGE: u32 = 4096;

// Protection, as in `mmap`.
pub const READ: u8 = 1;
pub const WRITE: u8 = 2;
pub const EXECUTE: u8 = 4;

/// What a mapping is, beyond its protection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    /// Memory that begins as zeros, or a private copy of a file.
    Private,
    /// In the shared window. The kernel keeps it.
    Shared,
    /// What `brk` moves the end of.
    Heap,
    /// The stack of the main thread.
    Stack,
    /// The code that ends signal handlers.
    Vdso,
    /// What the program only knows by a far address. See `far.rs`.
    Far,
    /// The emulator's own. The program does not know that it is there, and cannot
    /// change it.
    Own,
}

// Flags.
/// The program said that it is a stack.
pub const IS_STACK: u16 = 1;
/// A child of `fork` sees zeros here.
pub const WIPE_ON_FORK: u16 = 2;
/// `mmap` was told that it does not count as used memory.
pub const NO_RESERVE: u16 = 4;
/// The program could write here at some time, so a copy of a file may have changed.
pub const WAS_WRITABLE: u16 = 8;
/// A child of `fork` does not have this mapping.
pub const NOT_IN_CHILD: u16 = 16;
/// The file ended before these pages. Any access is a SIGBUS.
pub const PAST_FILE: u16 = 32;
/// Shared memory that the program may make writable. It cannot do that with a file that it has
/// only opened for reading.
pub const MAY_WRITE: u16 = 64;
/// The real part of a heap that glibc has reserved. See `reservations.rs`.
pub const IS_HEAP: u16 = 256;
/// Somebody else has written to the code here, for example a debugger. That can happen again at any
/// time, also if the program itself cannot do it.
pub const WRITTEN_BY_OTHERS: u16 = 512;
/// A copy of a file that was mapped as shared, but only to read it.
pub const SHARED_COPY: u16 = 1024;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mapping {
    pub start: u32,
    /// The first address behind it.
    pub end: u32,
    /// Where it begins in its file.
    pub offset: u64,
    /// The number of its file in the list of files, or 0.
    pub file: u16,
    /// How often the program has mapped this. It can only be more than 1 for shared memory:
    /// the kernel has one place for it, and returns the same address each time. With
    /// [`Kind::Far`], this is the number of its window, see `far.rs`.
    pub uses: u16,
    pub protection: u8,
    pub kind: Kind,
    pub flags: u16,
}

impl Mapping {
    /// What is behind the last one in the table. The kernel thread reads the table up to here.
    const NONE: Mapping = Mapping {
        start: 0,
        end: 0,
        offset: 0,
        file: 0,
        uses: 0,
        protection: 0,
        kind: Kind::Private,
        flags: 0,
    };

    /// A mapping that has nothing to do with a file.
    pub fn new(range: Range<u32>, protection: u8, kind: Kind) -> Mapping {
        let (start, end) = (range.start, range.end);
        Mapping { start, end, offset: 0, file: 0, uses: 1, protection, kind, flags: 0 }
    }

    pub fn length(&self) -> u32 {
        self.end - self.start
    }

    pub fn contains(&self, address: u32) -> bool {
        self.start <= address && address < self.end
    }

    /// Is this what comes right after `before`, with the same properties?
    fn continues(&self, before: &Mapping) -> bool {
        before.end == self.start
            && before.protection == self.protection
            && before.kind == self.kind
            && before.flags == self.flags
            && before.file == self.file
            && before.uses == self.uses
            && (self.file == 0 || before.offset + before.length() as u64 == self.offset)
    }

    /// What a change to this protection results in. Nobody knows for which use it is, if
    /// there are several, so all of them keep what they may do.
    pub fn with_protection(&self, protection: u8) -> u8 {
        if self.kind == Kind::Shared && self.uses > 1 {
            self.protection | protection
        } else {
            protection
        }
    }

    /// Are these the pages behind the end of the file that `first` is from?
    pub fn is_rest_of(&self, first: &Mapping) -> bool {
        let flags = first.flags | PAST_FILE;
        self.is_past_file() && self.continues(&Mapping { flags, ..*first })
    }

    pub fn is_past_file(&self) -> bool {
        self.flags & PAST_FILE != 0
    }

    /// What the program can really do here.
    fn allowed(&self) -> u8 {
        if self.is_past_file() { 0 } else { self.protection }
    }

    /// The part of this mapping between two addresses inside of it.
    pub fn part(&self, start: u32, end: u32) -> Mapping {
        let offset = if self.file == 0 { 0 } else { self.offset + (start - self.start) as u64 };
        Mapping { start, end, offset, ..*self }
    }
}

/// Writes what the program may do with pages, for everybody who does not look at the table.
/// `Memory::note_window` does it for shared memory, which can have more mappings than those here.
fn allow(mapping: &Mapping, protection: u8) {
    if mapping.kind != Kind::Shared {
        note_rights(mapping.start..mapping.end, protection);
    }
}

/// Writes what the program may do with these pages.
pub fn note_rights(range: Range<u32>, protection: u8) {
    USED.mark(pages().start + range.start / PAGE..pages().start + range.end / PAGE);
    guest::memory::allow(range, protection);
}

/// Where an address of the program is, in the process's own memory or in the window.
pub fn place_of(address: u64) -> Option<u32> {
    match u32::try_from(address) {
        Ok(place) => Some(place),
        Err(_) => guest::memory::place_of_far(guest::memory::without_tag(address)),
    }
}

/// The table is full. Linux has a limit for this too.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Full;

/// Sorted by address, without overlaps, and with neighbours joined where they are
/// the same. The memory for it is reserved once, because the allocator needs this
/// table to get memory.
pub struct Mappings {
    entries: &'static mut [Mapping],
    count: usize,
    most: usize,
}

impl Mappings {
    pub const fn new(entries: &'static mut [Mapping]) -> Self {
        Self { entries, count: 0, most: 0 }
    }

    pub fn all(&self) -> &[Mapping] {
        &self.entries[..self.count]
    }

    /// How many there ever were at the same time. Behind these, the memory is still empty.
    pub fn most(&self) -> usize {
        self.most
    }

    /// The index of the first mapping that ends after `address`.
    fn index_after(&self, address: u32) -> usize {
        self.all().partition_point(|mapping| mapping.end <= address)
    }

    pub fn at(&self, address: u32) -> Option<&Mapping> {
        self.all().get(self.index_after(address)).filter(|mapping| mapping.contains(address))
    }

    /// What a program finds at an address. It does not know about the emulator's mappings.
    pub fn find_for_program(&self, address: u64) -> Option<Mapping> {
        let is_near = address >> 32 == 0;
        let place = place_of(address)?;
        let is_known = |mapping: &&Mapping| match mapping.kind {
            Kind::Own => false,
            Kind::Far => address_of(place, mapping.uses) == guest::memory::without_tag(address),
            _ => is_near,
        };
        self.at(place).filter(is_known).copied()
    }

    /// A mapping, and the pages of it that are behind the end of its file.
    pub fn with_rest(&self, first: &Mapping) -> [Option<Mapping>; 2] {
        let rest = self.at(first.end).filter(|rest| rest.is_rest_of(first));
        [Some(*first), rest.copied()]
    }

    /// All mappings that have at least one address in the range.
    pub fn within(&self, range: Range<u32>) -> &[Mapping] {
        let first = self.index_after(range.start);
        let count = self.all()[first..].partition_point(|mapping| mapping.start < range.end);
        &self.all()[first..first + count]
    }

    pub fn is_free(&self, range: Range<u32>) -> bool {
        self.within(range).is_empty()
    }

    /// Is every address of the range in some mapping that the program knows about?
    pub fn covers(&self, range: Range<u32>) -> bool {
        let mut at = range.start;
        for mapping in self.within(range.clone()) {
            if mapping.start > at || mapping.kind == Kind::Own {
                return false;
            }
            at = mapping.end;
        }
        at >= range.end
    }

    /// The lowest place in `area` with `length` free bytes, at a multiple of `align`.
    pub fn find_room(&self, area: Range<u32>, length: u32, align: u32) -> Option<u32> {
        self.find_room_beside(area, length, align, |_| None)
    }

    /// The same, but some free places are for something else: `kept` returns the address behind
    /// such a place, if one is between two addresses.
    pub fn find_room_beside(
        &self,
        area: Range<u32>,
        length: u32,
        align: u32,
        kept: impl Fn(Range<u32>) -> Option<u32>,
    ) -> Option<u32> {
        let place = |from: u32| from.checked_next_multiple_of(align);
        // The first place in a gap.
        let fitting = |mut at: u32, end: u32| loop {
            let last = at.checked_add(length).filter(|&last| last <= end)?;
            match kept(at..last) {
                None => return Some(at),
                Some(behind) => at = place(behind)?,
            }
        };
        let mut at = place(area.start)?;
        for mapping in &self.all()[self.index_after(area.start)..] {
            if let Some(at) = fitting(at, mapping.start.min(area.end)) {
                return Some(at);
            }
            if mapping.start >= area.end {
                return None;
            }
            at = place(mapping.end.max(area.start))?;
        }
        fitting(at, area.end)
    }

    /// How many bytes from `address` on are free, up to `end`.
    pub fn free_after(&self, address: u32, end: u32) -> u32 {
        let next =
            self.all().get(self.index_after(address)).map_or(end, |next| next.start.min(end));
        next.saturating_sub(address)
    }

    /// The free addresses around this one, as far as they are in `area`. If it is not free, this
    /// is empty.
    pub fn gap_around(&self, address: u32, area: Range<u32>) -> Range<u32> {
        let before = self.index_after(address).checked_sub(1).map(|index| &self.entries[index]);
        let start = before.map_or(area.start, |before| before.end.max(area.start));
        match self.free_after(address, area.end) {
            0 => address..address,
            free => start..address + free,
        }
    }

    fn insert_at(&mut self, index: usize, mapping: Mapping) -> Result<(), Full> {
        if self.count == self.entries.len() {
            return Err(Full);
        }
        self.entries.copy_within(index..self.count, index + 1);
        self.entries[index] = mapping;
        self.count += 1;
        self.most = self.most.max(self.count);
        Ok(())
    }

    fn remove_at(&mut self, indexes: Range<usize>) {
        self.entries.copy_within(indexes.end..self.count, indexes.start);
        let before = self.count;
        self.count -= indexes.len();
        self.entries[self.count..before].fill(Mapping::NONE);
    }

    /// Adds a mapping. Its range has to be free.
    pub fn insert(&mut self, mapping: Mapping) -> Result<(), Full> {
        debug_assert!(mapping.start < mapping.end);
        debug_assert!(self.is_free(mapping.start..mapping.end));
        if mapping.kind != Kind::Own && mapping.allowed() != 0 {
            allow(&mapping, mapping.allowed());
        }
        let index = self.index_after(mapping.start);
        let joins_before = index > 0 && mapping.continues(&self.entries[index - 1]);
        let joins_after = index < self.count && self.entries[index].continues(&mapping);
        match (joins_before, joins_after) {
            (true, true) => {
                self.entries[index - 1].end = self.entries[index].end;
                self.remove_at(index..index + 1);
            }
            (true, false) => self.entries[index - 1].end = mapping.end,
            (false, true) => {
                self.entries[index].start = mapping.start;
                self.entries[index].offset = mapping.offset;
            }
            (false, false) => self.insert_at(index, mapping)?,
        }
        Ok(())
    }

    /// Makes sure that no mapping crosses this address. Returns the index of the
    /// first one behind it.
    fn split(&mut self, address: u32) -> Result<usize, Full> {
        let index = self.index_after(address);
        let Some(&mapping) = self.all().get(index).filter(|mapping| mapping.start < address) else {
            return Ok(index);
        };
        self.insert_at(index + 1, mapping.part(address, mapping.end))?;
        self.entries[index].end = address;
        Ok(index + 1)
    }

    /// Adds shared memory, of which a part or everything may be there already. Then it has one
    /// more use, and allows what any of its uses allows.
    pub fn insert_shared(&mut self, mapping: Mapping) -> Result<(), Full> {
        let Mapping { start, end, protection, flags, .. } = mapping;
        // Every gap can become an entry, and both ends can split one.
        if self.count + self.within(start..end).len() + 6 > self.entries.len() {
            return Err(Full);
        }
        let mut at = start;
        while at < end {
            let present = self.at(at).map(|present| present.end.min(end));
            let next = present.unwrap_or_else(|| at + self.free_after(at, end));
            if present.is_some() {
                self.change(at..next, |mapping| {
                    mapping.uses = mapping.uses.saturating_add(1);
                    mapping.protection |= protection;
                    mapping.flags |= flags;
                })?;
            } else {
                self.insert(mapping.part(at, next))?;
            }
            at = next;
        }
        Ok(())
    }

    /// Is there room for a change that splits up to two mappings, and adds up to four?
    pub fn has_room(&self) -> bool {
        self.count + 6 <= self.entries.len()
    }

    /// Ends one use of everything in a range, except for what belongs to the emulator. What has
    /// no other use is free then.
    pub fn remove(&mut self, range: Range<u32>) -> Result<(), Full> {
        if !self.has_room() {
            return Err(Full);
        }
        let first = self.split(range.start)?;
        let last = self.split(range.end)?;
        let mut kept = first;
        for index in first..last {
            let mut mapping = self.entries[index];
            if mapping.kind != Kind::Own {
                if mapping.uses <= 1 || mapping.kind == Kind::Far {
                    if mapping.allowed() != 0 {
                        allow(&mapping, 0);
                    }
                    continue;
                }
                // This many were not counted, so nobody knows when the last one ends.
                if mapping.uses != u16::MAX {
                    mapping.uses -= 1;
                }
            }
            self.entries[kept] = mapping;
            kept += 1;
        }
        self.remove_at(kept..last);
        self.join(first..kept);
        Ok(())
    }

    /// Changes all mappings in a range, and joins those that become the same.
    pub fn change(&mut self, range: Range<u32>, change: impl Fn(&mut Mapping)) -> Result<(), Full> {
        if !self.has_room() {
            return Err(Full);
        }
        let first = self.split(range.start)?;
        let last = self.split(range.end)?;
        for mapping in &mut self.entries[first..last] {
            if mapping.kind != Kind::Own {
                let before = mapping.allowed();
                change(mapping);
                if mapping.allowed() != before {
                    allow(mapping, mapping.allowed());
                }
            }
        }
        self.join(first..last);
        Ok(())
    }

    /// Sets a flag for all mappings in a range. If the table is full, a mapping that is only
    /// partly in the range gets the flag as a whole, so this always works.
    pub fn mark(&mut self, range: Range<u32>, flag: u16) {
        if self.change(range.clone(), |mapping| mapping.flags |= flag).is_err() {
            let first = self.index_after(range.start);
            let entries = &mut self.entries[first..self.count];
            for mapping in entries.iter_mut().take_while(|mapping| mapping.start < range.end) {
                mapping.flags |= flag;
            }
        }
    }

    /// Joins neighbours that are the same, from the one before these indexes to the one after.
    fn join(&mut self, indexes: Range<usize>) {
        let mut kept = indexes.start.saturating_sub(1);
        let end = (indexes.end + 1).min(self.count);
        for index in kept + 1..end {
            if self.entries[index].continues(&self.entries[kept]) {
                self.entries[kept].end = self.entries[index].end;
            } else {
                kept += 1;
                self.entries[kept] = self.entries[index];
            }
        }
        if kept + 1 < end {
            self.remove_at(kept + 1..end);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    extern crate std;
    use std::boxed::Box;
    use std::vec::Vec;

    fn mapping(start: u32, end: u32) -> Mapping {
        Mapping::new(start..end, READ, Kind::Private)
    }

    fn table(capacity: usize) -> Mappings {
        // For the bytes that say what each page is for. Nothing else is used.
        static MEMORY: std::sync::Once = std::sync::Once::new();
        MEMORY.call_once(|| {
            let memory = std::vec![0u8; pages().end as usize].into_boxed_slice();
            guest::memory::set_base(Box::leak(memory).as_mut_ptr());
        });
        let entries = std::vec![mapping(0, 0); capacity].into_boxed_slice();
        Mappings::new(Box::leak(entries))
    }

    fn ranges(table: &Mappings) -> Vec<(u32, u32)> {
        table.all().iter().map(|mapping| (mapping.start, mapping.end)).collect()
    }

    #[test]
    fn joins_neighbours_that_are_the_same() {
        let mut table = table(10);
        table.insert(mapping(0x1000, 0x2000)).unwrap();
        table.insert(mapping(0x3000, 0x4000)).unwrap();
        table.insert(mapping(0x2000, 0x3000)).unwrap();
        assert_eq!(ranges(&table), [(0x1000, 0x4000)]);
        table.insert(Mapping { protection: WRITE, ..mapping(0x4000, 0x5000) }).unwrap();
        assert_eq!(ranges(&table), [(0x1000, 0x4000), (0x4000, 0x5000)]);
        table.change(0x4000..0x5000, |mapping| mapping.protection = READ).unwrap();
        assert_eq!(ranges(&table), [(0x1000, 0x5000)]);
    }

    #[test]
    fn joins_files_only_if_the_offset_goes_on() {
        let mut table = table(10);
        let file = |start, end, offset| Mapping { file: 1, offset, ..mapping(start, end) };
        table.insert(file(0x1000, 0x2000, 0x1000)).unwrap();
        table.insert(file(0x2000, 0x3000, 0x2000)).unwrap();
        table.insert(file(0x3000, 0x4000, 0x7000)).unwrap();
        assert_eq!(ranges(&table), [(0x1000, 0x3000), (0x3000, 0x4000)]);
        table.remove(0x1000..0x2000).unwrap();
        assert_eq!(table.at(0x2000).unwrap().offset, 0x2000);
    }

    #[test]
    fn counts_how_often_shared_memory_is_mapped() {
        let mut table = table(20);
        let shared = |first: u32, last: u32, protection| {
            let (start, end) = (0x1000 * first, 0x1000 * last);
            let offset = 0x1000 * (first as u64 - 1);
            Mapping { file: 1, offset, protection, kind: Kind::Shared, ..mapping(start, end) }
        };
        let uses = |table: &Mappings| -> Vec<(u32, u32, u16, u8)> {
            let all = table.all().iter();
            all.map(|m| (m.start >> 12, m.end >> 12, m.uses, m.protection)).collect()
        };
        table.insert_shared(shared(1, 5, READ)).unwrap();
        table.insert_shared(shared(3, 9, WRITE)).unwrap();
        assert_eq!(uses(&table), [(1, 3, 1, 1), (3, 5, 2, 3), (5, 9, 1, 2)]);
        assert_eq!(table.at(0x5000).unwrap().offset, 0x4000);
        // The first one ends. What both had stays, with everything that it allowed.
        table.remove(0x1000..0x5000).unwrap();
        assert_eq!(uses(&table), [(3, 5, 1, 3), (5, 9, 1, 2)]);
        table.insert_shared(shared(1, 11, READ)).unwrap();
        assert_eq!(uses(&table), [(1, 3, 1, 1), (3, 9, 2, 3), (9, 11, 1, 1)]);
        table.remove(0x3000..0x9000).unwrap();
        table.remove(0x3000..0x9000).unwrap();
        assert_eq!(uses(&table), [(1, 3, 1, 1), (9, 11, 1, 1)]);
        table.remove(0..0xF000).unwrap();
        assert_eq!(uses(&table), []);
    }

    #[test]
    fn splits_what_is_only_partly_removed() {
        let mut table = table(10);
        table.insert(Mapping { file: 1, ..mapping(0x1000, 0x9000) }).unwrap();
        table.remove(0x3000..0x5000).unwrap();
        assert_eq!(ranges(&table), [(0x1000, 0x3000), (0x5000, 0x9000)]);
        assert_eq!(table.at(0x5000).unwrap().offset, 0x4000);
        assert!(table.at(0x4000).is_none());
        assert!(table.covers(0x5000..0x9000) && !table.covers(0x2000..0x6000));
    }

    #[test]
    fn marks_a_range_even_if_there_is_no_room_to_split() {
        let marked = |capacity| {
            let mut table = table(capacity);
            table.insert(mapping(0x1000, 0x9000)).unwrap();
            table.insert(mapping(0xA000, 0xB000)).unwrap();
            table.mark(0x3000..0x4000, WAS_WRITABLE);
            [0x1000, 0x3000, 0x8000, 0xA000].map(|address| table.at(address).unwrap().flags)
        };
        assert_eq!(marked(10), [0, WAS_WRITABLE, 0, 0]);
        assert_eq!(marked(2), [WAS_WRITABLE, WAS_WRITABLE, WAS_WRITABLE, 0]);
    }

    #[test]
    fn finds_the_first_room() {
        let mut table = table(10);
        table.insert(mapping(0x1000, 0x2000)).unwrap();
        table.insert(mapping(0x4000, 0x6000)).unwrap();
        assert_eq!(table.find_room(0..0x10000, 0x1000, 0x1000), Some(0));
        assert_eq!(table.find_room(0x1000..0x10000, 0x2000, 0x1000), Some(0x2000));
        assert_eq!(table.find_room(0x1000..0x10000, 0x3000, 0x1000), Some(0x6000));
        assert_eq!(table.find_room(0x1000..0x10000, 0x1000, 0x8000), Some(0x8000));
        assert_eq!(table.find_room(0x1000..0x8000, 0x3000, 0x1000), None);
        assert_eq!(table.find_room(0x4800..0x8000, 0x1000, 0x1000), Some(0x6000));
        assert_eq!(table.free_after(0x2000, 0x10000), 0x2000);
        assert_eq!(table.free_after(0x4000, 0x10000), 0);
        assert_eq!(table.free_after(0x6000, 0x8000), 0x2000);
    }

    #[test]
    fn finds_the_gap_around_an_address() {
        let mut table = table(10);
        table.insert(mapping(0x3000, 0x4000)).unwrap();
        table.insert(mapping(0x8000, 0x9000)).unwrap();
        let gap = |address| table.gap_around(address, 0x1000..0x20000);
        assert_eq!(gap(0x2000), 0x1000..0x3000);
        assert_eq!(gap(0x4000), 0x4000..0x8000);
        assert_eq!(gap(0x7000), 0x4000..0x8000);
        assert_eq!(gap(0x9000), 0x9000..0x20000);
        assert!(gap(0x3000).is_empty() && gap(0x8000).is_empty());
    }

    #[test]
    fn keeps_what_belongs_to_the_emulator() {
        let mut table = table(10);
        table.insert(mapping(0x1000, 0x2000)).unwrap();
        table.insert(Mapping { kind: Kind::Own, ..mapping(0x2000, 0x3000) }).unwrap();
        table.insert(mapping(0x3000, 0x4000)).unwrap();
        table.remove(0x1000..0x4000).unwrap();
        assert_eq!(ranges(&table), [(0x2000, 0x3000)]);
        assert!(!table.covers(0x2000..0x3000));
    }

    #[test]
    fn says_when_it_is_full() {
        let mut table = table(7);
        table.insert(mapping(0x1000, 0x9000)).unwrap();
        table.remove(0x3000..0x4000).unwrap();
        assert_eq!(table.remove(0x5000..0x6000), Err(Full));
        assert_eq!(ranges(&table), [(0x1000, 0x3000), (0x4000, 0x9000)]);
    }

    /// Compares with the simplest model: one entry for each page.
    #[test]
    fn matches_a_table_of_pages() {
        const PAGES: u32 = 64;
        /// Nothing can be mapped at the first pages.
        const FIRST: u32 = 1000;
        let mut table = table(200);
        let mut pages: Vec<Option<(u8, u16, u64)>> = std::vec![None; PAGES as usize];
        let mut seed = 1u32;
        let mut random = |below: u32| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 16) % below
        };
        for _ in 0..20000 {
            let start = random(PAGES);
            let end = start + 1 + random(PAGES - start);
            let range = (FIRST + start) * PAGE..(FIRST + end) * PAGE;
            let indexes = start as usize..end as usize;
            match random(3) {
                0 => {
                    let (protection, file) = (random(3) as u8, random(3) as u16);
                    let offset = if file == 0 { 0 } else { random(4) as u64 * PAGE as u64 };
                    table.remove(range.clone()).unwrap();
                    let new = mapping(range.start, range.end);
                    table.insert(Mapping { protection, file, offset, ..new }).unwrap();
                    for page in indexes {
                        let past = (page as u32 - start) as u64 * PAGE as u64;
                        pages[page] =
                            Some((protection, file, if file == 0 { 0 } else { offset + past }));
                    }
                }
                1 => {
                    table.remove(range).unwrap();
                    pages[indexes].fill(None);
                }
                _ => {
                    let protection = random(3) as u8;
                    table.change(range, |mapping| mapping.protection = protection).unwrap();
                    pages[indexes].iter_mut().flatten().for_each(|page| page.0 = protection);
                }
            }
            for (page, expected) in pages.iter().enumerate() {
                let address = (FIRST + page as u32) * PAGE;
                let allowed = expected.map_or(0, |(protection, ..)| protection);
                assert_eq!(guest::memory::allowed(address as u64), allowed);
                let found = table.at(address).map(|mapping| {
                    let part = mapping.part(address, address + PAGE);
                    (part.protection, part.file, part.offset)
                });
                assert_eq!(found, *expected);
            }
            for pair in table.all().windows(2) {
                assert!(pair[0].end <= pair[1].start && !pair[1].continues(&pair[0]));
            }
        }
    }
}
