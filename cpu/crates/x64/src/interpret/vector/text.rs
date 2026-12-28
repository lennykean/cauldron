//! The four instructions of SSE4.2 for text. Each one compares all letters of one register
//! with all letters of another one.

use super::lanes::Lanes;
use super::source;
use crate::Cpu;
use crate::flags::{CF, OF, SF, ZF, kind};
use crate::instruction::{Instruction, Operation};
use crate::state::{RAX, RCX, RDX};

pub fn execute(cpu: &mut Cpu, i: &Instruction) {
    let operation = i.operation();
    let a = cpu.vector(i.reg);
    let b = u128::of(source(cpu, i));
    let is_wide = i.imm & 1 != 0;
    let count = if is_wide { 8 } else { 16 };
    let (length_a, length_b) = match operation {
        Operation::Pcmpestrm | Operation::Pcmpestri => {
            let limit = |value: u64| {
                let value = if i.size() == 3 { value as i64 } else { value as i32 as i64 };
                value.unsigned_abs().min(count as u64) as u32
            };
            (limit(cpu.regs[RAX]), limit(cpu.regs[RDX]))
        }
        _ => (length(a, is_wide), length(b, is_wide)),
    };
    let matches = Letters { a, b, length_a, length_b, control: i.imm, count }.matches();
    let all = (1u32 << count) - 1;
    let result = match i.imm >> 4 & 3 {
        1 => !matches & all,
        // Only the letters that exist.
        3 => matches ^ ((1u32 << length_b) - 1),
        _ => matches,
    };
    let is_index = matches!(operation, Operation::Pcmpestri | Operation::Pcmpistri);
    let is_other = i.imm & 0x40 != 0;
    if is_index {
        cpu.regs[RCX] = match (result, is_other) {
            (0, _) => count as u64,
            (_, true) => 31 - result.leading_zeros() as u64,
            (_, false) => result.trailing_zeros() as u64,
        };
    } else {
        cpu.xmm[0] = if is_other { spread(result, count) } else { result as u128 };
    }
    let flags = if result != 0 { CF } else { 0 }
        | if length_b < count { ZF } else { 0 }
        | if length_a < count { SF } else { 0 }
        | if result & 1 != 0 { OF } else { 0 };
    cpu.set_flags(kind::EXPLICIT, flags as u64, 0);
}

/// A lane for each bit.
fn spread(bits: u32, count: u32) -> u128 {
    let size = 128 / count;
    let ones = (1u128 << size) - 1;
    (0..count).fold(0, |all, n| all | if bits >> n & 1 != 0 { ones << (n * size) } else { 0 })
}

/// How many letters there are before a 0.
fn length(text: u128, is_wide: bool) -> u32 {
    let (ones, highest) = if is_wide {
        (0x0001_0001_0001_0001_0001_0001_0001_0001, 15)
    } else {
        (0x0101_0101_0101_0101_0101_0101_0101_0101, 7)
    };
    // The first lane that is 0 is the first one with its highest bit set here.
    let zeros = text.wrapping_sub(ones) & !text & ones << highest;
    zeros.trailing_zeros() / (highest + 1)
}

struct Letters {
    a: u128,
    b: u128,
    length_a: u32,
    length_b: u32,
    control: u32,
    count: u32,
}

impl Letters {
    fn letter(&self, text: u128, n: u32) -> i32 {
        match self.control & 3 {
            0 => (text >> (8 * n)) as u8 as i32,
            1 => (text >> (16 * n)) as u16 as i32,
            2 => (text >> (8 * n)) as i8 as i32,
            _ => (text >> (16 * n)) as i16 as i32,
        }
    }

    /// One bit for each letter of `b`.
    fn matches(&self) -> u32 {
        let a = |n| self.letter(self.a, n);
        let b = |n| self.letter(self.b, n);
        let (length_a, length_b, count) = (self.length_a, self.length_b, self.count);
        let bits = |is_match: &dyn Fn(u32) -> bool| {
            (0..count).fold(0, |all, n| all | (is_match(n) as u32) << n)
        };
        match self.control >> 2 & 3 {
            // Is the letter one of those in `a`?
            0 => bits(&|n| n < length_b && (0..length_a).any(|m| a(m) == b(n))),
            // Is it in one of the ranges in `a`? Each has a first and a last letter.
            1 => bits(&|n| {
                let is_inside = |m: u32| a(2 * m) <= b(n) && b(n) <= a(2 * m + 1);
                n < length_b && (0..length_a / 2).any(is_inside)
            }),
            // Are both the same at this place? What is behind both ends is the same.
            2 => bits(&|n| match (n < length_a, n < length_b) {
                (true, true) => a(n) == b(n),
                (false, false) => true,
                _ => false,
            }),
            // Does all of `a` begin here? The rest of it may come later.
            _ => bits(&|n| {
                (0..length_a.min(count - n)).all(|m| n + m < length_b && a(m) == b(n + m))
            }),
        }
    }
}
