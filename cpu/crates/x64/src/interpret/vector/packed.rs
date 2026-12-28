//! Integers in vector registers. The same operations exist for MMX registers.

use super::lanes::{Lanes, Vector, join, load, store};
use super::{address, enter_mmx, mmx, read, set_mmx, source, source_mmx};
use crate::Cpu;
use crate::flags::{CF, ZF, kind};
use crate::instruction::{Form, Instruction, Operation};
use core::simd::prelude::*;

pub fn execute(cpu: &mut Cpu, i: &Instruction) {
    let operation = i.operation();
    if i.form() == Form::RmImm {
        return shift_by_constant(cpu, i);
    }
    if i.size() == 3 {
        enter_mmx(cpu);
        let a = mmx(cpu, i.reg);
        let b = source_mmx(cpu, i);
        return set_mmx(cpu, i.reg, short(operation, a, b, i.imm));
    }
    let a = load(&cpu.xmm[i.reg as usize & 15]);
    let b = if operation == Operation::Insertps && i.is_memory() {
        (read::<u32>(cpu, address(cpu, i)) as u128).vector()
    } else {
        source(cpu, i)
    };
    let result = match operation {
        Operation::Ptest => {
            let (a, b) = (u64x2::of(a), u64x2::of(b));
            let is_zero = (a & b).simd_eq(u64x2::splat(0)).all();
            let is_inside = (!a & b).simd_eq(u64x2::splat(0)).all();
            let flags = if is_zero { ZF } else { 0 } | if is_inside { CF } else { 0 };
            return cpu.set_flags(kind::EXPLICIT, flags as u64, 0);
        }
        // These take the lanes whose sign is set in xmm0 from the second operand.
        Operation::Pblendvb => {
            let mask = i8x16::of(load(&cpu.xmm[0])).is_negative();
            mask.select(b, a)
        }
        Operation::Blendvps => {
            let mask = i32x4::of(load(&cpu.xmm[0])).is_negative();
            mask.select(u32x4::of(b), u32x4::of(a)).vector()
        }
        Operation::Blendvpd => {
            let mask = i64x2::of(load(&cpu.xmm[0])).is_negative();
            mask.select(u64x2::of(b), u64x2::of(a)).vector()
        }
        Operation::Insertps => insert(a, b, i),
        _ => compute(operation, a, b, i.imm),
    };
    store(&mut cpu.xmm[i.reg as usize & 15], result);
}

/// `insertps`: puts one lane into `a`, and clears others. In memory, `b` is only one lane.
fn insert(a: Vector, b: Vector, i: &Instruction) -> Vector {
    let mut lanes = u32x4::of(a).to_array();
    let from = if i.is_memory() { 0 } else { i.imm >> 6 & 3 };
    lanes[(i.imm >> 4 & 3) as usize] = u32x4::of(b).to_array()[from as usize];
    for (n, lane) in lanes.iter_mut().enumerate() {
        if i.imm >> n & 1 != 0 {
            *lane = 0;
        }
    }
    u32x4::from_array(lanes).vector()
}

fn shift_by_constant(cpu: &mut Cpu, i: &Instruction) {
    let operation = i.operation();
    let count = i.imm as u64;
    if i.size() == 3 {
        enter_mmx(cpu);
        let result = shift(operation, (mmx(cpu, i.base) as u128).vector(), count);
        return set_mmx(cpu, i.base, u128::of(result) as u64);
    }
    let register = &mut cpu.xmm[i.base as usize & 15];
    let result = match operation {
        // These two move the register as a whole, by bytes.
        Operation::Psrldq if count < 16 => (*register >> (8 * count)).vector(),
        Operation::Pslldq if count < 16 => (*register << (8 * count)).vector(),
        Operation::Psrldq | Operation::Pslldq => Vector::splat(0),
        _ => shift(operation, load(register), count),
    };
    store(register, result);
}

/// Shifts all lanes by the same count. A count that is too large leaves nothing but signs.
fn shift(operation: Operation, a: Vector, count: u64) -> Vector {
    use Operation::*;
    let zero = Vector::splat(0);
    let bits = match operation {
        Psrlw | Psraw | Psllw => 16,
        Psrld | Psrad | Pslld => 32,
        _ => 64,
    };
    if count >= bits {
        return match operation {
            Psraw => (i16x8::of(a) >> i16x8::splat(15)).vector(),
            Psrad => (i32x4::of(a) >> i32x4::splat(31)).vector(),
            _ => zero,
        };
    }
    match operation {
        Psrlw => (u16x8::of(a) >> u16x8::splat(count as u16)).vector(),
        Psraw => (i16x8::of(a) >> i16x8::splat(count as i16)).vector(),
        Psllw => (u16x8::of(a) << u16x8::splat(count as u16)).vector(),
        Psrld => (u32x4::of(a) >> u32x4::splat(count as u32)).vector(),
        Psrad => (i32x4::of(a) >> i32x4::splat(count as i32)).vector(),
        Pslld => (u32x4::of(a) << u32x4::splat(count as u32)).vector(),
        Psrlq => (u64x2::of(a) >> u64x2::splat(count)).vector(),
        _ => (u64x2::of(a) << u64x2::splat(count)).vector(),
    }
}

/// An operation with registers of 8 bytes. Most work in the lower half of a larger one.
fn short(operation: Operation, a: u64, b: u64, constant: u32) -> u64 {
    use Operation::*;
    let long = |value: u64| (value as u128).vector();
    let low = |vector: Vector| u128::of(vector) as u64;
    match operation {
        // The upper halves of 8 bytes are in the upper half of what the lower ones of 16 give.
        Punpckhbw => (u128::of(compute(Punpcklbw, long(a), long(b), 0)) >> 64) as u64,
        Punpckhwd => (u128::of(compute(Punpcklwd, long(a), long(b), 0)) >> 64) as u64,
        Punpckhdq => (u128::of(compute(Punpckldq, long(a), long(b), 0)) >> 64) as u64,
        // These put the results for `a` before those for `b`.
        Packsswb | Packssdw | Packuswb | Phaddw | Phaddd | Phaddsw | Phsubw | Phsubd | Phsubsw => {
            let both = join(long(a), long(b));
            low(compute(operation, both, both, 0))
        }
        Pshufb => low(compute(Pshufb, long(a), (b as u128 & 0x8787_8787_8787_8787).vector(), 0)),
        Pshufw => low(compute(Pshuflw, long(0), long(b), constant)),
        Palignr => {
            let both = (a as u128) << 64 | b as u128;
            if constant < 16 { (both >> (8 * constant)) as u64 } else { 0 }
        }
        _ => low(compute(operation, long(a), long(b), constant)),
    }
}

macro_rules! lanewise {
    ($t:ty, $a:ident, $b:ident, $result:expr) => {{
        let ($a, $b) = (<$t>::of($a), <$t>::of($b));
        $result.vector()
    }};
}

fn compute(operation: Operation, a: Vector, b: Vector, constant: u32) -> Vector {
    use Operation::*;
    match operation {
        Pand => a & b,
        Pandn => !a & b,
        Por => a | b,
        Pxor => a ^ b,

        Punpcklbw => {
            simd_swizzle!(a, b, [0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23])
        }
        Punpckhbw => {
            simd_swizzle!(a, b, [8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31])
        }
        Punpcklwd => lanewise!(u16x8, a, b, simd_swizzle!(a, b, [0, 8, 1, 9, 2, 10, 3, 11])),
        Punpckhwd => lanewise!(u16x8, a, b, simd_swizzle!(a, b, [4, 12, 5, 13, 6, 14, 7, 15])),
        Punpckldq => lanewise!(u32x4, a, b, simd_swizzle!(a, b, [0, 4, 1, 5])),
        Punpckhdq => lanewise!(u32x4, a, b, simd_swizzle!(a, b, [2, 6, 3, 7])),
        Punpcklqdq => join(a, b),
        Punpckhqdq => lanewise!(u64x2, a, b, simd_swizzle!(a, b, [1, 3])),
        Packsswb => pack_words(a, b, -128, 127),
        Packuswb => pack_words(a, b, 0, 255),
        Packssdw => pack_doubles(a, b, -32768, 32767),
        Packusdw => pack_doubles(a, b, 0, 65535),

        Pcmpeqb => a.simd_eq(b).vector(),
        Pcmpeqw => lanewise!(u16x8, a, b, a.simd_eq(b)),
        Pcmpeqd => lanewise!(u32x4, a, b, a.simd_eq(b)),
        Pcmpeqq => lanewise!(u64x2, a, b, a.simd_eq(b)),
        Pcmpgtb => lanewise!(i8x16, a, b, a.simd_gt(b)),
        Pcmpgtw => lanewise!(i16x8, a, b, a.simd_gt(b)),
        Pcmpgtd => lanewise!(i32x4, a, b, a.simd_gt(b)),
        Pcmpgtq => lanewise!(i64x2, a, b, a.simd_gt(b)),

        Paddb => a + b,
        Paddw => lanewise!(u16x8, a, b, (a + b)),
        Paddd => lanewise!(u32x4, a, b, (a + b)),
        Paddq => lanewise!(u64x2, a, b, (a + b)),
        Paddsb => lanewise!(i8x16, a, b, a.saturating_add(b)),
        Paddsw => lanewise!(i16x8, a, b, a.saturating_add(b)),
        Paddusb => a.saturating_add(b),
        Paddusw => lanewise!(u16x8, a, b, a.saturating_add(b)),
        Psubb => a - b,
        Psubw => lanewise!(u16x8, a, b, (a - b)),
        Psubd => lanewise!(u32x4, a, b, (a - b)),
        Psubq => lanewise!(u64x2, a, b, (a - b)),
        Psubsb => lanewise!(i8x16, a, b, a.saturating_sub(b)),
        Psubsw => lanewise!(i16x8, a, b, a.saturating_sub(b)),
        Psubusb => a.saturating_sub(b),
        Psubusw => lanewise!(u16x8, a, b, a.saturating_sub(b)),

        Pmullw => lanewise!(u16x8, a, b, (a * b)),
        Pmulld => lanewise!(u32x4, a, b, (a * b)),
        Pmulhw => signed_products(a, b, |product| product >> i32x4::splat(16)),
        Pmulhuw => {
            let (a, b) = (u16x8::of(a), u16x8::of(b));
            let half = |a: u16x4, b: u16x4| (a.cast::<u32>() * b.cast::<u32>()).vector();
            let low = half(simd_swizzle!(a, [0, 1, 2, 3]), simd_swizzle!(b, [0, 1, 2, 3]));
            let high = half(simd_swizzle!(a, [4, 5, 6, 7]), simd_swizzle!(b, [4, 5, 6, 7]));
            // The upper half of each product.
            simd_swizzle!(u16x8::of(low), u16x8::of(high), [1, 3, 5, 7, 9, 11, 13, 15]).vector()
        }
        Pmulhrsw => {
            let round = |product: i32x4| {
                ((product >> i32x4::splat(14)) + i32x4::splat(1)) >> i32x4::splat(1)
            };
            signed_products(a, b, round)
        }
        Pmuludq => {
            let mask = u64x2::splat(0xFFFF_FFFF);
            ((u64x2::of(a) & mask) * (u64x2::of(b) & mask)).vector()
        }
        Pmuldq => {
            let extend = |v: Vector| (i64x2::of(v) << i64x2::splat(32)) >> i64x2::splat(32);
            (extend(a) * extend(b)).vector()
        }
        Pmaddwd => {
            let (low, high) = products(a, b);
            add_pairs(low, high).vector()
        }
        Pmaddubsw => {
            let half = |a: u8x8, b: i8x8| a.cast::<i16>() * b.cast::<i16>();
            let b = i8x16::of(b);
            const EVEN: [usize; 8] = [0, 2, 4, 6, 8, 10, 12, 14];
            const ODD: [usize; 8] = [1, 3, 5, 7, 9, 11, 13, 15];
            let even = half(simd_swizzle!(a, EVEN), simd_swizzle!(b, EVEN));
            let odd = half(simd_swizzle!(a, ODD), simd_swizzle!(b, ODD));
            even.saturating_add(odd).vector()
        }

        Pminub => a.simd_min(b),
        Pminuw => lanewise!(u16x8, a, b, a.simd_min(b)),
        Pminud => lanewise!(u32x4, a, b, a.simd_min(b)),
        Pminsb => lanewise!(i8x16, a, b, a.simd_min(b)),
        Pminsw => lanewise!(i16x8, a, b, a.simd_min(b)),
        Pminsd => lanewise!(i32x4, a, b, a.simd_min(b)),
        Pmaxub => a.simd_max(b),
        Pmaxuw => lanewise!(u16x8, a, b, a.simd_max(b)),
        Pmaxud => lanewise!(u32x4, a, b, a.simd_max(b)),
        Pmaxsb => lanewise!(i8x16, a, b, a.simd_max(b)),
        Pmaxsw => lanewise!(i16x8, a, b, a.simd_max(b)),
        Pmaxsd => lanewise!(i32x4, a, b, a.simd_max(b)),
        // The average, rounded up.
        Pavgb => (a | b) - ((a ^ b) >> u8x16::splat(1)),
        Pavgw => lanewise!(u16x8, a, b, ((a | b) - ((a ^ b) >> u16x8::splat(1)))),
        Psadbw => {
            let distance = a.simd_max(b) - a.simd_min(b);
            // Adds up more and more neighbours.
            let words = u16x8::of(distance);
            let words = (words & u16x8::splat(0xFF)) + (words >> u16x8::splat(8));
            let all = u64x2::of(words.vector());
            let all = all + (all >> u64x2::splat(32));
            let all = all + (all >> u64x2::splat(16));
            (all & u64x2::splat(0xFFFF)).vector()
        }

        Pabsb => i8x16::of(b).abs().vector(),
        Pabsw => i16x8::of(b).abs().vector(),
        Pabsd => i32x4::of(b).abs().vector(),
        Psignb => lanewise!(i8x16, a, b, (a * b.signum())),
        Psignw => lanewise!(i16x8, a, b, (a * b.signum())),
        Psignd => lanewise!(i32x4, a, b, (a * b.signum())),
        Phaddw => neighbours16(a, b, |x, y| x + y),
        Phaddsw => neighbours16(a, b, |x, y| x.saturating_add(y)),
        Phsubw => neighbours16(a, b, |x, y| x - y),
        Phsubsw => neighbours16(a, b, |x, y| x.saturating_sub(y)),
        Phaddd => neighbours32(a, b, |x, y| x + y),
        Phsubd => neighbours32(a, b, |x, y| x - y),
        Phminposuw => {
            let lanes = u16x8::of(b).to_array();
            let (mut smallest, mut place) = (lanes[0], 0);
            for (n, lane) in lanes.into_iter().enumerate() {
                if lane < smallest {
                    (smallest, place) = (lane, n);
                }
            }
            (smallest as u128 | (place as u128) << 16).vector()
        }
        Mpsadbw => sums_of_differences(a, b, constant),

        Psrlw | Psrld | Psrlq | Psraw | Psrad | Psllw | Pslld | Psllq => {
            shift(operation, a, u128::of(b) as u64)
        }

        // Bytes with bit 7 become 0, and so does everything behind the end.
        Pshufb => a.swizzle_dyn(b & u8x16::splat(0x8F)),
        Pshufd => {
            let b = u32x4::of(b).to_array();
            u32x4::from_array([0, 2, 4, 6].map(|n| b[(constant >> n & 3) as usize])).vector()
        }
        Pshuflw | Pshufhw => {
            let mut lanes = u16x8::of(b).to_array();
            let first = if operation == Pshuflw { 0 } else { 4 };
            let old = lanes;
            for n in 0..4 {
                lanes[first + n] = old[first + (constant >> (2 * n) & 3) as usize];
            }
            u16x8::from_array(lanes).vector()
        }
        Shufps => {
            let (a, b) = (u32x4::of(a).to_array(), u32x4::of(b).to_array());
            let pick = |from: [u32; 4], n: u32| from[(constant >> n & 3) as usize];
            u32x4::from_array([pick(a, 0), pick(a, 2), pick(b, 4), pick(b, 6)]).vector()
        }
        Shufpd => {
            let (a, b) = (u64x2::of(a).to_array(), u64x2::of(b).to_array());
            let result = [a[(constant & 1) as usize], b[(constant >> 1 & 1) as usize]];
            u64x2::from_array(result).vector()
        }
        Palignr => {
            let (high, low) = (u128::of(a), u128::of(b));
            match constant {
                0 => b,
                1..16 => (low >> (8 * constant) | high << (128 - 8 * constant)).vector(),
                16..32 => (high >> (8 * (constant - 16))).vector(),
                _ => Vector::splat(0),
            }
        }
        Blendps => {
            let mask = mask32x4::from_bitmask(constant as u64 & 15);
            mask.select(u32x4::of(b), u32x4::of(a)).vector()
        }
        Blendpd => {
            let mask = mask64x2::from_bitmask(constant as u64 & 3);
            mask.select(u64x2::of(b), u64x2::of(a)).vector()
        }
        Pblendw => {
            let mask = mask16x8::from_bitmask(constant as u64 & 0xFF);
            mask.select(u16x8::of(b), u16x8::of(a)).vector()
        }
        _ => unreachable!(),
    }
}

/// The products of all signed 16-bit lanes, with 32 bits each.
#[inline(always)]
fn products(a: Vector, b: Vector) -> (i32x4, i32x4) {
    let (a, b) = (i16x8::of(a), i16x8::of(b));
    let half = |a: i16x4, b: i16x4| a.cast::<i32>() * b.cast::<i32>();
    (
        half(simd_swizzle!(a, [0, 1, 2, 3]), simd_swizzle!(b, [0, 1, 2, 3])),
        half(simd_swizzle!(a, [4, 5, 6, 7]), simd_swizzle!(b, [4, 5, 6, 7])),
    )
}

/// 16 bits from each product.
#[inline(always)]
fn signed_products(a: Vector, b: Vector, pick: impl Fn(i32x4) -> i32x4) -> Vector {
    let (low, high) = products(a, b);
    let (low, high) = (i16x8::of(pick(low).vector()), i16x8::of(pick(high).vector()));
    simd_swizzle!(low, high, [0, 2, 4, 6, 8, 10, 12, 14]).vector()
}

#[inline(always)]
fn add_pairs(a: i32x4, b: i32x4) -> i32x4 {
    simd_swizzle!(a, b, [0, 2, 4, 6]) + simd_swizzle!(a, b, [1, 3, 5, 7])
}

/// Combines each lane with its neighbour: first those of `a`, then those of `b`.
#[inline(always)]
fn neighbours16(a: Vector, b: Vector, combine: impl Fn(i16x8, i16x8) -> i16x8) -> Vector {
    let (a, b) = (i16x8::of(a), i16x8::of(b));
    let even = simd_swizzle!(a, b, [0, 2, 4, 6, 8, 10, 12, 14]);
    let odd = simd_swizzle!(a, b, [1, 3, 5, 7, 9, 11, 13, 15]);
    combine(even, odd).vector()
}

#[inline(always)]
fn neighbours32(a: Vector, b: Vector, combine: impl Fn(i32x4, i32x4) -> i32x4) -> Vector {
    let (a, b) = (i32x4::of(a), i32x4::of(b));
    let even = simd_swizzle!(a, b, [0, 2, 4, 6]);
    let odd = simd_swizzle!(a, b, [1, 3, 5, 7]);
    combine(even, odd).vector()
}

/// Makes 8-bit lanes from signed 16-bit lanes. What does not fit becomes the nearest limit.
#[inline(always)]
fn pack_words(a: Vector, b: Vector, least: i16, most: i16) -> Vector {
    let limit = |v: Vector| {
        u8x16::of(i16x8::of(v).simd_clamp(i16x8::splat(least), i16x8::splat(most)).vector())
    };
    const EVEN: [usize; 16] = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30];
    simd_swizzle!(limit(a), limit(b), EVEN)
}

#[inline(always)]
fn pack_doubles(a: Vector, b: Vector, least: i32, most: i32) -> Vector {
    let limit = |v: Vector| {
        u16x8::of(i32x4::of(v).simd_clamp(i32x4::splat(least), i32x4::splat(most)).vector())
    };
    simd_swizzle!(limit(a), limit(b), [0, 2, 4, 6, 8, 10, 12, 14]).vector()
}

/// `mpsadbw`: the distances between 4 bytes of `b` and those at 8 places of `a`.
fn sums_of_differences(a: Vector, b: Vector, constant: u32) -> Vector {
    let (a, b) = (a.to_array(), b.to_array());
    let first_a = (constant >> 2 & 1) as usize * 4;
    let first_b = (constant & 3) as usize * 4;
    let mut sums = [0u16; 8];
    for (n, sum) in sums.iter_mut().enumerate() {
        for byte in 0..4 {
            *sum += a[first_a + n + byte].abs_diff(b[first_b + byte]) as u16;
        }
    }
    u16x8::from_array(sums).vector()
}
