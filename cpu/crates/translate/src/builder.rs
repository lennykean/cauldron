//! What the rules for instructions are written with.
//!
//! A rule reads guest registers, computes with [`Value`]s and writes guest
//! registers:
//!
//! ```ignore
//! let (n, m) = (b.get(1), b.get(2));
//! let sum = b.add(n, m);
//! b.set(0, sum);
//! ```
//!
//! The values are nodes of a graph, one for each block. So a rule does not have to
//! care what the code around it does: a value that nobody needs is never computed,
//! constants are folded, the same computation is done once, and guest registers are
//! only written at the end of a block. `emit.rs` turns the graph into wasm.

use crate::registers::members;
use crate::{
    ALL_FLAGS, FLAGS, FLAGS_A, FLAGS_B, MAX_REGISTERS, Register, Set, TO_INTERPRETER,
    TO_INTERPRETER_FOR_ADDRESS, register,
};
use alloc::vec::Vec;
use core::ops::Range;
use guest::{Exit, LOWEST, NOWHERE, SLOT_SIZE, TABLE_SIZE};
use wasm::Type::{self, F32, F64, I32, I64, V128};
use wasm::{Immediate, Op, op};

/// Something that the code computes. Only valid within the block that made it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Value(pub(crate) u32);

impl Value {
    pub(crate) const NONE: Value = Value(u32::MAX);

    pub(crate) fn is_some(self) -> bool {
        self != Value::NONE
    }

    #[inline(always)]
    pub(crate) fn index(self) -> usize {
        self.0 as usize
    }
}

/// An address in guest memory: a 32-bit value plus a constant.
#[derive(Clone, Copy, Debug)]
pub struct Address {
    pub(crate) base: Value,
    pub(crate) offset: u32,
}

/// What an instruction does at an address, with so many bytes.
#[derive(Clone, Copy, Debug)]
pub enum Access {
    Read(u32),
    /// Also if it reads as well.
    Write(u32),
}

/// The bits of a page's rights, for [`Builder::lacks`].
pub const READ: i32 = 1;
pub const WRITE: i32 = 2;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub(crate) enum Kind {
    /// `bits` is the number, or its index in `wide` for `V128`.
    Constant,
    /// What the guest register `bits` held when the block began.
    Register,
    /// An instruction without effects.
    Pure,
    /// `a` if `c` is not zero, otherwise `b`.
    Select,
    /// A function of the emulator without effects. `bits` is its number.
    Call,
    /// The address of the CPU state plus `bits`.
    Place,
    /// What the program may do with page `a`.
    Rights,
    /// The entry for a far address that is `a` bytes behind the first one, see
    /// [`guest::SLOTS_OF_FAR`].
    Entry,
    /// Reads or writes guest memory at `a` plus `bits`.
    Memory,
    /// Reads or writes the CPU state at `bits`.
    State,
    Fence,
    /// Calls the emulator, see [`Assist`]. `bits` is the number of the assist. If there is a
    /// condition `b`, the result is `a` whenever that is 0.
    Assist,
    /// Leaves the region if `a` is not zero. `bits` is its number in `Builder::guards`.
    Guard,
}

impl Kind {
    /// Does it have to happen, and in the order of the program?
    #[inline(always)]
    pub fn has_effect(self) -> bool {
        self as u8 >= Kind::Memory as u8
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Node {
    pub kind: Kind,
    /// Of the result. For something without a result, it does not matter.
    pub ty: Type,
    /// How many computations are nested in this one at most.
    pub depth: u8,
    pub lane: u8,
    pub op: Op,
    pub a: Value,
    pub b: Value,
    pub c: Value,
    pub bits: u64,
}

impl Node {
    /// Without those of an assist, see [`Builder::operands`].
    pub fn operands(&self) -> impl Iterator<Item = Value> + use<> {
        [self.a, self.b, self.c].into_iter().filter(|value| value.is_some())
    }

    /// Does it change anything outside of translated code? What only reads can happen again.
    fn has_lasting_effect(&self) -> bool {
        match self.kind {
            Kind::Memory => self.b.is_some(),
            Kind::State => !self.has_result(),
            kind => kind.has_effect(),
        }
    }

    pub fn has_result(&self) -> bool {
        match self.kind {
            Kind::Memory | Kind::State => self.op.signature().returns.is_some(),
            Kind::Fence | Kind::Guard => false,
            _ => true,
        }
    }
}

/// An instruction that no rule set: there is none here.
const NO_OP: Op = Op(0);

/// Deeper computations are kept in a local, so that nothing here recurses too far.
pub(crate) const MAX_DEPTH: u8 = 24;

/// A function of the emulator that translated code can call. For [`Builder::call`], it must
/// not have any effect, and must not look at the CPU state.
#[derive(Clone, Copy, Debug)]
pub struct Helper {
    /// The name under which the emulator exports it.
    pub name: &'static str,
    pub takes: &'static [Type],
    pub returns: Type,
}

impl Helper {
    /// A function for [`Builder::assist`]. It gets the CPU state, a number, and three vectors,
    /// and returns a vector.
    pub const fn assist(name: &'static str) -> Helper {
        Helper { name, takes: &[I32, I32, V128, V128, V128], returns: V128 }
    }
}

/// What a node with the kind `Assist` calls.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Assist {
    /// An index of [`Translate::HELPERS`](crate::Translate).
    pub helper: u32,
    pub number: u32,
    pub operands: [Value; 3],
}

/// A place where the region can end in front of an instruction, so that the interpreter runs it.
#[derive(Clone, Debug)]
pub(crate) struct Guard {
    pub pc: u32,
    /// How many instructions of the block are in front of it.
    pub place: u32,
    /// The registers that got new contents since the guard before, in `Builder::snapshots`.
    pub writes: Range<u32>,
    /// Does nobody need the condition flags from here on?
    pub are_flags_dead: bool,
    /// Is it about addresses? Then the condition is an `i64`, and one of them is wrong if its upper
    /// half is not zero.
    pub is_about_address: bool,
    /// Is nothing in front of it that cannot be undone? Then the region leaves at the beginning of
    /// the block, and this can also check the registers that the block began with.
    pub is_first: bool,
    /// What the way out writes to the CPU state. `Registers` fills this in.
    pub stored: Set,
}

impl Guard {
    /// What stands for the interpreter in the set of registers of the way out.
    pub fn way(&self) -> usize {
        if self.is_about_address { TO_INTERPRETER_FOR_ADDRESS } else { TO_INTERPRETER }
    }
}

/// Addresses that the block has used, but that nobody has checked yet. As long as it only loads, there
/// is time for that: the interpreter can do everything again. So one guard is enough, and it comes
/// in front of the next effect.
struct Segment {
    /// It has no node yet.
    guard: Guard,
    condition: Value,
    /// Have checks been wrong about the place where the region leaves?
    is_doubted: bool,
}

/// What the builder knows about an address.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Known {
    Nothing,
    /// A program can have it.
    IsPossible,
    /// The same, as long as it is right about this register when the block begins.
    IfRegister(u8),
}

/// Writes the graph of one block after the other.
pub struct Builder {
    pub(crate) nodes: Vec<Node>,
    pub(crate) assists: Vec<Assist>,
    /// Which registers each node depends on, as they were when the block began.
    pub(crate) needs: Vec<Set>,
    /// Constants with 128 bits, and the lanes of shuffles.
    pub(crate) wide: Vec<u128>,
    /// Does any block need the usual mode? See [`Builder::expect_usual_mode`].
    pub(crate) needs_usual_mode: bool,
    /// Has the process far addresses, see [`guest::SLOTS_OF_FAR`]?
    pub(crate) has_far: bool,
    /// Does each access look at what the program may do with the page, see [`guest::memory_mode::RIGHTS`]?
    pub(crate) checks_rights: bool,
    registers: &'static [Register],

    // --- The current block ---
    start: u32,
    /// What each register holds now, or `NONE` if the block has not used it.
    pub(crate) current: [Value; MAX_REGISTERS],
    pub(crate) written: Set,
    /// What effects and the end of the block need.
    pub(crate) needed: Set,
    /// The condition of a branch, or the address of a jump.
    pub(crate) end_value: Value,
    /// Why the block leaves translated code, and where the program goes on.
    pub(crate) exit: Option<(Exit, u32)>,
    /// The guards of all blocks, and what is new at each of them.
    pub(crate) guards: Vec<Guard>,
    pub(crate) snapshots: Vec<(u8, Value)>,
    /// The registers that were written since the last guard, and all that are in a snapshot.
    fresh: Set,
    pub(crate) committed: Set,
    /// The current instruction: its address, how many are in front of it in the block, whether
    /// somebody still needs the flags from before, and whether checks have been wrong about its
    /// address, see `doubts.rs`.
    here: (u32, u32),
    are_flags_dead: bool,
    is_doubted: bool,
    /// The same for the first instruction of the block.
    beginning: (u32, bool, bool),
    /// Has the block done anything that nobody can undo?
    has_effects: bool,
    segment: Option<Segment>,

    // --- What is known about addresses ---
    /// For each node.
    known_addresses: Vec<Known>,
    /// The registers that have an address that a program can have when the block begins, and those
    /// where that made a difference.
    checked: Set,
    pub(crate) relied_on: Set,
    /// The registers that somebody has to look at when the block begins, and those that do not have
    /// to be addresses then.
    pub(crate) unchecked: Set,
    doubted: Set,

    /// Finds a node that already exists, by a hash of its contents.
    known: [u32; KNOWN],
    /// Results of [`Builder::reverse_bits`], and what they were made from.
    reversed: Vec<(Value, Value)>,
}

const KNOWN: usize = 256;

impl Builder {
    pub(crate) fn new(registers: &'static [Register]) -> Builder {
        assert!(registers.len() <= TO_INTERPRETER_FOR_ADDRESS);
        Builder {
            nodes: Vec::new(),
            assists: Vec::new(),
            needs: Vec::new(),
            wide: Vec::new(),
            needs_usual_mode: false,
            has_far: false,
            checks_rights: false,
            registers,
            start: 0,
            current: [Value::NONE; MAX_REGISTERS],
            written: 0,
            needed: 0,
            end_value: Value::NONE,
            exit: None,
            guards: Vec::new(),
            snapshots: Vec::new(),
            fresh: 0,
            committed: 0,
            here: (0, 0),
            are_flags_dead: false,
            is_doubted: false,
            beginning: (0, false, false),
            has_effects: false,
            segment: None,
            known_addresses: Vec::new(),
            checked: 0,
            relied_on: 0,
            unchecked: 0,
            doubted: 0,
            known: [0; KNOWN],
            reversed: Vec::new(),
        }
    }

    /// Forgets all blocks.
    pub(crate) fn restart(&mut self) {
        self.nodes.clear();
        self.assists.clear();
        self.needs.clear();
        self.known_addresses.clear();
        self.guards.clear();
        self.snapshots.clear();
        self.wide.clear();
        self.needs_usual_mode = false;
        self.known = [0; KNOWN];
        self.begin_block(0, 0);
    }

    /// `checked` are the registers that have an address that a program can have. Those in
    /// `doubted` perhaps have none, although the block uses them as if they had.
    pub(crate) fn begin_block(&mut self, checked: Set, doubted: Set) {
        self.start = self.nodes.len() as u32;
        self.current = [Value::NONE; MAX_REGISTERS];
        self.written = 0;
        self.needed = 0;
        self.end_value = Value::NONE;
        self.exit = None;
        self.fresh = 0;
        self.committed = 0;
        self.checked = checked;
        self.relied_on = 0;
        self.unchecked = 0;
        self.doubted = doubted;
        self.has_effects = false;
        self.segment = None;
        self.reversed.clear();
    }

    /// Has to be called before each instruction.
    pub(crate) fn begin_instruction(
        &mut self,
        pc: u32,
        place: u32,
        are_flags_dead: bool,
        is_doubted: bool,
    ) {
        self.here = (pc, place);
        self.are_flags_dead = are_flags_dead;
        self.is_doubted = is_doubted;
        if place == 0 {
            self.beginning = (pc, are_flags_dead, is_doubted);
        }
    }

    /// The number of the first node of this block.
    pub(crate) fn block_start(&self) -> u32 {
        self.start
    }

    // --- Nodes --------------------------------------------------------------------

    #[inline(always)]
    pub(crate) fn node(&self, value: Value) -> &Node {
        &self.nodes[value.index()]
    }

    pub fn type_of(&self, value: Value) -> Type {
        self.node(value).ty
    }

    /// Everything that a node uses.
    pub(crate) fn operands(&self, node: &Node) -> impl Iterator<Item = Value> + use<> {
        let others = match node.kind {
            Kind::Assist => self.assists[node.bits as usize].operands,
            _ => [Value::NONE; 3],
        };
        node.operands().chain(others.into_iter().filter(|value| value.is_some()))
    }

    fn push(&mut self, mut node: Node) -> Value {
        if node.has_lasting_effect() {
            self.end_segment();
            self.has_effects = true;
        }
        let mut needs = if node.kind == Kind::Register { 1 << node.bits } else { 0 };
        let mut depth = 0;
        for operand in self.operands(&node) {
            debug_assert!(operand.0 >= self.start, "a value of another block");
            needs |= self.needs[operand.index()];
            let operand = self.node(operand);
            // What is kept in a local does not nest any further.
            if !operand.kind.has_effect() && operand.depth < MAX_DEPTH {
                depth = depth.max(operand.depth);
            }
        }
        node.depth = depth + 1;
        self.nodes.push(node);
        self.needs.push(needs);
        self.known_addresses.push(Known::Nothing);
        if node.kind.has_effect() {
            self.needed |= needs;
        }
        Value(self.nodes.len() as u32 - 1)
    }

    /// Adds a node without effects, or finds the same one.
    fn find_or_push(&mut self, node: Node) -> Value {
        if let Some(known) = self.find(&node) {
            return known;
        }
        let value = self.push(node);
        self.known[Self::place(&node)] = value.0;
        value
    }

    /// Finds the same node. Now and then, it misses one.
    fn find(&self, node: &Node) -> Option<Value> {
        let known = self.known[Self::place(node)];
        if known < self.start {
            return None;
        }
        let other = self.nodes.get(known as usize)?;
        let is_same = (other.kind, other.ty, other.op, other.lane)
            == (node.kind, node.ty, node.op, node.lane)
            && (other.a, other.b, other.c, other.bits) == (node.a, node.b, node.c, node.bits);
        is_same.then_some(Value(known))
    }

    /// Where a node is in `known`.
    fn place(node: &Node) -> usize {
        let hash = (node.bits ^ (node.bits >> 32)) as u32
            ^ node.a.0.wrapping_mul(0x9E37_79B1)
            ^ node.b.0.wrapping_mul(0x85EB_CA77)
            ^ node.c.0.wrapping_mul(0xC2B2_AE3D)
            ^ (node.op.0 as u32) << 3
            ^ (node.kind as u32) << 17
            ^ (node.ty as u32) << 21
            ^ (node.lane as u32) << 9;
        (hash.wrapping_mul(0x9E37_79B1) >> 24) as usize % KNOWN
    }

    fn simple(kind: Kind, ty: Type) -> Node {
        Node {
            kind,
            ty,
            depth: 0,
            lane: 0,
            op: NO_OP,
            a: Value::NONE,
            b: Value::NONE,
            c: Value::NONE,
            bits: 0,
        }
    }

    // --- Constants ------------------------------------------------------------------

    fn constant_of(&mut self, ty: Type, bits: u64) -> Value {
        self.find_or_push(Node { bits, ..Self::simple(Kind::Constant, ty) })
    }

    pub fn i32(&mut self, n: i32) -> Value {
        self.constant_of(I32, n as u32 as u64)
    }

    pub fn i64(&mut self, n: i64) -> Value {
        self.constant_of(I64, n as u64)
    }

    /// A constant of the same type as another value, which is `I32` or `I64`.
    pub fn like(&mut self, other: Value, n: i64) -> Value {
        if self.type_of(other) == I32 { self.i32(n as i32) } else { self.i64(n) }
    }

    pub fn f32(&mut self, n: f32) -> Value {
        self.constant_of(F32, n.to_bits() as u64)
    }

    pub fn f64(&mut self, n: f64) -> Value {
        self.constant_of(F64, n.to_bits())
    }

    pub fn v128(&mut self, n: u128) -> Value {
        let index = self.wide_index(n);
        self.constant_of(V128, index)
    }

    fn wide_index(&mut self, n: u128) -> u64 {
        let index = self.wide.iter().position(|wide| *wide == n).unwrap_or_else(|| {
            self.wide.push(n);
            self.wide.len() - 1
        });
        index as u64
    }

    /// The number, if this is an integer that is already known.
    pub fn constant(&self, value: Value) -> Option<u64> {
        let node = self.node(value);
        (node.kind == Kind::Constant && matches!(node.ty, I32 | I64)).then_some(node.bits)
    }

    fn is_constant(&self, value: Value, n: u64) -> bool {
        self.constant(value) == Some(n)
    }

    /// The same as [`Builder::constant`], for 128 bits.
    pub fn wide_constant(&self, value: Value) -> Option<u128> {
        let node = self.node(value);
        (node.kind == Kind::Constant && node.ty == V128).then(|| self.wide[node.bits as usize])
    }

    // --- Guest registers --------------------------------------------------------------

    /// What a guest register holds. See [`Translate::REGISTERS`](crate::Translate).
    pub fn get(&mut self, register: usize) -> Value {
        if self.current[register] == Value::NONE {
            let ty = self::register(self.registers, register).ty;
            let node = Node { bits: register as u64, ..Self::simple(Kind::Register, ty) };
            let value = self.find_or_push(node);
            self.current[register] = value;
            if self.checked >> register & 1 != 0 {
                self.known_addresses[value.index()] = Known::IfRegister(register as u8);
            }
        }
        self.current[register]
    }

    /// Writes a guest register. An `i32` in an `I64` register clears the upper half.
    pub fn set(&mut self, register: usize, value: Value) {
        let ty = self::register(self.registers, register).ty;
        let value = if ty == I64 { self.extend_u(value) } else { value };
        debug_assert_eq!(self.type_of(value), ty, "register {register}");
        self.current[register] = value;
        self.written |= 1 << register;
        self.fresh |= 1 << register;
    }

    /// Sets the condition flags, as what they follow from. What `kind` means is up to the
    /// architecture, except that 0 is not possible. Nothing is computed until somebody
    /// needs a flag.
    pub fn set_flags(&mut self, kind: u32, a: Value, b: Value) {
        debug_assert!(kind != 0);
        let kind = self.i64(kind as i64);
        self.set_flags_from(kind, a, b);
    }

    /// The same for flags that only follow from one number.
    pub fn set_flags_from_one(&mut self, kind: u32, a: Value) {
        let zero = self.i64(0);
        self.set_flags(kind, a, zero);
        // It does not matter what the CPU state has there.
        self.written &= !(1 << FLAGS_B);
        self.fresh &= !(1 << FLAGS_B);
    }

    /// The same with a kind that depends on something, see [`Builder::select`].
    pub fn set_flags_from(&mut self, kind: Value, a: Value, b: Value) {
        self.set(FLAGS, kind);
        self.set(FLAGS_A, a);
        self.set(FLAGS_B, b);
    }

    /// What the condition flags follow from: the kind, and two numbers. All are `i64`. Often,
    /// the kind is a constant. If it can be 0, the flags are in the CPU state.
    pub fn flags(&mut self) -> (Value, Value, Value) {
        (self.get(FLAGS), self.get(FLAGS_A), self.get(FLAGS_B))
    }

    /// Says what a register is known to hold when the block begins.
    pub(crate) fn assume(&mut self, register: usize, value: Value) {
        self.current[register] = value;
    }

    // --- Ways out ------------------------------------------------------------------------

    /// If this `i32` is not zero, the region ends in front of the current instruction. All
    /// registers are as they were then, and the interpreter runs the instruction. A rule has to
    /// call this before it does anything else.
    pub fn leave_here_if(&mut self, condition: Value) {
        if !self.is_constant(condition, 0) {
            self.end_segment();
            let guard = self.guard_here();
            self.push_guard(guard, condition);
        }
    }

    fn push_guard(&mut self, guard: Guard, condition: Value) {
        self.guards.push(guard);
        let bits = self.guards.len() as u64 - 1;
        self.push(Node { a: condition, bits, ..Self::simple(Kind::Guard, I32) });
    }

    /// A guard that leaves in front of the current instruction.
    fn guard_here(&mut self) -> Guard {
        let (pc, place) = self.here;
        let first = self.snapshots.len() as u32;
        // The flags stay fresh if this one does not need them.
        let taken = self.fresh & if self.are_flags_dead { !ALL_FLAGS } else { !0 };
        for register in members(taken) {
            let value = self.current[register];
            self.needed |= self.needs[value.index()];
            self.snapshots.push((register as u8, value));
        }
        self.fresh &= !taken;
        self.committed |= taken;
        Guard {
            pc,
            place,
            writes: first..self.snapshots.len() as u32,
            are_flags_dead: self.are_flags_dead,
            is_about_address: false,
            is_first: false,
            stored: 0,
        }
    }

    /// Starts to collect addresses.
    fn begin_segment(&mut self) {
        let (pc, are_flags_dead, is_doubted) = self.beginning;
        let guard = if self.has_effects {
            Guard { is_about_address: true, ..self.guard_here() }
        } else {
            let end = self.snapshots.len() as u32;
            Guard {
                pc,
                place: 0,
                writes: end..end,
                are_flags_dead,
                is_about_address: true,
                is_first: true,
                stored: 0,
            }
        };
        let is_doubted = if self.has_effects { self.is_doubted } else { is_doubted };
        let condition = self.i64(0);
        self.segment = Some(Segment { guard, condition, is_doubted });
    }

    /// Checks the addresses that were used since the last effect.
    pub(crate) fn end_segment(&mut self) {
        if let Some(Segment { guard, condition, .. }) = self.segment.take() {
            self.push_guard(guard, condition);
        }
    }

    /// Have checks been wrong about the place where the region would leave because of an address?
    fn has_doubts(&self) -> bool {
        match &self.segment {
            Some(segment) => segment.is_doubted,
            None if self.has_effects => self.is_doubted,
            None => self.beginning.2,
        }
    }

    /// Makes sure that this `i64` is an address that a program can have. If it is a null pointer
    /// or has more than 32 bits, the region ends in front of the current instruction or a bit
    /// earlier, and the interpreter finds out what happens. A rule has to call this for everything
    /// that it accesses, before it does anything else. Asking twice costs nothing, and small
    /// distances to an address that is right do not matter.
    ///
    /// The check itself comes later, see [`Segment`]. Only what a register holds since the block
    /// began is checked there, all registers at once.
    pub fn check_address(&mut self, address: Value) {
        let root = self.without_distance(address);
        if self.has_checked(root) {
            return;
        }
        match self.register_of(root) {
            Some(register) if self.doubted >> register & 1 == 0 => self.unchecked |= 1 << register,
            _ => self.check_here(root),
        }
        self.known_addresses[root.index()] = Known::IsPossible;
    }

    /// The same for the sum of two numbers, if nobody can see which one is the address and which
    /// one the distance. Compilers usually put the address first. If one of the two can be an
    /// address, a mistake in the other one goes unnoticed.
    pub fn check_sum(&mut self, base: Value, index: Value) {
        let [a, b] = [base, index].map(|value| self.without_distance(value));
        if self.has_checked(a) || self.has_checked(b) {
            return;
        }
        // At first, this counts on one of them. When that was wrong, only the sum helps.
        let has_doubts = |value| {
            self.register_of(value).is_some_and(|register| self.doubted >> register & 1 != 0)
        };
        match [a, b].into_iter().find(|value| !has_doubts(*value)) {
            Some(value) if !self.has_doubts() => self.check_address(value),
            _ => {
                let sum = self.op(op::I64_ADD, &[base, index]);
                if !self.has_checked(sum) {
                    self.check_here(sum);
                    self.known_addresses[sum.index()] = Known::IsPossible;
                }
            }
        }
    }

    /// Is this known to be an address that a program can have?
    fn has_checked(&mut self, root: Value) -> bool {
        match self.known_addresses[root.index()] {
            Known::IsPossible => true,
            Known::IfRegister(register) => {
                self.relied_on |= 1 << register;
                true
            }
            Known::Nothing => self.constant(root).is_some_and(is_possible),
        }
    }

    /// The register that has held this value since the block began.
    fn register_of(&self, value: Value) -> Option<u64> {
        let node = self.node(value);
        (node.kind == Kind::Register).then_some(node.bits)
    }

    /// If this value is what a register held when the block began plus a constant, returns the constant.
    pub fn distance_from(&self, register: usize, mut value: Value) -> Option<i64> {
        let mut distance = 0i64;
        loop {
            if self.register_of(value) == Some(register as u64) {
                return Some(distance);
            }
            let node = self.node(value);
            let is_sum = node.kind == Kind::Pure && node.op == op::I64_ADD;
            distance =
                distance.wrapping_add(is_sum.then(|| self.constant(node.b)).flatten()? as i64);
            value = node.a;
        }
    }

    /// Leaves in front of the next effect if no program can have this address. If that was wrong
    /// before, this ignores the upper byte like the CPU, and the interpreter finds an error each time.
    fn check_here(&mut self, address: Value) {
        if self.segment.is_none() {
            self.begin_segment();
        }
        let mut address = address;
        if self.has_doubts() {
            let bits = self.i64(8);
            address = self.op(op::I64_SHL, &[address, bits]);
            address = self.op(op::I64_SHR_U, &[address, bits]);
        }
        // For null pointers, the subtraction wraps around.
        let lowest = self.i64(LOWEST as i64);
        let distance = self.op(op::I64_SUB, &[address, lowest]);
        if let Some(Segment { condition, .. }) = self.segment {
            let condition = self.op(op::I64_OR, &[condition, distance]);
            self.segment.as_mut().expect("it has just begun").condition = condition;
        }
    }

    /// Says that this is an address that a program can have, so that nobody checks it.
    pub fn trust(&mut self, address: Value) {
        self.known_addresses[address.index()] = Known::IsPossible;
    }

    /// Looks through additions of small constants.
    fn without_distance(&self, mut address: Value) -> Value {
        loop {
            let node = self.node(address);
            let is_sum = node.kind == Kind::Pure && node.op == op::I64_ADD;
            match is_sum.then(|| self.constant(node.b)).flatten() {
                Some(distance) if is_small(distance) => address = node.a,
                _ => return address,
            }
        }
    }

    /// Does this register have an address that a program can have, at the end of the block? If that
    /// is only right because another register has one at the beginning, says which.
    pub(crate) fn is_checked(&self, register: usize) -> Option<Option<u8>> {
        let value = self.current[register];
        if value == Value::NONE {
            return (self.checked >> register & 1 != 0).then_some(Some(register as u8));
        }
        let root = self.without_distance(value);
        match self.known_addresses[root.index()] {
            Known::Nothing => self.constant(root).is_some_and(is_possible).then_some(None),
            Known::IsPossible => Some(None),
            Known::IfRegister(register) => Some(Some(register)),
        }
    }

    // --- Computations -------------------------------------------------------------------

    /// Any instruction without effects.
    pub fn op(&mut self, op: Op, operands: &[Value]) -> Value {
        self.lane_op(op, 0, operands)
    }

    /// Any instruction without effects that has the number of a lane.
    pub fn lane_op(&mut self, op: Op, lane: u8, operands: &[Value]) -> Value {
        let signature = op.signature();
        debug_assert!(!matches!(signature.immediate, Immediate::Memory | Immediate::MemoryLane));
        debug_assert_eq!(signature.takes.len(), operands.len(), "{op:?}");
        for (i, operand) in operands.iter().enumerate() {
            debug_assert_eq!(signature.takes[i], self.type_of(*operand), "operand {i} of {op:?}");
        }
        if let Some(known) = self.look_through(op, lane, operands) {
            return known;
        }
        let operand = |i: usize| operands.get(i).copied().unwrap_or(Value::NONE);
        self.find_or_push(Node {
            op,
            lane,
            a: operand(0),
            b: operand(1),
            c: operand(2),
            ..Self::simple(Kind::Pure, signature.returns.unwrap_or(I32))
        })
    }

    /// Reads a lane of a vector without the vector, if the lane was written before. Code with
    /// scalar floating point numbers does that all the time.
    fn look_through(&mut self, op: Op, lane: u8, operands: &[Value]) -> Option<Value> {
        use op::*;
        let (replace, splat) = match op {
            F64X2_EXTRACT_LANE | I64X2_EXTRACT_LANE => {
                ([F64X2_REPLACE_LANE, I64X2_REPLACE_LANE], [F64X2_SPLAT, I64X2_SPLAT])
            }
            F32X4_EXTRACT_LANE | I32X4_EXTRACT_LANE => {
                ([F32X4_REPLACE_LANE, I32X4_REPLACE_LANE], [F32X4_SPLAT, I32X4_SPLAT])
            }
            _ => return None,
        };
        let returns = op.signature().returns?;
        if let Some(n) = self.wide_constant(operands[0]) {
            let bits = if matches!(returns, I64 | F64) { 64 } else { 32 };
            let n = (n >> (lane as u32 * bits)) as u64 & u64::MAX >> (64 - bits);
            return Some(self.constant_of(returns, n));
        }
        let node = *self.node(operands[0]);
        if node.kind != Kind::Pure {
            return None;
        }
        let value = if splat.contains(&node.op) {
            node.a
        } else if replace.contains(&node.op) {
            if node.lane != lane {
                return Some(self.lane_op(op, lane, &[node.a]));
            }
            node.b
        } else {
            return None;
        };
        Some(match returns {
            I32 | I64 => self.to_bits(value),
            _ => self.to_float(value),
        })
    }

    /// The bits of a floating point number. An integer stays what it is.
    pub fn to_bits(&mut self, a: Value) -> Value {
        let node = *self.node(a);
        let (ty, op, back) = match node.ty {
            F64 => (I64, op::I64_REINTERPRET_F64, op::F64_REINTERPRET_I64),
            F32 => (I32, op::I32_REINTERPRET_F32, op::F32_REINTERPRET_I32),
            _ => return a,
        };
        match node.kind {
            Kind::Constant => self.constant_of(ty, node.bits),
            Kind::Pure if node.op == back => node.a,
            Kind::Pure if node.op == op::F64X2_EXTRACT_LANE => {
                self.lane_op(op::I64X2_EXTRACT_LANE, node.lane, &[node.a])
            }
            Kind::Pure if node.op == op::F32X4_EXTRACT_LANE => {
                self.lane_op(op::I32X4_EXTRACT_LANE, node.lane, &[node.a])
            }
            _ => self.op(op, &[a]),
        }
    }

    /// The floating point number with these bits. A number like that stays what it is.
    pub fn to_float(&mut self, a: Value) -> Value {
        let node = *self.node(a);
        let (ty, op, back) = match node.ty {
            I64 => (F64, op::F64_REINTERPRET_I64, op::I64_REINTERPRET_F64),
            I32 => (F32, op::F32_REINTERPRET_I32, op::I32_REINTERPRET_F32),
            _ => return a,
        };
        match node.kind {
            Kind::Constant => self.constant_of(ty, node.bits),
            Kind::Pure if node.op == back => node.a,
            Kind::Pure if node.op == op::I64X2_EXTRACT_LANE => {
                self.lane_op(op::F64X2_EXTRACT_LANE, node.lane, &[node.a])
            }
            Kind::Pure if node.op == op::I32X4_EXTRACT_LANE => {
                self.lane_op(op::F32X4_EXTRACT_LANE, node.lane, &[node.a])
            }
            _ => self.op(op, &[a]),
        }
    }

    /// `lanes` has the number of a byte in each byte, the first one lowest: 0 to 15 are
    /// from `a`, 16 to 31 from `b`.
    pub fn shuffle(&mut self, a: Value, b: Value, lanes: u128) -> Value {
        let bits = self.wide_index(lanes);
        self.find_or_push(Node {
            op: op::I8X16_SHUFFLE,
            a,
            b,
            bits,
            ..Self::simple(Kind::Pure, V128)
        })
    }

    /// `a` if the condition is not zero, otherwise `b`.
    pub fn select(&mut self, condition: Value, a: Value, b: Value) -> Value {
        debug_assert_eq!(self.type_of(a), self.type_of(b));
        if a == b {
            return a;
        }
        if let Some(condition) = self.constant(condition) {
            return if condition != 0 { a } else { b };
        }
        let ty = self.type_of(a);
        if ty == I32 {
            // A condition is already 0 or 1.
            if self.is_constant(a, 1) && self.is_constant(b, 0) && self.is_boolean(condition) {
                return condition;
            }
            if self.is_constant(a, 0) && self.is_constant(b, 1) {
                return self.eqz(condition);
            }
            if self.is_boolean(condition) && self.is_boolean(a) && self.is_boolean(b) {
                // `a && b` and so on. The browser turns these into fewer instructions.
                if self.is_constant(b, 0) {
                    return self.and(condition, a);
                }
                if self.is_constant(a, 1) {
                    return self.or(condition, b);
                }
                if self.is_constant(a, 0) || self.is_constant(b, 1) {
                    let opposite = self.eqz(condition);
                    return if self.is_constant(a, 0) {
                        self.and(opposite, b)
                    } else {
                        self.or(opposite, a)
                    };
                }
            }
        }
        self.find_or_push(Node { a, b, c: condition, ..Self::simple(Kind::Select, ty) })
    }

    /// The condition and both values, if this is a [`Builder::select`].
    pub fn as_select(&self, value: Value) -> Option<(Value, Value, Value)> {
        let node = self.node(value);
        (node.kind == Kind::Select).then_some((node.c, node.a, node.b))
    }

    /// The instruction that computes or loads a value, and its operands. The latter may be
    /// fewer than three, as the instruction says.
    pub fn origin(&self, value: Value) -> Option<(Op, [Value; 3])> {
        let node = self.node(value);
        let has_op = matches!(node.kind, Kind::Pure | Kind::Memory);
        has_op.then_some((node.op, [node.a, node.b, node.c]))
    }

    /// The number of the lane that such an instruction reads or writes.
    pub fn lane_of(&self, value: Value) -> u8 {
        self.node(value).lane
    }

    /// The operands and lanes, if this is a [`Builder::shuffle`].
    pub fn as_shuffle(&self, value: Value) -> Option<(Value, Value, u128)> {
        let node = self.node(value);
        let is_shuffle = node.kind == Kind::Pure && node.op == op::I8X16_SHUFFLE;
        is_shuffle.then(|| (node.a, node.b, self.wide[node.bits as usize]))
    }

    /// Calls a function of the emulator. `helper` is an index of
    /// [`Translate::HELPERS`](crate::Translate).
    pub fn call(&mut self, helper: usize, returns: Type, arguments: &[Value]) -> Value {
        let argument = |i: usize| arguments.get(i).copied().unwrap_or(Value::NONE);
        self.find_or_push(Node {
            a: argument(0),
            b: argument(1),
            c: argument(2),
            bits: helper as u64,
            ..Self::simple(Kind::Call, returns)
        })
    }

    /// Calls a [`Helper::assist`], for what wasm has no instruction for. `number` is usually
    /// the instruction. An operand that is not a vector becomes all lanes of one, and a result
    /// that is not one is the first lane. Without all three operands, the rest is 0.
    ///
    /// The function may change the CPU state, but not the registers in it. So this is never
    /// left out, and happens in the order of the program.
    pub fn assist(&mut self, helper: usize, returns: Type, number: u32, on: &[Value]) -> Value {
        self.push_assist(helper, returns, number, on, None)
    }

    /// `usual`, but if the condition is not zero, the result of [`Builder::assist`].
    pub fn assist_if(
        &mut self,
        condition: Value,
        usual: Value,
        helper: usize,
        number: u32,
        on: &[Value],
    ) -> Value {
        let returns = self.type_of(usual);
        match self.constant(condition) {
            Some(0) => usual,
            Some(_) => self.assist(helper, returns, number, on),
            None => self.push_assist(helper, returns, number, on, Some((usual, condition))),
        }
    }

    fn push_assist(
        &mut self,
        helper: usize,
        ty: Type,
        number: u32,
        on: &[Value],
        usual: Option<(Value, Value)>,
    ) -> Value {
        let mut operands = [Value::NONE; 3];
        operands[..on.len()].copy_from_slice(on);
        self.assists.push(Assist { helper: helper as u32, number, operands });
        let bits = self.assists.len() as u64 - 1;
        let (a, b) = usual.unwrap_or((Value::NONE, Value::NONE));
        self.push(Node { a, b, bits, ..Self::simple(Kind::Assist, ty) })
    }

    /// The region only runs in the usual mode, see [`Mode`](crate::Mode). It checks that once,
    /// where it begins.
    pub fn expect_usual_mode(&mut self) {
        self.needs_usual_mode = true;
    }

    /// Is this always 0 or 1?
    pub(crate) fn is_boolean(&self, value: Value) -> bool {
        let node = self.node(value);
        match node.kind {
            Kind::Constant => node.bits <= 1,
            Kind::Pure => match node.op {
                op::I32_AND | op::I32_OR | op::I32_XOR => {
                    self.is_boolean(node.a) && self.is_boolean(node.b)
                }
                other => other.0 >= op::I32_EQZ.0 && other.0 <= op::F64_GE.0,
            },
            Kind::Select => self.is_boolean(node.a) && self.is_boolean(node.b),
            _ => false,
        }
    }

    /// Are the upper 32 bits of an `I64` always zero?
    fn is_short(&self, value: Value) -> bool {
        let node = self.node(value);
        match node.kind {
            Kind::Constant => node.bits >> 32 == 0,
            Kind::Memory | Kind::State => matches!(
                node.op,
                op::I64_LOAD32_U
                    | op::I64_LOAD16_U
                    | op::I64_LOAD8_U
                    | op::I64_ATOMIC_LOAD32_U
                    | op::I64_ATOMIC_LOAD16_U
                    | op::I64_ATOMIC_LOAD8_U
            ),
            Kind::Pure => match node.op {
                op::I64_EXTEND_I32_U | op::I64_CLZ | op::I64_CTZ | op::I64_POPCNT => true,
                op::I64_AND => self.is_short(node.a) || self.is_short(node.b),
                op::I64_SHR_U => self.constant(node.b).is_some_and(|n| n & 63 >= 32),
                _ => false,
            },
            _ => false,
        }
    }

    fn unary(&mut self, op: Op, a: Value) -> Value {
        self.op(op, &[a])
    }

    fn binary(&mut self, op: Op, a: Value, b: Value) -> Value {
        self.op(op, &[a, b])
    }

    /// Folds constants. Both operands have type `ty`.
    fn fold(
        &mut self,
        ty: Type,
        a: Value,
        b: Value,
        f64: fn(u64, u64) -> u64,
        f32: fn(u32, u32) -> u32,
    ) -> Option<Value> {
        let (a, b) = (self.constant(a)?, self.constant(b)?);
        Some(match ty {
            I32 => self.i32(f32(a as u32, b as u32) as i32),
            _ => self.i64(f64(a, b) as i64),
        })
    }

    pub fn add(&mut self, a: Value, b: Value) -> Value {
        let ty = self.type_of(a);
        if let Some(folded) = self.fold(ty, a, b, u64::wrapping_add, u32::wrapping_add) {
            return folded;
        }
        let (a, b) = if self.constant(a).is_some() { (b, a) } else { (a, b) };
        if let Some(n) = self.constant(b) {
            if n == 0 {
                return a;
            }
            // (x + 8) + 8 is x + 16.
            let inner = *self.node(a);
            if inner.kind == Kind::Pure
                && matches!(inner.op, op::I32_ADD | op::I64_ADD)
                && let Some(m) = self.constant(inner.b)
            {
                let sum = self.like(a, n.wrapping_add(m) as i64);
                return self.add(inner.a, sum);
            }
        }
        self.binary(if ty == I32 { op::I32_ADD } else { op::I64_ADD }, a, b)
    }

    pub fn sub(&mut self, a: Value, b: Value) -> Value {
        let ty = self.type_of(a);
        if a == b {
            return self.like(a, 0);
        }
        if let Some(n) = self.constant(b) {
            let minus = self.like(a, (n as i64).wrapping_neg());
            return self.add(a, minus);
        }
        self.binary(if ty == I32 { op::I32_SUB } else { op::I64_SUB }, a, b)
    }

    /// `a - b`, if the code has computed it before.
    pub fn find_sub(&mut self, a: Value, b: Value) -> Option<Value> {
        let ty = self.type_of(a);
        let (add, sub) =
            if ty == I32 { (op::I32_ADD, op::I32_SUB) } else { (op::I64_ADD, op::I64_SUB) };
        let (op, b) = match self.constant(b) {
            Some(0) => return Some(a),
            Some(n) => (add, self.like(a, (n as i64).wrapping_neg())),
            None => (sub, b),
        };
        self.find(&Node { op, a, b, ..Self::simple(Kind::Pure, ty) })
    }

    /// Adds a constant.
    pub fn add_constant(&mut self, a: Value, n: i64) -> Value {
        let n = self.like(a, n);
        self.add(a, n)
    }

    pub fn mul(&mut self, a: Value, b: Value) -> Value {
        let ty = self.type_of(a);
        if let Some(folded) = self.fold(ty, a, b, u64::wrapping_mul, u32::wrapping_mul) {
            return folded;
        }
        self.binary(if ty == I32 { op::I32_MUL } else { op::I64_MUL }, a, b)
    }

    pub fn and(&mut self, a: Value, b: Value) -> Value {
        let ty = self.type_of(a);
        if let Some(folded) = self.fold(ty, a, b, |a, b| a & b, |a, b| a & b) {
            return folded;
        }
        let (a, b) = if self.constant(a).is_some() { (b, a) } else { (a, b) };
        if a == b {
            return a;
        }
        if let Some(n) = self.constant(b) {
            let all = if ty == I32 { u32::MAX as u64 } else { u64::MAX };
            if n == 0 {
                return b;
            }
            if n == all || (ty == I64 && n == u32::MAX as u64 && self.is_short(a)) {
                return a;
            }
        }
        self.binary(if ty == I32 { op::I32_AND } else { op::I64_AND }, a, b)
    }

    pub fn or(&mut self, a: Value, b: Value) -> Value {
        let ty = self.type_of(a);
        if let Some(folded) = self.fold(ty, a, b, |a, b| a | b, |a, b| a | b) {
            return folded;
        }
        let (a, b) = if self.constant(a).is_some() { (b, a) } else { (a, b) };
        if a == b || self.is_constant(b, 0) {
            return a;
        }
        self.binary(if ty == I32 { op::I32_OR } else { op::I64_OR }, a, b)
    }

    pub fn xor(&mut self, a: Value, b: Value) -> Value {
        let ty = self.type_of(a);
        if let Some(folded) = self.fold(ty, a, b, |a, b| a ^ b, |a, b| a ^ b) {
            return folded;
        }
        if a == b {
            return self.like(a, 0);
        }
        let (a, b) = if self.constant(a).is_some() { (b, a) } else { (a, b) };
        if self.is_constant(b, 0) {
            return a;
        }
        self.binary(if ty == I32 { op::I32_XOR } else { op::I64_XOR }, a, b)
    }

    /// All bits inverted.
    pub fn not(&mut self, a: Value) -> Value {
        let ones = self.like(a, -1);
        self.xor(a, ones)
    }

    /// Shifts by a value of the same type. Only its lowest 5 or 6 bits count.
    pub fn shl(&mut self, a: Value, by: Value) -> Value {
        self.shift(op::I32_SHL, op::I64_SHL, a, by, u64::wrapping_shl, u32::wrapping_shl)
    }

    pub fn shr_u(&mut self, a: Value, by: Value) -> Value {
        self.shift(op::I32_SHR_U, op::I64_SHR_U, a, by, u64::wrapping_shr, u32::wrapping_shr)
    }

    pub fn shr_s(&mut self, a: Value, by: Value) -> Value {
        self.shift(
            op::I32_SHR_S,
            op::I64_SHR_S,
            a,
            by,
            |a, by| (a as i64).wrapping_shr(by) as u64,
            |a, by| (a as i32).wrapping_shr(by) as u32,
        )
    }

    pub fn rotr(&mut self, a: Value, by: Value) -> Value {
        self.shift(
            op::I32_ROTR,
            op::I64_ROTR,
            a,
            by,
            |a, by| a.rotate_right(by & 63),
            |a, by| a.rotate_right(by & 31),
        )
    }

    fn shift(
        &mut self,
        op32: Op,
        op64: Op,
        a: Value,
        by: Value,
        f64: fn(u64, u32) -> u64,
        f32: fn(u32, u32) -> u32,
    ) -> Value {
        let ty = self.type_of(a);
        if let Some(by) = self.constant(by) {
            let by = by as u32 & if ty == I32 { 31 } else { 63 };
            if by == 0 {
                return a;
            }
            if let Some(a) = self.constant(a) {
                return match ty {
                    I32 => self.i32(f32(a as u32, by) as i32),
                    _ => self.i64(f64(a, by) as i64),
                };
            }
        }
        self.binary(if ty == I32 { op32 } else { op64 }, a, by)
    }

    pub fn shl_by(&mut self, a: Value, by: u32) -> Value {
        let by = self.like(a, by as i64);
        self.shl(a, by)
    }

    pub fn shr_u_by(&mut self, a: Value, by: u32) -> Value {
        let by = self.like(a, by as i64);
        self.shr_u(a, by)
    }

    pub fn shr_s_by(&mut self, a: Value, by: u32) -> Value {
        let by = self.like(a, by as i64);
        self.shr_s(a, by)
    }

    pub fn rotr_by(&mut self, a: Value, by: u32) -> Value {
        let by = self.like(a, by as i64);
        self.rotr(a, by)
    }

    /// The number of zeros in front of the first one, 32 or 64 if there is none.
    pub fn clz(&mut self, a: Value) -> Value {
        if let Some((_, original)) = self.reversed.iter().find(|(reversed, _)| *reversed == a) {
            return self.ctz(*original);
        }
        self.unary(if self.type_of(a) == I32 { op::I32_CLZ } else { op::I64_CLZ }, a)
    }

    pub fn ctz(&mut self, a: Value) -> Value {
        self.unary(if self.type_of(a) == I32 { op::I32_CTZ } else { op::I64_CTZ }, a)
    }

    /// All bits in the opposite order. Usually, this is only the first half of `ctz`.
    pub fn reverse_bits(&mut self, a: Value) -> Value {
        let mut result = a;
        for (count, mask) in [
            (1, 0x5555_5555_5555_5555),
            (2, 0x3333_3333_3333_3333),
            (4, 0x0F0F_0F0F_0F0F_0F0F),
            (8, 0x00FF_00FF_00FF_00FF),
        ] {
            result = self.swap(result, count, mask);
        }
        if self.type_of(a) == I32 {
            result = self.rotr_by(result, 16);
        } else {
            result = self.swap(result, 16, 0x0000_FFFF_0000_FFFF);
            result = self.rotr_by(result, 32);
        }
        self.reversed.push((result, a));
        result
    }

    /// Swaps neighbours that have `count` bits each. `mask` has the lower one of each two.
    pub fn swap(&mut self, a: Value, count: u32, mask: u64) -> Value {
        let mask = self.like(a, mask as i64);
        let down = self.shr_u_by(a, count);
        let (down, up) = (self.and(down, mask), self.and(a, mask));
        let up = self.shl_by(up, count);
        self.or(down, up)
    }

    // --- Conversions --------------------------------------------------------------------

    /// The lower half of an `i64`. An `i32` stays what it is.
    pub fn wrap(&mut self, a: Value) -> Value {
        if self.type_of(a) == I32 {
            return a;
        }
        if let Some(n) = self.constant(a) {
            return self.i32(n as i32);
        }
        let node = *self.node(a);
        if node.kind == Kind::Pure && matches!(node.op, op::I64_EXTEND_I32_U | op::I64_EXTEND_I32_S)
        {
            return node.a;
        }
        self.unary(op::I32_WRAP_I64, a)
    }

    /// An `i32` as an `i64` with zeros in the upper half. An `i64` stays what it is.
    pub fn extend_u(&mut self, a: Value) -> Value {
        if self.type_of(a) != I32 {
            return a;
        }
        if let Some(n) = self.constant(a) {
            return self.i64(n as u32 as i64);
        }
        let node = *self.node(a);
        if node.kind == Kind::Pure && node.op == op::I32_WRAP_I64 && self.is_short(node.a) {
            return node.a;
        }
        self.unary(op::I64_EXTEND_I32_U, a)
    }

    pub fn extend_s(&mut self, a: Value) -> Value {
        if self.type_of(a) != I32 {
            return a;
        }
        if let Some(n) = self.constant(a) {
            return self.i64(n as i32 as i64);
        }
        let node = *self.node(a);
        if node.kind == Kind::Pure && node.op == op::I32_WRAP_I64 {
            return self.unary(op::I64_EXTEND32_S, node.a);
        }
        self.unary(op::I64_EXTEND_I32_S, a)
    }

    // --- Comparisons. The result is an `i32`, 0 or 1. ----------------------------------------

    pub fn eqz(&mut self, a: Value) -> Value {
        if let Some(n) = self.constant(a) {
            return self.i32((n == 0) as i32);
        }
        let node = *self.node(a);
        if node.kind == Kind::Pure && node.ty == I32 {
            // The opposite of a comparison. This is not possible for floating point.
            use op::*;
            let opposite = match node.op {
                I32_EQ => I32_NE,
                I32_NE => I32_EQ,
                I32_LT_S => I32_GE_S,
                I32_LT_U => I32_GE_U,
                I32_GT_S => I32_LE_S,
                I32_GT_U => I32_LE_U,
                I32_LE_S => I32_GT_S,
                I32_LE_U => I32_GT_U,
                I32_GE_S => I32_LT_S,
                I32_GE_U => I32_LT_U,
                I64_EQ => I64_NE,
                I64_NE => I64_EQ,
                I64_LT_S => I64_GE_S,
                I64_LT_U => I64_GE_U,
                I64_GT_S => I64_LE_S,
                I64_GT_U => I64_LE_U,
                I64_LE_S => I64_GT_S,
                I64_LE_U => I64_GT_U,
                I64_GE_S => I64_LT_S,
                I64_GE_U => I64_LT_U,
                _ => NO_OP,
            };
            if opposite != NO_OP {
                return self.op(opposite, &[node.a, node.b]);
            }
            if node.op == I32_EQZ && self.is_boolean(node.a) {
                return node.a;
            }
        }
        self.unary(if node.ty == I32 { op::I32_EQZ } else { op::I64_EQZ }, a)
    }

    fn compare(
        &mut self,
        op32: Op,
        a: Value,
        b: Value,
        f64: fn(u64, u64) -> bool,
        f32: fn(u32, u32) -> bool,
    ) -> Value {
        let ty = self.type_of(a);
        if let (Some(a), Some(b)) = (self.constant(a), self.constant(b)) {
            return self.i32(if ty == I32 { f32(a as u32, b as u32) } else { f64(a, b) } as i32);
        }
        // The operations with 64 bits are in the same order, 11 numbers later.
        self.binary(if ty == I32 { op32 } else { Op(op32.0 + 11) }, a, b)
    }

    pub fn eq(&mut self, a: Value, b: Value) -> Value {
        if a == b {
            return self.i32(1);
        }
        if self.is_constant(b, 0) {
            return self.eqz(a);
        }
        self.compare(op::I32_EQ, a, b, |a, b| a == b, |a, b| a == b)
    }

    pub fn ne(&mut self, a: Value, b: Value) -> Value {
        if a == b {
            return self.i32(0);
        }
        self.compare(op::I32_NE, a, b, |a, b| a != b, |a, b| a != b)
    }

    pub fn lt_s(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_LT_S, a, b, |a, b| (a as i64) < b as i64, |a, b| (a as i32) < b as i32)
    }

    pub fn lt_u(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_LT_U, a, b, |a, b| a < b, |a, b| a < b)
    }

    pub fn gt_s(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_GT_S, a, b, |a, b| a as i64 > b as i64, |a, b| a as i32 > b as i32)
    }

    pub fn gt_u(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_GT_U, a, b, |a, b| a > b, |a, b| a > b)
    }

    pub fn le_s(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_LE_S, a, b, |a, b| a as i64 <= b as i64, |a, b| a as i32 <= b as i32)
    }

    pub fn le_u(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_LE_U, a, b, |a, b| a <= b, |a, b| a <= b)
    }

    pub fn ge_s(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_GE_S, a, b, |a, b| a as i64 >= b as i64, |a, b| a as i32 >= b as i32)
    }

    pub fn ge_u(&mut self, a: Value, b: Value) -> Value {
        self.compare(op::I32_GE_U, a, b, |a, b| a >= b, |a, b| a >= b)
    }

    // --- Guest memory ---------------------------------------------------------------------

    /// Does the upper half of an address make a difference to its place?
    pub fn has_far_addresses(&self) -> bool {
        self.has_far
    }

    /// Where an address is in the memory. An `i32` is such a place already. Somebody has to check
    /// the address, see [`Builder::check_address`].
    pub fn place_of(&mut self, address: Value) -> Value {
        if !self.has_far || self.type_of(address) == I32 || self.is_short(address) {
            return self.wrap(address);
        }
        // As in `guest::slot_of`.
        let slot = self.shr_u_by(address, 24);
        let slot = self.wrap(slot);
        let mask = self.i32(TABLE_SIZE as i32 - 4);
        let slot = self.and(slot, mask);
        let entry = self.find_or_push(Node { a: slot, ..Self::simple(Kind::Entry, I32) });
        let lower = self.wrap(address);
        let nowhere = self.i32(NOWHERE as i32);
        let inside = self.or(lower, nowhere);
        self.add(inside, entry)
    }

    /// Can this be added after the address was turned into a place? What is next to a far piece has
    /// the same distance, but not what is behind that. See `linux::far`.
    fn is_distance(&self, n: i64) -> bool {
        !self.has_far || n.unsigned_abs() < SLOT_SIZE
    }

    /// What the program may do with the page of `base + offset`: the byte at [`guest::pages`]. If
    /// this is not in the process's own memory, it means nothing.
    pub fn rights(&mut self, base: Value, offset: i64) -> Value {
        let address = self.add_constant(base, offset);
        let address = self.place_of(address);
        let page = self.shr_u_by(address, 12);
        self.find_or_push(Node { a: page, ..Self::simple(Kind::Rights, I32) })
    }

    /// The address `base + offset`, for all that an instruction does there. `base` can be an address, or a
    /// place from [`Builder::place_of`]. If the process counts on rights and has none here, the region ends
    /// in front of the instruction. So a rule has to call this before it does anything else.
    pub fn address(&mut self, base: Value, offset: i64, access: Access) -> Address {
        let address = self.plain_address(base, offset);
        if self.checks_rights {
            let (length, right) = match access {
                Access::Read(length) => (length, READ),
                Access::Write(length) => (length, WRITE),
            };
            // The bytes can be in two pages.
            let offset = address.offset as i64;
            let rights = self.rights(address.base, offset + length as i64 - 1);
            let mut is_forbidden = self.lacks(rights, right);
            if length > 1 {
                let rights = self.rights(address.base, offset);
                let is_first_forbidden = self.lacks(rights, right);
                is_forbidden = self.or(is_forbidden, is_first_forbidden);
            }
            self.leave_here_if(is_forbidden);
        }
        address
    }

    /// Not 0 if the program may not do this with a page. What it may write or run, it may also read.
    pub fn lacks(&mut self, rights: Value, right: i32) -> Value {
        if right == READ {
            return self.eqz(rights);
        }
        let right = self.i32(right);
        let allowed = self.and(rights, right);
        self.eqz(allowed)
    }

    fn plain_address(&mut self, mut base: Value, offset: i64) -> Address {
        let mut offset = offset;
        // `add x1, x1, #8` before `ldr x0, [x1]` becomes a part of the access.
        while let node = *self.node(base)
            && node.kind == Kind::Pure
            && matches!(node.op, op::I32_ADD | op::I64_ADD)
            && let Some(n) = self.constant(node.b)
        {
            let n = if node.ty == I32 { n as i32 as i64 } else { n as i64 };
            if !self.is_distance(offset.wrapping_add(n)) {
                break;
            }
            offset = offset.wrapping_add(n);
            base = node.a;
        }
        let base = self.place_of(base);
        // wasm adds the offset without cutting the sum to 32 bits. Nothing is ever mapped
        // below 0x10000, so up to there an address that is right does not notice.
        if let Some(n) = self.constant(base) {
            return Address { base: self.i32((n as i64).wrapping_add(offset) as i32), offset: 0 };
        }
        if (0..=0x1_0000).contains(&offset) {
            return Address { base, offset: offset as u32 };
        }
        Address { base: self.add_constant(base, offset as i32 as i64), offset: 0 }
    }

    /// The address, with a constant added. It has to be a part of the same access.
    pub fn address_after(&mut self, address: Address, by: u32) -> Address {
        self.plain_address(address.base, address.offset as i64 + by as i64)
    }

    fn memory(&mut self, op: Op, address: Address, values: &[Value], lane: u8) -> Value {
        let signature = op.signature();
        debug_assert!(matches!(signature.immediate, Immediate::Memory | Immediate::MemoryLane));
        debug_assert_eq!(signature.takes.len(), values.len() + 1, "{op:?}");
        let value = |i: usize| values.get(i).copied().unwrap_or(Value::NONE);
        self.push(Node {
            op,
            lane,
            a: address.base,
            b: value(0),
            c: value(1),
            bits: address.offset as u64,
            ..Self::simple(Kind::Memory, signature.returns.unwrap_or(I32))
        })
    }

    /// Reads guest memory, with any instruction that only takes an address.
    pub fn load(&mut self, op: Op, address: Address) -> Value {
        self.memory(op, address, &[], 0)
    }

    /// Writes guest memory.
    pub fn store(&mut self, op: Op, address: Address, value: Value) {
        self.memory(op, address, &[value], 0);
    }

    /// An atomic change, or anything else that takes an address and values, and
    /// returns something.
    pub fn change(&mut self, op: Op, address: Address, values: &[Value]) -> Value {
        self.memory(op, address, values, 0)
    }

    /// Reads one lane, and keeps the others from `value`.
    pub fn load_lane(&mut self, op: Op, address: Address, lane: u8, value: Value) -> Value {
        self.memory(op, address, &[value], lane)
    }

    pub fn store_lane(&mut self, op: Op, address: Address, lane: u8, value: Value) {
        self.memory(op, address, &[value], lane);
    }

    /// Everything before this happens before everything after it, for other threads.
    pub fn fence(&mut self) {
        self.push(Self::simple(Kind::Fence, I32));
    }

    // --- The CPU state ----------------------------------------------------------------------

    /// Reads a field of the CPU state that is not one of the registers.
    pub fn load_state(&mut self, op: Op, offset: usize) -> Value {
        self.push(Node {
            op,
            bits: offset as u64,
            ..Self::simple(Kind::State, op.signature().returns.unwrap_or(I32))
        })
    }

    pub fn store_state(&mut self, op: Op, offset: usize, value: Value) {
        self.push(Node { op, b: value, bits: offset as u64, ..Self::simple(Kind::State, I32) });
    }

    /// The address of a field, as an `i32`.
    pub fn state_address(&mut self, offset: usize) -> Value {
        self.find_or_push(Node { bits: offset as u64, ..Self::simple(Kind::Place, I32) })
    }

    // --- The end of a block -------------------------------------------------------------------

    /// For [`Flow::Branch`](crate::Flow): when it is taken. An `i32`, taken if not zero.
    pub fn branch_if(&mut self, condition: Value) {
        debug_assert_eq!(self.type_of(condition), I32);
        self.end_value = condition;
        self.needed |= self.needs[condition.index()];
    }

    /// For flows with an address that is only known when the code runs.
    pub fn jump_to(&mut self, address: Value) {
        let address = self.wrap(address);
        self.end_value = address;
        self.needed |= self.needs[address.index()];
    }

    /// For [`Flow::Leave`](crate::Flow): why, and where the program goes on.
    pub fn leave(&mut self, exit: Exit, pc: u32) {
        self.exit = Some((exit, pc));
    }
}

/// Can a program have this address?
pub(crate) fn is_possible(address: u64) -> bool {
    (LOWEST as u64..1 << 32).contains(&address)
}

/// Is a distance so small that it does not matter for [`Builder::check_address`]? What a program
/// can have begins far above null pointers, and with every step down, one page is lost at most.
fn is_small(distance: u64) -> bool {
    const PAGE: u64 = 4096;
    distance < LOWEST as u64 || distance.wrapping_neg() <= PAGE
}
