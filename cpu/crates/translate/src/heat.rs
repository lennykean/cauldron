//! How often a thread has reached the addresses that have no region.

use alloc::boxed::Box;
use alloc::vec;

/// How many places there are at first and at most, as powers of two: 64 KB and 1 MB.
const FEW: u32 = 14;
const MOST: u32 = 18;

/// Many addresses share a place, and the last one has it. So this forgets, and a forgotten address counts from 0
/// again. That does no harm while it is rare. But the busy addresses of a large program could push each other out for
/// ever, and the interpreter ran them all: in a C compiler, that was two thirds of what it interpreted. So the table
/// becomes twice as large when it has forgotten two addresses for each place.
///
/// It only has what the dispatcher has seen: what is in the function table, only JavaScript knows.
pub struct Heat {
    places: Box<[Place]>,
    bits: u32,
    /// How many addresses it has forgotten since it has this size.
    forgotten: usize,
}

/// A count, and the lower part of the hash of the address that it belongs to. The upper part is the number of the place.
#[derive(Clone, Copy, Default)]
struct Place {
    tag: u16,
    count: u16,
}

impl Heat {
    pub fn new() -> Heat {
        Heat { places: vec![Place::default(); 1 << FEW].into(), bits: FEW, forgotten: 0 }
    }

    /// 0 if nothing is known about the address.
    pub fn get(&self, pc: u32) -> u16 {
        let hash = hash(pc);
        let place = self.places[index(hash, self.bits)];
        if place.tag == hash as u16 { place.count } else { 0 }
    }

    pub fn set(&mut self, pc: u32, count: u16) {
        let hash = hash(pc);
        let tag = hash as u16;
        let place = &mut self.places[index(hash, self.bits)];
        let forgets = place.tag != tag && place.count != 0;
        *place = Place { tag, count };
        if forgets {
            self.forgotten += 1;
            if self.forgotten > self.places.len() * 2 && self.bits < MOST {
                self.grow();
            }
        }
    }

    #[cold]
    fn grow(&mut self) {
        let mut places = vec![Place::default(); self.places.len() * 2];
        for (index, place) in self.places.iter().enumerate() {
            // The next bit of the hash, which is still in the tag, says which of the two new places it gets.
            let bit = place.tag >> (HASH_BITS - self.bits - 1) & 1;
            places[index * 2 + bit as usize] = *place;
        }
        self.places = places.into();
        self.bits += 1;
        self.forgotten = 0;
    }
}

/// With so many bits, place and tag together are the whole hash, also in the smallest table.
const HASH_BITS: u32 = FEW + 16;

/// Different for all instructions of arm64, which are at multiples of 4. Four addresses of x86-64 can count as one.
fn hash(pc: u32) -> u32 {
    (pc >> 2).wrapping_mul(0x9E37_79B1) & ((1 << HASH_BITS) - 1)
}

fn index(hash: u32, bits: u32) -> usize {
    (hash >> (HASH_BITS - bits)) as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: u32 = 0x40_1000;

    #[test]
    fn the_last_address_has_the_place() {
        let mut heat = Heat::new();
        let place = |pc| index(hash(pc), FEW);
        let other = (START + 4..).step_by(4).find(|&pc| place(pc) == place(START)).unwrap();
        heat.set(START, 7);
        assert_eq!((heat.get(START), heat.get(other)), (7, 0));
        heat.set(other, 9);
        assert_eq!((heat.get(START), heat.get(other)), (0, 9));
    }

    /// Reaches the first `many` instructions one after the other, again and again. Returns how many have become hot.
    fn hot_after(heat: &mut Heat, many: u32, rounds: u16) -> usize {
        let all = || (START..).step_by(4).take(many as usize);
        for _ in 0..rounds {
            all().for_each(|pc| heat.set(pc, heat.get(pc) + 1));
        }
        all().filter(|&pc| heat.get(pc) >= 300).count()
    }

    #[test]
    fn a_large_program_gets_a_larger_table() {
        let mut heat = Heat::new();
        assert!(hot_after(&mut heat, 100_000, 600) > 60_000);
        assert_eq!(heat.bits, MOST);
    }

    #[test]
    fn a_small_program_keeps_the_small_table() {
        let mut heat = Heat::new();
        assert!(hot_after(&mut heat, 4_000, 400) > 3_000);
        assert_eq!(heat.bits, FEW);
    }

    #[test]
    fn nothing_is_lost_when_it_grows() {
        let mut heat = Heat::new();
        let all = || (START..).step_by(4).take(5_000);
        all().for_each(|pc| heat.set(pc, 5));
        let before = all().filter(|&pc| heat.get(pc) == 5).count();
        heat.grow();
        assert_eq!(all().filter(|&pc| heat.get(pc) == 5).count(), before);
    }
}
