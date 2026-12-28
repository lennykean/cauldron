//! Finds the code that belongs to a region.
//!
//! From the entry, this follows all branches whose target is in the instruction, but not to code
//! that has never run: most functions have a lot of it, for errors and rare cases. The region is
//! left there. A small function that is called becomes a part of the region. Each such call gets
//! a [`Context`], and the function's code appears once for each context, so that its `ret` can
//! go straight back.
//!
//! An indirect jump also stays inside if somebody knows where it goes, see [`Jumps`]. It leads to
//! a block without instructions, the [`Switch`], which finds the block for an address. Jumps with
//! common targets share one. If the region's own entry is such a target, the region is **open**: it
//! can be entered at all targets of that switch.
//!
//! Where the thread has another region already, this one ends.

use crate::{Decoded, FlagUse, Flow, Jumps, Seen, Source, Translate, places::Places};
use alloc::vec::Vec;
use core::ops::Range;

/// How large regions may get. The browser's optimizing compiler takes about 10 µs for
/// each instruction, and that happens on another thread.
const MAX_INSTRUCTIONS: usize = 400;
const MAX_BLOCKS: usize = 300;
/// The same for open regions. One of them has to have the whole main loop of an interpreter.
const MAX_INSTRUCTIONS_OPEN: usize = 5000;
const MAX_BLOCKS_OPEN: usize = 4000;

/// How far a `switch` can jump. What is farther away is probably another function, and has a region
/// of its own. This is not for open regions: they know for sure.
const MAX_DISTANCE: u32 = 1 << 14;

/// Functions up to this size become a part of their caller.
const MAX_INLINE: usize = 60;
/// How deep calls can be nested in a region.
const MAX_CONTEXT_DEPTH: u8 = 5;

/// Where a block goes on.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Edge {
    Block(u32),
    /// To an address outside of the region.
    Exit(u32),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Target {
    Fixed(u32),
    /// The block computes it.
    Dynamic,
}

/// How a block ends.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum End {
    /// Not known yet.
    None,
    Goto(Edge),
    /// To the first one if the block's value is not zero.
    If(Edge, Edge),
    /// Calls code outside, and goes on if it returns to `back`.
    Call {
        to: Target,
        back: u32,
        next: Edge,
    },
    /// Returns to an address that the block computes. If the function was called in
    /// this region, that should be the given one.
    Return(Option<(u32, Edge)>),
    /// Jumps to an address that the block computes, perhaps through the switch.
    Jump(Option<Edge>),
    /// The same for the beginning of another function.
    TailCall,
    /// Goes to the block for an address, or leaves the region if there is none. This is the number
    /// in `Region::switches`.
    Switch(u32),
    /// Leaves translated code. The rule has said why.
    Leave,
    /// The interpreter runs the block's last instruction, at this address. It has this
    /// length.
    Step {
        pc: u32,
        length: u8,
        next: Edge,
    },
}

impl End {
    pub fn edges(&self) -> impl Iterator<Item = Edge> {
        let (a, b) = match *self {
            End::Goto(a) => (Some(a), None),
            End::If(a, b) => (Some(a), Some(b)),
            End::Call { next, .. } | End::Step { next, .. } => (Some(next), None),
            End::Return(inlined) => (inlined.map(|(_, next)| next), None),
            End::Jump(next) => (next, None),
            End::Switch(_) | End::TailCall | End::Leave | End::None => (None, None),
        };
        a.into_iter().chain(b)
    }

    /// Goes to another block instead of this one.
    fn go_to_other(&mut self, old: u32, new: u32) {
        let edges = match self {
            End::Goto(a) => [Some(a), None],
            End::If(a, b) => [Some(a), Some(b)],
            End::Call { next, .. } | End::Step { next, .. } => [Some(next), None],
            End::Return(Some((_, next))) => [Some(next), None],
            End::Jump(next) => [next.as_mut(), None],
            _ => [None, None],
        };
        for edge in edges.into_iter().flatten().filter(|edge| **edge == Edge::Block(old)) {
            *edge = Edge::Block(new);
        }
    }

    /// The other blocks that can follow, but not those behind a switch.
    fn blocks(&self) -> impl Iterator<Item = u32> {
        self.edges().filter_map(|edge| match edge {
            Edge::Block(block) => Some(block),
            Edge::Exit(_) => None,
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Block {
    pub pc: u32,
    pub context: u16,
    /// Its instructions, in `Region::instructions`.
    pub first: u32,
    pub count: u32,
    pub end: End,
    /// Nobody has looked at its instructions yet.
    is_pending: bool,
    /// Somebody will.
    is_queued: bool,
}

/// A call of a function that is a part of the region.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Context {
    parent: u16,
    depth: u8,
    /// Where the function begins.
    function: u32,
    /// Where it has to return to.
    back: u32,
}

/// The blocks of a region. The first one is the entry.
pub(crate) struct Region<I> {
    pub instructions: Vec<(u32, I)>,
    pub blocks: Vec<Block>,

    contexts: Vec<Context>,
    /// The block of each instruction.
    block_of: Vec<u32>,
    /// Blocks and instructions by address and context.
    places: Places,
    /// See [`Region::places`].
    ranges: Vec<Range<u32>>,
    queue: Vec<u32>,
    /// Sizes of functions that were measured before.
    sizes: Vec<(u32, u32)>,
    /// Addresses outside where nobody needs the condition flags that are set in the region.
    dead_flags: Vec<u32>,
    /// Do the flags always have to be right, because the code can change?
    pub keeps_flags: bool,

    pub switches: Vec<Switch>,
    /// Can the region be entered at each target of the first switch? Then the first block only goes
    /// there.
    pub is_open: bool,
}

/// Knows where some indirect jumps go.
#[derive(Clone, Debug)]
pub(crate) struct Switch {
    /// Its number in [`Jumps`].
    group: u32,
    pub block: u32,
    /// The address of a jump that goes here, or 0.
    pub jump: u32,
    /// The addresses that it knows, and their blocks.
    pub targets: Vec<(u32, u32)>,
}

/// Where the code of a region comes from.
#[derive(Clone, Copy)]
pub(crate) struct Origin<'a> {
    pub source: &'a Source<'a>,
    /// The addresses that the program has jumped to, if somebody knows them.
    pub seen: Option<&'a Seen>,
    /// Where indirect jumps have gone.
    pub jumps: Option<&'a Jumps>,
    /// Can the code change without a change of the memory map? Then a region must not depend on
    /// code outside of it, because nobody would tell it.
    pub can_change: bool,
    /// Does the thread have a region for this address already?
    pub has_region: Option<&'a dyn Fn(u32) -> bool>,
}

impl Origin<'_> {
    /// Has the program never jumped to this address?
    fn is_new(&self, pc: u32) -> bool {
        self.seen.is_some_and(|seen| !seen.contains(pc))
    }

    /// The same for the code after a branch, where nobody has jumped to. It has not run if it
    /// always ends by a jump or call that has never happened.
    fn has_not_run<A: Translate>(&self, mut pc: u32) -> bool {
        const LOOK_AHEAD: u32 = 16;
        if self.seen.is_none() {
            return false;
        }
        for _ in 0..LOOK_AHEAD {
            if !self.source.contains(pc) {
                return false;
            }
            let Decoded { length, flow, .. } = A::decode(self.source, pc);
            match flow {
                Flow::Next | Flow::Step => pc = pc.wrapping_add(length as u32),
                Flow::Jump(to) | Flow::Call(to) => return self.is_new(to),
                _ => return false,
            }
        }
        false
    }
}

/// Does the code at an address overwrite all condition flags before anything can read them? Looks at
/// a few instructions, and says no if that is not enough. A region that jumps there does not have to
/// write its flags to the CPU state.
pub(crate) fn overwrites_flags<A: Translate>(source: &Source, mut pc: u32, left: &mut u32) -> bool {
    while *left > 0 && source.contains(pc) {
        *left -= 1;
        let Decoded { instruction, length, flow } = A::decode(source, pc);
        match A::flag_use(&instruction) {
            FlagUse::Overwrites => return true,
            FlagUse::Reads => return false,
            FlagUse::None => {}
        }
        let after = pc.wrapping_add(length as u32);
        pc = match flow {
            Flow::Next | Flow::Step => after,
            Flow::Jump(to) => to,
            Flow::Branch(to) if overwrites_flags::<A>(source, to, left) => after,
            _ => return false,
        };
    }
    false
}

/// In `places`: the rest is the number of a pending block, not of an instruction.
const PENDING: u32 = 1 << 31;

impl<I: Copy> Region<I> {
    pub fn new() -> Region<I> {
        Region {
            instructions: Vec::new(),
            blocks: Vec::new(),
            contexts: Vec::new(),
            block_of: Vec::new(),
            places: Places::new(),
            ranges: Vec::new(),
            queue: Vec::new(),
            sizes: Vec::new(),
            dead_flags: Vec::new(),
            keeps_flags: false,
            switches: Vec::new(),
            is_open: false,
        }
    }

    /// Collects everything that is reached from `entry`.
    pub fn collect<A: Translate<Instruction = I>>(&mut self, origin: Origin, entry: u32) {
        self.is_open = origin.jumps.is_some_and(|jumps| jumps.is_due(entry));
        self.collect_from::<A>(origin, entry);
        if self.is_open && self.switches[0].jump == 0 {
            // None of this jumps to an address that it computes.
            self.is_open = false;
            self.collect_from::<A>(origin, entry);
        }
    }

    fn collect_from<A: Translate<Instruction = I>>(&mut self, origin: Origin, entry: u32) {
        self.instructions.clear();
        self.blocks.clear();
        self.contexts.clear();
        self.block_of.clear();
        self.places.clear();
        self.queue.clear();
        self.sizes.clear();
        self.keeps_flags = origin.can_change;
        self.contexts.push(Context { parent: 0, depth: 0, function: entry, back: 0 });
        self.switches.clear();
        let group = origin.jumps.and_then(|jumps| jumps.group_of(entry));
        match group.filter(|_| self.is_open) {
            Some(group) => {
                self.add_block(entry, End::Goto(Edge::Block(1)));
                self.find_switch(group);
                self.add_target::<A>(origin.source, 0, entry);
            }
            None => drop(self.block_at(entry, 0)),
        }
        // The blocks near the entry first, so that these are inside if there is a limit.
        let mut next = 0;
        while next < self.queue.len() {
            let block = self.queue[next];
            next += 1;
            self.read_block::<A>(origin, block);
        }
        self.resolve();
        self.find_dead_flags::<A>(origin);
    }

    /// Adds a block without instructions.
    fn add_block(&mut self, pc: u32, end: End) -> u32 {
        self.blocks.push(Block {
            pc,
            context: 0,
            first: 0,
            count: 0,
            end,
            is_pending: false,
            is_queued: false,
        });
        self.blocks.len() as u32 - 1
    }

    /// The switch of a group, after making it if there is none yet.
    fn find_switch(&mut self, group: u32) -> usize {
        let known = self.switches.iter().position(|switch| switch.group == group);
        known.unwrap_or_else(|| {
            let number = self.switches.len();
            let block = self.add_block(0, End::Switch(number as u32));
            self.switches.push(Switch { group, block, jump: 0, targets: Vec::new() });
            number
        })
    }

    fn add_target<A: Translate>(&mut self, source: &Source, switch: usize, pc: u32) {
        let is_known = self.switches[switch].targets.iter().any(|(target, _)| *target == pc);
        if !is_known && source.contains(pc) && pc % A::ALIGNMENT == 0 {
            let block = self.block_at(pc, 0);
            self.switches[switch].targets.push((pc, block));
        }
    }

    /// An indirect jump. It goes to a switch if somebody knows any of its targets.
    fn jump<A: Translate>(&mut self, origin: Origin, pc: u32) -> End {
        let Some(jumps) = origin.jumps else { return End::Jump(None) };
        let Some(group) = jumps.group_of(pc) else { return End::Jump(None) };
        let has_entry = jumps.group_of(self.blocks[0].pc) == Some(group);
        let is_open = has_entry && self.is_open;
        // If the entry is a target in this group, but the region is not open, it is too early for
        // a region with all of them, see `Jumps::is_due`.
        if !is_open && (has_entry || !jumps.is_small(group)) {
            return End::Jump(None);
        }
        let is_wanted = |to: &u32| is_open || to.abs_diff(pc) < MAX_DISTANCE;
        let targets: Vec<u32> = jumps.targets_of(pc).filter(is_wanted).collect();
        if targets.is_empty() {
            return End::Jump(None);
        }
        let switch = self.find_switch(group);
        for to in targets {
            self.add_target::<A>(origin.source, switch, to);
        }
        self.switches[switch].jump = pc;
        End::Jump(Some(Edge::Block(self.switches[switch].block)))
    }

    /// The other blocks that can follow a block.
    pub fn after(&self, block: usize) -> impl Iterator<Item = u32> {
        let end = &self.blocks[block].end;
        let targets = match *end {
            End::Switch(number) => &self.switches[number as usize].targets[..],
            _ => &[],
        };
        end.blocks().chain(targets.iter().map(|(_, block)| *block))
    }

    /// Where the region can be entered.
    pub fn entrances(&self, own: u32) -> impl Iterator<Item = u32> {
        let targets = if self.is_open { &self.switches[0].targets[..] } else { &[] };
        core::iter::once(own).chain(targets.iter().map(|(pc, _)| *pc).filter(move |pc| *pc != own))
    }

    /// The block at an address, which may have to be read first.
    fn block_at(&mut self, pc: u32, context: u16) -> u32 {
        let block = self.find_block(pc, context);
        let Block { is_pending, is_queued, .. } = &mut self.blocks[block as usize];
        if *is_pending && !*is_queued {
            *is_queued = true;
            self.queue.push(block);
        }
        block
    }

    /// The same, but if nobody else wants the block, it is not read. Then the region ends there.
    fn find_block(&mut self, pc: u32, context: u16) -> u32 {
        let key = key(pc, context);
        match self.places.get(key) {
            Some(place) if place & PENDING != 0 => place & !PENDING,
            Some(instruction) => {
                let block = self.block_of[instruction as usize];
                if self.blocks[block as usize].first == instruction {
                    return block;
                }
                self.split(block, instruction)
            }
            None => {
                let block = self.blocks.len() as u32;
                self.blocks.push(Block {
                    pc,
                    context,
                    first: 0,
                    count: 0,
                    end: End::None,
                    is_pending: true,
                    is_queued: false,
                });
                self.places.insert(key, block | PENDING);
                block
            }
        }
    }

    /// Makes the end of a block, from an instruction on, a block of its own.
    fn split(&mut self, block: u32, instruction: u32) -> u32 {
        let new = self.blocks.len() as u32;
        let old = &mut self.blocks[block as usize];
        let before = instruction - old.first;
        let rest = Block {
            pc: self.instructions[instruction as usize].0,
            first: instruction,
            count: old.count - before,
            ..*old
        };
        old.count = before;
        old.end = End::Goto(Edge::Block(new));
        for i in rest.first..rest.first + rest.count {
            self.block_of[i as usize] = new;
        }
        self.blocks.push(rest);
        new
    }

    /// Makes two blocks from the header of several loops. The new one has all instructions, and is the
    /// header for the ways back from the blocks in `inner`. All others go to the old one, which only
    /// leads to the new one.
    pub fn split_header(&mut self, header: u32, inner: &[u32]) {
        let new = self.blocks.len() as u32;
        self.blocks.push(self.blocks[header as usize]);
        let old = &mut self.blocks[header as usize];
        (old.count, old.end) = (0, End::Goto(Edge::Block(new)));
        for block in inner {
            // The end of the old header is in the new one now.
            let block = if *block == header { new } else { *block };
            self.blocks[block as usize].end.go_to_other(header, new);
            if let End::Switch(number) = self.blocks[block as usize].end {
                for (_, to) in &mut self.switches[number as usize].targets {
                    *to = if *to == header { new } else { *to };
                }
            }
        }
    }

    /// Reads instructions up to the first one that does not just go on.
    fn read_block<A: Translate<Instruction = I>>(&mut self, origin: Origin, block: u32) {
        let source = origin.source;
        let Block { pc: start, context, .. } = self.blocks[block as usize];
        let (instructions, blocks) = self.limits();
        let is_full = self.instructions.len() >= instructions || self.blocks.len() > blocks;
        if is_full || !source.contains(start) || self.belongs_to_another(origin, start, context) {
            return;
        }
        let first = self.instructions.len() as u32;
        self.blocks[block as usize].first = first;
        self.blocks[block as usize].is_pending = false;
        let mut pc = start;
        let end = loop {
            if pc != start && self.places.get(key(pc, context)).is_some() {
                break End::Goto(Edge::Block(self.block_at(pc, context)));
            }
            let is_too_long = self.instructions.len() >= instructions + 100;
            if pc != start && (is_too_long || !source.contains(pc)) {
                break End::Goto(Edge::Block(self.block_at(pc, context)));
            }
            let Decoded { instruction, length, flow } = A::decode(source, pc);
            let after = pc.wrapping_add(length as u32);
            self.places.insert(key(pc, context), self.instructions.len() as u32);
            self.instructions.push((pc, instruction));
            self.block_of.push(block);
            // From here on, `block_at` can find this block, also from its own end.
            self.blocks[block as usize].count += 1;
            let at = |region: &mut Self, pc: u32| Edge::Block(region.block_at(pc, context));
            let perhaps = |region: &mut Self, pc: u32, has_not_run: bool| {
                Edge::Block(if has_not_run {
                    region.find_block(pc, context)
                } else {
                    region.block_at(pc, context)
                })
            };
            // `block_at` can split this very block. What ends it is then in the new one, so
            // the end is always written to the block that has the last instruction.
            break match flow {
                Flow::Next => {
                    pc = after;
                    continue;
                }
                Flow::Jump(to) => End::Goto(at(self, to)),
                Flow::Branch(to) if to == after => End::Goto(at(self, after)),
                Flow::Branch(to) => {
                    let to = perhaps(self, to, origin.is_new(to));
                    End::If(to, perhaps(self, after, origin.has_not_run::<A>(after)))
                }
                Flow::Call(to) => {
                    let next = perhaps(self, after, origin.is_new(after));
                    match self.enter::<A>(source, context, to, after) {
                        Some(inner) => End::Goto(Edge::Block(self.block_at(to, inner))),
                        None => End::Call { to: Target::Fixed(to), back: after, next },
                    }
                }
                Flow::CallIndirect => {
                    let next = perhaps(self, after, origin.is_new(after));
                    End::Call { to: Target::Dynamic, back: after, next }
                }
                Flow::Return if context != 0 => {
                    let Context { parent, back, .. } = self.contexts[context as usize];
                    End::Return(Some((back, Edge::Block(self.block_at(back, parent)))))
                }
                Flow::Return => End::Return(None),
                Flow::JumpIndirect | Flow::TailCall if context != 0 => {
                    let Context { parent, back, .. } = self.contexts[context as usize];
                    let next = Edge::Block(self.block_at(back, parent));
                    End::Call { to: Target::Dynamic, back, next }
                }
                Flow::JumpIndirect => self.jump::<A>(origin, pc),
                Flow::TailCall => End::TailCall,
                Flow::Leave => End::Leave,
                Flow::Step => End::Step { pc, length, next: at(self, after) },
            };
        };
        let last = self.block_of[self.instructions.len() - 1];
        self.blocks[last as usize].end = end;
    }

    /// Does the region end here, because another one begins? Otherwise, all regions that lead to some
    /// code have it too: with a Java server, each instruction was translated eight times.
    ///
    /// An inlined function belongs to this region, because it returns into it. And an open region has
    /// the main loop of an interpreter, which has to stay together.
    fn belongs_to_another(&self, origin: Origin, pc: u32, context: u16) -> bool {
        let is_entry = pc == self.contexts[0].function;
        context == 0
            && !is_entry
            && !self.is_open
            && origin.has_region.is_some_and(|has_region| has_region(pc))
    }

    /// Makes a called function a part of the region, if it is small enough.
    fn enter<A: Translate<Instruction = I>>(
        &mut self,
        source: &Source,
        context: u16,
        function: u32,
        back: u32,
    ) -> Option<u16> {
        let caller = self.contexts[context as usize];
        if !source.contains(function) || caller.depth >= MAX_CONTEXT_DEPTH {
            return None;
        }
        // A function that calls itself, too, but only once.
        let mut at = context;
        let mut count = 0;
        loop {
            let this = self.contexts[at as usize];
            count += (this.function == function) as u32;
            if at == 0 {
                break;
            }
            at = this.parent;
        }
        let size = self.measure::<A>(source, function);
        if count > 1 || size > MAX_INLINE || self.instructions.len() + size > self.limits().0 {
            return None;
        }
        self.contexts.push(Context { parent: context, depth: caller.depth + 1, function, back });
        Some(self.contexts.len() as u16 - 1)
    }

    /// The number of instructions of a function, without those that it calls. Stops when it
    /// is clear that there are too many.
    fn measure<A: Translate<Instruction = I>>(&mut self, source: &Source, function: u32) -> usize {
        if let Some((_, size)) = self.sizes.iter().find(|(known, _)| *known == function) {
            return *size as usize;
        }
        const TOO_LARGE: usize = usize::MAX >> 1;
        let mut seen = [(0u32, 0u32); 24];
        let mut ranges = 0;
        let mut starts = [function; 24];
        let mut open = 1;
        let mut size = 0;
        'all: while open > 0 {
            open -= 1;
            let start = starts[open];
            let mut pc = start;
            let mut more = [None; 2];
            while !seen[..ranges].iter().any(|(from, to)| (*from..*to).contains(&pc)) {
                if size >= MAX_INLINE || !source.contains(pc) {
                    size = TOO_LARGE;
                    break 'all;
                }
                let Decoded { length, flow, .. } = A::decode(source, pc);
                pc = pc.wrapping_add(length as u32);
                size += 1;
                match flow {
                    Flow::Next | Flow::Call(_) | Flow::CallIndirect | Flow::Step => continue,
                    Flow::Jump(to) => more[0] = Some(to),
                    Flow::Branch(to) => more = [Some(to), Some(pc)],
                    Flow::Return | Flow::JumpIndirect | Flow::TailCall | Flow::Leave => {}
                }
                break;
            }
            if ranges == seen.len() || open + 2 > starts.len() {
                size = TOO_LARGE;
                break;
            }
            seen[ranges] = (start, pc);
            ranges += 1;
            for start in more.into_iter().flatten() {
                starts[open] = start;
                open += 1;
            }
        }
        self.sizes.push((function, size as u32));
        size
    }

    /// Where its code is, by address. Changes are reported for lines of 64 bytes, so places that are
    /// that close together count as one.
    pub fn places(&mut self) -> &[Range<u32>] {
        const LINE: u32 = 64;
        /// Of an instruction, in bytes.
        const MAX_LENGTH: u32 = 15;
        let has_code = |block: &&Block| block.count > 0;
        self.ranges.clear();
        self.ranges.extend(self.blocks.iter().filter(has_code).map(|block| {
            let last = self.instructions[(block.first + block.count - 1) as usize].0;
            block.pc..last.saturating_add(MAX_LENGTH)
        }));
        self.ranges.sort_unstable_by_key(|range| range.start);
        self.ranges.dedup_by(|next, last| {
            let is_near = next.start <= last.end.saturating_add(LINE);
            if is_near {
                last.end = last.end.max(next.end);
            }
            is_near
        });
        &self.ranges
    }

    /// How many instructions and blocks there can be.
    fn limits(&self) -> (usize, usize) {
        if self.is_open {
            (MAX_INSTRUCTIONS_OPEN, MAX_BLOCKS_OPEN)
        } else {
            (MAX_INSTRUCTIONS, MAX_BLOCKS)
        }
    }

    /// Turns edges to blocks that nobody has read into exits.
    fn resolve(&mut self) {
        for switch in &mut self.switches {
            switch.targets.retain(|(_, block)| !self.blocks[*block as usize].is_pending);
        }
        for index in 0..self.blocks.len() {
            self.blocks[index].end = match self.blocks[index].end {
                End::Goto(a) => End::Goto(self.resolved(a)),
                End::If(a, b) => End::If(self.resolved(a), self.resolved(b)),
                End::Call { to, back, next } => End::Call { to, back, next: self.resolved(next) },
                End::Step { pc, length, next } => {
                    End::Step { pc, length, next: self.resolved(next) }
                }
                End::Return(Some((back, next))) => End::Return(Some((back, self.resolved(next)))),
                other => other,
            };
        }
    }

    fn find_dead_flags<A: Translate>(&mut self, origin: Origin) {
        self.dead_flags.clear();
        if origin.can_change {
            return;
        }
        for index in 0..self.blocks.len() {
            let end = self.blocks[index].end;
            let called = match end {
                End::Call { to: Target::Fixed(to), .. } => Some(to),
                _ => None,
            };
            let left = end.edges().filter_map(|edge| match edge {
                Edge::Exit(to) => Some(to),
                Edge::Block(_) => None,
            });
            for to in left.chain(called) {
                if !self.dead_flags.contains(&to)
                    && overwrites_flags::<A>(origin.source, to, &mut 24)
                {
                    self.dead_flags.push(to);
                }
            }
        }
    }

    /// The instructions of a block, with their addresses. If the interpreter has to run the last
    /// one, it is here too.
    pub fn instructions_of(&self, block: usize) -> &[(u32, I)] {
        let Block { first, count, .. } = self.blocks[block];
        &self.instructions[first as usize..][..count as usize]
    }

    /// Will nobody look at the condition flags when the program goes on at this address?
    pub fn are_flags_dead(&self, to: u32) -> bool {
        self.dead_flags.contains(&to)
    }

    fn resolved(&mut self, edge: Edge) -> Edge {
        match edge {
            Edge::Block(block) if self.blocks[block as usize].is_pending => {
                let Block { pc, context, .. } = self.blocks[block as usize];
                self.exit(pc, context)
            }
            other => other,
        }
    }

    /// The addresses of all blocks that are not in a function which became a part of the region.
    pub fn own_blocks(&self) -> impl Iterator<Item = u32> {
        self.blocks
            .iter()
            .filter(|block| block.context == 0 && block.count > 0)
            .map(|block| block.pc)
    }

    /// The edge that leaves the region at an address. If that is in the middle of a function
    /// that was called in the region, the rest of it is called, too.
    pub fn exit(&mut self, pc: u32, context: u16) -> Edge {
        if context == 0 {
            return Edge::Exit(pc);
        }
        let known = self.blocks.iter().position(|block| {
            block.pc == pc
                && block.context == context
                && block.count == 0
                && matches!(block.end, End::Call { .. })
        });
        if let Some(known) = known {
            return Edge::Block(known as u32);
        }
        let Context { parent, back, .. } = self.contexts[context as usize];
        let next = match self.places.get(key(back, parent)) {
            Some(place) if place & PENDING == 0 => Edge::Block(self.block_at(back, parent)),
            _ => self.exit(back, parent),
        };
        self.blocks.push(Block {
            pc,
            context,
            first: 0,
            count: 0,
            end: End::Call { to: Target::Fixed(pc), back, next },
            is_pending: false,
            is_queued: false,
        });
        Edge::Block(self.blocks.len() as u32 - 1)
    }
}

#[inline(always)]
fn key(pc: u32, context: u16) -> u64 {
    pc as u64 | (context as u64) << 32
}
