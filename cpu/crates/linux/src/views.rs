//! Shared memory that a program has mapped more than once.
//!
//! On Linux, every mapping has addresses of its own, also if it shows the same part of a file as
//! another one. Programs rely on that: a compiler that writes code through one mapping and runs it
//! in another one keeps lists of both, .NET for example. But here, the memory of a container is one
//! block of wasm memory that every process sees at the same place, and nothing in it can be in two
//! places.
//!
//! So the first mapping has the addresses of the place itself, and is in the table of all mappings.
//! While it is there, another mapping gets a second name for the place: `number * NAME + place`,
//! see [`guest::named_place`]. Those are here. Whoever accesses memory drops the number. So what is
//! written through one of the names is there for all others at once, with atomic access and futexes
//! too, and code that was translated is found by its place.
//!
//! **Code only runs in the first mapping.** Its addresses are in return addresses and in pointers
//! that count from the instruction, and those have to be in the mapping that the program knows. So
//! a mapping that is executable from the beginning counts as one more use of the first one, with
//! the same addresses.

use crate::layout::{VIEW_COUNT, view_table};
use crate::mappings::{Kind, Mapping, PAGE};
use core::ops::Range;
use guest::{NAME, NAMES};

/// The number of the addresses that places have anyway.
pub const FIRST: u32 = 0;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct View {
    /// What it shows. `start` and `end` are places in the window.
    pub mapping: Mapping,
    /// The number of its name.
    pub name: u32,
}

/// The table is full.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Full;

/// Sorted by address, and without overlaps.
pub struct Views {
    entries: &'static mut [View],
    count: usize,
    most: usize,
}

impl View {
    pub fn addresses(&self) -> Range<u64> {
        let first = self.name as u64 * NAME;
        first + self.mapping.start as u64..first + self.mapping.end as u64
    }

    /// The part of it that is in a range of addresses.
    fn part(&self, range: &Range<u64>) -> View {
        let first = self.name as u64 * NAME;
        let place = |address: u64| (address - first) as u32;
        let own = self.addresses();
        let start = place(own.start.max(range.start));
        View { mapping: self.mapping.part(start, place(own.end.min(range.end))), name: self.name }
    }
}

/// Is a call about one of these mappings, and not about any others? Its length does not matter: no
/// range goes from the first 4 GB to here without the whole gap in between.
///
/// In a process with far addresses too, a far one can look like a name. There, the table has an entry for each
/// name that somebody uses, see [`Memory::note_names`](crate::memory::Memory::note_names).
pub fn is_name(address: u64) -> bool {
    let names = NAMES.start as u64 * NAME..NAMES.end as u64 * NAME;
    let is_place = guest::named_place(address).is_some();
    guest::memory::has_names()
        && names.contains(&address)
        && (!guest::memory::has_far() || is_place && guest::memory::distance(address) == Some(0))
}

/// The address of a place with this name.
pub fn address(name: u32, place: u32) -> u64 {
    name as u64 * NAME + place as u64
}

/// The number of the name, if this address leads to this place.
pub fn name_of(address: u64, place: u32) -> Option<u32> {
    let distance = address.checked_sub(place as u64)?;
    let number = u32::try_from(distance / NAME).ok()?;
    let is_right = distance % NAME == 0 && (number == FIRST || NAMES.contains(&number));
    is_right.then_some(number)
}

impl Views {
    pub const fn new(entries: &'static mut [View]) -> Self {
        Self { entries, count: 0, most: 0 }
    }

    /// The table of a process that has just begun.
    ///
    /// # Safety
    /// Only once in each process.
    pub unsafe fn at_its_place() -> Self {
        let first = view_table() as usize as *mut View;
        Self::new(unsafe { core::slice::from_raw_parts_mut(first, VIEW_COUNT) })
    }

    pub fn all(&self) -> &[View] {
        &self.entries[..self.count]
    }

    /// The part of the process's memory that was ever used for this table.
    pub fn used(&self) -> Range<u32> {
        view_table()..view_table() + (self.most * size_of::<View>()) as u32
    }

    /// The index of the first one that ends behind an address.
    fn index_after(&self, address: u64) -> usize {
        self.all().partition_point(|view| view.addresses().end <= address)
    }

    /// The indexes of all that have at least one address in a range.
    fn within(&self, range: &Range<u64>) -> Range<usize> {
        let first = self.index_after(range.start);
        let count = self.all()[first..].partition_point(|view| view.addresses().start < range.end);
        first..first + count
    }

    pub fn at(&self, address: u64) -> Option<&View> {
        self.all().get(self.index_after(address)).filter(|view| view.addresses().start <= address)
    }

    /// The parts that are in a range of addresses.
    pub fn parts(&self, range: Range<u64>) -> impl Iterator<Item = View> {
        self.all()[self.within(&range)].iter().map(move |view| view.part(&range))
    }

    /// From the first to the last place that these addresses lead to. Empty if there is none.
    pub fn places(&self, range: Range<u64>) -> Range<u32> {
        let mappings = self.parts(range).map(|part| part.mapping);
        let both = mappings.map(|Mapping { start, end, .. }| start..end);
        both.reduce(|one, other| one.start.min(other.start)..one.end.max(other.end)).unwrap_or(0..0)
    }

    pub fn is_free(&self, range: Range<u64>) -> bool {
        self.within(&range).is_empty()
    }

    /// Is every address of the range mapped?
    pub fn covers(&self, range: Range<u64>) -> bool {
        let mut at = range.start;
        for part in self.parts(range.clone()) {
            if part.addresses().start > at {
                return false;
            }
            at = part.addresses().end;
        }
        at >= range.end
    }

    /// The first name that nobody uses for any of these places, and whose addresses `can_be` a name's.
    pub fn free_name(
        &self,
        places: &Range<u32>,
        can_be: impl Fn(&Range<u64>) -> bool,
    ) -> Option<u32> {
        let addresses = |name| address(name, places.start)..address(name, places.end);
        let is_good = |range: &Range<u64>| self.is_free(range.clone()) && can_be(range);
        NAMES.into_iter().find(|&name| is_good(&addresses(name)))
    }

    /// Is there room for one more, or for a change that splits up to two?
    pub fn has_room(&self) -> bool {
        self.count + 2 <= self.entries.len()
    }

    /// Adds one. Its addresses have to be free.
    pub fn insert(&mut self, mapping: Mapping, name: u32) -> Result<(), Full> {
        debug_assert!(mapping.kind == Kind::Shared && mapping.start < mapping.end);
        let view = View { mapping, name };
        debug_assert!(self.is_free(view.addresses()));
        self.insert_at(self.index_after(view.addresses().start), view)
    }

    fn insert_at(&mut self, index: usize, view: View) -> Result<(), Full> {
        if self.count == self.entries.len() {
            return Err(Full);
        }
        self.entries.copy_within(index..self.count, index + 1);
        self.entries[index] = view;
        self.count += 1;
        self.most = self.most.max(self.count);
        Ok(())
    }

    /// Makes sure that none crosses the ends of a range. Returns the indexes of those inside.
    fn split(&mut self, range: &Range<u64>) -> Result<Range<usize>, Full> {
        if !self.has_room() {
            return Err(Full);
        }
        for address in [range.start, range.end] {
            let index = self.index_after(address);
            let crossing = self.all().get(index).filter(|view| view.addresses().start < address);
            if let Some(&view) = crossing {
                let own = view.addresses();
                self.insert_at(index + 1, view.part(&(address..own.end)))?;
                self.entries[index] = view.part(&(own.start..address));
            }
        }
        Ok(self.within(range))
    }

    /// Removes what is in a range.
    pub fn remove(&mut self, range: Range<u64>) -> Result<(), Full> {
        let inside = self.split(&range)?;
        self.entries.copy_within(inside.end..self.count, inside.start);
        self.count -= inside.len();
        Ok(())
    }

    /// Changes what is in a range.
    pub fn change(
        &mut self,
        range: Range<u64>,
        change: impl FnMut(&mut Mapping),
    ) -> Result<(), Full> {
        let inside = self.split(&range)?;
        self.entries[inside].iter_mut().map(|view| &mut view.mapping).for_each(change);
        Ok(())
    }

    /// Makes one longer that ends at `end`. The addresses behind it have to be free.
    pub fn extend(&mut self, end: u64, more: u32) {
        let index = self.index_after(end - 1);
        debug_assert!(self.entries[index].addresses().end == end);
        self.entries[index].mapping.end += more;
    }

    /// What the program may do with a place through any of these names, and the addresses around it
    /// for which that is the same. `range` is what the answer is about at most.
    pub fn protection_at(&self, place: u32, mut range: Range<u32>) -> (u8, Range<u32>) {
        let mut protection = 0;
        for Mapping { start, end, protection: own, .. } in
            self.all().iter().map(|view| view.mapping)
        {
            if end <= place {
                range.start = range.start.max(end);
            } else if place < start {
                range.end = range.end.min(start);
            } else {
                protection |= own;
                range = range.start.max(start)..range.end.min(end);
            }
        }
        (protection, range)
    }
}

/// The addresses that a call is about, in whole pages. `None` if it does not begin at one.
pub fn range(address: u64, length: u64) -> Option<Range<u64>> {
    let length = length.checked_next_multiple_of(PAGE as u64)?;
    let end = address.checked_add(length)?;
    (address % PAGE as u64 == 0).then_some(address..end)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mappings::{EXECUTE, READ, WRITE};
    extern crate std;
    use std::boxed::Box;
    use std::vec::Vec;

    const PLACE: u32 = guest::SHARED + 0x10_0000;

    fn views(count: usize) -> Views {
        let empty = View { mapping: Mapping::new(0..0, 0, Kind::Shared), name: 0 };
        Views::new(Box::leak(std::vec![empty; count].into_boxed_slice()))
    }

    fn shared(pages: Range<u32>, offset: u64) -> Mapping {
        let range = PLACE + pages.start * PAGE..PLACE + pages.end * PAGE;
        Mapping { file: 1, offset, ..Mapping::new(range, READ | WRITE, Kind::Shared) }
    }

    fn list(views: &Views) -> Vec<(u32, u32, u32, u64)> {
        let page = |place: u32| (place - PLACE) / PAGE;
        let describe = |View { mapping, name }: &View| {
            (*name, page(mapping.start), page(mapping.end), mapping.offset)
        };
        views.all().iter().map(describe).collect()
    }

    /// What .NET does: a large mapping comes while a small one of the same part is there.
    #[test]
    fn mappings_that_overlap_have_different_addresses() {
        let mut views = views(16);
        for (pages, expected) in [(0..1, 2), (0..2, 3), (1..2, 2), (4..5, 2), (1..5, 4)] {
            let new = shared(pages, 0);
            let name = views.free_name(&(new.start..new.end), |_| true).unwrap();
            assert_eq!(name, expected);
            views.insert(new, name).unwrap();
        }
        // The larger one ends. Nothing happens to the others.
        let large = address(3, PLACE);
        views.remove(large..large + 2 * PAGE as u64).unwrap();
        assert_eq!(list(&views), [(2, 0, 1, 0), (2, 1, 2, 0), (2, 4, 5, 0), (4, 1, 5, 0)]);
        assert_eq!(views.free_name(&(PLACE..PLACE + PAGE), |_| true), Some(3));
        assert!(views.at(large).is_none());
        assert_eq!(views.at(address(4, PLACE + PAGE)).unwrap().name, 4);
    }

    #[test]
    fn a_part_can_end_or_change() {
        let mut views = views(16);
        views.insert(shared(0..6, 0x8000), 2).unwrap();
        let page = |page: u32| address(2, PLACE + page * PAGE);
        views.remove(page(1)..page(2)).unwrap();
        views.change(page(3)..page(4), |mapping| mapping.protection = READ | EXECUTE).unwrap();
        let expected = [(2, 0, 1, 0x8000), (2, 2, 3, 0xA000), (2, 3, 4, 0xB000), (2, 4, 6, 0xC000)];
        assert_eq!(list(&views), expected);
        assert!(views.covers(page(2)..page(6)));
        assert!(!views.covers(page(0)..page(6)));
        assert!(!views.covers(page(2)..page(7)));
        let place = PLACE + 3 * PAGE;
        assert_eq!(
            views.protection_at(place + 8, 0..u32::MAX),
            (READ | EXECUTE, place..place + PAGE)
        );
        assert_eq!(
            views.protection_at(PLACE + PAGE, 0..u32::MAX),
            (0, PLACE + PAGE..PLACE + 2 * PAGE)
        );
        assert_eq!(views.places(page(0)..page(3)), PLACE..PLACE + 3 * PAGE);
        assert_eq!(views.places(page(1)..page(2)), 0..0);
        let parts: Vec<_> = views.parts(page(2) + 8..page(3) + 8).collect();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[1].mapping.end, place + 8);
    }

    #[test]
    fn a_full_table_stays_as_it_is() {
        let mut views = views(3);
        views.insert(shared(0..6, 0), 2).unwrap();
        views.insert(shared(0..6, 0), 3).unwrap();
        let before = list(&views);
        let page = |page: u32| address(2, PLACE + page * PAGE);
        assert_eq!(views.remove(page(1)..page(2)), Err(Full));
        assert_eq!(list(&views), before);
    }

    #[test]
    fn a_name_belongs_to_its_place() {
        assert_eq!(name_of(PLACE as u64, PLACE), Some(FIRST));
        assert_eq!(name_of(address(7, PLACE), PLACE), Some(7));
        assert_eq!(name_of(address(1, PLACE), PLACE), None, "not a name");
        assert_eq!(name_of(address(7, PLACE), PLACE + PAGE), None);
        assert_eq!(name_of(address(4096, PLACE), PLACE), None);
        assert_eq!(name_of(0, PLACE), None);
    }
}
