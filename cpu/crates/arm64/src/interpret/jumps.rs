//! Jumps, calls and exceptions.

use super::arithmetic::{d as t, n};
use super::word::Word;
use crate::Cpu;
use crate::decode::{bit, bits, condition_holds, signed_bits};
use guest::Exit;

/// The link register, where a call puts the address to return to.
const LINK: u32 = 30;

/// How it goes on after an instruction.
pub enum Next {
    /// With the next instruction.
    On,
    /// Somewhere else.
    To(u64),
    /// The instruction does not exist.
    Undefined,
}

/// Jumps from `pc` by a number of instructions.
#[inline(always)]
fn near(pc: u64, distance: i32) -> Next {
    Next::To(pc.wrapping_add((distance as i64 as u64) << 2))
}

/// `b label`
#[inline(always)]
pub fn branch(i: u32, pc: u64) -> Next {
    near(pc, signed_bits(i, 25, 0))
}

/// `bl label`
#[inline(always)]
pub fn call(cpu: &mut Cpu, i: u32, pc: u64) -> Next {
    pc.wrapping_add(4).set(cpu, LINK);
    branch(i, pc)
}

/// `b.eq label`
#[inline(always)]
pub fn branch_if(cpu: &Cpu, i: u32, pc: u64) -> Next {
    if bit(i, 4) {
        Next::Undefined
    } else if condition_holds(bits(i, 3, 0), cpu.nzcv) {
        near(pc, signed_bits(i, 23, 5))
    } else {
        Next::On
    }
}

/// `cbz x0, label`, and `cbnz` with `NOT`
#[inline(always)]
pub fn branch_if_zero<W: Word, const NOT: bool>(cpu: &Cpu, i: u32, pc: u64) -> Next {
    if (W::get(cpu, t(i)) == W::ZERO) != NOT { near(pc, signed_bits(i, 23, 5)) } else { Next::On }
}

/// `tbnz x0, #3, label`, and `tbz` with `NOT`
#[inline(always)]
pub fn branch_if_bit<const NOT: bool>(cpu: &Cpu, i: u32, pc: u64) -> Next {
    let number = bits(i, 31, 31) << 5 | bits(i, 23, 19);
    if (u64::get(cpu, t(i)) >> number & 1 != 0) != NOT {
        near(pc, signed_bits(i, 18, 5))
    } else {
        Next::On
    }
}

/// The kinds of jumps to an address in a register.
pub const JUMP: u32 = 0;
pub const CALL: u32 = 1;
pub const RETURN: u32 = 2;

/// `br x0`, `blr x0` and `ret`
#[inline(always)]
pub fn branch_register<const KIND: u32>(cpu: &mut Cpu, i: u32, pc: u64) -> Next {
    if i & 0x001F_FC1F != 0x001F_0000 {
        return Next::Undefined;
    }
    let target = u64::get(cpu, n(i));
    match KIND {
        // Those with x16 and x17 go to other functions, see `Flow::TailCall`.
        JUMP if n(i) & !1 != 16 => cpu.control.jump = [pc as u32, target as u32],
        CALL => pc.wrapping_add(4).set(cpu, LINK),
        _ => {}
    }
    Next::To(target)
}

/// `svc` and `brk`. Nothing else of this kind is for programs.
#[inline(always)]
pub fn exception(cpu: &mut Cpu, i: u32) -> Exit {
    let exit = match i & 0xFFE0_001F {
        0xD400_0001 => Exit::Call,
        0xD420_0000 => Exit::Break,
        _ => return Exit::Undefined,
    };
    cpu.control.exit_info = bits(i, 20, 5) as u64;
    exit
}
