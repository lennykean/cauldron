//! Which pages of a container's shared memory are in use, what for, and how often.
//!
//! What is mapped from a file cannot move, and somebody may map more of that file later. So a
//! part can ask for room before and behind it. Others only get that room when there is no
//! other place left.
//!
//! This file needs nothing from the kernel. `kernel/test/shared-memory.mjs` runs its
//! tests as an ordinary program.

#[cfg(test)]
extern crate alloc;

use alloc::vec::Vec;
use core::ops::Range;

/// The first 64 KB hold the check-in flags. See docs/machine.md.
pub const FIRST: u32 = 16;
/// The shared memory of a container has at most 960 MB. The last 64 MB below 4 GB belong to nobody: with far
/// addresses, a wrong address of the program leads there. See `NOWHERE` of the emulator.
pub const END: u32 = (1 << 18) - (1 << 14);

/// The first 256 MB. A process that needs more addresses for itself than usual loses what is behind them,
/// but only if it has nothing there. So others get those places last. It is `FIRST_BEHIND` of the emulator.
const LOW_END: u32 = 1 << 16;

/// 16 MB. Programs that ask for so much at once often use only a part of it, like Postgres for its buffers.
const LARGE: u32 = 4096;

pub type Pages = Range<u32>;

/// What pages belong to.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(C, u32)]
pub enum Owner {
    /// Anonymous memory. It is free again when nobody maps it any more.
    Nobody,
    /// A mapped file, by its number.
    File(u32),
    /// A System V segment, by its ID. It stays until somebody removes it.
    Segment(i32),
}

/// Pages that follow each other, and have the same owner and as many uses.
#[derive(Clone, Copy)]
#[repr(C)]
struct Part {
    start: u32,
    end: u32,
    /// Where the room around it begins and ends. That of two parts can overlap.
    room_start: u32,
    room_end: u32,
    owner: Owner,
    /// How many mappings have these pages.
    uses: u32,
}

#[repr(C)]
pub struct Space {
    /// Sorted. They do not overlap.
    parts: Vec<Part>,
    /// Free, but with old contents. Sorted, and never two next to each other.
    /// Everything that is in neither list was never used, and is zero.
    dirty: Vec<Pages>,
}

/// How many free pages a new part would like to have around it.
#[derive(Clone, Copy, Default)]
pub struct Room {
    pub before: u32,
    pub behind: u32,
}

/// There is no place for the pages, or not enough memory to make a note of them.
#[derive(Debug, PartialEq, Eq)]
pub struct Full;

impl Space {
    pub const EMPTY: Self = Self { parts: Vec::new(), dirty: Vec::new() };

    /// Takes the first place before `limit` that fits, if possible with this much room around it. Before
    /// others can use pages again, they are cleared, and the browser needs RAM for all of them. So a large
    /// part goes where nobody has been yet, if that is possible. A file does not, because it fills all of
    /// its pages anyway.
    pub fn take(&mut self, count: u32, room: Room, owner: Owner, limit: u32) -> Result<Pages, Full> {
        let limits = [LOW_END.min(limit), limit];
        let find = |count, respects_room| {
            limits.into_iter().find_map(|limit| self.find(count, respects_room, limit))
        };
        let find_unused = |count| limits.into_iter().find_map(|limit| self.find_unused(count, limit));
        let all = count.saturating_add(room.before).saturating_add(room.behind);
        let is_partly_used = count >= LARGE && !matches!(owner, Owner::File(_));
        let unused = if is_partly_used { find_unused(all) } else { None };
        let (place, before) = match unused.or_else(|| find(all, true)) {
            Some(place) => (place, room.before),
            None => (find(count, true).or_else(|| find(count, false)).ok_or(Full)?, 0),
        };
        let pages = place.start + before..place.start + before + count;
        let room = place.start..pages.end.saturating_add(room.behind);
        self.insert(&pages, room, owner)?;
        Ok(pages)
    }

    /// Takes exactly these pages. Room that others asked for does not count.
    pub fn take_at(&mut self, pages: &Pages, owner: Owner) -> Result<(), Full> {
        let is_inside = pages.start >= FIRST && pages.start < pages.end && pages.end <= END;
        if !is_inside || !self.within(pages).is_empty() {
            return Err(Full);
        }
        // What is left of the room that it is in is now around both.
        let index = self.index_of(pages.start);
        let before = index.checked_sub(1).map_or(pages.end, |index| self.parts[index].room_end);
        let behind = self.parts.get(index).map_or(pages.start, |part| part.room_start);
        self.insert(pages, behind.min(pages.start)..before.max(pages.end), owner)
    }

    /// The first place before `limit` that is large enough, with all that is free behind it.
    fn find(&self, count: u32, respects_room: bool, limit: u32) -> Option<Pages> {
        let mut start = FIRST;
        for part in &self.parts {
            let end = if respects_room { part.room_start } else { part.start }.min(limit);
            if end.saturating_sub(start) >= count {
                return Some(start..end);
            }
            start = if respects_room { part.room_end } else { part.end };
        }
        (limit.saturating_sub(start) >= count).then_some(start..limit)
    }

    /// The first place before `limit` that is large enough, and was never used.
    fn find_unused(&self, count: u32, limit: u32) -> Option<Pages> {
        let behind_last =
            Part { start: END, end: END, room_start: END, room_end: END, owner: Owner::Nobody, uses: 0 };
        let mut start = FIRST;
        for part in self.parts.iter().chain([&behind_last]) {
            let dirty = &self.dirty[self.dirty.partition_point(|range| range.end <= start)..];
            for range in dirty.iter().take_while(|range| range.start < part.room_start) {
                if range.start.min(limit).saturating_sub(start) >= count {
                    return Some(start..range.start);
                }
                start = start.max(range.end);
            }
            if part.room_start.min(limit).saturating_sub(start) >= count {
                return Some(start..part.room_start);
            }
            start = part.room_end;
        }
        None
    }

    fn insert(&mut self, pages: &Pages, room: Pages, owner: Owner) -> Result<(), Full> {
        self.parts.try_reserve(1).map_err(|_| Full)?;
        let index = self.index_of(pages.start);
        let (mut lowest, mut highest) = (FIRST, END);
        if let Some(before) = index.checked_sub(1).map(|index| &mut self.parts[index]) {
            before.room_end = before.room_end.min(pages.start);
            lowest = before.end;
        }
        if let Some(next) = self.parts.get_mut(index) {
            next.room_start = next.room_start.max(pages.end);
            highest = next.start;
        }
        let (room_start, room_end) = (room.start.max(lowest), room.end.min(highest));
        let part = Part { start: pages.start, end: pages.end, room_start, room_end, owner, uses: 0 };
        self.parts.insert(index, part);
        Ok(())
    }

    /// The index of the first part that ends behind this page.
    fn index_of(&self, page: u32) -> usize {
        self.parts.partition_point(|part| part.end <= page)
    }

    /// The indexes of all parts that have some of these pages.
    fn within(&self, pages: &Pages) -> Range<usize> {
        let first = self.index_of(pages.start);
        let count = self.parts[first..].partition_point(|part| part.start < pages.end);
        first..first + count
    }

    /// Makes sure that no part has pages both inside and outside of this range. Returns
    /// the indexes of those inside.
    fn split(&mut self, pages: &Pages) -> Result<Range<usize>, Full> {
        self.parts.try_reserve(2).map_err(|_| Full)?;
        for page in [pages.start, pages.end] {
            let index = self.index_of(page);
            if let Some(&part) = self.parts.get(index).filter(|part| part.start < page) {
                self.parts[index] = Part { end: page, room_end: page, ..part };
                self.parts.insert(index + 1, Part { start: page, room_start: page, ..part });
            }
        }
        Ok(self.within(pages))
    }

    /// Joins parts that are the same now, from the one before this range to the one after
    /// it.
    fn join(&mut self, pages: &Pages) {
        let mut index = self.index_of(pages.start).saturating_sub(1);
        while index + 1 < self.parts.len() && self.parts[index].start <= pages.end {
            let (one, next) = (self.parts[index], self.parts[index + 1]);
            if one.end == next.start && one.owner == next.owner && one.uses == next.uses {
                self.parts[index] = Part { end: next.end, room_end: next.room_end, ..one };
                self.parts.remove(index + 1);
            } else {
                index += 1;
            }
        }
    }

    /// Counts one more use of these pages. All of them have to belong to somebody.
    pub fn retain(&mut self, pages: &Pages) -> Result<(), Full> {
        let inside = self.split(pages)?;
        self.parts[inside].iter_mut().for_each(|part| part.uses += 1);
        self.join(pages);
        Ok(())
    }

    /// Counts one use less. Calls `each` with every part, and how many uses are left. If
    /// there is no memory to make a note, the pages stay in use, which harms nobody else.
    pub fn release(&mut self, pages: &Pages, mut each: impl FnMut(Pages, Owner, u32)) {
        let Ok(inside) = self.split(pages) else { return };
        for part in &mut self.parts[inside] {
            part.uses = part.uses.saturating_sub(1);
            each(part.start..part.end, part.owner, part.uses);
        }
        self.join(pages);
    }

    /// Whom a page belongs to.
    pub fn owner(&self, page: u32) -> Option<Owner> {
        self.parts.get(self.index_of(page)).filter(|part| part.start <= page).map(|part| part.owner)
    }

    /// Changes whom pages belong to.
    pub fn give(&mut self, pages: &Pages, owner: Owner) -> Result<(), Full> {
        let inside = self.split(pages)?;
        self.parts[inside].iter_mut().for_each(|part| part.owner = owner);
        self.join(pages);
        Ok(())
    }

    /// Gives pages back, whether or not somebody still uses them. If there is no memory to
    /// make a note, they stay as they are.
    pub fn free(&mut self, pages: &Pages) {
        let Ok(inside) = self.split(pages) else { return };
        if self.dirty.try_reserve(inside.len()).is_err() {
            return;
        }
        for index in inside.clone() {
            let part = self.parts[index];
            self.note_dirty(part.start..part.end);
        }
        self.pass_on_room(&inside);
        self.parts.drain(inside);
    }

    /// When a file loses some of its parts, those that are left get the room. Otherwise it
    /// would shrink each time that something in it comes and goes.
    fn pass_on_room(&mut self, gone: &Range<usize>) {
        let (before, next) = self.parts.split_at_mut(gone.end);
        let (before, gone) = before.split_at_mut(gone.start);
        let (Some(first), Some(last)) = (gone.first(), gone.last()) else { return };
        let (before, next) = (before.last_mut(), next.first_mut());
        let lowest = before.as_ref().map_or(FIRST, |part| part.end);
        let highest = next.as_ref().map_or(END, |part| part.start);
        let is_same_file =
            |one: &Part, other: &Part| matches!(one.owner, Owner::File(_)) && one.owner == other.owner;
        if let Some(before) = before.filter(|before| is_same_file(before, first)) {
            let own = gone.iter().take_while(|part| is_same_file(before, part));
            let room_end = own.map(|part| part.room_end).max().unwrap_or(0);
            before.room_end = before.room_end.max(room_end).min(highest);
        }
        if let Some(next) = next.filter(|next| is_same_file(next, last)) {
            let own = gone.iter().rev().take_while(|part| is_same_file(next, part));
            let room_start = own.map(|part| part.room_start).min().unwrap_or(END);
            next.room_start = next.room_start.min(room_start).max(lowest);
        }
    }

    fn note_dirty(&mut self, mut pages: Pages) {
        let first = self.dirty.partition_point(|range| range.end < pages.start);
        let last = self.dirty.partition_point(|range| range.start <= pages.end);
        if first < last {
            pages = pages.start.min(self.dirty[first].start)..pages.end.max(self.dirty[last - 1].end);
        }
        self.dirty.splice(first..last, [pages]);
    }

    /// Finds old contents in pages that somebody has just taken, and calls `clear` for
    /// them. After that, they count as zero.
    pub fn each_dirty(&mut self, pages: &Pages, mut clear: impl FnMut(Pages)) {
        let mut index = self.dirty.partition_point(|range| range.end <= pages.start);
        while let Some(range) = self.dirty.get(index).filter(|range| range.start < pages.end).cloned() {
            let gone = range.start.max(pages.start)..range.end.min(pages.end);
            let (before, after) = (range.start..gone.start, gone.end..range.end);
            clear(gone);
            match (before.is_empty(), after.is_empty()) {
                (true, true) => drop(self.dirty.remove(index)),
                (false, true) => {
                    self.dirty[index] = before;
                    index += 1;
                }
                (true, false) => {
                    self.dirty[index] = after;
                    return;
                }
                (false, false) => {
                    self.dirty[index] = before;
                    if self.dirty.try_reserve(1).is_ok() {
                        self.dirty.insert(index + 1, after);
                    } else {
                        // Without a note, somebody would find old contents there.
                        clear(after);
                    }
                    return;
                }
            }
        }
    }

    /// The parts in this range: which pages, whom they belong to, and how often they are used.
    pub fn parts(&self, pages: &Pages) -> impl Iterator<Item = (Pages, Owner, u32)> {
        let Pages { start, end } = *pages;
        let inside = &self.parts[self.within(pages)];
        inside.iter().map(move |part| (part.start.max(start)..part.end.min(end), part.owner, part.uses))
    }

    /// How often the page of this range with the most uses is used.
    pub fn most_uses(&self, pages: &Pages) -> u32 {
        self.parts(pages).map(|(_, _, uses)| uses).max().unwrap_or(0)
    }

    /// Calls `each` for all pages that belong to somebody, with their owner.
    pub fn each_part(&self, mut each: impl FnMut(Pages, Owner)) {
        self.parts.iter().for_each(|part| each(part.start..part.end, part.owner));
    }

    /// How many pages belong to somebody.
    pub fn len(&self) -> u32 {
        self.parts.iter().map(|part| part.end - part.start).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    /// Small numbers that look random.
    struct Random(u64);

    impl Random {
        fn below(&mut self, limit: u32) -> u32 {
            self.0 = self.0.wrapping_mul(0x5851_f42d_4c95_7f2d).wrapping_add(0x1405_7b7e_f767_814f);
            ((self.0 >> 33) % limit as u64) as u32
        }
    }

    impl Space {
        fn take_any(&mut self, count: u32, room: Room, owner: Owner) -> Result<Pages, Full> {
            self.take(count, room, owner, END)
        }

        fn list(&self) -> Vec<(Pages, Pages, Owner, u32)> {
            let describe =
                |part: &Part| (part.start..part.end, part.room_start..part.room_end, part.owner, part.uses);
            self.parts.iter().map(describe).collect()
        }

        fn unused(&self, pages: &Pages) -> Vec<Pages> {
            self.parts(pages).filter(|(_, _, uses)| *uses == 0).map(|(pages, ..)| pages).collect()
        }

        fn check(&self) {
            let mut at = FIRST;
            for part in &self.parts {
                let is_right = at <= part.room_start && part.room_start <= part.start;
                assert!(is_right && part.start < part.end && part.end <= part.room_end, "{:?}", self.list());
                at = part.end;
            }
            assert!(self.parts.windows(2).all(|two| two[0].room_end <= two[1].start), "{:?}", self.list());
            assert!(self.parts.last().is_none_or(|last| last.room_end <= END));
            assert!(self.dirty.iter().all(|range| range.start < range.end));
            assert!(self.dirty.windows(2).all(|two| two[0].end < two[1].start), "{:?}", self.dirty);
        }
    }

    const NONE: Room = Room { before: 0, behind: 0 };

    #[test]
    fn uses_the_first_place_that_fits() {
        let mut space = Space::EMPTY;
        assert_eq!(space.take_any(10, NONE, Owner::Nobody), Ok(16..26));
        assert_eq!(space.take_any(5, Room { before: 0, behind: 100 }, Owner::File(1)), Ok(26..31));
        assert_eq!(space.take_any(1, NONE, Owner::Nobody), Ok(131..132), "the room of the file stays free");
        assert_eq!(space.take_at(&(31..40), Owner::File(1)), Ok(()));
        assert_eq!(space.take_at(&(39..41), Owner::File(1)), Err(Full));
        space.free(&(16..26));
        assert_eq!(space.take_any(11, NONE, Owner::Nobody), Ok(132..143));
        assert_eq!(space.take_any(10, NONE, Owner::Nobody), Ok(16..26));
        space.check();
    }

    #[test]
    fn a_large_part_goes_where_nobody_has_been() {
        let mut space = Space::EMPTY;
        let count = END / 3;
        for start in [FIRST, FIRST + count] {
            assert_eq!(space.take_any(count, NONE, Owner::Nobody), Ok(start..start + count));
            space.free(&(start..start + count));
        }
        assert_eq!(space.take_any(10, NONE, Owner::Nobody), Ok(16..26), "small ones use old pages");
        // Only a part of the rest was never used.
        assert_eq!(space.take_any(count, NONE, Owner::Nobody), Ok(26..26 + count));
        let rest = FIRST + 2 * count;
        assert_eq!(space.take_any(LARGE, NONE, Owner::Nobody), Ok(rest..rest + LARGE));
        assert_eq!(space.take_any(LARGE, NONE, Owner::Nobody), Ok(rest + LARGE..rest + 2 * LARGE));
        space.check();
    }

    #[test]
    fn files_use_the_first_part_again() {
        let mut space = Space::EMPTY;
        let count = LOW_END / 2;
        for _ in 0..5 {
            assert_eq!(space.take_any(count, NONE, Owner::File(1)), Ok(FIRST..FIRST + count));
            space.free(&(FIRST..FIRST + count));
        }
        assert_eq!(space.take_any(count, NONE, Owner::File(1)), Ok(FIRST..FIRST + count));
        assert_eq!(space.take_any(count, NONE, Owner::File(2)), Ok(FIRST + count..FIRST + 2 * count));
        space.check();
    }

    #[test]
    fn a_process_gets_what_it_can_reach() {
        let mut space = Space::EMPTY;
        let limit = 1000;
        assert_eq!(space.take(900, NONE, Owner::File(1), limit), Ok(16..916));
        assert_eq!(space.take(100, NONE, Owner::Nobody, limit), Err(Full));
        assert_eq!(space.take(50, Room { before: 0, behind: 50 }, Owner::File(2), limit), Ok(916..966));
        assert_eq!(space.take(100, NONE, Owner::Nobody, END), Ok(1016..1116));
        assert_eq!(space.take(LARGE, NONE, Owner::Nobody, limit), Err(Full));
        space.check();
    }

    #[test]
    fn room_is_only_used_when_nothing_else_is_left() {
        let mut space = Space::EMPTY;
        let half = (END - FIRST) / 2;
        assert_eq!(space.take_any(1, Room { before: 0, behind: half }, Owner::File(1)), Ok(FIRST..FIRST + 1));
        let rest = END - FIRST - 1 - half;
        assert_eq!(space.take_any(rest, NONE, Owner::Nobody), Ok(END - rest..END));
        assert_eq!(space.take_any(half, NONE, Owner::Nobody), Ok(FIRST + 1..FIRST + 1 + half));
        assert_eq!(space.take_any(1, NONE, Owner::Nobody), Err(Full));
        assert_eq!(space.len(), END - FIRST);
        space.check();
    }

    #[test]
    fn a_file_can_grow_on_both_sides() {
        let mut space = Space::EMPTY;
        assert_eq!(space.take_any(5, Room { before: 20, behind: 30 }, Owner::File(1)), Ok(36..41));
        assert_eq!(space.take_any(1, NONE, Owner::Nobody), Ok(71..72), "not before it, and not behind it");
        // It needs only a part of its room, and the rest stays free for it.
        assert_eq!(space.take_at(&(30..36), Owner::File(1)), Ok(()));
        assert_eq!(space.take_at(&(41..50), Owner::File(1)), Ok(()));
        assert_eq!(space.take_any(1, NONE, Owner::Nobody), Ok(72..73));
        assert_eq!(space.take_at(&(16..30), Owner::File(1)), Ok(()));
        assert_eq!(space.take_at(&(50..71), Owner::File(1)), Ok(()));
        assert_eq!(space.take_at(&(71..72), Owner::File(1)), Err(Full));
        space.check();
    }

    #[test]
    fn a_file_keeps_its_room_when_parts_of_it_go() {
        let mut space = Space::EMPTY;
        assert_eq!(space.take_any(5, Room { before: 20, behind: 30 }, Owner::File(1)), Ok(36..41));
        for _ in 0..3 {
            assert_eq!(space.take_at(&(45..50), Owner::File(1)), Ok(()));
            assert_eq!(space.take_at(&(20..25), Owner::File(1)), Ok(()));
            assert_eq!(space.take_at(&(55..60), Owner::File(1)), Ok(()));
            space.free(&(20..25));
            space.check();
            space.free(&(45..60));
            space.check();
            assert_eq!(space.list()[0].1, 16..71);
        }
        assert_eq!(space.take_any(1, NONE, Owner::Nobody), Ok(71..72));
        // Nobody needs the room of a file that is gone, and other memory has none.
        space.free(&(36..41));
        assert_eq!(space.take_any(3, NONE, Owner::Nobody), Ok(16..19));
        assert_eq!(space.take_any(3, NONE, Owner::Nobody), Ok(19..22));
        space.free(&(19..22));
        assert_eq!(space.take_any(3, NONE, Owner::Nobody), Ok(19..22));
    }

    #[test]
    fn counts_uses_page_by_page() {
        let mut space = Space::EMPTY;
        space.take_any(10, NONE, Owner::Segment(7)).unwrap();
        space.retain(&(16..26)).unwrap();
        space.retain(&(18..20)).unwrap();
        assert_eq!(space.list().iter().map(|part| part.3).collect::<Vec<_>>(), [1, 2, 1]);
        assert_eq!(space.most_uses(&(16..26)), 2);
        let mut seen = Vec::new();
        space.release(&(16..19), |pages, owner, uses| seen.push((pages, owner, uses)));
        assert_eq!(seen, [(16..18, Owner::Segment(7), 0), (18..19, Owner::Segment(7), 1)]);
        assert_eq!(space.unused(&(17..26)), [17..18]);
        space.release(&(19..20), |_, _, uses| assert_eq!(uses, 1));
        assert_eq!(space.list().len(), 2, "what is the same again is one part");
        space.check();
    }

    #[test]
    fn a_part_can_lose_its_middle() {
        let mut space = Space::EMPTY;
        space.take_any(10, NONE, Owner::Nobody).unwrap();
        space.free(&(20..22));
        assert_eq!(space.list().into_iter().map(|part| part.0).collect::<Vec<_>>(), [16..20, 22..26]);
        assert_eq!(space.dirty, [20..22]);
        space.check();
    }

    /// Compares it with a table that has an entry for each page.
    #[test]
    fn random_use() {
        for seed in 0..60 {
            let mut random = Random(seed);
            let mut space = Space::EMPTY;
            // How often each page is used, or None if it is free.
            let mut uses: Vec<Option<u32>> = vec![None; END as usize];
            // Whether a page has contents that a new user must not see.
            let mut contents = vec![false; END as usize];
            let mut taken: Vec<Pages> = Vec::new();
            let largest = 1 << (random.below(17) + 1);
            let all = |pages: &Pages| pages.start as usize..pages.end as usize;
            for _ in 0..500 {
                let picked = if taken.is_empty() { 0 } else { random.below(taken.len() as u32) as usize };
                let whole = taken.get(picked).cloned();
                let part = whole.clone().map(|whole| {
                    let start = whole.start + random.below(whole.end - whole.start);
                    start..start + 1 + random.below(whole.end - start)
                });
                match (random.below(12), whole, part) {
                    (0..=3, ..) => {
                        let count = 1 + random.below(largest);
                        let mut side = || if random.below(2) == 0 { 0 } else { random.below(largest * 2) };
                        let room = Room { before: side(), behind: side() };
                        match space.take_any(count, room, Owner::Nobody) {
                            Ok(pages) => {
                                assert_eq!(pages.end - pages.start, count);
                                space.each_dirty(&pages, |dirty| contents[all(&dirty)].fill(false));
                                assert!(uses[all(&pages)].iter().all(Option::is_none), "seed {seed}");
                                assert!(!contents[all(&pages)].contains(&true), "seed {seed}");
                                uses[all(&pages)].fill(Some(0));
                                contents[all(&pages)].fill(true);
                                taken.push(pages);
                            }
                            Err(Full) => {
                                let mut run = 0;
                                for page in FIRST as usize..END as usize {
                                    run = if uses[page].is_some() { 0 } else { run + 1 };
                                    assert!(run < count, "there was a place, seed {seed}");
                                }
                            }
                        }
                    }
                    (4, Some(whole), _) => {
                        // Grows in place.
                        let more = whole.end..(whole.end + 1 + random.below(largest)).min(END);
                        let is_free = !more.is_empty() && uses[all(&more)].iter().all(Option::is_none);
                        assert_eq!(space.take_at(&more, Owner::Nobody).is_ok(), is_free, "seed {seed}");
                        if is_free {
                            space.each_dirty(&more, |dirty| contents[all(&dirty)].fill(false));
                            assert!(!contents[all(&more)].contains(&true), "seed {seed}");
                            uses[all(&more)].fill(Some(0));
                            contents[all(&more)].fill(true);
                            taken.push(more);
                        }
                    }
                    (5..=7, _, Some(part)) => {
                        space.retain(&part).unwrap();
                        uses[all(&part)].iter_mut().for_each(|uses| *uses = uses.map(|uses| uses + 1));
                        assert_eq!(space.most_uses(&part), uses[all(&part)].iter().max().unwrap().unwrap());
                    }
                    (8..=9, _, Some(part)) => {
                        let mut at = part.start;
                        space.release(&part, |pages, _, left| {
                            assert_eq!(pages.start, at, "seed {seed}");
                            for uses in &mut uses[all(&pages)] {
                                *uses = uses.map(|uses| uses.saturating_sub(1));
                                assert_eq!(*uses, Some(left), "seed {seed}");
                            }
                            at = pages.end;
                        });
                        assert_eq!(at, part.end);
                        let mut unused = 0;
                        for pages in space.unused(&part) {
                            assert!(uses[all(&pages)].iter().all(|&uses| uses == Some(0)), "seed {seed}");
                            unused += pages.end - pages.start;
                        }
                        let expected = uses[all(&part)].iter().filter(|&&uses| uses == Some(0)).count();
                        assert_eq!(unused as usize, expected, "seed {seed}");
                    }
                    (_, Some(whole), Some(part)) => {
                        let part = if random.below(4) == 0 { whole.clone() } else { part };
                        space.free(&part);
                        uses[all(&part)].fill(None);
                        taken.swap_remove(picked);
                        for rest in [whole.start..part.start, part.end..whole.end] {
                            if !rest.is_empty() {
                                taken.push(rest);
                            }
                        }
                    }
                    _ => {}
                }
                space.check();
                assert_eq!(space.len() as usize, uses.iter().flatten().count(), "seed {seed}");
            }
        }
    }
}
