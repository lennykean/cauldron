//! Which addresses the program has jumped to so far.

use alloc::boxed::Box;
use alloc::vec;

/// A set of addresses. It can say yes by mistake, but never no: translated code is always
/// right without it. It only says what is worth translating.
pub struct Seen {
    bits: Box<[u32]>,
}

impl core::fmt::Debug for Seen {
    fn fmt(&self, to: &mut core::fmt::Formatter) -> core::fmt::Result {
        let count: u32 = self.bits.iter().map(|word| word.count_ones()).sum();
        write!(to, "Seen({count})")
    }
}

/// 32 KB. With 50,000 addresses in it, one of six answers is wrong.
const BITS: u32 = 18;

impl Seen {
    pub fn new() -> Seen {
        Seen { bits: vec![0; 1 << (BITS - 5)].into() }
    }

    fn place(pc: u32) -> (usize, u32) {
        let hash = pc.wrapping_mul(0x9E37_79B1) >> (32 - BITS);
        ((hash >> 5) as usize, 1 << (hash & 31))
    }

    pub fn insert(&mut self, pc: u32) {
        let (word, bit) = Seen::place(pc);
        self.bits[word] |= bit;
    }

    pub fn contains(&self, pc: u32) -> bool {
        let (word, bit) = Seen::place(pc);
        self.bits[word] & bit != 0
    }
}

impl Default for Seen {
    fn default() -> Self {
        Seen::new()
    }
}
