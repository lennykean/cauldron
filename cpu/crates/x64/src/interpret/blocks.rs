//! Decoded code. Most cold code runs more than once, so it pays to decode it only once.
//!
//! A block is a row of decoded instructions that ends with a jump, or with a mark that says
//! where to go on. Every thread has blocks of its own, so nothing here needs a lock.

use super::fast;
use crate::decode::decode;
use crate::instruction::{Instruction, Operation};
use alloc::boxed::Box;
use alloc::vec;
use alloc::vec::Vec;
use core::ptr::null;
use guest::code::{self, CodeKind, CodeRange};
use guest::{Control, memory};

/// The most instructions in a block. Another one follows then.
const LONGEST: usize = 48;
/// How many instructions a piece of memory for blocks holds: 16 KB.
const PIECE: usize = 1024;
/// What the longest block can need: twice its instructions, the mark at its end, and a copy of
/// its code with something to compare it.
const ROOM: usize = 2 * LONGEST + 2 + LONGEST;
/// When there are this many pieces, everything is forgotten: 8 MB.
const MOST_PIECES: usize = 512;

const NOTHING: CodeRange = CodeRange { start: 0, end: 0, kind: CodeKind::None, key: 0 };

pub struct Decoded {
    /// The program's code mappings when all of this was decoded.
    epoch: u32,
    blocks: Table,
    /// Blocks with one instruction, for [`super::step`].
    steps: Table,
    pieces: Vec<Box<[Instruction]>>,
    /// How much of the last piece is used.
    used: usize,
    /// What is known about the memory around the last new block.
    range: CodeRange,
}

/// Why there is no block at an address.
#[derive(Debug)]
pub enum Missing {
    /// The memory is not executable.
    NotCode,
    Undefined,
}

impl Decoded {
    pub fn new() -> Self {
        Decoded {
            epoch: 0,
            blocks: Table::new(),
            steps: Table::new(),
            pieces: Vec::new(),
            used: PIECE,
            range: NOTHING,
        }
    }

    /// Forgets everything if the program's code mappings have changed.
    #[inline(always)]
    pub fn check_epoch(&mut self, control: &Control) {
        if self.epoch != control.code_epoch {
            self.clear();
            self.epoch = control.code_epoch;
        }
    }

    #[cold]
    #[inline(never)]
    fn clear(&mut self) {
        self.blocks = Table::new();
        self.steps = Table::new();
        self.pieces.clear();
        self.used = PIECE;
        self.range = NOTHING;
    }

    #[inline(always)]
    pub fn find(&self, pc: u64, is_step: bool) -> Option<*const Instruction> {
        if pc > u32::MAX as u64 {
            return None;
        }
        if is_step { &self.steps } else { &self.blocks }.find(pc as u32)
    }

    /// Decodes a block and remembers it. If there was one already, this one takes its place.
    #[cold]
    #[inline(never)]
    pub fn add(
        &mut self,
        control: &Control,
        pc: u64,
        is_step: bool,
    ) -> Result<*const Instruction, Missing> {
        if self.used + ROOM > PIECE {
            if self.pieces.len() == MOST_PIECES {
                self.clear();
            }
            self.pieces.push(vec![Instruction::new(Operation::Nop); PIECE].into_boxed_slice());
            self.used = 0;
        }
        if !(self.range.start..self.range.end).contains(&pc) {
            self.range = code::find(pc);
        }
        let range = self.range;
        if range.kind == CodeKind::None {
            return Err(Missing::NotCode);
        }
        let piece = self.pieces.last_mut().unwrap();
        let mut writer = Writer { to: &mut piece[self.used..], length: 0 };
        let is_changeable = range.kind == CodeKind::Changeable;
        if is_changeable {
            writer.push(Instruction::new(Operation::Verify));
        }
        let end = writer.block(control, pc, range.end, if is_step { 1 } else { LONGEST })?;
        if is_changeable {
            writer.copy_code(control, pc, (end - pc) as usize);
        }
        let length = writer.length;
        let start = &raw const piece[self.used];
        self.used += length;
        if is_step { &mut self.steps } else { &mut self.blocks }.insert(pc as u32, start);
        Ok(start)
    }
}

struct Writer<'a> {
    to: &'a mut [Instruction],
    length: usize,
}

impl Writer<'_> {
    fn push(&mut self, i: Instruction) {
        self.to[self.length] = i;
        self.length += 1;
    }

    /// Decodes up to `longest` instructions. Returns the address behind them.
    fn block(
        &mut self,
        control: &Control,
        start: u64,
        limit: u64,
        longest: usize,
    ) -> Result<u64, Missing> {
        let mut pc = start;
        for _ in 0..longest {
            let decoded = fetch(control, pc, limit).and_then(|bytes| {
                let i = decode(&bytes, pc).ok_or(Missing::Undefined)?;
                Ok((i, bytes))
            });
            let mut i = match decoded {
                Ok((i, _)) => i,
                // What is before it can run. The next block then says what is wrong.
                Err(_) if pc != start => break,
                Err(missing) => return Err(missing),
            };
            pc += i.length as u64;
            if let Some(first) = i.split_address() {
                self.push(first);
            }
            let operation = i.operation();
            if operation == Operation::Jcc && self.length > 0 {
                let previous = &mut self.to[self.length - 1];
                fast::join_with_jump(previous, &i);
            }
            fast::specialize(&mut i);
            self.push(i);
            if ends_block(operation) {
                return Ok(pc);
            }
            if operation == Operation::Loop {
                break;
            }
        }
        let mut end = Instruction::new(Operation::Continue);
        end.imm = pc as u32;
        self.push(end);
        Ok(pc)
    }

    /// Puts a copy of the code behind the block, for `Verify` at its beginning.
    fn copy_code(&mut self, control: &Control, pc: u64, length: usize) {
        let places = length.div_ceil(size_of::<Instruction>());
        self.to[0].imm = length as u32;
        self.to[0].disp = self.length as u32;
        let to = &mut self.to[self.length..self.length + places];
        // Any 16 bytes are allowed as an instruction that nobody runs.
        let bytes =
            unsafe { core::slice::from_raw_parts_mut(to.as_mut_ptr().cast::<u8>(), length) };
        memory::read_bytes(control, pc, bytes);
        self.length += places;
    }
}

/// Is the code still what it was when this block was decoded? `verify` is its first
/// instruction.
#[inline(always)]
pub fn is_unchanged(control: &Control, pc: u64, verify: &Instruction) -> bool {
    let copy = unsafe { (verify as *const Instruction).add(verify.disp as usize).cast::<u8>() };
    let length = verify.imm as u64;
    let mut at = 0;
    while at + 8 <= length {
        let expected = unsafe { copy.add(at as usize).cast::<u64>().read_unaligned() };
        if memory::read::<u64>(control, pc + at) != expected {
            return false;
        }
        at += 8;
    }
    while at < length {
        if memory::read::<u8>(control, pc + at) != unsafe { *copy.add(at as usize) } {
            return false;
        }
        at += 1;
    }
    true
}

fn ends_block(operation: Operation) -> bool {
    use Operation::*;
    matches!(
        operation,
        Jmp | Jcc | Call | JmpTo | CallTo | Ret | Syscall | Breakpoint | Privileged | Undefined
    )
}

/// The bytes at `pc`. If the code ends before 16 bytes, the rest is 0.
pub fn fetch(control: &Control, pc: u64, limit: u64) -> Result<[u8; 16], Missing> {
    if pc + 16 <= limit {
        return Ok(memory::read::<u128>(control, pc).to_le_bytes());
    }
    let mut bytes = [0; 16];
    let mut length = limit.saturating_sub(pc) as usize;
    if code::find(limit).kind != CodeKind::None {
        // Other code follows directly.
        length = 16;
    }
    if length == 0 {
        return Err(Missing::NotCode);
    }
    memory::read_bytes(control, pc, &mut bytes[..length]);
    match decode(&bytes, pc) {
        Some(i) if i.length as usize > length => Err(Missing::NotCode),
        _ => Ok(bytes),
    }
}

/// Finds blocks by their address.
struct Table {
    entries: Vec<Entry>,
    count: usize,
}

#[derive(Clone, Copy)]
struct Entry {
    pc: u32,
    /// Null if the entry is free.
    start: *const Instruction,
}

const FREE: Entry = Entry { pc: 0, start: null() };

impl Table {
    fn new() -> Self {
        Table { entries: vec![FREE; 64], count: 0 }
    }

    /// Where to look first. The places behind it come next.
    #[inline(always)]
    fn place(&self, pc: u32) -> usize {
        let bits = self.entries.len().trailing_zeros();
        (pc.wrapping_mul(0x9E37_79B1) >> (32 - bits)) as usize
    }

    #[inline(always)]
    fn find(&self, pc: u32) -> Option<*const Instruction> {
        let mask = self.entries.len() - 1;
        let mut at = self.place(pc);
        loop {
            let entry = unsafe { *self.entries.get_unchecked(at & mask) };
            if entry.start.is_null() {
                return None;
            }
            if entry.pc == pc {
                return Some(entry.start);
            }
            at += 1;
        }
    }

    fn insert(&mut self, pc: u32, start: *const Instruction) {
        if (self.count + 1) * 2 > self.entries.len() {
            let larger = vec![FREE; self.entries.len() * 4];
            let old = core::mem::replace(&mut self.entries, larger);
            for entry in old {
                if !entry.start.is_null() {
                    self.put(entry.pc, entry.start);
                }
            }
        }
        self.count += self.put(pc, start) as usize;
    }

    /// Returns whether the address is new.
    fn put(&mut self, pc: u32, start: *const Instruction) -> bool {
        let mask = self.entries.len() - 1;
        let mut at = self.place(pc) & mask;
        while !self.entries[at].start.is_null() && self.entries[at].pc != pc {
            at = (at + 1) & mask;
        }
        let is_new = self.entries[at].start.is_null();
        self.entries[at] = Entry { pc, start };
        is_new
    }
}
