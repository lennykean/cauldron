//! Decides which guest registers are in locals, and where.
//!
//! The CPU state in memory always has every register, but for some of them, it can be out of
//! date while a region runs: they are **dirty**. A block finds some registers in their locals
//! when it begins, those that are **held**. Everything that is dirty has to be held. The rest is
//! loaded where somebody needs it for the first time, so that a call does not have to load what
//! only a rare way needs. A few passes over the blocks find out all of this:
//!
//! - **dirty** follows the direction of the program.
//! - **live** goes against it: the registers whose contents somebody will need, including what is
//!   dirty where the region can be left.
//! - **required** is what the blocks before have to put into locals: what is dirty, and at the
//!   beginning of a loop also what the loop reads, so that it is not loaded every time around.
//! - **held** and **kept** follow the program again: what is in locals at the beginning of a
//!   block, and what has to be there at its end.
//!
//! There is one more thing that blocks know about registers: which ones are **checked**, so that
//! an access through them needs no guard, see [`Builder::check_address`]. A loop counts on all
//! registers that it does not change, or only moves upwards. If that makes a difference, they are
//! checked in front of the loop, once. All other registers are checked at the beginning of the
//! block that needs it.

use crate::builder::{Builder, Kind, Value};
use crate::graph::Graph;
use crate::region::{Edge, End, Region, Target};
use crate::{ALL_FLAGS, Doubts, FLAGS, FlagUse, Set, Translate};
use alloc::vec::Vec;
use core::ops::Range;
use guest::Exit;

/// What the graph of a block looks like when it is complete, and its registers.
#[derive(Clone, Debug, Default)]
pub(crate) struct Body {
    pub nodes: Range<u32>,
    /// The new contents of registers, in `Registers::writes`.
    pub writes: Range<u32>,
    /// The registers in `writes`.
    pub changed: Set,
    /// What the block reads for everything except its writes.
    needed: Set,
    pub end_value: Option<Value>,
    pub exit: Option<(Exit, u32)>,
    /// The kind of flags at the end, if it is known.
    flags: Option<u64>,
    /// In `Builder::guards`.
    pub guards: Range<u32>,

    /// The checked registers at the beginning and at the end, and those at the beginning that
    /// spared the block a guard.
    checked: Set,
    checked_after: Set,
    relied_on: Set,
    /// In `Registers::origins`: which of `checked_after` depend on which of `checked`.
    origins: Range<u32>,
    /// For the beginning of a loop: what has to be checked in front of it.
    pub entry_checks: Set,
    /// What has to be checked at the beginning, each time.
    pub checks: Set,

    pub dirty: Set,
    /// The registers that guards write to the CPU state as they were when the block began.
    guarded: Set,
    live: Set,
    /// The registers whose old contents the block reads.
    reads: Set,
    pub required: Set,
    pub held: Set,
    pub kept: Set,
}

#[derive(Default)]
pub(crate) struct Registers {
    pub bodies: Vec<Body>,
    writes: Vec<(u8, Value)>,
    origins: Vec<(u8, u8)>,
    /// For each block: does somebody still need the condition flags from before?
    needs_flags: Vec<bool>,
    /// For each block: the registers that its instructions change, see [`Translate::changes`].
    changes: Vec<Set>,
    /// The blocks of the loop that somebody looks at, and for each block whether it is one.
    in_loop: Vec<u32>,
    is_in_loop: Vec<bool>,
    /// In the current block: does nobody need the flags in front of this instruction?
    are_flags_dead: Vec<bool>,
}

/// Does everything have to be in the CPU state at the end of the block?
pub(crate) fn is_call(end: &End) -> bool {
    matches!(end, End::Call { .. } | End::Step { .. })
}

/// The registers that a loop cannot count on, see `doubts.rs`. If it begins with a switch, the
/// region leaves at the address of one of the switch's targets.
fn doubted_in_front_of<I>(region: &Region<I>, block: usize, doubts: Option<&Doubts>) -> Set {
    let Some(doubts) = doubts else { return 0 };
    let at = |pc: u32| doubts.at(pc).unwrap_or(0);
    let block = &region.blocks[block];
    match block.end {
        End::Switch(switch) => {
            let targets = &region.switches[switch as usize].targets;
            targets.iter().fold(0, |set, (pc, _)| set | at(*pc))
        }
        _ => at(block.pc),
    }
}

impl Registers {
    /// Runs the rules for all instructions, and decides everything.
    pub fn build<A: Translate>(
        &mut self,
        region: &Region<A::Instruction>,
        graph: &Graph,
        builder: &mut Builder,
        doubts: Option<&Doubts>,
    ) {
        self.is_in_loop.clear();
        self.is_in_loop.resize(region.blocks.len(), false);
        self.find_flag_uses::<A>(region, graph);
        self.build_bodies::<A>(region, graph, builder, doubts);
        self.find_entry_checks::<A>(region, graph);
        self.find_dirty(region, graph);
        self.find_guarded(graph, builder);
        self.find_live(region, graph, builder);
        self.find_required(region, graph);
        self.find_held(region, graph);
    }

    pub fn writes_of(&self, body: &Body) -> &[(u8, Value)] {
        &self.writes[body.writes.start as usize..body.writes.end as usize]
    }

    /// The new contents of a register.
    pub fn write_of(&self, block: usize, register: usize) -> Option<Value> {
        let writes = self.writes_of(&self.bodies[block]);
        writes.iter().find(|(n, _)| *n as usize == register).map(|(_, value)| *value)
    }

    /// The registers that have to be written when the region is left at the end of a block. `to`
    /// is where the program goes on, if that is known.
    pub fn dirty_after<I: Copy>(&self, region: &Region<I>, block: usize, to: Option<u32>) -> Set {
        if is_call(&region.blocks[block].end) {
            return 0;
        }
        self.dirty_at_end(region, block, to)
    }

    /// The same, at a call before it happens.
    pub fn dirty_at_end<I: Copy>(&self, region: &Region<I>, block: usize, to: Option<u32>) -> Set {
        let Body { dirty, changed, .. } = self.bodies[block];
        let are_flags_dead = to.is_some_and(|to| region.are_flags_dead(to));
        (dirty | changed) & if are_flags_dead { !ALL_FLAGS } else { !0 }
    }

    // --- The condition flags --------------------------------------------------------------

    /// Finds the blocks where somebody still needs the flags from before.
    fn find_flag_uses<A: Translate>(&mut self, region: &Region<A::Instruction>, graph: &Graph) {
        self.needs_flags.clear();
        self.needs_flags.resize(region.blocks.len(), region.keeps_flags);
        loop {
            let mut has_changed = false;
            for block in graph.order.iter().rev() {
                let index = *block as usize;
                if !self.needs_flags[index] && self.look_at_flags::<A>(region, index) {
                    self.needs_flags[index] = true;
                    has_changed = true;
                }
            }
            if !has_changed {
                return;
            }
        }
    }

    /// Fills `are_flags_dead` for a block. Returns whether it needs the flags from before. Code that
    /// can change always does: at every way out, it can be new code that goes on.
    fn look_at_flags<A: Translate>(
        &mut self,
        region: &Region<A::Instruction>,
        block: usize,
    ) -> bool {
        let mut are_dead = !self.needs_flags_after(region, block);
        self.are_flags_dead.clear();
        for (_, instruction) in region.instructions_of(block).iter().rev() {
            match A::flag_use(instruction) {
                FlagUse::None => {}
                FlagUse::Overwrites => are_dead = true,
                FlagUse::Reads => are_dead = false,
            }
            self.are_flags_dead.push(are_dead && !region.keeps_flags);
        }
        self.are_flags_dead.reverse();
        !are_dead || region.keeps_flags
    }

    fn needs_flags_after<I: Copy>(&self, region: &Region<I>, block: usize) -> bool {
        let edge = |edge: Edge| match edge {
            Edge::Block(next) => self.needs_flags[next as usize],
            Edge::Exit(to) => !region.are_flags_dead(to),
        };
        match region.blocks[block].end {
            End::Goto(to) => edge(to),
            End::If(a, b) => edge(a) || edge(b),
            End::Jump(Some(next)) => edge(next),
            End::Call { to: Target::Fixed(to), .. } => !region.are_flags_dead(to),
            _ => true,
        }
    }

    /// The kind of flags at the beginning of a block, if all ways to it agree. After a call, the
    /// flags are in the CPU state, and nobody knows what they are.
    fn known_flags<I: Copy>(&self, region: &Region<I>, graph: &Graph, block: usize) -> Option<u64> {
        let mut known = None;
        for before in &graph.before[block] {
            let before = *before as usize;
            if graph.place[before] >= graph.place[block] || is_call(&region.blocks[before].end) {
                return None;
            }
            let flags = self.bodies[before].flags?;
            if known.is_some_and(|known| known != flags) {
                return None;
            }
            known = Some(flags);
        }
        known
    }

    // --- The instructions -----------------------------------------------------------------

    fn build_bodies<A: Translate>(
        &mut self,
        region: &Region<A::Instruction>,
        graph: &Graph,
        b: &mut Builder,
        doubts: Option<&Doubts>,
    ) {
        b.restart();
        self.writes.clear();
        self.origins.clear();
        self.bodies.clear();
        self.bodies.resize(region.blocks.len(), Body::default());
        self.changes.clear();
        self.changes.extend((0..region.blocks.len()).map(|block| {
            let instructions = region.instructions_of(block).iter();
            instructions.fold(0, |set, (_, instruction)| set | A::changes(instruction))
        }));
        for index in &graph.order {
            let index = *index as usize;
            let block = &region.blocks[index];
            let mut checked = self.checked_before(region, graph, index);
            if graph.is_loop[index] {
                checked &= !doubted_in_front_of(region, index, doubts);
            }
            let doubted = doubts.and_then(|doubts| doubts.at(block.pc)).unwrap_or(0);
            b.begin_block(checked | 1 << A::STACK_POINTER, doubted);
            if let Some(kind) = self.known_flags(region, graph, index) {
                let kind = b.i64(kind as i64);
                b.assume(FLAGS, kind);
            }
            let (first, guards) = (b.block_start(), b.guards.len() as u32);
            self.look_at_flags::<A>(region, index);
            let instructions = region.instructions_of(index);
            let count = instructions.len() - matches!(block.end, End::Step { .. }) as usize;
            for (place, (pc, instruction)) in instructions[..count].iter().enumerate() {
                let is_doubted = doubts.is_some_and(|doubts| doubts.at(*pc).is_some());
                b.begin_instruction(*pc, place as u32, self.are_flags_dead[place], is_doubted);
                A::translate(b, instruction, *pc);
            }
            self.bodies[index] = self.finish_body(b, first, guards, checked);
        }
    }

    fn finish_body(&mut self, b: &mut Builder, first: u32, guards: u32, checked: Set) -> Body {
        b.end_segment();
        let (writes, origins) = (self.writes.len() as u32, self.origins.len() as u32);
        let mut changed = 0;
        for register in members(b.written) {
            let value = b.current[register];
            let node = b.node(value);
            // Perhaps it only holds again what it held before. But if a guard has put something
            // else into the register's local, it does not matter.
            let is_same = node.kind == Kind::Register && node.bits == register as u64;
            if !is_same || has(b.committed, register) {
                changed |= 1 << register;
                self.writes.push((register as u8, value));
            }
        }
        let mut checked_after = 0;
        for register in members(CHECKED) {
            match b.is_checked(register) {
                None => continue,
                Some(None) => {}
                Some(Some(origin)) => self.origins.push((register as u8, origin)),
            }
            checked_after |= 1 << register;
        }
        let flags = match b.current[FLAGS] {
            Value::NONE => None,
            kind => b.constant(kind),
        };
        Body {
            nodes: first..b.nodes.len() as u32,
            writes: writes..self.writes.len() as u32,
            changed,
            needed: b.needed | b.unchecked,
            end_value: b.end_value.is_some().then_some(b.end_value),
            exit: b.exit,
            flags,
            guards: guards..b.guards.len() as u32,
            checked,
            checked_after,
            relied_on: b.relied_on & checked,
            checks: b.unchecked,
            origins: origins..self.origins.len() as u32,
            ..Body::default()
        }
    }

    // --- Addresses that a program can have ------------------------------------------------

    /// What is checked at the beginning of a block. A loop counts on everything that it leaves
    /// alone, see `find_entry_checks`.
    fn checked_before<I: Copy>(&mut self, region: &Region<I>, graph: &Graph, block: usize) -> Set {
        if !graph.is_loop[block] {
            return self.checked_by_all(region, graph, block);
        }
        self.look_at_loop(graph, block);
        let mut changes = 0;
        for block in &self.in_loop {
            let block = *block as usize;
            changes |= if is_call(&region.blocks[block].end) { !0 } else { self.changes[block] };
        }
        CHECKED & !changes
    }

    /// What is checked at the end of all blocks that come before one, without the way around.
    fn checked_by_all<I: Copy>(&self, region: &Region<I>, graph: &Graph, block: usize) -> Set {
        let before = graph.before[block].iter().map(|before| *before as usize);
        let before = before.filter(|before| graph.place[*before] < graph.place[block]);
        let all = before.map(|before| match is_call(&region.blocks[before].end) {
            true => 0,
            false => self.bodies[before].checked_after,
        });
        // The region begins with nothing.
        if block == 0 { 0 } else { all.reduce(|a, b| a & b).unwrap_or(0) }
    }

    /// Finds out which registers have to be checked in front of loops, because a guard behind that
    /// was left out.
    fn find_entry_checks<A: Translate>(&mut self, region: &Region<A::Instruction>, graph: &Graph) {
        // While this runs, `entry_checks` is what each block and all blocks behind it count on.
        loop {
            let mut has_changed = false;
            for block in graph.order.iter().rev() {
                let index = *block as usize;
                let after = if is_call(&region.blocks[index].end) {
                    0
                } else {
                    let checks = |set, next: u32| set | self.bodies[next as usize].entry_checks;
                    region.after(index).fold(0, checks)
                };
                let body = &self.bodies[index];
                let mut counted_on = body.relied_on;
                for (register, origin) in
                    &self.origins[body.origins.start as usize..body.origins.end as usize]
                {
                    if has(after, *register as usize) {
                        counted_on |= 1 << origin;
                    }
                }
                counted_on &= body.checked & !(1 << A::STACK_POINTER);
                has_changed |= body.entry_checks != counted_on;
                self.bodies[index].entry_checks = counted_on;
            }
            if !has_changed {
                break;
            }
        }
        for block in &graph.order {
            let index = *block as usize;
            let known =
                if graph.is_loop[index] { self.checked_by_all(region, graph, index) } else { !0 };
            self.bodies[index].entry_checks &= !known;
        }
    }

    // --- Where registers are ----------------------------------------------------------------

    fn find_dirty<I: Copy>(&mut self, region: &Region<I>, graph: &Graph) {
        loop {
            let mut has_changed = false;
            for block in &graph.order {
                let index = *block as usize;
                let mut dirty = 0;
                for before in &graph.before[index] {
                    dirty |= self.dirty_after(region, *before as usize, None);
                }
                if !self.needs_flags[index] {
                    dirty &= !ALL_FLAGS;
                }
                let body = &mut self.bodies[index];
                has_changed |= body.dirty != dirty;
                body.dirty = dirty;
            }
            if !has_changed {
                return;
            }
        }
    }

    /// Finds out what the guards write to the CPU state.
    fn find_guarded(&mut self, graph: &Graph, builder: &mut Builder) {
        for block in &graph.order {
            let body = &mut self.bodies[*block as usize];
            // The registers that have new contents by then.
            let mut new = 0;
            for guard in &mut builder.guards[body.guards.start as usize..body.guards.end as usize] {
                let writes = guard.writes.start as usize..guard.writes.end as usize;
                for (register, _) in &builder.snapshots[writes] {
                    new |= 1 << register;
                }
                let dead = if guard.are_flags_dead { ALL_FLAGS } else { 0 };
                guard.stored = (body.dirty | new) & !dead;
                body.guarded |= guard.stored & !new;
            }
        }
    }

    fn find_live<I: Copy>(&mut self, region: &Region<I>, graph: &Graph, builder: &Builder) {
        loop {
            let mut has_changed = false;
            for block in graph.order.iter().rev() {
                let index = *block as usize;
                let after = self.needed_after(region, index);
                let body = &self.bodies[index];
                let mut reads = body.needed | body.guarded;
                for (register, value) in self.writes_of(body) {
                    if has(after, *register as usize) {
                        reads |= builder.needs[value.index()];
                    }
                }
                let mut live = reads | (after & !body.changed) | body.entry_checks;
                if graph.is_loop[index] || body.checks != 0 {
                    // The region can end right here.
                    live |= body.dirty;
                }
                has_changed |= body.live != live;
                self.bodies[index].reads = reads;
                self.bodies[index].live = live;
            }
            if !has_changed {
                return;
            }
        }
    }

    /// The registers that somebody needs after a block: other blocks, or the CPU state.
    fn needed_after<I: Copy>(&self, region: &Region<I>, block: usize) -> Set {
        let edge = |edge: Edge| match edge {
            Edge::Block(next) => self.bodies[next as usize].live,
            Edge::Exit(to) => self.dirty_after(region, block, Some(to)),
        };
        match region.blocks[block].end {
            End::Goto(to) | End::Jump(Some(to)) => edge(to),
            End::If(a, b) => edge(a) | edge(b),
            End::Switch(_) => {
                let live = |set, next: u32| set | self.bodies[next as usize].live;
                region.after(block).fold(self.dirty_at_end(region, block, None), live)
            }
            End::Return(Some((_, next))) => edge(next) | self.dirty_at_end(region, block, None),
            End::Call { to: Target::Fixed(to), .. } => self.dirty_at_end(region, block, Some(to)),
            _ => self.dirty_at_end(region, block, None),
        }
    }

    fn find_required<I: Copy>(&mut self, region: &Region<I>, graph: &Graph) {
        for i in 0..graph.order.len() {
            let index = graph.order[i] as usize;
            let mut required = self.bodies[index].dirty | self.bodies[index].entry_checks;
            if graph.is_loop[index] {
                required |= self.loop_reads(region, graph, index);
            }
            let body = &mut self.bodies[index];
            body.required = required & body.live;
        }
    }

    /// What the blocks of a loop read. Nothing, if every way around the loop calls something,
    /// because then everything has to be loaded again anyway.
    fn loop_reads<I: Copy>(&mut self, region: &Region<I>, graph: &Graph, header: usize) -> Set {
        self.look_at_loop(graph, header);
        for block in &self.in_loop {
            self.is_in_loop[*block as usize] = true;
        }
        let mut open = Vec::from([header]);
        let mut comes_around = false;
        while let Some(block) = open.pop() {
            let is_new = core::mem::take(&mut self.is_in_loop[block]);
            if !is_new || is_call(&region.blocks[block].end) {
                continue;
            }
            for next in region.after(block) {
                comes_around |= next as usize == header;
                open.push(next as usize);
            }
        }
        let reads = self.in_loop.iter().fold(0, |set, block| {
            self.is_in_loop[*block as usize] = false;
            set | self.bodies[*block as usize].reads
        });
        if comes_around { reads } else { 0 }
    }

    /// Lists the blocks of a loop in `in_loop`.
    fn look_at_loop(&mut self, graph: &Graph, header: usize) {
        self.in_loop.clear();
        self.in_loop.push(header as u32);
        self.is_in_loop[header] = true;
        let mut place = 0;
        while place < self.in_loop.len() {
            let block = self.in_loop[place] as usize;
            place += 1;
            for before in &graph.before[block] {
                // From the beginning of the loop, only the ways around count.
                let is_part =
                    block != header || graph.place[*before as usize] >= graph.place[header];
                if is_part && !self.is_in_loop[*before as usize] {
                    self.is_in_loop[*before as usize] = true;
                    self.in_loop.push(*before);
                }
            }
        }
        self.in_loop.iter().for_each(|block| self.is_in_loop[*block as usize] = false);
    }

    fn find_held<I: Copy>(&mut self, region: &Region<I>, graph: &Graph) {
        for body in &mut self.bodies {
            (body.held, body.kept) = (Set::MAX, Set::MAX);
        }
        self.bodies[0].held = self.bodies[0].required;
        loop {
            let mut has_changed = false;
            for block in &graph.order {
                let index = *block as usize;
                let mut held = self.bodies[index].held;
                for before in &graph.before[index] {
                    held &= self.bodies[*before as usize].kept;
                }
                let required = region
                    .after(index)
                    .fold(0, |set, next| set | self.bodies[next as usize].required);
                let kept = if is_call(&region.blocks[index].end) {
                    required
                } else {
                    let Body { reads, changed, .. } = self.bodies[index];
                    (held | reads | changed) & self.needed_after(region, index) | required
                };
                let body = &mut self.bodies[index];
                has_changed |= (body.held, body.kept) != (held, kept);
                (body.held, body.kept) = (held, kept);
            }
            if !has_changed {
                return;
            }
        }
    }
}

/// The registers that can have addresses. All others are numbers that nobody accesses.
const CHECKED: Set = (1 << 32) - 1;

/// All registers in a set.
pub(crate) fn members(mut set: Set) -> impl Iterator<Item = usize> {
    core::iter::from_fn(move || {
        if set == 0 {
            return None;
        }
        let first = set.trailing_zeros() as usize;
        set &= set - 1;
        Some(first)
    })
}

pub(crate) fn has(set: Set, register: usize) -> bool {
    set >> register & 1 != 0
}
