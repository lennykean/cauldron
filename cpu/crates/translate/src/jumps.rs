//! Where the program's indirect jumps have gone.
//!
//! `br x0` on arm64 jumps to an address in a register. Compilers use it for `switch`. And
//! interpreters like that of Python jump with it from the code for one instruction straight to
//! the code for the next one. If a region had to end at each of these jumps, it would store and
//! load all registers all the time. So the dispatcher writes down where jumps go, and a region
//! can have a *switch*: a block that knows the targets, and finds the one for an address.
//!
//! None of this has to be complete: a switch leaves the region if it does not know an address.

use crate::Seen;
use crate::places::Places;
use alloc::vec::Vec;

/// The targets of indirect jumps, by the address of the jump.
///
/// Jumps with a common target belong together, and with them all their targets. That is a
/// *group*, such as all the code for instructions in an interpreter.
pub struct Jumps {
    /// The place of each jump and each target in `nodes`, by its address.
    places: Places,
    nodes: Vec<Node>,
    /// A target, and the one before it of the same jump.
    targets: Vec<(u32, u32)>,
    /// All pairs of a jump and a target.
    known: Seen,
}

#[derive(Clone, Copy)]
struct Node {
    /// Another one in the same group, or itself. Following these leads to the group's first one.
    parent: u32,
    /// The last target of this jump, in `targets`.
    last: u32,
    is_target: bool,

    // --- Only for the first one of a group ---
    /// How many nodes it has, and how many of them are targets.
    size: u32,
    targets: u32,
    /// How many targets its last switch had, and how many regions were made since then that
    /// should have been in it. The region with that switch was made for this target.
    in_switch: u32,
    late: u32,
    entry: u32,
}

const NONE: u32 = u32::MAX;
/// A `switch` in a function has a few targets, the main loop of an interpreter has many.
const MAX_SMALL: u32 = 24;
/// A program with more pairs than that is not worth more memory.
const MAX_PAIRS: usize = 1 << 16;

impl Jumps {
    pub fn new() -> Jumps {
        Jumps { places: Places::new(), nodes: Vec::new(), targets: Vec::new(), known: Seen::new() }
    }

    /// Notes that a jump went to an address.
    pub fn insert(&mut self, jump: u32, target: u32) {
        let pair = jump.wrapping_mul(0x85EB_CA77) ^ target;
        if self.known.contains(pair) || self.targets.len() >= MAX_PAIRS {
            return;
        }
        self.known.insert(pair);
        let (from, to) = (self.node(jump), self.node(target));
        if !self.nodes[to].is_target {
            self.nodes[to].is_target = true;
            let first = self.first(to);
            self.nodes[first].targets += 1;
        }
        self.targets.push((target, self.nodes[from].last));
        self.nodes[from].last = self.targets.len() as u32 - 1;
        self.join(from, to);
    }

    /// Where a jump has gone.
    pub(crate) fn targets_of(&self, jump: u32) -> impl Iterator<Item = u32> {
        let node = self.places.get(jump as u64);
        let mut next = node.map_or(NONE, |node| self.nodes[node as usize].last);
        core::iter::from_fn(move || {
            let (target, before) = *self.targets.get(next as usize)?;
            next = before;
            Some(target)
        })
    }

    /// The group of a jump or a target.
    pub(crate) fn group_of(&self, address: u32) -> Option<u32> {
        Some(self.first(self.places.get(address as u64)? as usize) as u32)
    }

    /// Can a region have a switch for this group on the side? If the group is large, only a region
    /// of its own has it.
    pub(crate) fn is_small(&self, group: u32) -> bool {
        self.nodes[group as usize].targets <= MAX_SMALL
    }

    /// Is it time for a region that has everything in the group of this address? Not if it is no
    /// target of an indirect jump.
    ///
    /// Such a region is large, and there is always one more target to come. So after the first
    /// one, some more have to come together: a quarter of those that are in it. Then all of these
    /// regions together cost a few times as much as the last one. Until then, a target gets a
    /// region without a switch.
    pub(crate) fn is_due(&self, target: u32) -> bool {
        let Some(node) = self.places.get(target as u64) else { return false };
        let Node { in_switch, late, .. } = self.nodes[self.first(node as usize)];
        self.nodes[node as usize].is_target && (late + 1) * 4 >= in_switch
    }

    /// Notes that there is a region now for this target. If it has a switch for the whole group:
    /// for which target it was made, and how many there are.
    pub(crate) fn has_region(&mut self, target: u32, open: Option<(u32, u32)>) {
        let Some(node) = self.places.get(target as u64) else { return };
        let first = self.first(node as usize);
        let first = &mut self.nodes[first];
        match open {
            Some((entry, count)) => {
                (first.entry, first.in_switch, first.late) = (entry, count, 0);
            }
            None => first.late += 1,
        }
    }

    /// How many targets a region has in its switch, if it was made for this one and has the whole
    /// group.
    pub(crate) fn open_region(&self, target: u32) -> Option<u32> {
        let first = self.first(self.places.get(target as u64)? as usize);
        let Node { in_switch, entry, .. } = self.nodes[first];
        (in_switch > 0 && entry == target).then_some(in_switch)
    }

    /// The next region for one of this group is made as if there were none yet.
    pub(crate) fn make_due(&mut self, target: u32) {
        if let Some(node) = self.places.get(target as u64) {
            let first = self.first(node as usize);
            self.nodes[first].in_switch = 0;
        }
    }

    fn node(&mut self, address: u32) -> usize {
        if let Some(node) = self.places.get(address as u64) {
            return node as usize;
        }
        let new = self.nodes.len() as u32;
        self.places.insert(address as u64, new);
        self.nodes.push(Node {
            parent: new,
            last: NONE,
            is_target: false,
            size: 1,
            targets: 0,
            in_switch: 0,
            late: 0,
            entry: 0,
        });
        new as usize
    }

    fn first(&self, mut node: usize) -> usize {
        while self.nodes[node].parent as usize != node {
            node = self.nodes[node].parent as usize;
        }
        node
    }

    fn join(&mut self, a: usize, b: usize) {
        let (a, b) = (self.first(a), self.first(b));
        if a == b {
            return;
        }
        // The way to the first one stays short if the smaller group joins the larger one.
        let (large, small) = if self.nodes[a].size >= self.nodes[b].size { (a, b) } else { (b, a) };
        let Node { size, targets, in_switch, late, entry, .. } = self.nodes[small];
        self.nodes[small].parent = large as u32;
        let large = &mut self.nodes[large];
        large.size += size;
        large.targets += targets;
        if in_switch > large.in_switch {
            (large.in_switch, large.entry) = (in_switch, entry);
        }
        large.late += late;
    }
}

impl Default for Jumps {
    fn default() -> Self {
        Jumps::new()
    }
}

impl core::fmt::Debug for Jumps {
    fn fmt(&self, to: &mut core::fmt::Formatter) -> core::fmt::Result {
        write!(to, "Jumps({})", self.targets.len())
    }
}

/// A hash table for a few addresses, all of them different ones.
///
/// Two or three addresses can have the same place, and then the program has to compare. A table
/// without that would have to be much larger: 8,192 places for 200 addresses.
pub(crate) struct Finder {
    /// The place of an address is the upper part of its product with this.
    pub factor: u32,
    pub shift: u32,
    /// The place of each address, and its number, in this order.
    places: Vec<(u32, u32)>,
}

impl Finder {
    /// Tries some factors, and takes the one where the fewest addresses meet.
    pub fn new(addresses: &[u32]) -> Finder {
        let bits = (addresses.len() * 2).next_power_of_two().trailing_zeros();
        let shift = 32 - bits;
        let mut count = alloc::vec![0u32; 1 << bits];
        let mut meetings = |factor: u32| {
            count.fill(0);
            let mut sum = 0;
            for address in addresses {
                let count = &mut count[(address.wrapping_mul(factor) >> shift) as usize];
                sum += *count;
                *count += 1;
            }
            sum
        };
        let factors = (0..64u32).map(|i| (2 * i + 1).wrapping_mul(0x9E37_79B1));
        let factor = factors.min_by_key(|factor| meetings(*factor)).unwrap_or(1);
        let mut places: Vec<(u32, u32)> = (0u32..)
            .zip(addresses)
            .map(|(number, address)| (address.wrapping_mul(factor) >> shift, number))
            .collect();
        places.sort_unstable();
        Finder { factor, shift, places }
    }

    /// The number of places.
    pub fn size(&self) -> usize {
        1 << (32 - self.shift)
    }

    /// The places that have addresses, and the numbers of these.
    pub fn groups(&self) -> impl Iterator<Item = (usize, Vec<u32>)> {
        self.places
            .chunk_by(|a, b| a.0 == b.0)
            .map(|group| (group[0].0 as usize, group.iter().map(|(_, number)| *number).collect()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_targets_and_groups() {
        let mut jumps = Jumps::new();
        assert!(!jumps.is_due(8));
        for (jump, target) in [(100, 8), (100, 4), (100, 8), (200, 12), (300, 4), (300, 16)] {
            jumps.insert(jump, target);
        }
        assert_eq!(jumps.targets_of(100).collect::<Vec<_>>(), [4, 8]);
        assert_eq!(jumps.targets_of(300).collect::<Vec<_>>(), [16, 4]);
        assert_eq!(jumps.targets_of(8).count(), 0);
        assert!(jumps.is_due(8) && jumps.is_due(12) && !jumps.is_due(100));

        // 8 and 16 are in one group because of 4. 12 is in another one.
        jumps.has_region(8, Some((16, 12)));
        assert_eq!((jumps.open_region(16), jumps.open_region(8)), (Some(12), None));
        assert!(!jumps.is_due(16) && jumps.is_due(12));
        jumps.has_region(16, None);
        jumps.has_region(20, None);
        assert!(!jumps.is_due(4));
        jumps.has_region(4, None);
        assert!(jumps.is_due(4));
        // Now, all are in one.
        jumps.insert(200, 16);
        assert!(jumps.is_due(12));
        jumps.has_region(12, Some((12, 50)));
        assert!(!jumps.is_due(4));

        let group = |jumps: &Jumps| jumps.group_of(300).unwrap();
        assert_eq!(jumps.nodes[group(&jumps) as usize].targets, 4);
        assert!(jumps.is_small(group(&jumps)));
        (0..30).for_each(|i| jumps.insert(300, 1000 + 4 * i));
        assert!(!jumps.is_small(group(&jumps)));
    }

    #[test]
    fn finds_every_address() {
        for count in [1, 4, 5, 60, 250] {
            // Handlers of different sizes, all over a function.
            let mut address = 0x40_1230;
            let addresses: Vec<u32> = (0..count)
                .map(|i: u32| {
                    address += 4 + (i.wrapping_mul(0x9E37_79B1) >> 24 & !3);
                    address
                })
                .collect();
            let finder = Finder::new(&addresses);
            let mut found = 0;
            for (place, numbers) in finder.groups() {
                assert!(place < finder.size() && numbers.len() <= 4, "{count}: {numbers:?}");
                for number in numbers {
                    let product = addresses[number as usize].wrapping_mul(finder.factor);
                    assert_eq!((product >> finder.shift) as usize, place);
                    found += 1;
                }
            }
            assert_eq!(found, addresses.len());
            assert!(finder.size() <= addresses.len() * 4);
        }
    }
}
