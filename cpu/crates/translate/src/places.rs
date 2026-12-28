//! A small hash table from numbers to numbers, that can be emptied quickly.

use alloc::vec;
use alloc::vec::Vec;

pub(crate) struct Places {
    entries: Vec<(u64, u32)>,
    used: Vec<u32>,
}

const EMPTY: u64 = u64::MAX;

impl Places {
    pub fn new() -> Places {
        Places { entries: vec![(EMPTY, 0); 256], used: Vec::new() }
    }

    pub fn clear(&mut self) {
        for place in self.used.drain(..) {
            self.entries[place as usize].0 = EMPTY;
        }
    }

    /// Where the key is, or where it has to go.
    #[inline]
    fn find(&self, key: u64) -> usize {
        let mask = self.entries.len() - 1;
        let hash = key ^ key >> 32;
        let mut place = (hash.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 40) as usize & mask;
        while self.entries[place].0 != key && self.entries[place].0 != EMPTY {
            place = (place + 1) & mask;
        }
        place
    }

    #[inline]
    pub fn get(&self, key: u64) -> Option<u32> {
        let (found, value) = self.entries[self.find(key)];
        (found == key).then_some(value)
    }

    pub fn insert(&mut self, key: u64, value: u32) {
        let place = self.find(key);
        let is_new = self.entries[place].0 == EMPTY;
        self.entries[place] = (key, value);
        if is_new {
            self.used.push(place as u32);
            if self.used.len() * 2 > self.entries.len() {
                self.grow();
            }
        }
    }

    fn grow(&mut self) {
        let size = self.entries.len() * 2;
        let old = core::mem::replace(&mut self.entries, vec![(EMPTY, 0); size]);
        self.used.clear();
        for (key, value) in old {
            if key != EMPTY {
                let place = self.find(key);
                self.entries[place] = (key, value);
                self.used.push(place as u32);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_everything() {
        let mut places = Places::new();
        for round in 0..3 {
            for i in 0..1000u64 {
                assert_eq!(places.get(i * 4), None);
                places.insert(i * 4, i as u32 + round);
            }
            for i in 0..1000u64 {
                assert_eq!(places.get(i * 4), Some(i as u32 + round));
            }
            places.insert(8, 77);
            assert_eq!(places.get(8), Some(77));
            places.clear();
        }
    }
}
