//! Arithmetic with lanes that are integers.
//!
//! What an instruction is comes in as constant parameters, so each variant is compiled on
//! its own. `OPCODE` always has the bits 15 to 10 of the instruction.
//!
//! Instructions that can set the flag for saturation get operands whose unused lanes are 0.
//! For the others, these lanes can be anything, and so can they in the result.

use super::float::SATURATED;
use super::lanes::*;
use super::shift;
use core::simd::prelude::*;

/// Returns the first result, and remembers in FPSR if it is not the second one.
#[inline(always)]
pub fn saturated(flags: &mut u32, result: Vector, unlimited: Vector) -> Vector {
    if result != unlimited {
        *flags |= SATURATED;
    }
    result
}

/// Which instructions of `three_same` also exist for a single lane?
pub const fn exists_alone(size: u32, opcode: u32) -> bool {
    match opcode >> 1 {
        0b00001 | 0b00101 | 0b01001 | 0b01011 => true,
        0b10110 => matches!(size, 1 | 2),
        0b00110 | 0b00111 | 0b01000 | 0b01010 | 0b10000 | 0b10001 => size == 3,
        _ => false,
    }
}

/// Can `three_same` set the flag for saturation?
pub const fn saturates(opcode: u32) -> bool {
    matches!(opcode >> 1, 0b00001 | 0b00101 | 0b01001 | 0b01011 | 0b10110)
}

/// `add v0.4s, v1.4s, v2.4s` and everything else with three registers of the same kind,
/// if it works on each lane alone. `d` is what the target holds before.
#[inline(always)]
pub fn three_same<const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32>(
    flags: &mut u32,
    a: Vector,
    b: Vector,
    d: Vector,
) -> Option<Vector> {
    if const {
        SIZE == 3
            && !matches!(OPCODE >> 1, 0b00001 | 0b00011 | 0b00101..=0b01011 | 0b10000 | 0b10001)
    } {
        return None;
    }
    Some(match const { OPCODE >> 1 } {
        // SHADD, UHADD: the average, rounded down. SRHADD, URHADD: rounded up.
        0b00000 => each_narrow!(UNSIGNED, SIZE, T, |a, b| (a & b) + ((a ^ b) >> T::splat(1))),
        0b00010 => each_narrow!(UNSIGNED, SIZE, T, |a, b| (a | b) - ((a ^ b) >> T::splat(1))),
        // SHSUB, UHSUB: half the difference, rounded down.
        0b00100 => each_narrow!(UNSIGNED, SIZE, T, |a, b| ((a ^ b) >> T::splat(1)) - (!a & b)),
        // SQADD, UQADD, SQSUB, UQSUB
        0b00001 => {
            let result = each!(UNSIGNED, SIZE, T, |a, b| a.saturating_add(b));
            saturated(flags, result, each_unsigned!(SIZE, T, |a, b| a + b))
        }
        0b00101 => {
            let result = each!(UNSIGNED, SIZE, T, |a, b| a.saturating_sub(b));
            saturated(flags, result, each_unsigned!(SIZE, T, |a, b| a - b))
        }
        0b00011 => logical::<UNSIGNED, SIZE>(a, b, d),
        // CMGT, CMHI, CMGE, CMHS
        0b00110 => each!(UNSIGNED, SIZE, T, |a, b| a.simd_gt(b)),
        0b00111 => each!(UNSIGNED, SIZE, T, |a, b| a.simd_ge(b)),
        0b01000..=0b01011 => shift::by_register(flags, UNSIGNED, SIZE, OPCODE >> 1, a, b),
        0b01100 => each_narrow!(UNSIGNED, SIZE, T, |a, b| a.simd_max(b)),
        0b01101 => each_narrow!(UNSIGNED, SIZE, T, |a, b| a.simd_min(b)),
        // SABD, UABD, SABA, UABA
        0b01110 => each_narrow!(UNSIGNED, SIZE, T, |a, b| a.simd_max(b) - a.simd_min(b)),
        0b01111 => {
            each_narrow!(UNSIGNED, SIZE, T, |a, b, d| d + (a.simd_max(b) - a.simd_min(b)))
        }
        0b10000 if UNSIGNED => each_unsigned!(SIZE, T, |a, b| a - b),
        0b10000 => each_unsigned!(SIZE, T, |a, b| a + b),
        // CMEQ, CMTST
        0b10001 if UNSIGNED => each_unsigned!(SIZE, T, |a, b| a.simd_eq(b)),
        0b10001 => each_unsigned!(SIZE, T, |a, b| (a & b).simd_ne(T::splat(0))),
        // MLS, MLA, PMUL, MUL
        0b10010 if UNSIGNED => each_narrow_unsigned!(SIZE, T, |a, b, d| d - a * b),
        0b10010 => each_narrow_unsigned!(SIZE, T, |a, b, d| d + a * b),
        0b10011 if UNSIGNED && SIZE == 0 => polynomial_product(a, b),
        0b10011 if !UNSIGNED => each_narrow_unsigned!(SIZE, T, |a, b| a * b),
        // SQDMULH, SQRDMULH
        0b10110 if SIZE != 0 => product_high(flags, SIZE, UNSIGNED, a, b, None),
        _ => return None,
    })
}

/// These have no lanes. The bits for their size say which one it is.
#[inline(always)]
fn logical<const UNSIGNED: bool, const SIZE: u32>(a: Vector, b: Vector, d: Vector) -> Vector {
    match (UNSIGNED, SIZE) {
        // AND, BIC, ORR, ORN, EOR
        (false, 0) => a & b,
        (false, 1) => a & !b,
        (false, 2) => a | b,
        (false, _) => a | !b,
        (true, 0) => a ^ b,
        // BSL, BIT, BIF: choose each bit from one of two registers.
        (true, 1) => (a & d) | (b & !d),
        (true, 2) => (a & b) | (d & !b),
        (true, _) => (a & !b) | (d & b),
    }
}

/// PMUL: a multiplication that adds without carrying.
#[inline(never)]
fn polynomial_product(a: Vector, b: Vector) -> Vector {
    let mut result = Vector::splat(0);
    for i in 0..8 {
        let is_set = (b >> Vector::splat(i)) & Vector::splat(1);
        result ^= (a << Vector::splat(i)) * is_set;
    }
    result
}

/// SQDMULH and SQRDMULH: the upper half of twice the product. SQRDMLAH and SQRDMLSH also
/// add it to `d` first, or subtract it.
#[inline(never)]
pub fn product_high(
    flags: &mut u32,
    size: u32,
    rounds: bool,
    a: Vector,
    b: Vector,
    accumulator: Option<(Vector, bool)>,
) -> Vector {
    let bits = 8 << size;
    let (d, subtracts) = accumulator.unwrap_or((Vector::splat(0), false));
    // Everything is divided by two, so that it fits.
    let shift = bits - 1;
    let half = if rounds { 1i64 << (shift - 1) } else { 0 };
    let limit = i64::MAX >> (64 - bits);
    let mut one = |a: i64, b: i64, d: i64| {
        let product = if subtracts { -(a * b) } else { a * b };
        let sum = ((d << shift) + product + half) >> shift;
        let result = sum.clamp(!limit, limit);
        if result != sum {
            *flags |= SATURATED;
        }
        result
    };
    if size == 1 {
        let (a, b, d) = (i16x8::of(a), i16x8::of(b), i16x8::of(d));
        let lanes = core::array::from_fn(|n| one(a[n] as i64, b[n] as i64, d[n] as i64) as i16);
        i16x8::from_array(lanes).vector()
    } else {
        let (a, b, d) = (i32x4::of(a), i32x4::of(b), i32x4::of(d));
        let lanes = core::array::from_fn(|n| one(a[n] as i64, b[n] as i64, d[n] as i64) as i32);
        i32x4::from_array(lanes).vector()
    }
}

/// SDOT and UDOT: four products of bytes for each sum of 32 bits.
#[inline(never)]
pub fn dot_product(unsigned: bool, a: Vector, b: Vector, d: Vector) -> Vector {
    let mut sums = u32x4::of(d);
    for n in 0..16 {
        sums[n / 4] = sums[n / 4].wrapping_add(if unsigned {
            a[n] as u32 * b[n] as u32
        } else {
            (a[n] as i8 as i32 * b[n] as i8 as i32) as u32
        });
    }
    sums.vector()
}

/// Is this ADDP, SMAXP, UMAXP, SMINP or UMINP?
pub const fn is_pairwise(unsigned: bool, opcode: u32) -> bool {
    matches!(opcode, 0b10100_1 | 0b10101_1) || opcode == 0b10111_1 && !unsigned
}

/// Combines neighbours, first those of `a` and then those of `b`. With `is_half`, the
/// operands are the lower halves.
#[inline(always)]
pub fn pairwise<const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32>(
    is_half: bool,
    a: Vector,
    b: Vector,
) -> Option<Vector> {
    let (a, b) = if is_half { (join(a, b), Vector::splat(0)) } else { (a, b) };
    Some(match OPCODE {
        0b10111_1 => each_unsigned!(SIZE, T, |a, b| {
            let (even, odd) = a.deinterleave(b);
            even + odd
        }),
        0b10100_1 if SIZE != 3 => each_narrow!(UNSIGNED, SIZE, T, |a, b| {
            let (even, odd) = a.deinterleave(b);
            even.simd_max(odd)
        }),
        0b10101_1 if SIZE != 3 => each_narrow!(UNSIGNED, SIZE, T, |a, b| {
            let (even, odd) = a.deinterleave(b);
            even.simd_min(odd)
        }),
        _ => return None,
    })
}

/// One number from all lanes: ADDV, SADDLV, UADDLV, SMAXV, UMAXV, SMINV and UMINV. `UPPER`
/// is bit 16 of the instruction.
#[inline(always)]
pub fn across<const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32, const UPPER: bool>(
    is_half: bool,
    a: Vector,
) -> Option<u64> {
    if SIZE == 3 || SIZE == 2 && is_half {
        return None;
    }
    macro_rules! reduce {
        (|$x:ident| $result:expr) => {
            match (UNSIGNED, SIZE) {
                (false, 0) => reduce!(@ i8x16, u8, $x, $result),
                (true, 0) => reduce!(@ u8x16, u8, $x, $result),
                (false, 1) => reduce!(@ i16x8, u16, $x, $result),
                (true, 1) => reduce!(@ u16x8, u16, $x, $result),
                (false, _) => reduce!(@ i32x4, u32, $x, $result),
                (true, _) => reduce!(@ u32x4, u32, $x, $result),
            }
        };
        (@ $lanes:ty, $bits:ty, $x:ident, $result:expr) => {{
            let $x = <$lanes>::of($x);
            $result as $bits as u64
        }};
    }
    // Zeros in the upper half are fine for sums, but not for the smallest number.
    let sum = if is_half { low(a) } else { a };
    let any = if is_half { join(a, a) } else { a };
    Some(match const { ((UPPER as u32) << 4) | OPCODE >> 2 } {
        0b11011 if !UNSIGNED => reduce!(|sum| sum.reduce_sum()),
        0b01010 => reduce!(|any| any.reduce_max()),
        0b11010 => reduce!(|any| any.reduce_min()),
        0b00011 => match (UNSIGNED, SIZE) {
            (false, 0) => i8x16::of(sum).cast::<i16>().reduce_sum() as u16 as u64,
            (true, 0) => u8x16::of(sum).cast::<u16>().reduce_sum() as u64,
            (false, 1) => i16x8::of(sum).cast::<i32>().reduce_sum() as u32 as u64,
            (true, 1) => u16x8::of(sum).cast::<u32>().reduce_sum() as u64,
            (false, _) => i32x4::of(sum).cast::<i64>().reduce_sum() as u64,
            (true, _) => u32x4::of(sum).cast::<u64>().reduce_sum(),
        },
        _ => return None,
    })
}

/// Instructions whose operands and result have lanes of different sizes: `smull`, `uaddw`,
/// `addhn` and so on. `SIZE` is that of the narrow ones. With `is_upper`, they read the
/// upper half of narrow operands and write the upper half of a narrow result.
#[inline(always)]
pub fn three_different<const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32>(
    flags: &mut u32,
    is_upper: bool,
    a: Vector,
    b: Vector,
    d: Vector,
) -> Option<Vector> {
    if SIZE == 3 {
        return None;
    }
    // The narrow operands of most of these.
    let (x, y) = if is_upper { (high(a), high(b)) } else { (a, b) };
    Some(match const { OPCODE >> 2 } {
        // SADDL, SADDW, SSUBL, SSUBW and the unsigned ones
        0b0000 => each_narrow!(UNSIGNED, SIZE, T, |x, y| x.widen() + y.widen()),
        0b0001 => {
            each_narrow!(UNSIGNED, SIZE, T, |y| <T as Narrow>::Wide::of(a) + y.widen())
        }
        0b0010 => each_narrow!(UNSIGNED, SIZE, T, |x, y| x.widen() - y.widen()),
        0b0011 => {
            each_narrow!(UNSIGNED, SIZE, T, |y| <T as Narrow>::Wide::of(a) - y.widen())
        }
        // ADDHN, RADDHN, SUBHN, RSUBHN: the upper half of each sum
        0b0100 => {
            let sum = each_unsigned!(const { SIZE + 1 }, T, |a, b| a + b);
            shift::narrow(UNSIGNED, SIZE, 8 << SIZE, sum, is_upper, d)
        }
        0b0110 => {
            let difference = each_unsigned!(const { SIZE + 1 }, T, |a, b| a - b);
            shift::narrow(UNSIGNED, SIZE, 8 << SIZE, difference, is_upper, d)
        }
        // SABAL, UABAL, SABDL, UABDL
        0b0101 => each_narrow!(UNSIGNED, SIZE, T, |x, y| {
            let (x, y) = (x.widen(), y.widen());
            <T as Narrow>::Wide::of(d) + (x.simd_max(y) - x.simd_min(y))
        }),
        0b0111 => each_narrow!(UNSIGNED, SIZE, T, |x, y| {
            let (x, y) = (x.widen(), y.widen());
            x.simd_max(y) - x.simd_min(y)
        }),
        // SMLAL, SMLSL, SMULL and the unsigned ones
        0b1000 => each_narrow!(UNSIGNED, SIZE, T, |x, y| {
            <T as Narrow>::Wide::of(d) + x.widen() * y.widen()
        }),
        0b1010 => each_narrow!(UNSIGNED, SIZE, T, |x, y| {
            <T as Narrow>::Wide::of(d) - x.widen() * y.widen()
        }),
        0b1100 => each_narrow!(UNSIGNED, SIZE, T, |x, y| x.widen() * y.widen()),
        // SQDMLAL, SQDMLSL, SQDMULL
        0b1001 | 0b1011 | 0b1101 if !UNSIGNED && SIZE != 0 => {
            let product = each_narrow_signed!(SIZE, T, |x, y| x.widen() * y.widen());
            let wide = const { SIZE + 1 };
            let doubled = each_signed!(wide, T, |product| product.saturating_add(product));
            let unlimited = each_unsigned!(wide, T, |product| product + product);
            let doubled = saturated(flags, doubled, unlimited);
            match const { OPCODE >> 2 } {
                0b1001 => {
                    let sum = each_signed!(wide, T, |d, doubled| d.saturating_add(doubled));
                    saturated(flags, sum, each_unsigned!(wide, T, |d, doubled| d + doubled))
                }
                0b1011 => {
                    let sum = each_signed!(wide, T, |d, doubled| d.saturating_sub(doubled));
                    saturated(flags, sum, each_unsigned!(wide, T, |d, doubled| d - doubled))
                }
                _ => doubled,
            }
        }
        // PMULL
        0b1110 if !UNSIGNED && SIZE == 0 => polynomial_product_long(x, y),
        _ => return None,
    })
}

#[inline(never)]
fn polynomial_product_long(a: Vector, b: Vector) -> Vector {
    let (a, b) = (u8x16::of(a).widen(), u8x16::of(b).widen());
    let mut result = u16x8::splat(0);
    for i in 0..8 {
        result ^= (a << u16x8::splat(i)) * ((b >> u16x8::splat(i)) & u16x8::splat(1));
    }
    result.vector()
}

/// Does an instruction with one source turn wide lanes into narrow ones, or the other way
/// around? Then its `Q` bit does not say how much of the register it uses.
pub const fn changes_size(opcode: u32, upper: bool) -> bool {
    upper && matches!(opcode >> 2, 0b0010..=0b0111)
}

/// Integer instructions with one source: ABS, CNT, REV64 and so on. `UPPER` is bit 16 of
/// the instruction.
#[inline(always)]
pub fn one_source<const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32, const UPPER: bool>(
    flags: &mut u32,
    is_upper: bool,
    a: Vector,
    d: Vector,
) -> Option<Vector> {
    Some(match const { ((UPPER as u32) << 4) | OPCODE >> 2 } {
        // REV64, REV32, REV16: turns the order of the lanes around in each larger unit.
        // Turning all bytes around first, and then those in each lane, does that.
        0b00000 if !UNSIGNED && SIZE < 3 => swap_bytes::<SIZE>(u64x2::of(a).swap_bytes().vector()),
        0b00000 if UNSIGNED && SIZE < 2 => swap_bytes::<SIZE>(u32x4::of(a).swap_bytes().vector()),
        0b00001 if !UNSIGNED && SIZE == 0 => u16x8::of(a).swap_bytes().vector(),
        // SADDLP, UADDLP, SADALP, UADALP: adds neighbours into wider lanes.
        0b00010 if SIZE < 3 => add_neighbours::<UNSIGNED, SIZE>(a),
        0b00110 if SIZE < 3 => {
            let sums = add_neighbours::<UNSIGNED, SIZE>(a);
            each_unsigned!(const { SIZE + 1 }, T, |sums, d| sums + d)
        }
        // SUQADD, USQADD: adds numbers of the other kind.
        0b00011 => shift::add_other_kind(flags, UNSIGNED, SIZE, a, d),
        // CLZ, CLS
        0b00100 if UNSIGNED && SIZE < 3 => each_narrow_unsigned!(SIZE, T, |a| {
            let zeros: T = a.leading_zeros().cast();
            zeros
        }),
        0b00100 if SIZE < 3 => each_narrow_signed!(SIZE, T, |a| {
            let same = a ^ (a >> T::splat((8 << SIZE) - 1));
            let zeros: T = same.leading_zeros().cast();
            zeros - T::splat(1)
        }),
        // CNT, NOT, RBIT
        0b00101 if !UNSIGNED && SIZE == 0 => a.count_ones(),
        0b00101 if UNSIGNED && SIZE == 0 => !a,
        0b00101 if UNSIGNED && SIZE == 1 => a.reverse_bits(),
        // SQNEG, SQABS. The smallest number has no positive counterpart.
        0b00111 => {
            let (result, unlimited) = if UNSIGNED {
                (each_signed!(SIZE, T, |a| a.saturating_neg()), each_signed!(SIZE, T, |a| -a))
            } else {
                (each_signed!(SIZE, T, |a| a.saturating_abs()), each_signed!(SIZE, T, |a| a.abs()))
            };
            saturated(flags, result, unlimited)
        }
        // CMGT, CMGE, CMEQ, CMLE, CMLT with 0
        0b01000 if UNSIGNED => each_signed!(SIZE, T, |a| a.simd_ge(T::splat(0))),
        0b01000 => each_signed!(SIZE, T, |a| a.simd_gt(T::splat(0))),
        0b01001 if UNSIGNED => each_signed!(SIZE, T, |a| a.simd_le(T::splat(0))),
        0b01001 => each_signed!(SIZE, T, |a| a.simd_eq(T::splat(0))),
        0b01010 if !UNSIGNED => each_signed!(SIZE, T, |a| a.simd_lt(T::splat(0))),
        // NEG, ABS
        0b01011 if UNSIGNED => each_signed!(SIZE, T, |a| -a),
        0b01011 => each_signed!(SIZE, T, |a| a.abs()),
        // SQXTUN, XTN, SQXTN, UQXTN
        0b10010 if UNSIGNED && SIZE < 3 => {
            shift::narrow_saturating(flags, SIZE, 0, false, true, false, a, is_upper, d)
        }
        0b10010 if SIZE < 3 => shift::narrow(false, SIZE, 0, a, is_upper, d),
        0b10100 if SIZE < 3 => {
            shift::narrow_saturating(flags, SIZE, 0, false, !UNSIGNED, !UNSIGNED, a, is_upper, d)
        }
        // SHLL: shifts to the left by the size of a lane.
        0b10011 if UNSIGNED && SIZE < 3 => {
            let a = if is_upper { high(a) } else { a };
            shift::widen(true, SIZE, 8 << SIZE, a)
        }
        _ => return None,
    })
}

#[inline(always)]
fn swap_bytes<const SIZE: u32>(a: Vector) -> Vector {
    match SIZE {
        0 => a,
        1 => u16x8::of(a).swap_bytes().vector(),
        _ => u32x4::of(a).swap_bytes().vector(),
    }
}

#[inline(always)]
fn add_neighbours<const UNSIGNED: bool, const SIZE: u32>(a: Vector) -> Vector {
    // The upper lane of each pair, and the lower one, both as wide numbers.
    each!(UNSIGNED, const { SIZE + 1 }, T, |a| {
        let shift = T::splat((8 << SIZE) as _);
        (a >> shift) + ((a << shift) >> shift)
    })
}
