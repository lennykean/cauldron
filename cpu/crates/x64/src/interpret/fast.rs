//! The loop that runs decoded code.
//!
//! The most frequent instructions have a number of their own for each combination of size and
//! operands, so that nothing about them has to be found out while they run. `specialize`
//! gives an instruction such a number. The loop is one large `match`. In V8, that is faster
//! than a table of functions, with or without tail calls: 3.4 ns for a simple instruction
//! instead of 4.8 ns.

use super::memory::{Word, address, read, read_vector, write, write_vector};
use super::{Flow, general};
use crate::Cpu;
use crate::flags::{PARITY, compare, kind};
use crate::instruction::{Form, HIGH, Instruction, Operation};
use crate::state::{RSP, TEMP};
use guest::Exit;

// The operands. The first letter is the one that changes.
const RR: u16 = 0;
const RI: u16 = 1;
const RM: u16 = 2;
const MR: u16 = 3;
const MI: u16 = 4;

// The operations of `arithmetic`.
const ADD: u16 = 0;
const OR: u16 = 1;
const AND: u16 = 2;
const SUB: u16 = 3;
const XOR: u16 = 4;
const CMP: u16 = 5;
const TEST: u16 = 6;

// Numbers of instructions. They follow those of `Operation`.
const FIRST: u16 = 1024;

/// `size` is 0 for 1 byte, 1 for 4 bytes, 2 for 8 bytes.
const fn arithmetic_code(operation: u16, size: u16, operands: u16) -> u16 {
    FIRST + (operation * 3 + size) * 5 + operands
}

/// `cmp` or `test` together with the jump behind it.
const fn joined_code(operation: u16, size: u16, operands: u16) -> u16 {
    arithmetic_code(operation, size, operands) + JOINED - FIRST - CMP * 15
}

const JOINED: u16 = arithmetic_code(TEST + 1, 0, 0);
const MOVES: u16 = JOINED + 2 * 15;

/// `size` is 0 to 3 as everywhere else.
const fn mov_code(size: u16, operands: u16) -> u16 {
    MOVES + size * 5 + operands
}

const EXTEND: u16 = mov_code(4, 0);

/// `kind`: `MovzxByte`, `MovzxWord`, `MovsxByte`, `MovsxWord`, `MovsxDword` to 8 bytes, then
/// `MovsxByte` and `MovsxWord` to 4 bytes. `operands`: `RR` is 0, `RM` is 1.
const fn extend_code(kind: u16, operands: u16) -> u16 {
    EXTEND + kind * 2 + operands
}

const SHIFT: u16 = extend_code(7, 0);

/// `shl`, `shr`, `sar` by a constant. `size` is 1 for 8 bytes.
const fn shift_code(operation: u16, size: u16) -> u16 {
    SHIFT + operation * 2 + size
}

const OTHERS: u16 = shift_code(3, 0);
const LEA_32: u16 = OTHERS;
const LEA_64: u16 = OTHERS + 1;
const PUSH_R: u16 = OTHERS + 2;
const POP_R: u16 = OTHERS + 3;
const IMUL_RR_32: u16 = OTHERS + 4;
const IMUL_RR_64: u16 = OTHERS + 5;
const VECTOR_RR: u16 = OTHERS + 6;
const VECTOR_RM: u16 = OTHERS + 7;
const VECTOR_MR: u16 = OTHERS + 8;
const PXOR_RR: u16 = OTHERS + 9;
const MOVSD_RM: u16 = OTHERS + 10;
const MOVSD_MR: u16 = OTHERS + 11;
const MOVSS_RM: u16 = OTHERS + 12;
const MOVSS_MR: u16 = OTHERS + 13;
const CMOV_RR_32: u16 = OTHERS + 14;
const CMOV_RR_64: u16 = OTHERS + 15;
const INC_R_32: u16 = OTHERS + 16;
const INC_R_64: u16 = OTHERS + 17;
const DEC_R_32: u16 = OTHERS + 18;
const DEC_R_64: u16 = OTHERS + 19;

/// Which operands an instruction has, if the loop can deal with them.
fn operands(i: &mut Instruction) -> Option<u16> {
    if i.reg >= HIGH || (!i.is_memory() && i.base >= HIGH) {
        return None;
    }
    Some(match (i.form(), i.is_memory()) {
        (Form::RmReg, false) => RR,
        (Form::RegRm, false) => {
            // The register that changes comes first.
            core::mem::swap(&mut i.reg, &mut i.base);
            i.set_form(Form::RmReg);
            RR
        }
        (Form::RmImm, false) => RI,
        (Form::RegRm, true) => RM,
        (Form::RmReg, true) => MR,
        (Form::RmImm, true) => MI,
        (Form::RmCl, _) => return None,
    })
}

/// Gives an instruction a number of this module, if there is one for it.
pub fn specialize(i: &mut Instruction) {
    use Operation::*;
    if i.is_locked() {
        return;
    }
    let size = i.size() as u16;
    // For those that exist with 4 and 8 bytes only.
    let is_wide = size.checked_sub(2).filter(|wide| *wide < 2);
    let is_memory = i.is_memory();
    let code = match i.operation() {
        operation @ (Add | Or | And | Sub | Xor | Cmp | Test) if size != 1 => {
            let number = match operation {
                Add => ADD,
                Or => OR,
                And => AND,
                Sub => SUB,
                Xor => XOR,
                Cmp => CMP,
                _ => TEST,
            };
            operands(i).map(|operands| arithmetic_code(number, size.saturating_sub(1), operands))
        }
        Mov => operands(i).map(|operands| mov_code(size, operands)),
        MovzxByte if is_wide.is_some() && i.base < HIGH => Some(extend_code(0, is_memory as u16)),
        MovzxWord if is_wide.is_some() => Some(extend_code(1, is_memory as u16)),
        MovsxByte if size == 3 && i.base < HIGH => Some(extend_code(2, is_memory as u16)),
        MovsxWord if size == 3 => Some(extend_code(3, is_memory as u16)),
        MovsxDword if size == 3 => Some(extend_code(4, is_memory as u16)),
        MovsxByte if size == 2 && i.base < HIGH => Some(extend_code(5, is_memory as u16)),
        MovsxWord if size == 2 => Some(extend_code(6, is_memory as u16)),
        operation @ (Shl | Shr | Sar) if !is_memory && i.form() == Form::RmImm => {
            // A shift by 0 changes no flags.
            let count = i.imm & if size == 3 { 63 } else { 31 };
            let number = match operation {
                Shl => 0,
                Shr => 1,
                _ => 2,
            };
            i.imm = count;
            is_wide.filter(|_| count != 0).map(|wide| shift_code(number, wide))
        }
        Lea => is_wide.map(|wide| LEA_32 + wide),
        Push if size == 3 && !is_memory => Some(PUSH_R),
        Pop if size == 3 && !is_memory => Some(POP_R),
        Imul if i.form() == Form::RegRm && !is_memory => is_wide.map(|wide| IMUL_RR_32 + wide),
        Cmov if !is_memory => is_wide.map(|wide| CMOV_RR_32 + wide),
        Inc if !is_memory => is_wide.map(|wide| INC_R_32 + wide),
        Dec if !is_memory => is_wide.map(|wide| DEC_R_32 + wide),
        MovVector if size == 4 => {
            operands(i).map(|operands| VECTOR_RR + [0, 0, 1, 2, 0][operands as usize])
        }
        Pxor if size == 4 && !is_memory => Some(PXOR_RR),
        Movsd if is_memory => Some(if i.form() == Form::RegRm { MOVSD_RM } else { MOVSD_MR }),
        Movss if is_memory => Some(if i.form() == Form::RegRm { MOVSS_RM } else { MOVSS_MR }),
        _ => None,
    };
    if let Some(code) = code {
        i.code = code;
    }
}

/// Joins `cmp` or `test` with the conditional jump that comes next. The jump stays where it
/// is: the pair looks for its target there.
pub fn join_with_jump(previous: &mut Instruction, jump: &Instruction) {
    let first = arithmetic_code(CMP, 0, 0);
    if (first..JOINED).contains(&previous.code) && jump.reg >> 1 != PARITY {
        previous.code += JOINED - first;
    }
}

#[inline(always)]
pub fn is_verify(i: &Instruction) -> bool {
    i.code == Operation::Verify as u16
}

/// Changes a register of 4 or 8 bytes, or the lowest byte of one.
#[inline(always)]
fn set_register<T: Word>(cpu: &mut Cpu, number: u8, value: u64) {
    let value = match T::SIZE {
        0 => cpu.reg(number) & !0xFF | value & 0xFF,
        1 => cpu.reg(number) & !0xFFFF | value & 0xFFFF,
        2 => value as u32 as u64,
        _ => value,
    };
    cpu.set_reg(number, value);
}

/// Returns the two operands for `CMP`, and the result and 0 for all others.
#[inline(always)]
fn arithmetic<const OPERATION: u16, T: Word, const OPERANDS: u16>(
    cpu: &mut Cpu,
    i: &Instruction,
) -> (u64, u64) {
    let place = if OPERANDS >= RM {
        cpu.current = i;
        address(cpu, i)
    } else {
        0
    };
    let a = match OPERANDS {
        RR | RI => cpu.reg(i.base),
        RM => cpu.reg(i.reg),
        _ => read::<T>(cpu, place).to_u64(),
    };
    let b = match OPERANDS {
        RR | MR => cpu.reg(i.reg),
        RM => read::<T>(cpu, place).to_u64(),
        _ => i.constant(),
    };
    let result = match OPERATION {
        ADD => a.wrapping_add(b),
        OR => a | b,
        AND | TEST => a & b,
        SUB | CMP => a.wrapping_sub(b),
        _ => a ^ b,
    };
    if OPERATION != CMP && OPERATION != TEST {
        match OPERANDS {
            RR | RI => set_register::<T>(cpu, i.base, result),
            RM => set_register::<T>(cpu, i.reg, result),
            _ => write(cpu, place, T::from_u64(result)),
        }
    }
    match OPERATION {
        ADD => cpu.set_flags(kind::ADD + T::SIZE, a, b),
        SUB | CMP => cpu.set_flags(kind::SUB + T::SIZE, a, b),
        _ => cpu.set_flags(kind::RESULT + T::SIZE, result, 0),
    }
    if OPERATION == CMP { (a, b) } else { (result, 0) }
}

/// Runs `cmp` or `test`, and the jump behind it. `Ok` if it does not jump.
#[inline(always)]
fn joined<const OPERATION: u16, T: Word, const OPERANDS: u16>(
    cpu: &mut Cpu,
    i: &Instruction,
) -> Flow {
    let (a, b) = arithmetic::<OPERATION, T, OPERANDS>(cpu, i);
    let jump = unsafe { &*(i as *const Instruction).add(1) };
    let shift = 64 - (8 << T::SIZE);
    // After `test`, CF and OF are 0, as after a comparison with 0.
    branch(cpu, jump, compare(a << shift, b << shift, jump.reg))
}

#[inline(always)]
fn branch(cpu: &mut Cpu, jump: &Instruction, is_taken: bool) -> Flow {
    if is_taken {
        cpu.control.pc = jump.imm as u64;
        return Err(Exit::Lookup);
    }
    cpu.control.pc = jump.disp as u64;
    Ok(())
}

#[inline(always)]
fn mov<T: Word, const OPERANDS: u16>(cpu: &mut Cpu, i: &Instruction) {
    let place = if OPERANDS >= RM {
        cpu.current = i;
        address(cpu, i)
    } else {
        0
    };
    match OPERANDS {
        RR => set_register::<T>(cpu, i.base, cpu.reg(i.reg)),
        RI => set_register::<T>(cpu, i.base, i.constant()),
        RM => set_register::<T>(cpu, i.reg, read::<T>(cpu, place).to_u64()),
        MR => write(cpu, place, T::from_u64(cpu.reg(i.reg))),
        _ => write(cpu, place, T::from_u64(i.constant())),
    }
}

/// `movzx`, `movsx` and `movsxd`: `extend` makes the result from the source.
#[inline(always)]
fn extend<T: Word, const OPERANDS: u16>(
    cpu: &mut Cpu,
    i: &Instruction,
    extend: impl Fn(u64) -> u64,
) {
    let value = if OPERANDS == RR {
        T::from_u64(cpu.reg(i.base)).to_u64()
    } else {
        cpu.current = i;
        read::<T>(cpu, address(cpu, i)).to_u64()
    };
    cpu.set_reg(i.reg, extend(value));
}

/// `shl`, `shr` and `sar` by a constant that is not 0.
#[inline(always)]
fn shift<const OPERATION: u16, T: Word>(cpu: &mut Cpu, i: &Instruction) {
    let unused = 64 - (8 << T::SIZE);
    // At the upper end, so that both sizes behave in the same way.
    let value = cpu.reg(i.base) << unused;
    let count = i.imm;
    let (result, carry, overflow);
    match OPERATION {
        0 => {
            carry = value >> (64 - count) & 1;
            result = value << count >> unused;
            overflow = result >> (63 - unused) & 1 ^ carry;
        }
        1 => {
            let value = value >> unused;
            carry = value >> (count - 1) & 1;
            result = value >> count;
            overflow = value >> (63 - unused) & 1;
        }
        _ => {
            let value = value as i64 >> unused;
            carry = (value >> (count - 1)) as u64 & 1;
            result = (value >> count) as u64;
            overflow = 0;
        }
    }
    set_register::<T>(cpu, i.base, result);
    cpu.set_flags(kind::RESULT + T::SIZE, result, carry | overflow << 11);
}

/// `inc` and `dec`: `step` is 1 or -1. The carry stays as it is.
#[inline(always)]
fn step_by<T: Word>(cpu: &mut Cpu, i: &Instruction, step: u64) {
    let old = cpu.reg(i.base);
    let result = old.wrapping_add(step);
    let shift = 64 - (8 << T::SIZE);
    // Up to the smallest number, or down to the largest.
    let limit = if step == 1 { 1 << 63 } else { u64::MAX >> 1 >> shift << shift };
    let overflow = (result << shift == limit) as u64;
    let half_carry = (result ^ old) & 0x10;
    let carry = cpu.flags().carry() as u64;
    cpu.set_flags(kind::RESULT + T::SIZE, result, carry | half_carry | overflow << 11);
    set_register::<T>(cpu, i.base, result);
}

/// Writes the `match` of the loop: all combinations for some instructions, and then the rest.
macro_rules! run {
    ($cpu:ident, $i:ident;
     arithmetic $($arithmetic:ident)*;
     joined $($joined:ident)*;
     mov $($mov:ident: $size:literal)*;
     $($rest:tt)*
    ) => {
        match $i.code {
            $(
                c if c == const { arithmetic_code($arithmetic, 0, RR) } => { arithmetic::<$arithmetic, u8, RR>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 0, RI) } => { arithmetic::<$arithmetic, u8, RI>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 0, RM) } => { arithmetic::<$arithmetic, u8, RM>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 0, MR) } => { arithmetic::<$arithmetic, u8, MR>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 0, MI) } => { arithmetic::<$arithmetic, u8, MI>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 1, RR) } => { arithmetic::<$arithmetic, u32, RR>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 1, RI) } => { arithmetic::<$arithmetic, u32, RI>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 1, RM) } => { arithmetic::<$arithmetic, u32, RM>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 1, MR) } => { arithmetic::<$arithmetic, u32, MR>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 1, MI) } => { arithmetic::<$arithmetic, u32, MI>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 2, RR) } => { arithmetic::<$arithmetic, u64, RR>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 2, RI) } => { arithmetic::<$arithmetic, u64, RI>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 2, RM) } => { arithmetic::<$arithmetic, u64, RM>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 2, MR) } => { arithmetic::<$arithmetic, u64, MR>($cpu, $i); }
                c if c == const { arithmetic_code($arithmetic, 2, MI) } => { arithmetic::<$arithmetic, u64, MI>($cpu, $i); }
            )*
            $(
                c if c == const { joined_code($joined, 0, RR) } => return joined::<$joined, u8, RR>($cpu, $i),
                c if c == const { joined_code($joined, 0, RI) } => return joined::<$joined, u8, RI>($cpu, $i),
                c if c == const { joined_code($joined, 0, RM) } => return joined::<$joined, u8, RM>($cpu, $i),
                c if c == const { joined_code($joined, 0, MR) } => return joined::<$joined, u8, MR>($cpu, $i),
                c if c == const { joined_code($joined, 0, MI) } => return joined::<$joined, u8, MI>($cpu, $i),
                c if c == const { joined_code($joined, 1, RR) } => return joined::<$joined, u32, RR>($cpu, $i),
                c if c == const { joined_code($joined, 1, RI) } => return joined::<$joined, u32, RI>($cpu, $i),
                c if c == const { joined_code($joined, 1, RM) } => return joined::<$joined, u32, RM>($cpu, $i),
                c if c == const { joined_code($joined, 1, MR) } => return joined::<$joined, u32, MR>($cpu, $i),
                c if c == const { joined_code($joined, 1, MI) } => return joined::<$joined, u32, MI>($cpu, $i),
                c if c == const { joined_code($joined, 2, RR) } => return joined::<$joined, u64, RR>($cpu, $i),
                c if c == const { joined_code($joined, 2, RI) } => return joined::<$joined, u64, RI>($cpu, $i),
                c if c == const { joined_code($joined, 2, RM) } => return joined::<$joined, u64, RM>($cpu, $i),
                c if c == const { joined_code($joined, 2, MR) } => return joined::<$joined, u64, MR>($cpu, $i),
                c if c == const { joined_code($joined, 2, MI) } => return joined::<$joined, u64, MI>($cpu, $i),
            )*
            $(
                c if c == const { mov_code($size, RR) } => mov::<$mov, RR>($cpu, $i),
                c if c == const { mov_code($size, RI) } => mov::<$mov, RI>($cpu, $i),
                c if c == const { mov_code($size, RM) } => mov::<$mov, RM>($cpu, $i),
                c if c == const { mov_code($size, MR) } => mov::<$mov, MR>($cpu, $i),
                c if c == const { mov_code($size, MI) } => mov::<$mov, MI>($cpu, $i),
            )*
            $($rest)*
        }
    };
}

/// Runs a block from `first` on. `Ok` means that the next one follows at `pc`.
pub fn execute(cpu: &mut Cpu, first: *const Instruction) -> Flow {
    cpu.block = first;
    let mut at = first;
    loop {
        let i = unsafe { &*at };
        run! { cpu, i;
            arithmetic ADD OR AND SUB XOR CMP TEST;
            joined CMP TEST;
            mov u8: 0 u16: 1 u32: 2 u64: 3;

            c if c == const { extend_code(0, RR) } => extend::<u8, RR>(cpu, i, |v| v),
            c if c == const { extend_code(0, 1) } => extend::<u8, RM>(cpu, i, |v| v),
            c if c == const { extend_code(1, RR) } => extend::<u16, RR>(cpu, i, |v| v),
            c if c == const { extend_code(1, 1) } => extend::<u16, RM>(cpu, i, |v| v),
            c if c == const { extend_code(2, RR) } => extend::<u8, RR>(cpu, i, |v| v as i8 as u64),
            c if c == const { extend_code(2, 1) } => extend::<u8, RM>(cpu, i, |v| v as i8 as u64),
            c if c == const { extend_code(3, RR) } => extend::<u16, RR>(cpu, i, |v| v as i16 as u64),
            c if c == const { extend_code(3, 1) } => extend::<u16, RM>(cpu, i, |v| v as i16 as u64),
            c if c == const { extend_code(4, RR) } => extend::<u32, RR>(cpu, i, |v| v as i32 as u64),
            c if c == const { extend_code(4, 1) } => extend::<u32, RM>(cpu, i, |v| v as i32 as u64),
            c if c == const { extend_code(5, RR) } => extend::<u8, RR>(cpu, i, |v| v as i8 as u32 as u64),
            c if c == const { extend_code(5, 1) } => extend::<u8, RM>(cpu, i, |v| v as i8 as u32 as u64),
            c if c == const { extend_code(6, RR) } => extend::<u16, RR>(cpu, i, |v| v as i16 as u32 as u64),
            c if c == const { extend_code(6, 1) } => extend::<u16, RM>(cpu, i, |v| v as i16 as u32 as u64),

            c if c == const { shift_code(0, 0) } => shift::<0, u32>(cpu, i),
            c if c == const { shift_code(0, 1) } => shift::<0, u64>(cpu, i),
            c if c == const { shift_code(1, 0) } => shift::<1, u32>(cpu, i),
            c if c == const { shift_code(1, 1) } => shift::<1, u64>(cpu, i),
            c if c == const { shift_code(2, 0) } => shift::<2, u32>(cpu, i),
            c if c == const { shift_code(2, 1) } => shift::<2, u64>(cpu, i),

            LEA_32 => cpu.set_reg(i.reg, address(cpu, i) as u32 as u64),
            LEA_64 => cpu.set_reg(i.reg, address(cpu, i)),
            PUSH_R => {
                let value = cpu.reg(i.base);
                push(cpu, i, value);
            }
            POP_R => {
                cpu.current = i;
                let value = read(cpu, cpu.regs[RSP]);
                cpu.regs[RSP] = cpu.regs[RSP].wrapping_add(8);
                cpu.set_reg(i.base, value);
            }
            IMUL_RR_32 => {
                let result = cpu.reg(i.reg) as i32 as i64 * cpu.reg(i.base) as i32 as i64;
                cpu.set_reg(i.reg, result as u32 as u64);
                let is_cut = result != result as i32 as i64;
                cpu.set_flags(kind::RESULT + 2, result as u64, is_cut as u64 * 0x801);
            }
            IMUL_RR_64 => {
                let result = cpu.reg(i.reg) as i64 as i128 * cpu.reg(i.base) as i64 as i128;
                cpu.set_reg(i.reg, result as u64);
                let is_cut = result != result as i64 as i128;
                cpu.set_flags(kind::RESULT + 3, result as u64, is_cut as u64 * 0x801);
            }
            CMOV_RR_32 => {
                let is_true = cpu.flags().condition(i.imm as u8);
                cpu.set_reg(i.reg, cpu.reg(if is_true { i.base } else { i.reg }) as u32 as u64);
            }
            CMOV_RR_64 => {
                if cpu.flags().condition(i.imm as u8) {
                    cpu.set_reg(i.reg, cpu.reg(i.base));
                }
            }
            INC_R_32 => step_by::<u32>(cpu, i, 1),
            INC_R_64 => step_by::<u64>(cpu, i, 1),
            DEC_R_32 => step_by::<u32>(cpu, i, u64::MAX),
            DEC_R_64 => step_by::<u64>(cpu, i, u64::MAX),

            VECTOR_RR => cpu.set_vector(i.base, cpu.vector(i.reg)),
            VECTOR_RM => {
                cpu.current = i;
                cpu.set_vector(i.reg, read_vector(cpu, address(cpu, i)));
            }
            VECTOR_MR => {
                cpu.current = i;
                write_vector(cpu, address(cpu, i), cpu.vector(i.reg));
            }
            PXOR_RR => cpu.set_vector(i.reg, cpu.vector(i.reg) ^ cpu.vector(i.base)),
            MOVSD_RM => {
                cpu.current = i;
                cpu.set_vector(i.reg, read::<u64>(cpu, address(cpu, i)) as u128);
            }
            MOVSD_MR => {
                cpu.current = i;
                write(cpu, address(cpu, i), cpu.vector(i.reg) as u64);
            }
            MOVSS_RM => {
                cpu.current = i;
                cpu.set_vector(i.reg, read::<u32>(cpu, address(cpu, i)) as u128);
            }
            MOVSS_MR => {
                cpu.current = i;
                write(cpu, address(cpu, i), cpu.vector(i.reg) as u32);
            }

            JMP => {
                cpu.control.pc = i.imm as u64;
                return Err(Exit::Lookup);
            }
            JCC => {
                let is_taken = cpu.flags().condition(i.reg);
                return branch(cpu, i, is_taken);
            }
            CALL => {
                push(cpu, i, i.disp as u64);
                cpu.control.pc = i.imm as u64;
                return Err(Exit::Lookup);
            }
            RET => {
                cpu.current = i;
                let to = read::<u64>(cpu, cpu.regs[RSP]);
                cpu.regs[RSP] = cpu.regs[RSP].wrapping_add(8 + i.imm as u64);
                cpu.control.pc = to;
                return Err(Exit::Lookup);
            }
            CONTINUE => {
                cpu.control.pc = i.imm as u64;
                return Ok(());
            }
            ADD_SEGMENT => {
                cpu.regs[TEMP as usize] = cpu.reg(i.base).wrapping_add(cpu.reg(i.index));
            }
            SHORTEN => {
                let short = address(cpu, i) as u32 as u64;
                cpu.regs[TEMP as usize] = short.wrapping_add(cpu.reg(i.reg));
            }
            NOP => {}

            _ => {
                cpu.current = i;
                if let Err(exit) = general(cpu, i) {
                    if !matches!(exit, Exit::Lookup | Exit::Call) {
                        cpu.control.pc = current_pc(cpu);
                    }
                    return Err(exit);
                }
            }
        }
        at = unsafe { at.add(1) };
    }
}

const JMP: u16 = Operation::Jmp as u16;
const JCC: u16 = Operation::Jcc as u16;
const CALL: u16 = Operation::Call as u16;
const RET: u16 = Operation::Ret as u16;
const CONTINUE: u16 = Operation::Continue as u16;
const ADD_SEGMENT: u16 = Operation::AddSegment as u16;
const SHORTEN: u16 = Operation::ShortenAddress as u16;
const NOP: u16 = Operation::Nop as u16;

#[inline(always)]
pub fn push(cpu: &mut Cpu, i: &Instruction, value: u64) {
    cpu.current = i;
    let to = cpu.regs[RSP].wrapping_sub(8);
    write(cpu, to, value);
    cpu.regs[RSP] = to;
}

/// The address of the instruction that is running. `pc` is still that of its block.
pub fn current_pc(cpu: &Cpu) -> u64 {
    let mut pc = cpu.control.pc;
    let mut at = cpu.block;
    while at < cpu.current {
        pc += unsafe { (*at).length } as u64;
        at = unsafe { at.add(1) };
    }
    pc
}
