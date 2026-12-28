//! String instructions: `movs`, `stos`, `lods`, `cmps` and `scas`, with their prefixes.
//!
//! The C library copies and clears memory with `rep movsb` and `rep stosb`, because `cpuid`
//! says that they are fast. They are: one wasm instruction does all of it in a page.

use super::integer::{mask, register, set_register};
use super::memory::{read_sized, write_sized};
use crate::Cpu;
use crate::flags::kind;
use crate::instruction::{Instruction, Operation, REPEAT, REPEAT_NOT_EQUAL, SHORT_ADDRESS};
use crate::state::{RAX, RCX, RDI, RSI, ZERO};
use core::sync::atomic::{Ordering, fence};
use guest::memory;

const PAGE: u64 = 4096;
/// From how many bytes on it is worth it to use `memory.copy` and `memory.fill`.
const LARGE: u64 = 32;

struct Strings {
    size: u32,
    /// How far the addresses move for each element.
    step: u64,
    /// The size of the registers with addresses and the counter.
    address_size: u32,
    /// The start of the source's segment.
    segment: u64,
}

impl Strings {
    fn source(&self, cpu: &Cpu) -> u64 {
        self.segment.wrapping_add(register(cpu, RSI as u8, self.address_size))
    }

    fn destination(&self, cpu: &Cpu) -> u64 {
        register(cpu, RDI as u8, self.address_size)
    }

    /// Moves an address register over `count` elements.
    fn advance(&self, cpu: &mut Cpu, number: usize, count: u64) {
        let value = cpu.regs[number].wrapping_add(self.step.wrapping_mul(count));
        set_register(cpu, number as u8, self.address_size, value);
    }
}

pub fn run(cpu: &mut Cpu, i: &Instruction) {
    let size = i.size();
    let bytes = 1u64 << size;
    let strings = Strings {
        size,
        step: if cpu.direction == 0 { bytes } else { bytes.wrapping_neg() },
        address_size: if i.imm & SHORT_ADDRESS != 0 { 2 } else { 3 },
        segment: if i.base == ZERO { 0 } else { cpu.reg(i.base) },
    };
    let operation = i.operation();
    if i.imm & (REPEAT | REPEAT_NOT_EQUAL) == 0 {
        match operation {
            Operation::Cmps | Operation::Scas => {
                compare(cpu, &strings, operation == Operation::Cmps);
            }
            _ => element(cpu, &strings, operation),
        }
        return;
    }
    // If this is 0, the manual writes nothing, not even the upper half of a counter with 4
    // bytes. Some of Intel's CPUs clear that.
    let mut left = register(cpu, RCX as u8, strings.address_size);
    let goes_on_if_equal = i.imm & REPEAT != 0;
    while left > 0 {
        let mut goes_on = true;
        left -= match operation {
            Operation::Cmps | Operation::Scas => {
                let is_equal = compare(cpu, &strings, operation == Operation::Cmps);
                goes_on = is_equal == goes_on_if_equal;
                1
            }
            _ => match part_of_page(cpu, &strings, operation, left) {
                0 => {
                    element(cpu, &strings, operation);
                    1
                }
                count => count,
            },
        };
        // If the next step traps, the program can go on with it later.
        set_register(cpu, RCX as u8, strings.address_size, left);
        if !goes_on {
            break;
        }
    }
}

/// Copies or fills with one instruction as much as is in the same page. Returns the number of
/// elements, or 0 if that is not worth it or not possible.
fn part_of_page(cpu: &mut Cpu, strings: &Strings, operation: Operation, count: u64) -> u64 {
    let left = count.min(PAGE) << strings.size;
    if left < LARGE || cpu.direction != 0 {
        return 0;
    }
    let to = strings.destination(cpu);
    let length = left.min(PAGE - to % PAGE);
    let count = match operation {
        Operation::Movs => {
            let from = strings.source(cpu);
            let mut length = length.min(PAGE - from % PAGE);
            if to > from {
                // Programs repeat a pattern by copying it over itself. A larger copy would
                // read what it has not written yet.
                length = length.min(to - from);
            }
            let count = length >> strings.size;
            let length = count << strings.size;
            if length < LARGE || !may_write(to, length) || !may_read(from, length) {
                return 0;
            }
            order(cpu);
            memory::copy(&cpu.control, to, from, length as usize);
            order(cpu);
            strings.advance(cpu, RSI, count);
            count
        }
        Operation::Stos => {
            let value = cpu.regs[RAX];
            let byte = value as u8;
            let repeated = byte as u64 * 0x0101_0101_0101_0101;
            let count = length >> strings.size;
            let length = count << strings.size;
            let is_uniform = (value ^ repeated) & mask(strings.size) == 0;
            if length < LARGE || !is_uniform || !may_write(to, length) {
                return 0;
            }
            order(cpu);
            memory::fill(&cpu.control, to, byte, length as usize);
            count
        }
        _ => return 0,
    };
    strings.advance(cpu, RDI, count);
    count
}

fn may_read(start: u64, length: u64) -> bool {
    memory::may_access(start, length, false)
}

fn may_write(start: u64, length: u64) -> bool {
    memory::may_access(start, length, true)
}

/// Keeps a large access behind everything before it, and before everything behind it.
fn order(cpu: &Cpu) {
    if cpu.ordered != 0 {
        fence(Ordering::SeqCst);
    }
}

/// One step of `movs`, `stos` or `lods`.
#[inline(always)]
fn element(cpu: &mut Cpu, strings: &Strings, operation: Operation) {
    let size = strings.size;
    let value = if operation == Operation::Stos {
        cpu.regs[RAX]
    } else {
        read_sized(cpu, strings.source(cpu), size)
    };
    if operation == Operation::Lods {
        set_register(cpu, RAX as u8, size, value);
    } else {
        write_sized(cpu, strings.destination(cpu), size, value);
        strings.advance(cpu, RDI, 1);
    }
    if operation != Operation::Stos {
        strings.advance(cpu, RSI, 1);
    }
}

/// One step of `cmps` or `scas`. Returns whether both are equal.
#[inline(always)]
fn compare(cpu: &mut Cpu, strings: &Strings, is_cmps: bool) -> bool {
    let size = strings.size;
    let a = if is_cmps {
        read_sized(cpu, strings.source(cpu), size)
    } else {
        cpu.regs[RAX] & mask(size)
    };
    let b = read_sized(cpu, strings.destination(cpu), size);
    if is_cmps {
        strings.advance(cpu, RSI, 1);
    }
    strings.advance(cpu, RDI, 1);
    cpu.set_flags(kind::SUB + size, a, b);
    a == b
}
