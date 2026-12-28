//! Notices when somebody reads a store from front to back, and says what to load in advance.

/// How many readers of one store to remember. Programs often read several files at the same time,
/// and the files of an image layer are all in one store.
const READERS: usize = 8;

/// Somebody who seems to read from front to back.
#[derive(Clone, Copy, Default)]
struct Reader {
    /// Everything before this page was loaded for them.
    end: u32,
    /// How many pages that were the last time.
    count: u32,
    /// When they get to this page, it is time to load more.
    mark: u32,
}

pub struct Readers {
    /// How many pages to load for somebody new, and how many at most.
    first: u32,
    most: u32,
    /// The last one is the one that was active most recently.
    readers: [Reader; READERS],
}

impl Readers {
    pub fn new(first: u32, most: u32) -> Self {
        let first = first.clamp(1, most);
        Readers { first, most, readers: [Reader::default(); READERS] }
    }

    /// Somebody needs a page that is not there. Returns how many pages to load from there on.
    pub fn misses(&mut self, page: u32) -> u32 {
        let known = self.readers.iter().position(|reader| reader.count > 0 && reader.end == page);
        let count = known.map_or(self.first, |index| self.more(index));
        self.remember(
            known.unwrap_or(0),
            Reader { end: page.saturating_add(count), count, mark: page.saturating_add(count / 2) },
        );
        count
    }

    /// Somebody has found a page. If it is time to load more, returns from where, and how many pages.
    pub fn finds(&mut self, page: u32) -> Option<(u32, u32)> {
        let index =
            self.readers.iter().position(|reader| reader.count > 0 && reader.mark == page)?;
        let (start, count) = (self.readers[index].end, self.more(index));
        self.remember(index, Reader { end: start.saturating_add(count), count, mark: start });
        Some((start, count))
    }

    fn more(&self, index: usize) -> u32 {
        (self.readers[index].count * 2).min(self.most)
    }

    fn remember(&mut self, index: usize, reader: Reader) {
        self.readers[index] = reader;
        self.readers[index..].rotate_left(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reader_gets_more_and_more() {
        let mut readers = Readers::new(16, 256);
        assert_eq!(readers.misses(100), 16);
        assert_eq!((101..108).find_map(|page| readers.finds(page)), None);
        assert_eq!(readers.finds(108), Some((116, 32)));
        assert_eq!((109..116).find_map(|page| readers.finds(page)), None);
        assert_eq!(readers.finds(116), Some((148, 64)));
        assert_eq!(readers.finds(148), Some((212, 128)));
        assert_eq!(readers.finds(212), Some((340, 256)));
        assert_eq!(readers.finds(340), Some((596, 256)));
        // If the loaded pages are gone or were not loaded in time, it goes on from there.
        assert_eq!(readers.misses(852), 256);
    }

    #[test]
    fn several_readers_do_not_disturb_each_other() {
        let mut readers = Readers::new(4, 256);
        for start in (0..READERS as u32).map(|index| index * 1000) {
            assert_eq!(readers.misses(start), 4);
        }
        for start in (0..READERS as u32).map(|index| index * 1000) {
            assert_eq!(readers.finds(start + 2), Some((start + 4, 8)));
        }
        // One more, and the oldest is forgotten.
        assert_eq!(readers.misses(9000), 4);
        assert_eq!(readers.finds(4), None);
        assert_eq!(readers.finds(1004), Some((1012, 16)));
    }

    #[test]
    fn pages_in_no_order_are_loaded_in_small_pieces() {
        let mut readers = Readers::new(4, 256);
        for page in [500, 100, 300, 900, 200, 700] {
            assert_eq!(readers.misses(page), 4);
        }
    }
}
