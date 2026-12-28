//! Which pages may hold something else than zeros.
//!
//! A new mapping has to begin as zeros. But writing zeros makes the browser use RAM
//! for a page, and most of what programs map is never touched. So this remembers
//! which pages somebody could have written to, one bit for each, and only those are
//! cleared before they are used again. The same bits say what has to be copied for
//! `fork`, saved, or cleared after the program has ended.

use crate::mappings::PAGE;
use core::ops::Range;
use core::sync::atomic::{AtomicU64, Ordering::Relaxed};

/// For 4 GB.
const WORDS: usize = ((1u64 << 32) / PAGE as u64 / 64) as usize;

/// Only changed with the table of mappings locked, or by the heap for its own pages.
pub struct UsedPages([AtomicU64; WORDS]);

impl UsedPages {
    #[allow(clippy::new_without_default)]
    pub const fn new() -> Self {
        Self([const { AtomicU64::new(0) }; WORDS])
    }

    /// Calls `each` with the index of every word in the range, and the bits in it.
    fn words(range: Range<u32>, mut each: impl FnMut(usize, u64)) {
        let (mut page, end) = (range.start / PAGE, range.end.div_ceil(PAGE));
        while page < end {
            let first = page % 64;
            let count = (64 - first).min(end - page);
            each((page / 64) as usize, u64::MAX >> (64 - count) << first);
            page += count;
        }
    }

    pub fn mark(&self, range: Range<u32>) {
        Self::words(range, |index, bits| {
            self.0[index].fetch_or(bits, Relaxed);
        });
    }

    pub fn unmark(&self, range: Range<u32>) {
        Self::words(range, |index, bits| {
            self.0[index].fetch_and(!bits, Relaxed);
        });
    }

    pub fn is_unmarked(&self, range: Range<u32>) -> bool {
        let mut marked = 0;
        Self::words(range, |index, bits| marked |= self.0[index].load(Relaxed) & bits);
        marked == 0
    }

    /// Calls `each` for all parts of the range that are marked. `range` begins and
    /// ends at a page.
    pub fn each_run(&self, range: Range<u32>, mut each: impl FnMut(Range<u32>)) {
        let (mut page, end) = (range.start / PAGE, range.end / PAGE);
        let mut start = None;
        while page < end {
            let word = self.0[(page / 64) as usize].load(Relaxed) >> (page % 64);
            let left_in_word = 64 - page % 64;
            // How many pages from here on are the same?
            let is_marked = word & 1 != 0;
            let same = if is_marked { word.trailing_ones() } else { word.trailing_zeros() };
            match (is_marked, start) {
                (true, None) => start = Some(page),
                (false, Some(from)) => {
                    each(from * PAGE..page * PAGE);
                    start = None;
                }
                _ => {}
            }
            page += same.min(left_in_word);
        }
        if let Some(from) = start {
            each(from * PAGE..end * PAGE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::BEHIND_END;
    extern crate std;
    use std::boxed::Box;
    use std::vec::Vec;

    fn runs(used: &UsedPages, range: Range<u32>) -> Vec<(u32, u32)> {
        let mut found = Vec::new();
        used.each_run(range, |run| found.push((run.start / PAGE, run.end / PAGE)));
        found
    }

    #[test]
    fn finds_what_was_marked() {
        let used = Box::new(UsedPages::new());
        used.mark(10 * PAGE..12 * PAGE);
        used.mark(60 * PAGE..200 * PAGE);
        used.mark(300 * PAGE..300 * PAGE + 1);
        assert_eq!(runs(&used, 0..1000 * PAGE), [(10, 12), (60, 200), (300, 301)]);
        assert_eq!(runs(&used, 11 * PAGE..100 * PAGE), [(11, 12), (60, 100)]);
        used.unmark(64 * PAGE..128 * PAGE);
        assert!(used.is_unmarked(64 * PAGE..128 * PAGE) && used.is_unmarked(0..10 * PAGE));
        assert!(
            !used.is_unmarked(64 * PAGE..129 * PAGE) && !used.is_unmarked(11 * PAGE..20 * PAGE)
        );
        assert_eq!(runs(&used, 0..1000 * PAGE), [(10, 12), (60, 64), (128, 200), (300, 301)]);
        used.mark(0..BEHIND_END);
        assert_eq!(runs(&used, 0..BEHIND_END), [(0, BEHIND_END / PAGE)]);
    }
}
