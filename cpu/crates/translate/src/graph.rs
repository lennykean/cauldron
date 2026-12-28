//! The order of blocks, and which of them are loops.
//!
//! wasm only has nested blocks and loops, and no way to jump into the middle of one.
//! The dominator tree says how to nest them: see Norman Ramsey, "Beyond Relooper".
//! Block `a` dominates block `b` if every way from the entry to `b` leads through `a`.

use crate::region::{Edge, End, Region};
use alloc::vec::Vec;

/// For a block that is never reached.
pub(crate) const NEVER: u32 = u32::MAX;

#[derive(Default)]
pub(crate) struct Graph {
    /// All blocks that can be reached, each one after its dominator, and before its
    /// successors, except for loops ("reverse postorder").
    pub order: Vec<u32>,
    /// The place of each block in `order`.
    pub place: Vec<u32>,
    /// The closest dominator of each block. The entry has itself.
    pub dominator: Vec<u32>,
    /// Is this the first block of a loop?
    pub is_loop: Vec<bool>,
    /// Do several blocks go to this one, not counting the ways back in a loop?
    pub is_merge: Vec<bool>,
    /// The blocks that this one dominates directly, and where many ways come together. In
    /// `order`.
    pub merges: Vec<Vec<u32>>,
    /// All blocks that go to each block.
    pub before: Vec<Vec<u32>>,
}

impl Graph {
    /// Orders the blocks of a region. Where the code jumps into the middle of a loop, the
    /// region is left instead.
    pub fn build<I: Copy>(&mut self, region: &mut Region<I>) {
        loop {
            self.sort(region);
            self.find_dominators();
            if !self.cut_side_entries(region) && !self.split_loop(region) {
                break;
            }
        }
        self.find_loops(region);
    }

    fn sort<I: Copy>(&mut self, region: &Region<I>) {
        let count = region.blocks.len();
        self.order.clear();
        self.place.clear();
        self.place.resize(count, NEVER);
        self.before.iter_mut().for_each(Vec::clear);
        self.before.resize_with(count, Vec::new);
        // Depth first. A block is done when everything behind it is.
        let successor = |block: u32, i: usize| region.after(block as usize).nth(i);
        let mut path = Vec::from([(0u32, 0usize)]);
        const SEEN: u32 = NEVER - 1;
        self.place[0] = SEEN;
        while let Some((block, i)) = path.last_mut() {
            let (block, next) = (*block, successor(*block, *i));
            *i += 1;
            match next {
                Some(next) => {
                    self.before[next as usize].push(block);
                    if self.place[next as usize] == NEVER {
                        self.place[next as usize] = SEEN;
                        path.push((next, 0));
                    }
                }
                None => {
                    self.order.push(block);
                    path.pop();
                }
            }
        }
        self.order.reverse();
        for (place, block) in self.order.iter().enumerate() {
            self.place[*block as usize] = place as u32;
        }
    }

    /// Cooper, Harvey, Kennedy: "A Simple, Fast Dominance Algorithm".
    fn find_dominators(&mut self) {
        self.dominator.clear();
        self.dominator.resize(self.place.len(), NEVER);
        self.dominator[0] = 0;
        loop {
            let mut has_changed = false;
            for block in &self.order[1..] {
                let mut dominator = NEVER;
                for before in &self.before[*block as usize] {
                    if self.dominator[*before as usize] == NEVER {
                        continue;
                    }
                    dominator = match dominator {
                        NEVER => *before,
                        other => self.common_dominator(other, *before),
                    };
                }
                if self.dominator[*block as usize] != dominator {
                    self.dominator[*block as usize] = dominator;
                    has_changed = true;
                }
            }
            if !has_changed {
                return;
            }
        }
    }

    fn common_dominator(&self, mut a: u32, mut b: u32) -> u32 {
        while a != b {
            while self.place[a as usize] > self.place[b as usize] {
                a = self.dominator[a as usize];
            }
            while self.place[b as usize] > self.place[a as usize] {
                b = self.dominator[b as usize];
            }
        }
        a
    }

    pub fn dominates(&self, a: u32, mut b: u32) -> bool {
        while self.place[b as usize] > self.place[a as usize] {
            b = self.dominator[b as usize];
        }
        a == b
    }

    /// A way back to a block that does not dominate where it comes from leads into the middle
    /// of a loop. Returns whether there were any.
    fn cut_side_entries<I: Copy>(&mut self, region: &mut Region<I>) -> bool {
        let mut has_cut = false;
        for i in 0..self.order.len() {
            let block = self.order[i];
            let mut end = region.blocks[block as usize].end;
            let is_wrong = |edge: &Edge| {
                matches!(*edge, Edge::Block(to)
                    if self.place[to as usize] <= self.place[block as usize]
                        && !self.dominates(to, block))
            };
            // The way to a switch has no address of its own, and a switch can do without a target.
            if let End::Jump(Some(edge)) = end {
                if is_wrong(&edge) {
                    region.blocks[block as usize].end = End::Jump(None);
                    has_cut = true;
                }
                continue;
            }
            if let End::Switch(number) = end {
                let targets = &mut region.switches[number as usize].targets;
                let count = targets.len();
                targets.retain(|(_, to)| !is_wrong(&Edge::Block(*to)));
                has_cut |= targets.len() < count;
                continue;
            }
            let edges = match &mut end {
                End::Goto(a) => [Some(a), None],
                End::If(a, b) => [Some(a), Some(b)],
                End::Call { next, .. } | End::Step { next, .. } => [Some(next), None],
                End::Return(Some((_, next))) => [Some(next), None],
                _ => [None, None],
            };
            for edge in edges.into_iter().flatten() {
                if is_wrong(edge)
                    && let Edge::Block(to) = *edge
                {
                    let to = region.blocks[to as usize];
                    *edge = region.exit(to.pc, to.context);
                    has_cut = true;
                }
            }
            region.blocks[block as usize].end = end;
        }
        has_cut
    }

    /// If a region begins in the middle of nested loops, its entry is the header of all of them. This
    /// makes a loop of its own from the innermost one. Then registers that only change in the others
    /// can be checked and loaded in front of it, and the browser knows which code is worth the most
    /// work. Returns whether there was one.
    fn split_loop<I: Copy>(&mut self, region: &mut Region<I>) -> bool {
        for place in 0..self.order.len() {
            let header = self.order[place];
            if matches!(region.blocks[header as usize].end, End::Switch(_)) {
                continue;
            }
            if let Some(inner) = self.find_inner_loop(header) {
                region.split_header(header, &inner);
                return true;
            }
        }
        false
    }

    /// The blocks that lead back to the header of a loop, but only those of the innermost loop. None
    /// if there is only one loop.
    fn find_inner_loop(&self, header: u32) -> Option<Vec<u32>> {
        let is_back = |before: &&u32| self.place[**before as usize] >= self.place[header as usize];
        let mut backs: Vec<u32> =
            self.before[header as usize].iter().filter(is_back).copied().collect();
        backs.sort_unstable();
        backs.dedup();
        if backs.len() < 2 {
            return None;
        }
        // The blocks of each loop, as one bit for each place behind the header.
        let mut loops: Vec<(Vec<bool>, u32)> =
            backs.iter().map(|back| (self.blocks_of_loop(header, *back), *back)).collect();
        let size = |blocks: &[bool]| blocks.iter().filter(|is_inside| **is_inside).count();
        loops.sort_by_key(|(blocks, _)| size(blocks));
        let mut inner = loops[0].0.clone();
        for count in 1..loops.len() {
            // All others have to be around everything up to here, and more.
            let is_around = |(blocks, back): &(Vec<bool>, u32)| {
                let has_all = inner.iter().zip(blocks).all(|(inner, outer)| !inner || *outer);
                has_all && !inner[self.distance(header, *back)]
            };
            if loops[count..].iter().all(is_around) {
                return Some(loops[..count].iter().map(|(_, back)| *back).collect());
            }
            inner.iter_mut().zip(&loops[count].0).for_each(|(inner, block)| *inner |= *block);
        }
        None
    }

    fn distance(&self, header: u32, block: u32) -> usize {
        (self.place[block as usize] - self.place[header as usize]) as usize
    }

    /// Everything from where one can come to `back` without going through the header.
    fn blocks_of_loop(&self, header: u32, back: u32) -> Vec<bool> {
        let mut blocks =
            alloc::vec![false; self.order.len() - self.place[header as usize] as usize];
        blocks[0] = true;
        let mut open = Vec::from([back]);
        while let Some(block) = open.pop() {
            let is_known = &mut blocks[self.distance(header, block)];
            if !*is_known {
                *is_known = true;
                open.extend(&self.before[block as usize]);
            }
        }
        blocks
    }

    fn find_loops<I: Copy>(&mut self, region: &Region<I>) {
        let count = self.place.len();
        for list in [&mut self.is_loop, &mut self.is_merge] {
            list.clear();
            list.resize(count, false);
        }
        // A switch needs a label for each of its targets.
        for (_, block) in region.switches.iter().flat_map(|switch| &switch.targets) {
            self.is_merge[*block as usize] = true;
        }
        self.merges.iter_mut().for_each(Vec::clear);
        self.merges.resize_with(count, Vec::new);
        for (place, block) in self.order.iter().enumerate() {
            let block = *block as usize;
            let forward = self.before[block]
                .iter()
                .filter(|before| self.place[**before as usize] < place as u32)
                .count();
            self.is_loop[block] = forward < self.before[block].len();
            if forward > 1 || self.is_merge[block] {
                self.is_merge[block] = true;
                self.merges[self.dominator[block] as usize].push(block as u32);
            }
        }
    }
}
