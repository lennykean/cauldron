//! Where the data of a file is.

use alloc::vec::Vec;
use core::ops::Range;

/// Space is handed out in blocks of this size.
pub const BLOCK: u64 = 4096;

/// Some blocks of a file that are next to each other in the data store.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Extent {
    /// The first block's place in the file.
    pub at: u32,
    /// The first block's place in the data store.
    pub block: u32,
    pub count: u32,
}

impl Extent {
    pub fn end(&self) -> u32 {
        self.at + self.count
    }
}

/// What a file has at some place.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Run {
    /// This many blocks, from here in the data store.
    Blocks { block: u32, count: u32 },
    /// Nothing for this many blocks. They come from the image, or are zeros.
    Nothing { count: u32 },
}

/// All extents of a file, sorted by their place in the file.
#[derive(Clone, Default, PartialEq, Eq, Debug)]
pub struct Extents(Vec<Extent>);

impl Extents {
    pub fn iter(&self) -> impl Iterator<Item = &Extent> {
        self.0.iter()
    }

    /// How many blocks there are in total.
    pub fn count(&self) -> u64 {
        self.0.iter().map(|extent| u64::from(extent.count)).sum()
    }

    /// The first extent that ends behind this place.
    fn index(&self, at: u32) -> usize {
        self.0.partition_point(|extent| extent.end() <= at)
    }

    pub fn find(&self, at: u32) -> Run {
        match self.0.get(self.index(at)) {
            Some(extent) if extent.at <= at => {
                Run::Blocks { block: extent.block + (at - extent.at), count: extent.end() - at }
            }
            Some(next) => Run::Nothing { count: next.at - at },
            None => Run::Nothing { count: u32::MAX - at },
        }
    }

    /// Adds blocks in a place that has none. Returns false if it has some.
    pub fn insert(&mut self, new: Extent) -> bool {
        let index = self.index(new.at);
        let next = self.0.get(index);
        if new.count == 0 || next.is_some_and(|next| next.at < new.end()) {
            return false;
        }
        // Neighbours become one extent, so that a file that grows step by step has few of them.
        let joins = |a: &Extent, b: &Extent| a.end() == b.at && a.block + a.count == b.block;
        let joins_next = next.is_some_and(|next| joins(&new, next));
        if index > 0 && joins(&self.0[index - 1], &new) {
            self.0[index - 1].count += new.count;
            if joins_next {
                self.0[index - 1].count += self.0.remove(index).count;
            }
        } else if joins_next {
            let next = &mut self.0[index];
            (next.at, next.block) = (new.at, new.block);
            next.count += new.count;
        } else {
            self.0.insert(index, new);
        }
        true
    }

    /// Takes away everything from this place on, and passes it to `freed`.
    pub fn cut(&mut self, from: u32, freed: impl FnMut(Extent)) {
        self.remove(from..u32::MAX, freed);
    }

    /// Takes away everything in these places, and passes it to `freed`.
    pub fn remove(&mut self, places: Range<u32>, freed: impl FnMut(Extent)) {
        if places.is_empty() {
            return;
        }
        self.divide(places.start);
        self.divide(places.end);
        let (first, behind) = (self.index(places.start), self.index(places.end));
        self.0.drain(first..behind).for_each(freed);
    }

    /// Makes two extents out of one that has blocks before this place and from there on.
    fn divide(&mut self, at: u32) {
        let index = self.index(at);
        if let Some(extent) = self.0.get_mut(index)
            && extent.at < at
        {
            let kept = at - extent.at;
            let rest = Extent { at, block: extent.block + kept, count: extent.count - kept };
            extent.count = kept;
            self.0.insert(index + 1, rest);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    fn extent(at: u32, block: u32, count: u32) -> Extent {
        Extent { at, block, count }
    }

    #[test]
    fn neighbours_become_one_extent() {
        let mut extents = Extents::default();
        assert!(extents.insert(extent(4, 104, 2)));
        assert!(extents.insert(extent(0, 100, 2)));
        assert_eq!(extents.find(3), Run::Nothing { count: 1 });
        assert!(extents.insert(extent(2, 102, 2)));
        assert_eq!(extents.0, vec![extent(0, 100, 6)]);
        // Next to it in the file, but not in the store.
        assert!(extents.insert(extent(6, 200, 1)));
        assert_eq!(extents.0.len(), 2);
        assert!(!extents.insert(extent(5, 300, 1)));
        assert!(!extents.insert(extent(0, 300, 9)));
        assert_eq!(extents.count(), 7);
        assert_eq!(extents.find(5), Run::Blocks { block: 105, count: 1 });
        assert_eq!(extents.find(7), Run::Nothing { count: u32::MAX - 7 });
    }

    #[test]
    fn cutting_returns_what_is_behind() {
        let mut extents = Extents(vec![extent(0, 100, 4), extent(6, 200, 2), extent(9, 300, 1)]);
        let mut freed = Vec::new();
        extents.cut(3, |extent| freed.push(extent));
        assert_eq!(freed, [extent(3, 103, 1), extent(6, 200, 2), extent(9, 300, 1)]);
        assert_eq!(extents.0, vec![extent(0, 100, 3)]);
        extents.cut(3, |_| panic!("there is nothing left to cut"));
        extents.cut(0, |extent| freed.push(extent));
        assert_eq!(extents, Extents::default());
    }

    #[test]
    fn removing_leaves_what_is_before_and_behind() {
        let all = [extent(0, 100, 4), extent(6, 200, 2), extent(9, 300, 5)];
        let remove = |places: Range<u32>| {
            let mut extents = Extents(all.to_vec());
            let mut freed = Vec::new();
            extents.remove(places, |extent| freed.push(extent));
            (extents.0, freed)
        };
        let inside = [extent(0, 100, 1), extent(3, 103, 1), all[1], all[2]];
        assert_eq!(remove(1..3), (inside.to_vec(), vec![extent(1, 101, 2)]));
        let rest = [extent(0, 100, 2), extent(10, 301, 4)];
        let gone = [extent(2, 102, 2), all[1], extent(9, 300, 1)];
        assert_eq!(remove(2..10), (rest.to_vec(), gone.to_vec()));
        for nothing in [4..6, 5..5, 14..20] {
            assert_eq!(remove(nothing), (all.to_vec(), vec![]));
        }
        assert_eq!(remove(0..u32::MAX), (vec![], all.to_vec()));
    }
}
