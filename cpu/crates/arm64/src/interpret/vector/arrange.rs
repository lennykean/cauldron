//! Moving lanes around: copies, permutations, table lookups and constants.

use super::lanes::*;
use crate::Cpu;
use crate::decode::{bit, bits};
use core::simd::Swizzle;
use core::simd::prelude::*;

/// DUP, INS, SMOV and UMOV: copies one lane, from or to a vector register.
#[inline(always)]
pub fn copy<const UNSIGNED: bool, const OPCODE: u32>(cpu: &mut Cpu, i: u32) -> bool {
    let (q, place) = (bit(i, 30), bits(i, 20, 16));
    let (n, d) = (bits(i, 9, 5) as usize, bits(i, 4, 0) as usize);
    // The lowest 1 in `place` is the size, and what is above it is the number of the lane.
    let size = place.trailing_zeros();
    if size > 3 {
        return false;
    }
    let index = place >> (size + 1);
    let general = if n == 31 { 0 } else { cpu.x[n] };
    if UNSIGNED {
        // INS, from a lane
        let from = const { OPCODE >> 1 } >> size;
        if q {
            let value = lane(&cpu.v[n], size, from);
            set_lane(&mut cpu.v[d], size, index, value);
        }
        return q;
    }
    match const { OPCODE >> 1 } {
        // DUP, from a lane and from a general register
        0b0000 | 0b0001 if q || size != 3 => {
            let is_lane = const { OPCODE >> 1 == 0 };
            let value = if is_lane { lane(&cpu.v[n], size, index) } else { general };
            let result = splat(size, value);
            store(&mut cpu.v[d], if q { result } else { low(result) });
        }
        // INS, from a general register
        0b0011 if q => set_lane(&mut cpu.v[d], size, index, general),
        // SMOV
        0b0101 if size < if q { 3 } else { 2 } => {
            let unused = 64 - (8 << size);
            let value = (lane(&cpu.v[n], size, index) << unused) as i64 >> unused;
            set_general(cpu, d, if q { value as u64 } else { value as u32 as u64 });
        }
        // UMOV
        0b0111 if q == (size == 3) => {
            let value = lane(&cpu.v[n], size, index);
            set_general(cpu, d, value);
        }
        _ => return false,
    }
    true
}

#[inline(always)]
fn set_general(cpu: &mut Cpu, d: usize, value: u64) {
    if d != 31 {
        cpu.x[d] = value;
    }
}

/// `dup d0, v1.d[1]`, which is also written as `mov`: one lane becomes the only one.
#[inline(always)]
pub fn copy_single(cpu: &mut Cpu, i: u32) -> bool {
    let place = bits(i, 20, 16);
    let size = place.trailing_zeros();
    if size > 3 {
        return false;
    }
    let value = lane(&cpu.v[bits(i, 9, 5) as usize], size, place >> (size + 1));
    store(&mut cpu.v[bits(i, 4, 0) as usize], single(3, value));
    true
}

/// ZIP, UZP and TRN. They only differ in the bits 14 to 12.
#[inline(always)]
pub fn permute<const SIZE: u32, const OPCODE: u32>(
    q: bool,
    a: Vector,
    b: Vector,
) -> Option<Vector> {
    if SIZE == 3 && !q {
        return None;
    }
    let is_second = const { OPCODE & 0b10000 != 0 };
    let result = match const { OPCODE >> 2 & 3 } {
        // UZP1, UZP2: every second lane
        0b01 => {
            let (a, b) = if q { (a, b) } else { (join(a, b), Vector::splat(0)) };
            if is_second {
                each_unsigned!(SIZE, T, |a, b| a.deinterleave(b).1)
            } else {
                each_unsigned!(SIZE, T, |a, b| a.deinterleave(b).0)
            }
        }
        // TRN1, TRN2: every second lane of `a`, with those of `b` in between
        0b10 if SIZE < 3 => {
            let bits = 8u32 << SIZE;
            each_unsigned!(const { SIZE + 1 }, T, |a, b| {
                let shift = T::splat(bits as _);
                let lower = T::splat(1 << bits) - T::splat(1);
                if is_second { (a >> shift) | (b & !lower) } else { (a & lower) | (b << shift) }
            })
        }
        // ZIP1, ZIP2: the lanes of the lower or the upper halves, taking turns
        0b10 | 0b11 if !is_second => each_unsigned!(SIZE, T, |a, b| a.interleave(b).0),
        0b10 | 0b11 if q => each_unsigned!(SIZE, T, |a, b| a.interleave(b).1),
        0b11 => {
            let both = each_narrow_unsigned!(SIZE, T, |a, b| a.interleave(b).0);
            high(both)
        }
        _ => return None,
    };
    Some(if q { result } else { low(result) })
}

/// EXT: sixteen bytes from the middle of two registers, or eight from two halves. The bits
/// 14 to 11 say where they start.
#[inline(always)]
pub fn extract<const OPCODE: u32>(q: bool, a: Vector, b: Vector) -> Option<Vector> {
    struct Middle<const OPCODE: u32>;
    impl<const OPCODE: u32> Swizzle<16> for Middle<OPCODE> {
        const INDEX: [usize; 16] = {
            let mut index = [0; 16];
            let mut n = 0;
            while n < 16 {
                index[n] = (OPCODE >> 1 & 15) as usize + n;
                n += 1;
            }
            index
        };
    }
    if q {
        Some(Middle::<OPCODE>::concat_swizzle(a, b))
    } else if const { OPCODE >> 1 < 8 } {
        Some(low(Middle::<OPCODE>::concat_swizzle(join(a, b), a)))
    } else {
        None
    }
}

/// TBL and TBX: replaces each byte by the one with that number in a table of up to four
/// registers. For numbers outside of the table, TBL gives 0, and TBX changes nothing.
#[inline(always)]
pub fn look_up<const OPCODE: u32>(cpu: &mut Cpu, i: u32) -> bool {
    let (n, m, d) = (bits(i, 9, 5), bits(i, 20, 16) as usize, bits(i, 4, 0) as usize);
    let (count, keeps) = const { ((OPCODE >> 3) + 1, OPCODE & 0b100 != 0) };
    let numbers = load(&cpu.v[m]);
    let mut result = Vector::splat(0);
    for k in 0..count {
        let part = load(&cpu.v[(n + k) as usize & 31]);
        result |= part.swizzle_dyn(numbers - Vector::splat(16 * k as u8));
    }
    if keeps {
        let is_outside = numbers.simd_ge(Vector::splat(16 * count as u8));
        result |= load(&cpu.v[d]) & is_outside.vector();
    }
    store(&mut cpu.v[d], if bit(i, 30) { result } else { low(result) });
    true
}

/// The constant of MOVI, MVNI, ORR, BIC and FMOV. AdvSIMDExpandImm
#[inline(always)]
pub const fn expand(op: bool, mode: u32, value: u32) -> u64 {
    const fn twice(value: u32) -> u64 {
        value as u64 | (value as u64) << 32
    }
    match mode >> 1 {
        0 => twice(value),
        1 => twice(value << 8),
        2 => twice(value << 16),
        3 => twice(value << 24),
        4 => twice(value | value << 16),
        5 => twice(value << 8 | value << 24),
        6 if mode & 1 == 0 => twice(value << 8 | 0xFF),
        6 => twice(value << 16 | 0xFFFF),
        _ if mode & 1 == 0 && !op => twice(value * 0x0101_0101),
        _ if mode & 1 == 0 => {
            // Each bit becomes a byte.
            let mut result = 0;
            let mut n = 0;
            while n < 8 {
                if value >> n & 1 != 0 {
                    result |= 0xFF << (8 * n);
                }
                n += 1;
            }
            result
        }
        _ if !op => twice(expand_float(value, 32) as u32),
        _ => expand_float(value, 64),
    }
}

/// The constant of `fmov d0, #1.5`: a sign, three bits of the exponent, and four bits of
/// the fraction. VFPExpandImm
#[inline(always)]
pub const fn expand_float(value: u32, bits: u32) -> u64 {
    // How many bits come between the first one of the exponent and its last two, and how
    // many follow at the end.
    let (copies, zeros) = match bits {
        16 => (2, 6),
        32 => (5, 19),
        _ => (8, 48),
    };
    // The first bit of the exponent is the opposite of the ones in between.
    let exponent = if value >> 6 & 1 != 0 { (1 << copies) - 1 } else { 1 << copies };
    let sign = (value >> 7 & 1) as u64;
    ((sign << (copies + 1) | exponent) << 6 | (value & 0x3F) as u64) << zeros
}

/// MOVI, MVNI, ORR, BIC and FMOV with a constant.
#[inline(always)]
pub fn constant<const UNSIGNED: bool, const OPCODE: u32>(cpu: &mut Cpu, i: u32) -> bool {
    let (q, mode) = (bit(i, 30), const { OPCODE >> 2 });
    // Bit 11 is for the half format, and doubles need a full register.
    if const { OPCODE & 2 != 0 } || UNSIGNED && mode == 15 && !q {
        return false;
    }
    let value = expand(UNSIGNED, mode, bits(i, 18, 16) << 5 | bits(i, 9, 5));
    let value = splat(3, value);
    let d = bits(i, 4, 0) as usize;
    let result = if mode & 1 != 0 && mode < 12 {
        let old = load(&cpu.v[d]);
        if UNSIGNED { old & !value } else { old | value }
    } else if UNSIGNED && mode < 14 {
        !value
    } else {
        value
    };
    store(&mut cpu.v[d], if q { result } else { low(result) });
    true
}
