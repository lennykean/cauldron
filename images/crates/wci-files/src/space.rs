//! Which blocks of the data store are free.

use crate::budget::Budget;
use crate::extents::Extent;
use alloc::collections::{BTreeMap, VecDeque};
use alloc::sync::Arc;
use alloc::vec::Vec;

/// How many pieces of free space to look at before taking new space at the end.
const TRIES: usize = 32;

/// Blocks that a change has freed cannot be used right away. If the PC loses power, that change may
/// turn out to be lost, and the old file must still have its data. So these blocks wait until the
/// index is safe on disk. They also wait for everybody who may still be reading them.
#[derive(Default)]
pub struct Space {
    /// The first block and the length of each piece. Pieces never touch.
    free: BTreeMap<u32, u32>,
    /// Everything from here on was never used.
    end: u32,
    /// Freed blocks, and the round in which that happened.
    waiting: Vec<(u64, u32, u32)>,
    waiting_blocks: u64,
    round: u64,
    /// For each round, whether somebody still reads who began in it.
    readers: VecDeque<(u64, Reading)>,
    /// Where the last search ended. The next one continues there.
    cursor: u32,
    /// Counts what is in use here and elsewhere. Freed blocks do not count, also while they wait.
    budget: Option<&'static Budget>,
}

impl Drop for Space {
    fn drop(&mut self) {
        if let Some(budget) = self.budget {
            budget.give_back(self.used_blocks());
        }
    }
}

/// Whoever has this can read blocks, even if they are freed in the meantime.
#[derive(Clone, Default)]
pub struct Reading(Arc<()>);

impl Space {
    /// Everything is free except these extents. Returns nothing if two of them overlap.
    pub fn around(mut used: Vec<Extent>) -> Option<Space> {
        used.sort_unstable_by_key(|extent| extent.block);
        let mut space = Space::default();
        for extent in used {
            if extent.block < space.end {
                return None;
            }
            if extent.block > space.end {
                space.free.insert(space.end, extent.block - space.end);
            }
            space.end = extent.block.checked_add(extent.count)?;
        }
        Some(space)
    }

    /// From here on, what is in use counts in this budget.
    pub fn join(&mut self, budget: &'static Budget) {
        budget.add(self.used_blocks());
        self.budget = Some(budget);
    }

    pub fn used_blocks(&self) -> u32 {
        self.end - self.free_blocks() - self.waiting_blocks as u32
    }

    /// Whether all file systems together may take so many more blocks.
    pub fn may_take(&self, blocks: usize) -> bool {
        self.budget.is_none_or(|budget| budget.left() as usize >= blocks)
    }

    /// The first block that was never used.
    pub fn end(&self) -> u32 {
        self.end
    }

    pub fn waiting_blocks(&self) -> u64 {
        self.waiting_blocks
    }

    /// Takes up to `wanted` blocks that are next to each other, if possible at `goal`. Returns the
    /// first one and how many there are, or nothing if the disk is full.
    pub fn take(&mut self, wanted: u32, goal: Option<u32>) -> Option<(u32, u32)> {
        let Some(budget) = self.budget else { return self.find(wanted, goal) };
        let granted = budget.take(wanted);
        let found = (granted > 0).then(|| self.find(granted, goal)).flatten();
        budget.give_back(granted - found.map_or(0, |(_, count)| count));
        found
    }

    /// The same for data that the file system has taken already, so that it does not depend on the budget.
    pub fn take_promised(&mut self, wanted: u32) -> Option<(u32, u32)> {
        let found = self.find(wanted, None)?;
        self.count(found.1);
        Some(found)
    }

    fn count(&self, blocks: u32) {
        if let Some(budget) = self.budget {
            budget.add(blocks);
        }
    }

    fn find(&mut self, wanted: u32, goal: Option<u32>) -> Option<(u32, u32)> {
        if let Some(goal) = goal {
            if goal == self.end {
                return self.take_new(wanted);
            }
            let piece = self.free.range(..=goal).next_back();
            if let Some((&start, &count)) = piece
                && goal < start + count
            {
                return Some(self.take_from(start, count, goal, wanted));
            }
        }
        let behind = self.free.range(self.cursor..);
        let found = behind.chain(self.free.range(..self.cursor)).take(TRIES);
        let found =
            found.map(|(&start, &count)| (start, count)).find(|&(_, count)| count >= wanted);
        match found {
            Some((start, count)) => Some(self.take_from(start, count, start, wanted)),
            None => self.take_new(wanted).or_else(|| {
                let (&start, &count) = self.free.iter().max_by_key(|(_, count)| **count)?;
                Some(self.take_from(start, count, start, wanted))
            }),
        }
    }

    /// How many blocks before the end can be used right away.
    pub fn free_blocks(&self) -> u32 {
        self.free.values().sum()
    }

    /// Takes up to `wanted` blocks from the first free piece, but none from `top` on.
    pub fn take_first(&mut self, wanted: u32, top: u32) -> Option<(u32, u32)> {
        let (&start, &count) = self.free.first_key_value()?;
        if start >= top {
            return None;
        }
        // They are for a move, and the old ones are free after it.
        let found = self.take_from(start, count, start, wanted.min(top - start));
        self.count(found.1);
        Some(found)
    }

    fn take_new(&mut self, wanted: u32) -> Option<(u32, u32)> {
        let start = self.end;
        self.end = start.checked_add(wanted)?;
        Some((start, wanted))
    }

    /// Takes blocks out of a free piece, from `at` on.
    fn take_from(&mut self, start: u32, count: u32, at: u32, wanted: u32) -> (u32, u32) {
        let taken = wanted.min(start + count - at);
        self.free.remove(&start);
        if at > start {
            self.free.insert(start, at - start);
        }
        if at + taken < start + count {
            self.free.insert(at + taken, start + count - at - taken);
        }
        self.cursor = at + taken;
        (at, taken)
    }

    /// Gives back blocks that no change has ever mentioned.
    pub fn give_back(&mut self, start: u32, count: u32) {
        if let Some(budget) = self.budget {
            budget.give_back(count);
        }
        self.put_back(start, count);
    }

    fn put_back(&mut self, mut start: u32, mut count: u32) {
        if let Some((&before, &length)) = self.free.range(..start).next_back()
            && before + length == start
        {
            self.free.remove(&before);
            (start, count) = (before, length + count);
        }
        if let Some(length) = self.free.remove(&(start + count)) {
            count += length;
        }
        if start + count == self.end {
            self.end = start;
        } else {
            self.free.insert(start, count);
        }
    }

    /// Gives back blocks once the change that freed them is safe.
    pub fn give_back_later(&mut self, start: u32, count: u32) {
        if let Some(budget) = self.budget {
            budget.give_back(count);
        }
        self.waiting.push((self.round, start, count));
        self.waiting_blocks += u64::from(count);
    }

    /// Begins a new round. The host now makes all changes safe that belong to the old one, and then
    /// passes its number to `finish_round`.
    pub fn begin_round(&mut self) -> u64 {
        self.round += 1;
        self.round - 1
    }

    /// Gives back all blocks that can be used again now, and passes them to `each`.
    pub fn finish_round(&mut self, round: u64, mut each: impl FnMut(u32, u32)) {
        while self.readers.front_mut().is_some_and(|(_, Reading(all))| Arc::get_mut(all).is_some())
        {
            self.readers.pop_front();
        }
        // Whoever began to read in a later round cannot have found these blocks.
        let first = self.readers.front().map_or(u64::MAX, |(first, _)| *first);
        let ready = self.waiting.partition_point(|(freed, ..)| *freed <= round && *freed < first);
        for (_, start, count) in self.waiting.drain(..ready).collect::<Vec<_>>() {
            self.waiting_blocks -= u64::from(count);
            self.put_back(start, count);
            each(start, count);
        }
    }

    /// Call this before reading blocks that a file has now.
    pub fn begin_to_read(&mut self) -> Reading {
        match self.readers.back() {
            Some((round, reading)) if *round == self.round => reading.clone(),
            _ => {
                let reading = Reading::default();
                self.readers.push_back((self.round, reading.clone()));
                reading
            }
        }
    }

    /// All blocks that are free or will be, for checks.
    pub fn unused(&self) -> impl Iterator<Item = (u32, u32)> {
        let free = self.free.iter().map(|(&start, &count)| (start, count));
        free.chain(self.waiting.iter().map(|&(_, start, count)| (start, count)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::boxed::Box;
    use alloc::vec;

    fn used(block: u32, count: u32) -> Extent {
        Extent { at: 0, block, count }
    }

    #[test]
    fn finds_the_gaps() {
        let space = Space::around(vec![used(10, 5), used(2, 3)]).unwrap();
        assert_eq!(space.unused().collect::<Vec<_>>(), [(0, 2), (5, 5)]);
        assert_eq!(space.end(), 15);
        assert!(Space::around(vec![used(0, 4), used(3, 1)]).is_none());
    }

    #[test]
    fn takes_the_goal_first_and_then_what_fits() {
        let mut space = Space::around(vec![used(10, 5), used(2, 3)]).unwrap();
        assert_eq!(space.take(2, Some(7)), Some((7, 2)));
        assert_eq!(space.take(9, Some(9)), Some((9, 1)));
        assert_eq!(space.take(2, None), Some((0, 2)));
        assert_eq!(space.take(3, None), Some((15, 3)));
        assert_eq!(space.take(2, Some(18)), Some((18, 2)));
        assert_eq!(space.unused().collect::<Vec<_>>(), [(5, 2)]);
    }

    #[test]
    fn takes_the_first_piece_but_nothing_behind_the_top() {
        let mut space = Space::around(vec![used(10, 5), used(2, 3)]).unwrap();
        assert_eq!(space.free_blocks(), 7);
        assert_eq!(space.take_first(9, 8), Some((0, 2)));
        assert_eq!(space.take_first(9, 8), Some((5, 3)));
        assert_eq!(space.take_first(9, 8), None);
        assert_eq!(space.free_blocks(), 2);
    }

    #[test]
    fn pieces_that_touch_become_one() {
        let mut space = Space::around(vec![used(0, 10)]).unwrap();
        for (start, count) in [(2, 1), (4, 1), (3, 1)] {
            space.give_back(start, count);
        }
        assert_eq!(space.unused().collect::<Vec<_>>(), [(2, 3)]);
        space.give_back(5, 5);
        assert_eq!(space.unused().count(), 0);
        assert_eq!(space.end(), 2);
    }

    #[test]
    fn freed_blocks_wait_until_their_round_is_safe() {
        let mut space = Space::around(vec![used(0, 10)]).unwrap();
        space.give_back_later(1, 2);
        let round = space.begin_round();
        space.give_back_later(5, 1);
        assert_eq!(space.take(1, Some(1)), Some((10, 1)));
        space.finish_round(round, |_, _| {});
        assert_eq!(space.waiting_blocks(), 1);
        assert_eq!(space.take(1, Some(1)), Some((1, 1)));
        assert_eq!(space.take(1, Some(5)), Some((2, 1)));
    }

    #[test]
    fn freed_blocks_wait_until_nobody_reads_them() {
        let mut space = Space::around(vec![used(0, 10)]).unwrap();
        let reading = [space.begin_to_read(), space.begin_to_read()];
        space.give_back_later(1, 1);
        let first = space.begin_round();
        space.give_back_later(2, 1);
        let late = space.begin_to_read();
        let second = space.begin_round();
        space.finish_round(first, |_, _| {});
        space.finish_round(second, |_, _| {});
        assert_eq!(space.waiting_blocks(), 2);

        drop(reading);
        space.finish_round(second, |_, _| {});
        assert_eq!(space.waiting_blocks(), 1);
        assert_eq!(space.take(1, Some(1)), Some((1, 1)));

        drop(late);
        space.finish_round(second, |_, _| {});
        assert_eq!(space.waiting_blocks(), 0);
        assert!(space.readers.is_empty());
    }

    #[test]
    fn all_spaces_together_stay_in_the_budget() {
        let budget: &'static Budget = Box::leak(Box::new(Budget::new()));
        let mut one = Space::around(vec![used(0, 10)]).unwrap();
        let mut other = Space::default();
        budget.set_limit(100);
        budget.set_others(50);
        one.join(budget);
        other.join(budget);
        assert_eq!(budget.used(), 60);
        assert_eq!(one.take(30, None), Some((10, 30)));
        // There are only 10 left for everybody.
        assert_eq!(other.take(30, None), Some((0, 10)));
        assert_eq!(other.take(1, None), None);
        assert!(!one.may_take(1));

        // What was promised still gets its place.
        assert_eq!(other.take_promised(2), Some((10, 2)));
        assert_eq!(budget.used(), 102);
        assert_eq!(budget.left(), 0);

        // Deleted files make room at once, although their blocks still wait.
        one.give_back_later(0, 20);
        assert_eq!(budget.left(), 18);
        let round = one.begin_round();
        one.finish_round(round, |_, _| {});
        assert_eq!(budget.left(), 18);
        assert_eq!(one.take(5, None), Some((0, 5)));

        // Below what is in use, nobody gets anything.
        budget.set_limit(10);
        assert_eq!(one.take(1, None), None);
        drop(one);
        drop(other);
        assert_eq!(budget.used(), 50);
    }
}
