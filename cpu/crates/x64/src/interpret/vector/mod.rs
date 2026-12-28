//! SSE to SSE4.2, and MMX.
//!
//! - [`packed`] has the arithmetic with integers. MMX uses it too: the registers are only
//!   half as long.
//! - [`floats`] has everything about floating point numbers.
//! - [`moves`] moves registers and parts of them.
//! - [`text`] has the instructions for searching in text.

mod floats;
mod lanes;
mod moves;
mod packed;
mod text;

pub use floats::float_signal;
pub use moves::masked_address;

use super::Flow;
use super::memory::{address, read, read_vector};
use crate::Cpu;
use crate::instruction::{Instruction, Operation};
use lanes::{Lanes, Vector, load};

pub fn execute(cpu: &mut Cpu, i: &Instruction) -> Flow {
    use Operation::*;
    let operation = i.operation();
    if operation >= Pand && operation <= Insertps {
        packed::execute(cpu, i);
    } else if operation >= Addps && operation <= Cvttpd2pi {
        return floats::execute(cpu, i);
    } else if operation >= Pcmpestrm {
        text::execute(cpu, i);
    } else {
        moves::execute(cpu, i);
    }
    Ok(())
}

/// The second operand: a register, or 16 bytes in memory.
#[inline(always)]
fn source(cpu: &Cpu, i: &Instruction) -> Vector {
    if i.is_memory() {
        read_vector(cpu, address(cpu, i)).to_le_bytes().into()
    } else {
        load(&cpu.xmm[i.base as usize & 15])
    }
}

/// The second operand if it has only 8 bytes in memory. In a register, there may be more.
#[inline(always)]
fn source_half(cpu: &Cpu, i: &Instruction) -> Vector {
    if i.is_memory() {
        (read::<u64>(cpu, address(cpu, i)) as u128).vector()
    } else {
        load(&cpu.xmm[i.base as usize & 15])
    }
}

/// The second operand if it is an MMX register or 8 bytes in memory.
#[inline(always)]
fn source_mmx(cpu: &Cpu, i: &Instruction) -> u64 {
    if i.is_memory() { read(cpu, address(cpu, i)) } else { mmx(cpu, i.base) }
}

fn mmx(cpu: &Cpu, number: u8) -> u64 {
    cpu.x87.regs[number as usize & 7].significand
}

/// MMX registers are the significands of the x87 registers. The rest becomes 1 bits, so that
/// such a register is not a number.
fn set_mmx(cpu: &mut Cpu, number: u8, value: u64) {
    let register = &mut cpu.x87.regs[number as usize & 7];
    register.significand = value;
    register.exponent = 0xFFFF;
}

/// Every MMX instruction marks all x87 registers as used, until `emms`.
fn enter_mmx(cpu: &mut Cpu) {
    cpu.x87.used = 0xFF;
    cpu.x87.top = 0;
}
