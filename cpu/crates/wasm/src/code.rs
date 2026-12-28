//! The body of one function.

use crate::{Immediate, Op, Type, signed, unsigned};
use alloc::vec::Vec;

/// A `block`, `loop` or `if` that is open. Branches name it, and [`Code`]
/// counts how far out it is.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Label(u32);

/// The place of a number that is only known later.
#[derive(Clone, Copy, Debug)]
pub struct Later(usize);

/// Writes the instructions of one function.
#[derive(Default)]
pub struct Code {
    bytes: Vec<u8>,
    parameters: u32,
    /// The types of the locals after the parameters.
    locals: Vec<Type>,
    /// How many blocks are open.
    depth: u32,
    /// Where branches with a hint are, and whether they are likely.
    hints: Vec<(u32, bool)>,
}

impl Code {
    pub fn new(parameters: u32) -> Code {
        Code { parameters, ..Code::default() }
    }

    /// Begins another function, with the memory of the last one.
    pub fn restart(&mut self, parameters: u32) {
        self.bytes.clear();
        self.locals.clear();
        self.hints.clear();
        self.parameters = parameters;
        self.depth = 0;
    }

    /// Adds a local variable. It is zero at the beginning of the function.
    pub fn local(&mut self, ty: Type) -> u32 {
        self.locals.push(ty);
        self.parameters + self.locals.len() as u32 - 1
    }

    /// How many bytes of instructions there are so far.
    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    /// The bytes that all locals take, as a rough measure of the stack frame.
    pub fn frame_size(&self) -> u32 {
        self.locals.iter().map(|ty| if *ty == Type::V128 { 16 } else { 8 }).sum()
    }

    // --- Constants and locals ---------------------------------------------------

    pub fn i32_const(&mut self, n: i32) {
        self.bytes.push(0x41);
        signed(&mut self.bytes, n as i64);
    }

    /// A constant that [`Code::fill`] writes later. It has to be smaller than 2^20.
    pub fn i32_const_later(&mut self) -> Later {
        self.bytes.push(0x41);
        self.bytes.extend_from_slice(&[0x80, 0x80, 0]);
        Later(self.bytes.len() - 3)
    }

    pub fn fill(&mut self, later: Later, n: u32) {
        debug_assert!(n < 1 << 20);
        let bytes = [n as u8 | 0x80, (n >> 7) as u8 | 0x80, (n >> 14) as u8];
        self.bytes[later.0..later.0 + 3].copy_from_slice(&bytes);
    }

    pub fn i64_const(&mut self, n: i64) {
        self.bytes.push(0x42);
        signed(&mut self.bytes, n);
    }

    pub fn f32_const(&mut self, bits: u32) {
        self.bytes.push(0x43);
        self.bytes.extend_from_slice(&bits.to_le_bytes());
    }

    pub fn f64_const(&mut self, bits: u64) {
        self.bytes.push(0x44);
        self.bytes.extend_from_slice(&bits.to_le_bytes());
    }

    pub fn v128_const(&mut self, bits: u128) {
        self.bytes.extend_from_slice(&[0xFD, 0x0C]);
        self.bytes.extend_from_slice(&bits.to_le_bytes());
    }

    pub fn local_get(&mut self, local: u32) {
        self.bytes.push(0x20);
        unsigned(&mut self.bytes, local);
    }

    pub fn local_set(&mut self, local: u32) {
        self.bytes.push(0x21);
        unsigned(&mut self.bytes, local);
    }

    pub fn local_tee(&mut self, local: u32) {
        self.bytes.push(0x22);
        unsigned(&mut self.bytes, local);
    }

    pub fn drop(&mut self) {
        self.bytes.push(0x1A);
    }

    // --- Operations ---------------------------------------------------------------

    /// An instruction without further arguments.
    #[inline]
    pub fn op(&mut self, op: Op) {
        let (prefix, number) = op.split();
        match prefix {
            None => self.bytes.push(number as u8),
            Some(prefix) => {
                self.bytes.push(prefix);
                unsigned(&mut self.bytes, number);
            }
        }
    }

    /// Two values and a condition. The first value is the result if it is not zero.
    pub fn select(&mut self) {
        self.bytes.push(0x1B);
    }

    pub fn fence(&mut self) {
        self.bytes.extend_from_slice(&[0xFE, 0x03, 0x00]);
    }

    /// The size of a memory in pages.
    pub fn global_get(&mut self, global: u32) {
        self.bytes.push(0x23);
        unsigned(&mut self.bytes, global);
    }

    pub fn memory_size(&mut self, memory: u32) {
        self.bytes.push(0x3F);
        self.bytes.push(memory as u8);
    }

    /// An instruction that uses memory.
    ///
    /// The alignment is only a hint, except for atomic instructions, where it has
    /// to be the size. So it is always written as the smallest or the only one.
    pub fn memory(&mut self, op: Op, memory: u32, offset: u32) {
        self.op(op);
        let align = if op.is_atomic() { op.signature().size.trailing_zeros() } else { 0 };
        if memory == 0 {
            unsigned(&mut self.bytes, align);
        } else {
            unsigned(&mut self.bytes, align | 0x40);
            unsigned(&mut self.bytes, memory);
        }
        unsigned(&mut self.bytes, offset);
    }

    /// The number of a lane, after an instruction that needs one.
    pub fn lane(&mut self, lane: u8) {
        self.bytes.push(lane);
    }

    pub fn shuffle(&mut self, lanes: u128) {
        self.op(crate::op::I8X16_SHUFFLE);
        self.bytes.extend_from_slice(&lanes.to_le_bytes());
    }

    /// An instruction with whatever has to follow it. `bits` is the number of the
    /// lane, or all lanes of a shuffle.
    pub fn any(&mut self, op: Op, memory: u32, offset: u32, bits: u128) {
        match op.signature().immediate {
            Immediate::None => self.op(op),
            Immediate::Memory => self.memory(op, memory, offset),
            Immediate::Lane => {
                self.op(op);
                self.lane(bits as u8);
            }
            Immediate::MemoryLane => {
                self.memory(op, memory, offset);
                self.lane(bits as u8);
            }
            Immediate::Shuffle => self.shuffle(bits),
            Immediate::Zero => {
                self.op(op);
                self.bytes.push(0);
            }
        }
    }

    /// Fills memory. Takes an address, a byte and a length.
    pub fn memory_fill(&mut self, memory: u32) {
        self.bytes.extend_from_slice(&[0xFC, 11]);
        unsigned(&mut self.bytes, memory);
    }

    /// Copies within memory. Takes the target, the source and a length.
    pub fn memory_copy(&mut self, to: u32, from: u32) {
        self.bytes.extend_from_slice(&[0xFC, 10]);
        unsigned(&mut self.bytes, to);
        unsigned(&mut self.bytes, from);
    }

    // --- Control flow -------------------------------------------------------------

    fn open(&mut self, code: u8, ty: Option<Type>) -> Label {
        self.bytes.push(code);
        self.bytes.push(ty.map_or(0x40, |ty| ty as u8));
        self.depth += 1;
        Label(self.depth)
    }

    /// A branch to the label goes behind the end of the block.
    pub fn block(&mut self) -> Label {
        self.open(0x02, None)
    }

    /// A branch to the label goes back to the beginning.
    pub fn loop_(&mut self) -> Label {
        self.open(0x03, None)
    }

    /// `ty` is the type of the value that both sides leave behind.
    pub fn if_(&mut self, ty: Option<Type>) -> Label {
        self.open(0x04, ty)
    }

    /// Says how the next `if_` or `branch_if` usually goes.
    pub fn hint(&mut self, likely: bool) {
        self.hints.push((self.bytes.len() as u32, likely));
    }

    pub fn else_(&mut self) {
        self.bytes.push(0x05);
    }

    pub fn end(&mut self) {
        self.bytes.push(0x0B);
        self.depth -= 1;
    }

    pub fn branch(&mut self, to: Label) {
        self.bytes.push(0x0C);
        self.label(to);
    }

    pub fn branch_if(&mut self, to: Label) {
        self.bytes.push(0x0D);
        self.label(to);
    }

    /// Takes a number, and goes to the label with this number, or to the last one.
    pub fn branch_table(&mut self, to: &[Label], other: Label) {
        self.bytes.push(0x0E);
        unsigned(&mut self.bytes, to.len() as u32);
        for label in to {
            self.label(*label);
        }
        self.label(other);
    }

    fn label(&mut self, label: Label) {
        unsigned(&mut self.bytes, self.depth - label.0);
    }

    pub fn return_(&mut self) {
        self.bytes.push(0x0F);
    }

    pub fn unreachable(&mut self) {
        self.bytes.push(0x00);
    }

    pub fn call(&mut self, function: u32) {
        self.bytes.push(0x10);
        unsigned(&mut self.bytes, function);
    }

    pub fn call_indirect(&mut self, ty: u32, table: u32) {
        self.bytes.push(0x11);
        unsigned(&mut self.bytes, ty);
        unsigned(&mut self.bytes, table);
    }

    /// Calls a function in place of this one.
    pub fn return_call(&mut self, function: u32) {
        self.bytes.push(0x12);
        unsigned(&mut self.bytes, function);
    }

    pub fn return_call_indirect(&mut self, ty: u32, table: u32) {
        self.bytes.push(0x13);
        unsigned(&mut self.bytes, ty);
        unsigned(&mut self.bytes, table);
    }

    // --- The result ---------------------------------------------------------------

    /// Writes the locals, the instructions and the end. Returns where the hints
    /// are, as the module needs them.
    pub(crate) fn finish(&self, to: &mut Vec<u8>, hints: &mut Vec<u8>) -> u32 {
        debug_assert_eq!(self.depth, 0, "a block is still open");
        let mut head = Vec::new();
        let mut runs = 0;
        let mut i = 0;
        while i < self.locals.len() {
            let ty = self.locals[i];
            let end =
                self.locals[i..].iter().position(|t| *t != ty).map_or(self.locals.len(), |n| i + n);
            unsigned(&mut head, (end - i) as u32);
            head.push(ty as u8);
            runs += 1;
            i = end;
        }
        let mut count = Vec::new();
        unsigned(&mut count, runs);
        let head_length = (count.len() + head.len()) as u32;
        unsigned(to, head_length + self.bytes.len() as u32 + 1);
        to.extend_from_slice(&count);
        to.extend_from_slice(&head);
        to.extend_from_slice(&self.bytes);
        to.push(0x0B);
        for (at, likely) in &self.hints {
            unsigned(hints, at + head_length);
            hints.push(1);
            hints.push(*likely as u8);
        }
        self.hints.len() as u32
    }
}
