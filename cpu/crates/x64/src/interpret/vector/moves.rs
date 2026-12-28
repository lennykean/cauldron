//! Moves of vector registers and of parts of them, between registers and to and from memory.

use super::super::memory::{address, read_sized, write, write_sized, write_vector};
use super::lanes::{Lanes, Vector, join, load, replace_low, store};
use super::{enter_mmx, mmx, set_mmx, source, source_half, source_mmx};
use crate::Cpu;
use crate::instruction::{Form, Instruction, Operation, SHORT_ADDRESS};
use crate::state::RDI;
use core::simd::prelude::*;

pub fn execute(cpu: &mut Cpu, i: &Instruction) {
    use Operation::*;
    let operation = i.operation();
    let size = i.size();
    let is_load = i.form() == Form::RegRm;
    let old = load(&cpu.xmm[i.reg as usize & 15]);
    let result = match operation {
        MovVector if size == 3 => {
            enter_mmx(cpu);
            if is_load {
                set_mmx(cpu, i.reg, source_mmx(cpu, i));
            } else if i.is_memory() {
                write(cpu, address(cpu, i), mmx(cpu, i.reg));
            } else {
                set_mmx(cpu, i.base, mmx(cpu, i.reg));
            }
            return;
        }
        MovVector if is_load => source(cpu, i),
        MovVector if i.is_memory() => {
            return write_vector(cpu, address(cpu, i), u128::of(old));
        }
        MovVector => return store(&mut cpu.xmm[i.base as usize & 15], old),
        Movss | Movsd => return scalar(cpu, i, if operation == Movss { 2 } else { 3 }),

        MovdLoad => (general(cpu, i) as u128).vector(),
        MovdStore => return set_general(cpu, i, size, u128::of(old) as u64),
        MovdLoadMmx => {
            enter_mmx(cpu);
            return set_mmx(cpu, i.reg, general(cpu, i));
        }
        MovdStoreMmx => {
            enter_mmx(cpu);
            return set_general(cpu, i, size, mmx(cpu, i.reg));
        }
        MovqLoad => join(source_half(cpu, i), Vector::splat(0)),
        MovqStore if i.is_memory() => return write(cpu, address(cpu, i), u128::of(old) as u64),
        MovqStore => {
            return store(&mut cpu.xmm[i.base as usize & 15], join(old, Vector::splat(0)));
        }
        // `movlps` and `movhps` are only between a register and memory. Between two registers,
        // the same codes mean `movhlps` and `movlhps`.
        Movlps if !is_load => return write(cpu, address(cpu, i), u128::of(old) as u64),
        Movhps if !is_load => return write(cpu, address(cpu, i), (u128::of(old) >> 64) as u64),
        Movlps if i.is_memory() => replace_low(source_half(cpu, i), old),
        Movlps => simd_swizzle!(u64x2::of(source(cpu, i)), u64x2::of(old), [1, 3]).vector(),
        Movhps => join(old, source_half(cpu, i)),
        Movddup => {
            let half = source_half(cpu, i);
            join(half, half)
        }
        Movsldup => simd_swizzle!(u32x4::of(source(cpu, i)), [0, 0, 2, 2]).vector(),
        Movshdup => simd_swizzle!(u32x4::of(source(cpu, i)), [1, 1, 3, 3]).vector(),
        Movq2dq => {
            enter_mmx(cpu);
            (mmx(cpu, i.base) as u128).vector()
        }
        Movdq2q => {
            enter_mmx(cpu);
            let value = u128::of(source(cpu, i)) as u64;
            return set_mmx(cpu, i.reg, value);
        }
        Movmskps => {
            let signs = i32x4::of(source(cpu, i)).is_negative().to_bitmask();
            return cpu.set_reg(i.reg, signs);
        }
        Movmskpd => {
            let signs = i64x2::of(source(cpu, i)).is_negative().to_bitmask();
            return cpu.set_reg(i.reg, signs);
        }
        Pmovmskb => {
            let signs = i8x16::of(source(cpu, i)).is_negative().to_bitmask();
            return cpu.set_reg(i.reg, signs);
        }
        PmovmskbMmx => {
            enter_mmx(cpu);
            let value = (mmx(cpu, i.base) as u128).vector();
            return cpu.set_reg(i.reg, i8x16::of(value).is_negative().to_bitmask());
        }
        Maskmov => return store_masked(cpu, i),

        Pinsrb | Pinsrw | Pinsrd => return insert(cpu, i),
        Pextrb | Pextrw | Pextrd => return extract(cpu, i),
        PinsrwMmx => {
            enter_mmx(cpu);
            let place = (i.imm & 3) * 16;
            let value =
                if i.is_memory() { read_sized(cpu, address(cpu, i), 1) } else { cpu.reg(i.base) };
            let old = mmx(cpu, i.reg);
            let new = old & !(0xFFFF << place) | (value & 0xFFFF) << place;
            return set_mmx(cpu, i.reg, new);
        }
        PextrwMmx => {
            enter_mmx(cpu);
            let value = mmx(cpu, i.base) >> ((i.imm & 3) * 16);
            return cpu.set_reg(i.reg, value & 0xFFFF);
        }
        _ => return extend(cpu, i),
    };
    store(&mut cpu.xmm[i.reg as usize & 15], result);
}

/// A general register, or 4 or 8 bytes in memory.
fn general(cpu: &Cpu, i: &Instruction) -> u64 {
    if i.is_memory() {
        read_sized(cpu, address(cpu, i), i.size())
    } else if i.size() == 3 {
        cpu.reg(i.base)
    } else {
        cpu.reg(i.base) as u32 as u64
    }
}

/// Smaller values in a register are extended with 0.
fn set_general(cpu: &mut Cpu, i: &Instruction, size: u32, value: u64) {
    if i.is_memory() {
        return write_sized(cpu, address(cpu, i), size, value);
    }
    cpu.set_reg(i.base, value & u64::MAX >> (64 - (8 << size)));
}

/// `movss` and `movsd`. A load clears the rest of the register. Between registers, it stays.
fn scalar(cpu: &mut Cpu, i: &Instruction, size: u32) {
    let is_load = i.form() == Form::RegRm;
    if i.is_memory() {
        let place = address(cpu, i);
        if is_load {
            let value = read_sized(cpu, place, size);
            cpu.set_vector(i.reg, value as u128);
        } else {
            write_sized(cpu, place, size, cpu.vector(i.reg) as u64);
        }
        return;
    }
    let (from, to) = if is_load { (i.base, i.reg) } else { (i.reg, i.base) };
    let mask = u128::MAX >> (128 - (8 << size));
    cpu.set_vector(to, cpu.vector(to) & !mask | cpu.vector(from) & mask);
}

/// `maskmovdqu` and `maskmovq` have no operand for their address: it is `rdi`.
pub fn masked_address(cpu: &Cpu, i: &Instruction) -> u64 {
    let place = cpu.regs[RDI];
    let place = if i.imm & SHORT_ADDRESS != 0 { place as u32 as u64 } else { place };
    cpu.reg(i.index).wrapping_add(place)
}

/// Stores only the bytes whose mask is negative.
fn store_masked(cpu: &mut Cpu, i: &Instruction) {
    let (value, mask, count) = if i.size() == 3 {
        enter_mmx(cpu);
        (mmx(cpu, i.reg) as u128, mmx(cpu, i.base) as u128, 8)
    } else {
        (cpu.vector(i.reg), cpu.vector(i.base), 16)
    };
    let start = masked_address(cpu, i);
    for byte in 0..count {
        if mask >> (8 * byte + 7) & 1 != 0 {
            write(cpu, start + byte, (value >> (8 * byte)) as u8);
        }
    }
}

/// The size of the lane that `pinsr` and `pextr` are about.
fn lane_size(i: &Instruction) -> u32 {
    match i.operation() {
        Operation::Pinsrb | Operation::Pextrb => 0,
        Operation::Pinsrw | Operation::Pextrw => 1,
        _ => i.size(),
    }
}

fn insert(cpu: &mut Cpu, i: &Instruction) {
    let size = lane_size(i);
    let value =
        if i.is_memory() { read_sized(cpu, address(cpu, i), size) } else { cpu.reg(i.base) };
    let mask = u128::MAX >> (128 - (8 << size));
    let place = ((i.imm << size) & 15) * 8;
    let new = cpu.vector(i.reg) & !(mask << place) | (value as u128 & mask) << place;
    cpu.set_vector(i.reg, new);
}

fn extract(cpu: &mut Cpu, i: &Instruction) {
    let size = lane_size(i);
    let place = ((i.imm << size) & 15) * 8;
    if i.form() == Form::RegRm {
        // The old code of `pextrw`: the vector is the second operand.
        let value = (cpu.vector(i.base) >> place) as u16;
        return cpu.set_reg(i.reg, value as u64);
    }
    let value = (cpu.vector(i.reg) >> place) as u64;
    set_general(cpu, i, size, value);
}

/// `pmovsx` and `pmovzx`. In memory, only the lanes that are used have to exist.
fn extend(cpu: &mut Cpu, i: &Instruction) {
    use Operation::*;
    let operation = i.operation();
    let a = if i.is_memory() {
        let size = match operation {
            Pmovsxbw | Pmovsxwd | Pmovsxdq | Pmovzxbw | Pmovzxwd | Pmovzxdq => 3,
            Pmovsxbd | Pmovsxwq | Pmovzxbd | Pmovzxwq => 2,
            _ => 1,
        };
        read_sized(cpu, address(cpu, i), size)
    } else {
        cpu.vector(i.base) as u64
    };
    let a = (a as u128).vector();
    let (bytes, words, doubles) = (i8x16::of(a), i16x8::of(a), i32x4::of(a));
    let (ubytes, uwords, udoubles) = (u8x16::of(a), u16x8::of(a), u32x4::of(a));
    let result = match operation {
        Pmovsxbw => simd_swizzle!(bytes, [0, 1, 2, 3, 4, 5, 6, 7]).cast::<i16>().vector(),
        Pmovsxbd => simd_swizzle!(bytes, [0, 1, 2, 3]).cast::<i32>().vector(),
        Pmovsxbq => simd_swizzle!(bytes, [0, 1]).cast::<i64>().vector(),
        Pmovsxwd => simd_swizzle!(words, [0, 1, 2, 3]).cast::<i32>().vector(),
        Pmovsxwq => simd_swizzle!(words, [0, 1]).cast::<i64>().vector(),
        Pmovsxdq => simd_swizzle!(doubles, [0, 1]).cast::<i64>().vector(),
        Pmovzxbw => simd_swizzle!(ubytes, [0, 1, 2, 3, 4, 5, 6, 7]).cast::<u16>().vector(),
        Pmovzxbd => simd_swizzle!(ubytes, [0, 1, 2, 3]).cast::<u32>().vector(),
        Pmovzxbq => simd_swizzle!(ubytes, [0, 1]).cast::<u64>().vector(),
        Pmovzxwd => simd_swizzle!(uwords, [0, 1, 2, 3]).cast::<u32>().vector(),
        Pmovzxwq => simd_swizzle!(uwords, [0, 1]).cast::<u64>().vector(),
        _ => simd_swizzle!(udoubles, [0, 1]).cast::<u64>().vector(),
    };
    store(&mut cpu.xmm[i.reg as usize & 15], result);
}
