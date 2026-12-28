//! Turns a region into a wasm function.
//!
//! `registers.rs` has decided which guest registers are in locals. This writes the code:
//! wasm's structured control flow from the dominator tree, and the instructions of each block.

use crate::builder::{Builder, Kind, MAX_DEPTH, Value};
use crate::exits::{Exits, ROOT};
use crate::graph::Graph;
use crate::jumps::Finder;
use crate::region::{Block, Edge, End, Region, Switch, Target};
use crate::registers::{Body, Registers, has, is_call, members};
use crate::{
    Doubts, INTERPRET, MAX_REGISTERS, MISSING, Mode, NO_REGION, Register, SLOT_BASE, Set,
    TO_INTERPRETER, TO_INTERPRETER_FOR_ADDRESS, Translate, UNUSUAL,
};
use crate::{register, result, slot};
use alloc::vec::Vec;
use core::mem::offset_of;
use core::ops::Range;
use guest::{BEHIND_AT, Control, Exit, FAR_BITS, LOWEST, NAME_BITS, SHARED, SLOTS, memory_mode};
use wasm::Type::{self, F32, F64, I32, I64, V128};
use wasm::{Code, Label, Later, op};

/// The parameters of a region.
const CPU: u32 = 0;
const PC: u32 = 1;
const ROOM: u32 = 2;
pub(crate) const PARAMETERS: u32 = 3;

/// The memories of a module.
const OWN_MEMORY: u32 = 0;
const SHARED_MEMORY: u32 = 1;

/// After about this many instructions, a loop goes through the dispatcher.
const FUEL: i32 = 1_000_000;

/// What a function needs of the browser's stack besides its locals, at most.
const FRAME: u32 = 160;

const NO_LOCAL: u32 = u32::MAX;

/// Everything that is known about the module that the function will be in.
pub(crate) struct Surroundings<'a> {
    /// The addresses of the regions in the module, and the number of the first one's
    /// function.
    pub entries: &'a [u32],
    /// The number of the region for each of them.
    pub region_of: &'a [u32],
    pub first_function: u32,
    /// The number of the type of a region.
    pub region_type: u32,
    /// Can an address belong to the shared memory?
    /// See [`guest::memory_mode`].
    pub memory_mode: u32,
    /// The address of a word that says whether the region still has the right code.
    pub is_valid: Option<u32>,
    /// See `Options::count_at`.
    pub count_at: Option<u32>,
    pub fuel: Option<i32>,
    pub doubts: Option<&'a Doubts>,
}

impl Surroundings<'_> {
    /// The function for an address, if it is in this module.
    fn function(&self, pc: u32) -> Option<u32> {
        let entry = self.entries.iter().position(|entry| *entry == pc)?;
        Some(self.first_function + self.region_of[entry])
    }
}

/// The functions that each module imports: one step of the interpreter, one that does nothing in
/// JavaScript, and the architecture's helpers.
pub(crate) const STEP_FUNCTION: u32 = 0;
pub(crate) const REFRESH_FUNCTION: u32 = 1;
pub(crate) const FIRST_HELPER: u32 = 2;
/// The number of the constant with [`guest::pages`]. The emulator is not at the same place for
/// all programs, but they can have the same modules.
const PAGES: u32 = 0;
/// The table for far addresses, or 0.
const TABLE: u32 = 1;

/// Where a value is while its block is written.
#[derive(Clone, Copy, PartialEq)]
enum Home {
    None,
    /// In a local that is free again after the last use.
    Temporary(u32),
    /// In the local of the register that it was written to.
    Register(u32),
}

enum Task {
    /// A block, and all blocks that it dominates.
    Tree(u32),
    /// From a block to wherever an edge leads.
    Edge(u32, Edge),
    /// The end of a wasm block.
    End,
}

/// Writes functions. It can be used many times.
pub(crate) struct Emitter {
    pub code: Code,
    builder: Builder,
    graph: Graph,
    registers: Registers,
    exits: Exits,
    /// What the CPU has.
    all: &'static [Register],
    /// See [`guest::memory_mode`].
    memory_mode: u32,
    /// How often each node is still needed.
    uses: Vec<u32>,
    homes: Vec<Home>,
    /// The local of each register.
    register_locals: [u32; MAX_REGISTERS],
    /// Locals that are not in use, for each type.
    free: [Vec<u32>; 5],
    fuel: u32,
    /// The local for the address where the program goes on outside, and one that is not 0 if the
    /// interpreter has to go on there. Then it says which region is the reason, see `INTERPRET`.
    target: u32,
    to_interpreter: u32,
    loop_labels: Vec<Option<Label>>,
    merge_labels: Vec<Option<Label>>,
    /// The registers that are in their locals now. They hold what they held when the block began.
    held: Set,
    /// Those that have to be there at the end of the block.
    kept: Set,
    /// What else is in the locals of registers.
    occupants: [Value; MAX_REGISTERS],
    /// In the current block: the node for what each register held at its beginning.
    initial: [Value; MAX_REGISTERS],
    /// In the current block: which values have to be in the locals of registers at the next guard,
    /// or at the end if there is no other one. A value can go there early.
    goals: Vec<(Value, u8)>,
    /// Where the code uses the size of the function's stack frame. It is known at the end.
    frames: Vec<Later>,
}

fn type_index(ty: Type) -> usize {
    match ty {
        I32 => 0,
        I64 => 1,
        F32 => 2,
        F64 => 3,
        V128 => 4,
    }
}

impl Emitter {
    pub fn new(all: &'static [Register]) -> Emitter {
        Emitter {
            code: Code::new(PARAMETERS),
            builder: Builder::new(all),
            graph: Graph::default(),
            registers: Registers::default(),
            exits: Exits::default(),
            all,
            memory_mode: 0,
            uses: Vec::new(),
            homes: Vec::new(),
            register_locals: [NO_LOCAL; MAX_REGISTERS],
            free: [const { Vec::new() }; 5],
            fuel: NO_LOCAL,
            target: NO_LOCAL,
            to_interpreter: NO_LOCAL,
            loop_labels: Vec::new(),
            merge_labels: Vec::new(),
            held: 0,
            kept: 0,
            occupants: [Value::NONE; MAX_REGISTERS],
            initial: [Value::NONE; MAX_REGISTERS],
            goals: Vec::new(),
            frames: Vec::new(),
        }
    }

    /// Writes the function for a region. The result is in `self.code`.
    pub fn write<A: Translate>(
        &mut self,
        region: &mut Region<A::Instruction>,
        around: &Surroundings,
    ) {
        self.memory_mode = around.memory_mode;
        self.builder.has_far = around.memory_mode & memory_mode::FAR != 0;
        self.builder.checks_rights = around.memory_mode & memory_mode::RIGHTS != 0;
        self.graph.build(region);
        self.registers.build::<A>(region, &self.graph, &mut self.builder, around.doubts);
        self.find_exits(region);
        self.code.restart(PARAMETERS);
        self.register_locals = [NO_LOCAL; MAX_REGISTERS];
        self.free.iter_mut().for_each(Vec::clear);
        self.frames.clear();
        self.uses.clear();
        self.uses.resize(self.builder.nodes.len(), 0);
        self.homes.clear();
        self.homes.resize(self.builder.nodes.len(), Home::None);
        for labels in [&mut self.loop_labels, &mut self.merge_labels] {
            labels.clear();
            labels.resize(region.blocks.len(), None);
        }
        self.enter(region, around, A::MODE);
        let mut tasks = Vec::from([Task::Tree(0)]);
        while let Some(task) = tasks.pop() {
            match task {
                Task::End => self.code.end(),
                Task::Tree(block) => self.tree(region, block, around, &mut tasks),
                Task::Edge(from, edge) => self.edge(region, from, edge, around, &mut tasks),
            }
        }
        // Every way through the code has left by now.
        self.write_exits(region.blocks[0].pc, around);
        let frame = FRAME + self.code.frame_size();
        for later in self.frames.drain(..) {
            self.code.fill(later, frame);
        }
    }

    /// Finds all ways out that are not in the main line of the program.
    fn find_exits<I: Copy>(&mut self, region: &Region<I>) {
        self.exits.clear();
        for block in &self.graph.order {
            let index = *block as usize;
            let body = &self.registers.bodies[index];
            if self.graph.is_loop[index] {
                self.exits.add(body.dirty);
            }
            let checks = if self.checks_at_guard(body) { 0 } else { body.checks };
            if body.entry_checks | checks != 0 {
                self.exits.add(body.dirty | 1 << TO_INTERPRETER_FOR_ADDRESS);
            }
            for guard in &self.builder.guards[body.guards.start as usize..body.guards.end as usize]
            {
                self.exits.add(guard.stored | 1 << guard.way());
            }
            let dirty = |to| self.registers.dirty_after(region, index, to);
            match region.blocks[index].end {
                End::If(Edge::Exit(to), _) | End::If(_, Edge::Exit(to)) => {
                    self.exits.add(dirty(Some(to)));
                }
                End::Return(Some(_)) => self.exits.add(dirty(None)),
                End::Switch(_) => self.exits.add(dirty(None)),
                End::Call { next: Edge::Exit(_), .. } | End::Step { next: Edge::Exit(_), .. } => {
                    self.exits.add(0);
                }
                _ => {}
            }
        }
        self.exits.build();
    }

    // --- Locals -----------------------------------------------------------------------

    fn register_local(&mut self, register: usize) -> u32 {
        if self.register_locals[register] == NO_LOCAL {
            let ty = crate::register(self.all, register).ty;
            self.register_locals[register] = self.code.local(ty);
        }
        self.register_locals[register]
    }

    fn temporary(&mut self, ty: Type) -> u32 {
        self.free[type_index(ty)].pop().unwrap_or_else(|| self.code.local(ty))
    }

    fn release(&mut self, ty: Type, local: u32) {
        self.free[type_index(ty)].push(local);
    }

    // --- Values -------------------------------------------------------------------------

    /// Notes that a value was used once.
    fn used(&mut self, value: Value) {
        self.uses[value.index()] -= 1;
        if self.uses[value.index()] == 0
            && let Home::Temporary(local) = self.homes[value.index()]
        {
            self.release(self.builder.type_of(value), local);
            self.homes[value.index()] = Home::None;
        }
    }

    /// Finds a local for a value that will be needed again: that of the register that it is
    /// written to, if nobody needs what is there.
    fn new_home(&mut self, value: Value) -> u32 {
        let goal =
            self.goals.iter().find(|(goal, _)| *goal == value).map(|(_, register)| *register);
        if let Some(register) = goal.filter(|register| self.is_free(*register as usize)) {
            let local = self.make_room(register as usize);
            self.homes[value.index()] = Home::Register(local);
            self.occupants[register as usize] = value;
            return local;
        }
        let local = self.temporary(self.builder.type_of(value));
        self.homes[value.index()] = Home::Temporary(local);
        local
    }

    /// What is only in the local of a register, and still needed.
    fn occupant(&self, register: usize) -> Option<Value> {
        let is_held = has(self.held, register);
        let value = if is_held { self.initial[register] } else { self.occupants[register] };
        if value == Value::NONE || self.uses[value.index()] == 0 {
            return None;
        }
        let is_here = match self.homes[value.index()] {
            Home::None => is_held,
            Home::Temporary(_) => false,
            Home::Register(local) => local == self.register_locals[register],
        };
        is_here.then_some(value)
    }

    fn is_free(&self, register: usize) -> bool {
        self.occupant(register).is_none()
    }

    /// Makes the local of a register ready for new contents. What somebody still needs moves.
    fn make_room(&mut self, register: usize) -> u32 {
        let local = self.register_local(register);
        if let Some(value) = self.occupant(register) {
            let temporary = self.temporary(self.builder.type_of(value));
            self.code.local_get(local);
            self.code.local_set(temporary);
            self.homes[value.index()] = Home::Temporary(temporary);
        }
        self.held &= !(1 << register);
        self.occupants[register] = Value::NONE;
        local
    }

    /// Puts a value on wasm's stack.
    fn push(&mut self, value: Value) {
        let node = *self.builder.node(value);
        if node.kind == Kind::Constant {
            return self.constant(node.ty, node.bits);
        }
        if let Home::Temporary(local) | Home::Register(local) = self.homes[value.index()] {
            self.code.local_get(local);
            return self.used(value);
        }
        if node.kind == Kind::Register {
            return self.push_register(node.bits as usize, value);
        }
        self.compute(value);
        self.uses[value.index()] -= 1;
        if self.uses[value.index()] > 0 {
            let local = self.new_home(value);
            self.code.local_tee(local);
        }
    }

    /// Puts what a register held at the beginning of the block on the stack. Keeps it in the
    /// register's local if anybody needs it again.
    fn push_register(&mut self, register: usize, value: Value) {
        let local = self.register_local(register);
        if has(self.held, register) {
            self.code.local_get(local);
            return self.used(value);
        }
        // The CPU state still has it, because only the end of the block writes to that.
        self.load_register(register);
        self.uses[value.index()] -= 1;
        let is_needed = self.uses[value.index()] > 0;
        if self.occupants[register] == Value::NONE {
            if is_needed || has(self.kept, register) {
                self.code.local_tee(local);
                self.held |= 1 << register;
            }
        } else if is_needed {
            // The register has new contents already.
            let temporary = self.temporary(self.builder.type_of(value));
            self.code.local_tee(temporary);
            self.homes[value.index()] = Home::Temporary(temporary);
        }
    }

    fn constant(&mut self, ty: Type, bits: u64) {
        match ty {
            I32 => self.code.i32_const(bits as i32),
            I64 => self.code.i64_const(bits as i64),
            F32 => self.code.f32_const(bits as u32),
            F64 => self.code.f64_const(bits),
            V128 => self.code.v128_const(self.builder.wide[bits as usize]),
        }
    }

    /// Writes the instruction for a value, after those for its operands.
    fn compute(&mut self, value: Value) {
        let node = *self.builder.node(value);
        for operand in node.operands() {
            self.push(operand);
        }
        match node.kind {
            Kind::Pure if node.op == op::I8X16_SHUFFLE => {
                self.code.shuffle(self.builder.wide[node.bits as usize]);
            }
            Kind::Pure => self.code.any(node.op, 0, 0, node.lane as u128),
            Kind::Select => self.code.select(),
            Kind::Call => self.code.call(FIRST_HELPER + node.bits as u32),
            Kind::Place => {
                self.code.local_get(CPU);
                self.code.i32_const(node.bits as i32);
                self.code.op(op::I32_ADD);
            }
            Kind::Entry => {
                self.code.global_get(TABLE);
                self.code.op(op::I32_ADD);
                self.code.memory(op::I32_LOAD, OWN_MEMORY, 0);
            }
            Kind::Rights => {
                self.code.global_get(PAGES);
                self.code.op(op::I32_ADD);
                self.code.memory(op::I32_LOAD8_U, OWN_MEMORY, 0);
            }
            _ => unreachable!("{:?}", node.kind),
        }
    }

    // --- Effects --------------------------------------------------------------------------

    /// Writes something that has to happen here.
    fn effect(&mut self, value: Value) {
        let node = *self.builder.node(value);
        match node.kind {
            Kind::Memory if self.has_mode(memory_mode::SHARED) => self.shared_access(value),
            Kind::Memory => {
                self.push(node.a);
                if node.op.is_atomic() {
                    let address = self.temporary(I32);
                    self.code.local_tee(address);
                    self.refresh_size(address, node.bits as u32, OWN_MEMORY);
                    self.release(I32, address);
                }
                for operand in [node.b, node.c] {
                    if operand.is_some() {
                        self.push(operand);
                    }
                }
                self.code.any(node.op, OWN_MEMORY, node.bits as u32, node.lane as u128);
            }
            Kind::State => {
                self.code.local_get(CPU);
                if node.b.is_some() {
                    self.push(node.b);
                }
                self.code.memory(node.op, OWN_MEMORY, node.bits as u32);
            }
            Kind::Fence => self.code.fence(),
            Kind::Assist => self.assist(value),
            _ => unreachable!("{:?}", node.kind),
        }
        if node.has_result() {
            if self.uses[value.index()] == 0 {
                self.code.drop();
            } else {
                let local = self.new_home(value);
                self.code.local_set(local);
            }
        }
    }

    /// An access to guest memory that can be in the shared memory of the container. Leaves the
    /// result on the stack.
    fn shared_access(&mut self, value: Value) {
        let node = *self.builder.node(value);
        let address = self.temporary(I32);
        self.push(node.a);
        if node.bits != 0 {
            self.code.i32_const(node.bits as i32);
            self.code.op(op::I32_ADD);
        }
        self.code.local_set(address);
        // Both sides need the other operands.
        let operands = [node.b, node.c].map(|operand| {
            if !operand.is_some() || self.builder.node(operand).kind == Kind::Constant {
                return (operand, NO_LOCAL);
            }
            let local = self.temporary(self.builder.type_of(operand));
            self.push(operand);
            self.code.local_set(local);
            (operand, local)
        });
        self.code.local_get(address);
        self.code.i32_const(SHARED as i32);
        if self.has_mode(memory_mode::BEHIND) {
            // Behind the window is memory of the process again.
            self.code.op(op::I32_SUB);
            self.window_size();
            self.code.op(op::I32_LT_U);
        } else {
            self.code.op(op::I32_GE_U);
        }
        self.code.hint(false);
        let returns = node.op.signature().returns;
        self.code.if_(returns);
        for memory in [SHARED_MEMORY, OWN_MEMORY] {
            if memory == SHARED_MEMORY {
                self.shared_place(address, node.op, node.b.is_some());
            } else {
                self.code.else_();
                self.code.local_get(address);
            }
            if node.op.is_atomic() {
                self.refresh_size(address, 0, memory);
            }
            for (operand, local) in operands {
                if local != NO_LOCAL {
                    self.code.local_get(local);
                } else if operand.is_some() {
                    self.push(operand);
                }
            }
            self.code.any(node.op, memory, 0, node.lane as u128);
        }
        self.code.end();
        self.release(I32, address);
        for (operand, local) in operands {
            if local != NO_LOCAL {
                self.release(self.builder.type_of(operand), local);
            }
        }
    }

    /// Puts the size of the shared window on the stack, if the process has memory behind it.
    fn window_size(&mut self) {
        self.code.i32_const(BEHIND_AT as i32);
        self.code.memory(op::I32_LOAD, OWN_MEMORY, 0);
        self.code.i32_const(SHARED as i32);
        self.code.op(op::I32_SUB);
    }

    /// Turns an address in the window into the one in the shared memory, and leaves it on the
    /// stack. If the program may not use all pages of the access, that is an address that the memory
    /// cannot have: they may belong to another process.
    ///
    /// Databases use shared memory all the time. Calculating the address from the page's byte,
    /// without a branch, was not faster for Postgres. An access across the end of a page is rare, so
    /// it shares the unlikely branch.
    fn shared_place(&mut self, address: u32, access: op::Op, has_operand: bool) {
        /// Behind the largest size of the shared memory.
        const NOWHERE: u32 = u32::MAX - SHARED + 1;
        const PAGE: u32 = 4096;
        let signature = access.signature();
        let needs_write = signature.returns.is_none() || access.is_atomic() && has_operand;
        let size = signature.size as u32;
        // wasm refuses atomic accesses that are not aligned.
        let can_cross = size > 1 && !access.is_atomic();
        self.code.local_get(address);
        self.code.i32_const(!SHARED as i32);
        self.code.op(op::I32_AND);
        self.code.local_tee(address);
        self.is_page_forbidden(needs_write);
        if can_cross {
            self.code.local_get(address);
            self.code.i32_const(PAGE as i32 - 1);
            self.code.op(op::I32_AND);
            self.code.i32_const((PAGE - size) as i32);
            self.code.op(op::I32_GT_U);
            self.code.op(op::I32_OR);
        }
        self.code.hint(false);
        self.code.if_(None);
        if can_cross {
            self.is_part_forbidden(address, size, needs_write);
            self.code.if_(None);
        }
        self.code.i32_const(NOWHERE as i32);
        self.code.local_set(address);
        if can_cross {
            self.code.end();
        }
        self.code.end();
        self.code.local_get(address);
    }

    /// Replaces an address in the shared memory on the stack by whether the program may not use that
    /// page.
    fn is_page_forbidden(&mut self, needs_write: bool) {
        const WRITE: i32 = 2;
        self.code.i32_const(12);
        self.code.op(op::I32_SHR_U);
        self.code.global_get(PAGES);
        self.code.op(op::I32_ADD);
        self.code.memory(op::I32_LOAD8_U, OWN_MEMORY, SHARED >> 12);
        if needs_write {
            self.code.i32_const(WRITE);
            self.code.op(op::I32_AND);
        }
        self.code.op(op::I32_EQZ);
    }

    /// Puts on the stack whether one of the pages is forbidden that these bytes of the shared memory
    /// are in.
    fn is_part_forbidden(&mut self, address: u32, size: u32, needs_write: bool) {
        self.code.local_get(address);
        self.is_page_forbidden(needs_write);
        let last = |this: &mut Self| {
            this.code.local_get(address);
            this.code.i32_const(size as i32 - 1);
            this.code.op(op::I32_ADD);
        };
        last(self);
        self.is_page_forbidden(needs_write);
        self.code.op(op::I32_OR);
        // Behind the window, the rights are those of the process's own memory.
        if self.has_mode(memory_mode::BEHIND) {
            last(self);
            self.window_size();
            self.code.op(op::I32_GE_U);
            self.code.op(op::I32_OR);
        }
    }

    /// Calls the emulator for an instruction, sometimes only if a condition is not zero. Leaves
    /// the result on the stack.
    fn assist(&mut self, value: Value) {
        let node = *self.builder.node(value);
        let assist = self.builder.assists[node.bits as usize];
        // Before the `if`: what is computed inside of it does not exist behind it.
        let operands = assist.operands.map(|operand| self.keep(operand));
        let usual = self.keep(node.a);
        if node.b.is_some() {
            self.push(node.b);
            self.code.hint(false);
            self.code.if_(Some(node.ty));
        }
        self.code.local_get(CPU);
        self.code.i32_const(assist.number as i32);
        for operand in operands {
            if !operand.0.is_some() {
                self.code.v128_const(0);
                continue;
            }
            self.push_kept(operand);
            if let Some((splat, _)) = lanes(self.builder.type_of(operand.0)) {
                self.code.op(splat);
            }
        }
        self.code.call(FIRST_HELPER + assist.helper);
        if let Some((_, extract)) = lanes(node.ty) {
            self.code.any(extract, 0, 0, 0);
        }
        if node.b.is_some() {
            self.code.else_();
            self.push_kept(usual);
            self.code.end();
        }
        for (operand, local) in operands.into_iter().chain([usual]) {
            if local != NO_LOCAL {
                self.release(self.builder.type_of(operand), local);
            }
        }
    }

    /// Puts a value into a local of its own, unless it is a constant or there is none.
    fn keep(&mut self, value: Value) -> (Value, u32) {
        if !value.is_some() || self.builder.node(value).kind == Kind::Constant {
            return (value, NO_LOCAL);
        }
        let local = self.temporary(self.builder.type_of(value));
        self.push(value);
        self.code.local_set(local);
        (value, local)
    }

    fn push_kept(&mut self, (value, local): (Value, u32)) {
        if local == NO_LOCAL { self.push(value) } else { self.code.local_get(local) }
    }

    /// Before an atomic instruction in memory that may be new: V8 only notices that another thread
    /// has made a memory larger when it calls JavaScript. Until then, its size is wrong here, and
    /// atomic instructions trap in the new part. Loads and stores never do.
    fn refresh_size(&mut self, address: u32, offset: u32, memory: u32) {
        self.code.local_get(address);
        self.code.i32_const(16);
        self.code.op(op::I32_SHR_U);
        if offset > 0 {
            self.code.i32_const(offset.div_ceil(1 << 16) as i32);
            self.code.op(op::I32_ADD);
        }
        self.code.memory_size(memory);
        self.code.op(op::I32_GE_U);
        self.code.hint(false);
        self.code.if_(None);
        self.code.call(REFRESH_FUNCTION);
        self.code.end();
    }

    /// Reads a field of `Control` with 32 bits.
    fn control(&mut self, offset: usize) {
        self.code.local_get(CPU);
        self.code.memory(op::I32_LOAD, OWN_MEMORY, offset as u32);
    }

    // --- The CPU state ------------------------------------------------------------------------

    /// Puts a register from the CPU state on the stack.
    fn load_register(&mut self, n: usize) {
        let Register { ty, offset } = register(self.all, n);
        self.code.local_get(CPU);
        self.code.memory(load_op(ty), OWN_MEMORY, offset);
    }

    /// Puts registers from the CPU state in their locals.
    fn load_registers(&mut self, registers: Set) {
        for n in members(registers) {
            self.load_register(n);
            let local = self.register_local(n);
            self.code.local_set(local);
        }
        self.held |= registers;
    }

    /// Writes a register from its local to the CPU state.
    fn store_register(&mut self, n: usize) {
        let Register { ty, offset } = register(self.all, n);
        let local = self.register_local(n);
        self.code.local_get(CPU);
        self.code.local_get(local);
        self.code.memory(store_op(ty), OWN_MEMORY, offset);
    }

    /// Writes registers to the CPU state at the end of a block, straight from where they were
    /// computed.
    fn store_registers(&mut self, block: usize, registers: Set) {
        // A register may still be needed after its new contents are in the CPU state.
        for n in members(registers & self.registers.bodies[block].changed & !self.held) {
            let initial = self.initial[n];
            if initial != Value::NONE
                && self.uses[initial.index()] > 0
                && self.homes[initial.index()] == Home::None
            {
                self.load_register(n);
                let temporary = self.temporary(self.builder.type_of(initial));
                self.code.local_set(temporary);
                self.homes[initial.index()] = Home::Temporary(temporary);
            }
        }
        for n in members(registers) {
            let Some(value) = self.registers.write_of(block, n) else {
                self.store_register(n);
                continue;
            };
            let Register { ty, offset } = register(self.all, n);
            self.code.local_get(CPU);
            self.push(value);
            self.code.memory(store_op(ty), OWN_MEMORY, offset);
        }
    }

    // --- Entering and leaving -----------------------------------------------------------------

    fn enter<I: Copy>(&mut self, region: &Region<I>, around: &Surroundings, mode: Mode) {
        let own = region.blocks[0].pc;
        // Is this the right region? If it is open, the switch finds that out.
        if region.is_open {
            self.code.i32_const(0);
        } else {
            self.code.local_get(PC);
            self.code.i32_const(own as i32);
            self.code.op(op::I32_NE);
        }
        if let Some(word) = around.is_valid {
            self.code.i32_const(0);
            self.code.memory(op::I32_LOAD, OWN_MEMORY, word);
            self.code.op(op::I32_EQZ);
            self.code.op(op::I32_OR);
        }
        self.code.hint(false);
        self.code.if_(None);
        self.return_missing();
        self.code.end();
        if self.builder.needs_usual_mode {
            self.code.local_get(CPU);
            self.code.memory(op::I64_LOAD, OWN_MEMORY, mode.offset);
            self.code.i64_const(mode.mask as i64);
            self.code.op(op::I64_AND);
            self.code.i64_const(mode.usual as i64);
            self.code.op(op::I64_NE);
            self.code.hint(false);
            self.code.if_(None);
            self.code.local_get(PC);
            self.code.op(op::I64_EXTEND_I32_U);
            self.code.i64_const(result(UNUSUAL, 0));
            self.code.op(op::I64_OR);
            self.code.return_();
            self.code.end();
        }
        // Does the kernel want something, or is there no room for another call?
        self.control(offset_of!(Control, flag));
        self.code.memory(op::I32_LOAD, SHARED_MEMORY, 0);
        self.code.local_get(ROOM);
        self.frame();
        self.code.op(op::I32_SUB);
        self.code.local_tee(ROOM);
        self.code.i32_const(0);
        self.code.op(op::I32_LT_S);
        self.code.op(op::I32_OR);
        if let Some(offset) = around.count_at {
            self.code.local_get(CPU);
            self.code.memory(op::I64_LOAD, OWN_MEMORY, offset);
            self.code.local_get(CPU);
            self.code.memory(op::I64_LOAD, OWN_MEMORY, offset + 8);
            self.code.op(op::I64_GE_U);
            self.code.op(op::I32_OR);
        }
        self.code.hint(false);
        self.code.if_(None);
        self.code.local_get(PC);
        self.code.op(op::I64_EXTEND_I32_U);
        self.code.return_();
        self.code.end();
        if self.graph.is_loop.iter().any(|is_loop| *is_loop) {
            self.fuel = self.code.local(I32);
            // At least one time through a loop, or the program would never get on.
            let first = self.first_loops(region, 0);
            self.code.i32_const(around.fuel.unwrap_or(FUEL) + first as i32);
            self.code.local_set(self.fuel);
        }
        self.target = self.code.local(I32);
        self.to_interpreter = self.code.local(I32);
        if region.is_open {
            self.code.local_get(PC);
            self.code.local_set(self.target);
        }
        let code = &mut self.code;
        self.exits.open_labels(|| code.block());
        self.held = 0;
        self.load_registers(self.registers.bodies[0].held);
    }

    /// Puts the size of the stack frame on the stack.
    fn frame(&mut self) {
        let later = self.code.i32_const_later();
        self.frames.push(later);
    }

    /// Puts the parameter `room` on the stack as this function has received it.
    fn whole_room(&mut self) {
        self.code.local_get(ROOM);
        self.frame();
        self.code.op(op::I32_ADD);
    }

    /// Turns an address on the stack into its slot.
    fn slot(&mut self) {
        self.code.i32_const(2);
        self.code.op(op::I32_SHR_U);
        self.code.i32_const(SLOTS as i32 - 1);
        self.code.op(op::I32_AND);
        self.code.i32_const(SLOT_BASE as i32);
        self.code.op(op::I32_ADD);
    }

    /// Jumps to code outside of the region.
    fn jump_out(&mut self, pc: u32, around: &Surroundings) {
        self.code.local_get(CPU);
        self.code.i32_const(pc as i32);
        self.whole_room();
        match around.function(pc) {
            Some(function) => self.code.return_call(function),
            None => {
                self.code.i32_const(slot(pc) as i32);
                self.code.return_call_indirect(around.region_type, 0);
            }
        }
    }

    /// The same for an address in a local.
    fn jump_to_local(&mut self, address: u32, around: &Surroundings) {
        self.code.local_get(CPU);
        self.code.local_get(address);
        self.whole_room();
        self.code.local_get(address);
        self.slot();
        self.code.return_call_indirect(around.region_type, 0);
    }

    /// Takes a condition from the stack, and leaves the region if it is not zero. All registers
    /// in the set are in their locals. With `TO_INTERPRETER` in the set, or the one for addresses, the
    /// interpreter goes on.
    fn leave_if(&mut self, to: u32, dirty: Set) {
        self.code.i32_const(to as i32);
        self.code.local_set(self.target);
        self.code.hint(false);
        self.code.branch_if(self.exits.beginning(dirty));
    }

    /// Writes the code that the ways out have in common, behind everything else.
    fn write_exits(&mut self, entry: u32, around: &Surroundings) {
        for place in 0..self.exits.order().len() {
            let this = self.exits.order()[place];
            let node = self.exits.node(this);
            if node.label.is_some() {
                self.code.end();
            }
            if this == ROOT {
                self.go_out(around);
                return;
            }
            let who = match node.register as usize {
                TO_INTERPRETER => Some(NO_REGION),
                TO_INTERPRETER_FOR_ADDRESS => Some(entry),
                register => {
                    self.store_register(register);
                    None
                }
            };
            if let Some(who) = who {
                self.code.i32_const(who as i32);
                self.code.local_set(self.to_interpreter);
            }
            if self.exits.order()[place + 1] != node.parent {
                let parent = self.exits.node(node.parent);
                self.code.branch(parent.label.expect("somebody jumps here"));
            }
        }
        self.code.unreachable();
    }

    /// Goes on at the address in `target`, after everything is in the CPU state.
    fn go_out(&mut self, around: &Surroundings) {
        if self.exits.has(TO_INTERPRETER) || self.exits.has(TO_INTERPRETER_FOR_ADDRESS) {
            self.code.local_get(self.to_interpreter);
            self.code.if_(None);
            self.code.local_get(CPU);
            self.code.local_get(self.to_interpreter);
            self.code.memory(op::I32_STORE, OWN_MEMORY, offset_of!(Control, exit_info) as u32);
            self.code.local_get(self.target);
            self.code.op(op::I64_EXTEND_I32_U);
            self.code.i64_const(result(INTERPRET, 0));
            self.code.op(op::I64_OR);
            self.code.return_();
            self.code.end();
        }
        self.jump_to_local(self.target, around);
    }

    // --- Blocks -----------------------------------------------------------------------------------

    fn tree<I: Copy>(
        &mut self,
        region: &Region<I>,
        block: u32,
        around: &Surroundings,
        tasks: &mut Vec<Task>,
    ) {
        let index = block as usize;
        if self.graph.is_loop[index] {
            // What the loop counts on.
            self.check(region, index, self.registers.bodies[index].entry_checks);
            self.loop_labels[index] = Some(self.code.loop_());
            tasks.push(Task::End);
            self.burn_fuel(region, index);
        }
        for i in (0..self.graph.merges[index].len()).rev() {
            let merge = self.graph.merges[index][i];
            self.merge_labels[merge as usize] = Some(self.code.block());
            tasks.push(Task::Tree(merge));
            tasks.push(Task::End);
        }
        self.body(region, index, around, tasks);
    }

    /// What the loops cost that begin in front of the first instruction from a block on. With less
    /// fuel, the region would leave before it has done anything, again and again.
    fn first_loops<I: Copy>(&self, region: &Region<I>, block: usize) -> u32 {
        let size = if self.graph.is_loop[block] { self.loop_size(region, block) } else { 0 };
        let Block { count, end, .. } = &region.blocks[block];
        let next = |block: u32| self.first_loops(region, block as usize);
        size + match *end {
            End::Goto(Edge::Block(to)) if *count == 0 => next(to),
            End::Switch(number) => {
                let targets = region.switches[number as usize].targets.iter();
                targets.map(|(_, block)| next(*block)).max().unwrap_or(0)
            }
            _ => 0,
        }
    }

    /// The number of instructions in a loop. Nobody knows how many there are from one time at a
    /// switch to the next.
    fn loop_size<I: Copy>(&self, region: &Region<I>, block: usize) -> u32 {
        if matches!(region.blocks[block].end, End::Switch(_)) {
            return 20;
        }
        let first = self.graph.place[block];
        let ends = self.graph.before[block].iter().map(|before| self.graph.place[*before as usize]);
        let last = ends.max().unwrap_or(first).max(first);
        let blocks = &self.graph.order[first as usize..=last as usize];
        blocks.iter().map(|block| region.blocks[*block as usize].count).sum::<u32>().max(1)
    }

    /// Leaves the region in front of a block if one of these registers has no address that a
    /// program can have, see [`Builder::check_address`]. They are in their locals.
    fn check<I: Copy>(&mut self, region: &Region<I>, block: usize, registers: Set) {
        for (count, register) in members(registers).enumerate() {
            let local = self.register_local(register);
            self.code.local_get(local);
            self.code.i64_const(LOWEST as i64);
            self.code.op(op::I64_SUB);
            if count > 0 {
                self.code.op(op::I64_OR);
            }
        }
        if registers != 0 {
            self.upper_half();
            let dirty = self.registers.bodies[block].dirty;
            self.leave_before(region, block, dirty | 1 << TO_INTERPRETER_FOR_ADDRESS);
        }
    }

    /// At the beginning of a loop: jumps to the region's beginning from the outside once in a while.
    fn burn_fuel<I: Copy>(&mut self, region: &Region<I>, block: usize) {
        self.code.local_get(self.fuel);
        self.code.i32_const(self.loop_size(region, block) as i32);
        self.code.op(op::I32_SUB);
        self.code.local_tee(self.fuel);
        self.code.i32_const(0);
        self.code.op(op::I32_LT_S);
        self.leave_before(region, block, self.registers.bodies[block].dirty);
    }

    /// Leaves the region in front of a block, if the condition on the stack is true.
    fn leave_before<I: Copy>(&mut self, region: &Region<I>, block: usize, dirty: Set) {
        if matches!(region.blocks[block].end, End::Switch(_)) {
            // A switch has no address. The one to go to is in `target` already.
            self.code.hint(false);
            self.code.branch_if(self.exits.beginning(dirty));
        } else {
            self.leave_if(region.blocks[block].pc, dirty);
        }
    }

    /// Counts how often each value of a block is needed.
    fn count_uses(&mut self, block: usize, assigned: Set, stored: Set) {
        let body = &self.registers.bodies[block];
        self.initial = [Value::NONE; MAX_REGISTERS];
        self.goals.clear();
        for (register, value) in self.registers.writes_of(body) {
            if has(assigned, *register as usize) {
                self.uses[value.index()] += 1;
                self.goals.push((*value, *register));
            }
            if has(stored, *register as usize) {
                self.uses[value.index()] += 1;
            }
        }
        if let Some(value) = body.end_value {
            self.uses[value.index()] += 1;
        }
        for guard in &self.builder.guards[body.guards.start as usize..body.guards.end as usize] {
            for i in guard.writes.clone() {
                let (_, value) = self.builder.snapshots[i as usize];
                self.uses[value.index()] += 1;
            }
        }
        let at_guard = if self.checks_at_guard(body) { body.checks } else { 0 };
        for i in body.nodes.clone().rev() {
            let node = self.builder.nodes[i as usize];
            if self.uses[i as usize] > 0 || node.kind.has_effect() {
                for operand in self.builder.operands(&node) {
                    self.uses[operand.index()] += 1;
                }
            }
            if node.kind == Kind::Register {
                self.initial[node.bits as usize] = Value(i);
                self.uses[i as usize] += has(at_guard, node.bits as usize) as u32;
            }
        }
    }

    /// Are the registers of a block checked together with the addresses that it loads?
    fn checks_at_guard(&self, body: &Body) -> bool {
        let guards = &self.builder.guards[body.guards.start as usize..body.guards.end as usize];
        guards.first().is_some_and(|guard| guard.is_first)
    }

    fn body<I: Copy>(
        &mut self,
        region: &Region<I>,
        index: usize,
        around: &Surroundings,
        tasks: &mut Vec<Task>,
    ) {
        let block = region.blocks[index];
        let body = &self.registers.bodies[index];
        let (value, held, kept, changed) = (body.end_value, body.held, body.kept, body.changed);
        let (guards, checks) = (body.guards.clone(), body.checks);
        let checks_at_guard = self.checks_at_guard(body);
        // Either the block goes on somewhere, and registers have to be in their locals, or it
        // leaves, and they go straight to the CPU state.
        let goes_on = matches!(
            block.end,
            End::Goto(Edge::Block(_))
                | End::If(..)
                | End::Return(Some(_))
                | End::Jump(Some(_))
                | End::Switch(_)
        );
        let dirty = match block.end {
            End::Goto(Edge::Exit(to)) | End::Call { to: Target::Fixed(to), .. } => {
                self.registers.dirty_at_end(region, index, Some(to))
            }
            _ => self.registers.dirty_at_end(region, index, None),
        };
        self.held = held;
        self.kept = if goes_on { kept & !changed } else { 0 };
        let (assigned, stored) = if goes_on { (kept & changed, 0) } else { (0, dirty) };
        self.occupants = [Value::NONE; MAX_REGISTERS];
        self.count_uses(index, assigned, stored);
        let at_end = core::mem::take(&mut self.goals);
        if !checks_at_guard {
            self.load_registers(checks & !held);
            self.check(region, index, checks);
        }
        self.prepare_for(guards.clone(), around, 0, &block);
        for i in self.registers.bodies[index].nodes.clone() {
            let node = self.builder.nodes[i as usize];
            if node.kind == Kind::Guard {
                self.guard(node.a, node.bits as usize, checks);
                let place = self.builder.guards[node.bits as usize].place;
                self.prepare_for(node.bits as u32 + 1..guards.end, around, place, &block);
            } else if node.kind.has_effect() {
                self.effect(Value(i));
            } else if node.depth == MAX_DEPTH
                && self.uses[i as usize] > 0
                && !matches!(node.kind, Kind::Constant | Kind::Register)
            {
                self.compute(Value(i));
                let local = self.new_home(Value(i));
                self.code.local_set(local);
            }
        }
        self.goals = at_end;
        if goes_on {
            self.load_registers(self.kept & !self.held);
        } else {
            self.store_registers(index, dirty);
        }
        match block.end {
            End::Goto(edge @ Edge::Block(_)) => {
                self.assign();
                tasks.push(Task::Edge(index as u32, edge));
            }
            End::Goto(Edge::Exit(pc)) => self.jump_out(pc, around),
            End::If(a, b) => {
                self.assign();
                self.push(value.expect("a condition"));
                self.fork(region, index as u32, a, b, tasks);
            }
            End::Call { to, back, next } => {
                self.call(to, value, around);
                self.go_on_if(go_on(back), next, index, tasks);
            }
            End::Step { pc, length, next } => {
                self.code.local_get(CPU);
                self.code.i32_const(pc as i32);
                self.code.call(STEP_FUNCTION);
                self.go_on_if(go_on(pc.wrapping_add(length as u32)), next, index, tasks);
            }
            End::Return(None) => {
                self.push(value.expect("where to return to"));
                self.code.op(op::I64_EXTEND_I32_U);
                self.code.return_();
            }
            End::Return(Some((back, next))) => {
                self.assign();
                self.push(value.expect("where to return to"));
                self.code.local_tee(self.target);
                self.code.i32_const(back as i32);
                self.code.op(op::I32_NE);
                self.code.hint(false);
                let dirty = self.registers.dirty_after(region, index, None);
                self.code.branch_if(self.exits.beginning(dirty));
                tasks.push(Task::Edge(index as u32, next));
            }
            End::Jump(None) | End::TailCall => {
                self.push(value.expect("where to jump to"));
                self.code.local_set(self.target);
                if block.end != End::TailCall {
                    let (jump, _) = region.instructions_of(index)[block.count as usize - 1];
                    self.note_jump(jump);
                }
                self.jump_to_local(self.target, around);
            }
            End::Jump(Some(switch)) => {
                self.assign();
                self.push(value.expect("where to jump to"));
                self.code.local_set(self.target);
                tasks.push(Task::Edge(index as u32, switch));
            }
            End::Switch(number) => self.switch(region, index, number as usize),
            End::Leave => {
                let exit = self.registers.bodies[index].exit;
                let (exit, pc) = exit.expect("why to leave");
                self.code.i64_const(result(exit as u32, pc));
                self.code.return_();
            }
            End::None => unreachable!("a block without an end"),
        }
    }

    /// Goes to the block for the address in `target`, or leaves the region if there is none.
    fn switch<I: Copy>(&mut self, region: &Region<I>, block: usize, number: usize) {
        let Switch { targets, jump, .. } = &region.switches[number];
        let compare = |emitter: &mut Emitter, (pc, to): (u32, u32)| {
            emitter.code.local_get(emitter.target);
            emitter.code.i32_const(pc as i32);
            emitter.code.op(op::I32_EQ);
            let label = emitter.label(block as u32, Edge::Block(to)).expect("a target has a label");
            emitter.code.branch_if(label);
        };
        let other = self.code.block();
        if targets.len() <= 3 {
            targets.iter().for_each(|target| compare(self, *target));
        } else {
            let addresses: Vec<u32> = targets.iter().map(|(pc, _)| *pc).collect();
            let finder = Finder::new(&addresses);
            let groups: Vec<_> = finder.groups().collect();
            let mut labels: Vec<Label> = groups.iter().map(|_| self.code.block()).collect();
            // The one that was opened last comes first.
            labels.reverse();
            let mut table = alloc::vec![other; finder.size()];
            for ((place, _), label) in groups.iter().zip(&labels) {
                table[*place] = *label;
            }
            self.code.local_get(self.target);
            self.code.i32_const(finder.factor as i32);
            self.code.op(op::I32_MUL);
            self.code.i32_const(finder.shift as i32);
            self.code.op(op::I32_SHR_U);
            self.code.branch_table(&table, other);
            for (_, members) in groups {
                self.code.end();
                members.iter().for_each(|number| compare(self, targets[*number as usize]));
                self.code.branch(other);
            }
        }
        self.code.end();
        if region.is_open && number == 0 {
            // If somebody has entered the region with an address that it does not know, it is the
            // wrong one.
            self.code.local_get(self.target);
            self.code.local_get(PC);
            self.code.op(op::I32_EQ);
            self.code.if_(None);
            self.return_missing();
            self.code.end();
        }
        self.note_jump(*jump);
        let dirty = self.registers.dirty_after(region, block, None);
        self.code.branch(self.exits.beginning(dirty));
    }

    /// Tells the dispatcher about an indirect jump to `target`, see `Control::jump`.
    fn note_jump(&mut self, jump: u32) {
        self.code.local_get(CPU);
        self.code.local_get(self.target);
        self.code.op(op::I64_EXTEND_I32_U);
        self.code.i64_const(32);
        self.code.op(op::I64_SHL);
        self.code.i64_const(jump as i64);
        self.code.op(op::I64_OR);
        self.code.memory(op::I64_STORE, OWN_MEMORY, offset_of!(Control, jump) as u32);
    }

    /// Returns that this is not the region for the address in `PC`.
    fn return_missing(&mut self) {
        self.code.local_get(PC);
        self.code.op(op::I64_EXTEND_I32_U);
        self.code.i64_const(result(MISSING, 0));
        self.code.op(op::I64_OR);
        self.code.return_();
    }

    /// Gets ready for everything up to the first of these guards, or up to the end of the block if
    /// there is none.
    fn prepare_for(&mut self, guards: Range<u32>, around: &Surroundings, done: u32, block: &Block) {
        // The interpreter counts what it runs by itself.
        let mut end = block.count - matches!(block.end, End::Step { .. }) as u32;
        self.goals.clear();
        if !guards.is_empty() {
            let guard = &self.builder.guards[guards.start as usize];
            end = guard.place;
            for i in guard.writes.clone() {
                let (register, value) = self.builder.snapshots[i as usize];
                self.goals.push((value, register));
            }
        }
        if let Some(offset) = around.count_at {
            self.count_instructions(offset, end - done);
        }
    }

    fn count_instructions(&mut self, offset: u32, count: u32) {
        self.code.local_get(CPU);
        self.code.local_get(CPU);
        self.code.memory(op::I64_LOAD, OWN_MEMORY, offset);
        self.code.i64_const(count as i64);
        self.code.op(op::I64_ADD);
        self.code.memory(op::I64_STORE, OWN_MEMORY, offset);
    }

    /// Leaves the region in front of an instruction if a condition is not zero. By then, all
    /// registers are in their locals as they are in front of the instruction.
    fn guard(&mut self, condition: Value, guard: usize, checks: Set) {
        self.assign();
        self.push(condition);
        let guard = &self.builder.guards[guard];
        let (pc, way) = (guard.pc, guard.stored | 1 << guard.way());
        if guard.is_about_address {
            for register in members(if guard.is_first { checks } else { 0 }) {
                self.push(self.initial[register]);
                self.code.i64_const(LOWEST as i64);
                self.code.op(op::I64_SUB);
                self.code.op(op::I64_OR);
            }
            self.upper_half();
        }
        self.leave_if(pc, way);
    }

    /// Turns the differences between addresses and [`LOWEST`], or'ed together, into a number that
    /// is only 0 if the program can have all of these addresses.
    fn upper_half(&mut self) {
        self.code.i64_const(32);
        self.code.op(op::I64_SHR_U);
        self.code.op(op::I32_WRAP_I64);
        // These bits say which name of a place it is. wasm drops them for the access.
        let names = if self.has_mode(memory_mode::NAMES) { NAME_BITS } else { 0 };
        let far = if self.has_mode(memory_mode::FAR) { FAR_BITS } else { 0 };
        if names | far != 0 {
            self.code.i32_const(!((names | far) >> 32) as i32);
            self.code.op(op::I32_AND);
        }
    }

    /// Does the process have this? See [`guest::memory_mode`].
    fn has_mode(&self, mode: u32) -> bool {
        self.memory_mode & mode != 0
    }

    /// Writes `goals` to the locals of their registers, all at the same time: a value can depend
    /// on the old contents of a register that gets a new one.
    fn assign(&mut self) {
        let mut open = core::mem::take(&mut self.goals);
        while !open.is_empty() {
            // Preferably one whose old contents nobody needs any more.
            let next = open.iter().position(|(_, register)| self.is_free(*register as usize));
            let (value, register) = open.swap_remove(next.unwrap_or(0));
            let register = register as usize;
            if self.occupants[register] == value {
                self.used(value);
                continue;
            }
            let is_new = self.homes[value.index()] == Home::None
                && !matches!(self.builder.node(value).kind, Kind::Constant | Kind::Register);
            if is_new {
                self.compute(value);
                self.uses[value.index()] -= 1;
            } else {
                self.push(value);
            }
            let local = self.make_room(register);
            self.code.local_set(local);
            self.occupants[register] = value;
            if is_new && self.uses[value.index()] > 0 {
                self.homes[value.index()] = Home::Register(local);
            }
        }
        self.goals = open;
    }

    /// Calls the region for an address through the table, or directly if it is in this module.
    fn call(&mut self, to: Target, value: Option<Value>, around: &Surroundings) {
        self.code.local_get(CPU);
        match to {
            Target::Fixed(pc) => {
                self.code.i32_const(pc as i32);
                self.code.local_get(ROOM);
                match around.function(pc) {
                    Some(function) => self.code.call(function),
                    None => {
                        self.code.i32_const(slot(pc) as i32);
                        self.code.call_indirect(around.region_type, 0);
                    }
                }
            }
            Target::Dynamic => {
                let address = self.temporary(I32);
                self.push(value.expect("what to call"));
                self.code.local_tee(address);
                self.code.local_get(ROOM);
                self.code.local_get(address);
                self.slot();
                self.code.call_indirect(around.region_type, 0);
                self.release(I32, address);
            }
        }
    }

    /// After a call: goes on if the result is the expected one, and returns it if not.
    fn go_on_if(&mut self, expected: i64, next: Edge, index: usize, tasks: &mut Vec<Task>) {
        let returned = self.temporary(I64);
        self.code.local_tee(returned);
        self.code.i64_const(expected);
        self.code.op(op::I64_NE);
        self.code.hint(false);
        self.code.if_(None);
        self.code.local_get(returned);
        self.code.return_();
        self.code.end();
        self.release(I64, returned);
        // The call can have changed all registers.
        self.held = 0;
        self.load_registers(self.registers.bodies[index].kept);
        tasks.push(Task::Edge(index as u32, next));
    }

    /// Takes a condition from the stack.
    fn fork<I: Copy>(
        &mut self,
        region: &Region<I>,
        from: u32,
        a: Edge,
        b: Edge,
        tasks: &mut Vec<Task>,
    ) {
        let dirty = |to| self.registers.dirty_after(region, from as usize, Some(to));
        if let Edge::Exit(to) = a {
            self.leave_if(to, dirty(to));
            tasks.push(Task::Edge(from, b));
        } else if let Edge::Exit(to) = b {
            let dirty = dirty(to);
            self.code.op(op::I32_EQZ);
            self.leave_if(to, dirty);
            tasks.push(Task::Edge(from, a));
        } else if let Some(label) = self.label(from, a) {
            self.code.branch_if(label);
            tasks.push(Task::Edge(from, b));
        } else if let Some(label) = self.label(from, b) {
            self.code.op(op::I32_EQZ);
            self.code.branch_if(label);
            tasks.push(Task::Edge(from, a));
        } else {
            self.code.if_(None);
            tasks.push(Task::Edge(from, b));
            tasks.push(Task::End);
            tasks.push(Task::Edge(from, a));
        }
    }

    /// Where a branch goes for this edge, unless the block has to be written here.
    fn label(&self, from: u32, edge: Edge) -> Option<Label> {
        let Edge::Block(to) = edge else { return None };
        if self.graph.place[to as usize] <= self.graph.place[from as usize] {
            return self.loop_labels[to as usize];
        }
        if self.graph.is_merge[to as usize] { self.merge_labels[to as usize] } else { None }
    }

    fn edge<I: Copy>(
        &mut self,
        region: &Region<I>,
        from: u32,
        edge: Edge,
        around: &Surroundings,
        tasks: &mut Vec<Task>,
    ) {
        match edge {
            Edge::Exit(pc) => {
                if is_call(&region.blocks[from as usize].end) {
                    self.code.i32_const(pc as i32);
                    self.code.local_set(self.target);
                    return self.code.branch(self.exits.beginning(0));
                }
                let dirty = self.registers.dirty_after(region, from as usize, Some(pc));
                members(dirty).for_each(|register| self.store_register(register));
                self.jump_out(pc, around);
            }
            Edge::Block(to) => match self.label(from, edge) {
                Some(label) => self.code.branch(label),
                None => tasks.push(Task::Tree(to)),
            },
        }
    }
}

/// What a region returns to go on at an address.
const fn go_on(pc: u32) -> i64 {
    result(Exit::Lookup as u32, pc)
}

/// The instructions that make a vector of a number, and take its first lane. None for a vector.
fn lanes(ty: Type) -> Option<(wasm::Op, wasm::Op)> {
    Some(match ty {
        I32 => (op::I32X4_SPLAT, op::I32X4_EXTRACT_LANE),
        I64 => (op::I64X2_SPLAT, op::I64X2_EXTRACT_LANE),
        F32 => (op::F32X4_SPLAT, op::F32X4_EXTRACT_LANE),
        F64 => (op::F64X2_SPLAT, op::F64X2_EXTRACT_LANE),
        V128 => return None,
    })
}

fn load_op(ty: Type) -> wasm::Op {
    match ty {
        I32 => op::I32_LOAD,
        I64 => op::I64_LOAD,
        F32 => op::F32_LOAD,
        F64 => op::F64_LOAD,
        V128 => op::V128_LOAD,
    }
}

fn store_op(ty: Type) -> wasm::Op {
    match ty {
        I32 => op::I32_STORE,
        I64 => op::I64_STORE,
        F32 => op::F32_STORE,
        F64 => op::F64_STORE,
        V128 => op::V128_STORE,
    }
}
