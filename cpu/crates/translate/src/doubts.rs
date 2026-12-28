//! Where translated code has asked the interpreter for help, although nothing was wrong.
//!
//! A region expects that a register that it uses as a pointer holds an address that a program can
//! have, and finds out early: in front of a loop, or at the beginning of a block. See
//! [`Builder::check_address`](crate::Builder::check_address). Now and then, that is a mistake. The
//! loop may end before it uses the pointer, the address in `[x0, x1]` can be `x1`, and the upper
//! byte of an address can have a tag, which the CPU ignores. The result is right even then: the
//! interpreter goes on, and has no trouble with the code. But it is slow. So the dispatcher writes
//! down what it finds, and translates the region again when that has happened often enough. The new
//! one does not expect anything of these registers in this place.

use crate::Set;
use alloc::collections::BTreeMap;

/// The places that were wrong about registers, by their address.
#[derive(Clone, Debug, Default)]
pub struct Doubts {
    places: BTreeMap<u32, Doubt>,
}

#[derive(Clone, Copy, Debug, Default)]
struct Doubt {
    /// The registers that had no address that a program can have.
    registers: Set,
    /// How often this happened since the last time that it was enough, and how often that was so.
    count: u32,
    times: u32,
}

/// So many instructions run in the interpreter each time, or many more if it is about a loop. And
/// so often has a small region to be of no use before a new one is worth it.
const ENOUGH: u32 = 200;
/// The registers of a place can change its mind only so often.
const MAX_TIMES: u32 = 12;

impl Doubts {
    pub fn new() -> Doubts {
        Doubts::default()
    }

    /// Notes that a region has left at an address because of a register, and that one of these must
    /// have been the one. Returns true if it is time for a new region. `size` says how much
    /// more work that is than for a small one.
    pub fn insert(&mut self, pc: u32, registers: Set, size: u32) -> bool {
        let doubt = self.places.entry(pc).or_default();
        doubt.registers |= registers;
        doubt.count += 1;
        // What was no help the last time takes longer the next time.
        if doubt.times == MAX_TIMES || doubt.count < (ENOUGH * size) << doubt.times {
            return false;
        }
        doubt.count = 0;
        doubt.times += 1;
        true
    }

    /// The registers that nobody can count on at an address, if there was ever anything wrong.
    pub(crate) fn at(&self, pc: u32) -> Option<Set> {
        self.places.get(&pc).map(|doubt| doubt.registers)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.places.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_longer_each_time() {
        let mut doubts = Doubts::new();
        assert!(doubts.is_empty() && doubts.at(8).is_none());
        let mut count = || (1..).find(|_| doubts.insert(8, 2, 1)).unwrap();
        assert_eq!([count(), count(), count()], [ENOUGH, ENOUGH * 2, ENOUGH * 4]);
        doubts.insert(8, 4, 1);
        assert_eq!(doubts.at(8), Some(6));
        assert_eq!(doubts.at(4), None);
        for _ in 3..MAX_TIMES {
            while !doubts.insert(8, 0, 1) {}
        }
        assert!((0..ENOUGH << MAX_TIMES).all(|_| !doubts.insert(8, 0, 1)));
    }
}
