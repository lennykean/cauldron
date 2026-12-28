//! Shifts, and making lanes wider or narrower, which is the same thing half of the time.

use super::float::SATURATED;
use super::integer::saturated;
use super::lanes::*;
use core::simd::prelude::*;

/// Runs a function for each lane, as 64-bit numbers.
#[inline(always)]
fn per_lane(
    size: u32,
    unsigned: bool,
    a: Vector,
    b: Vector,
    mut f: impl FnMut(i64, i64) -> i64,
) -> Vector {
    each!(unsigned, size, T, |a, b| {
        let mut a: T = a;
        for n in 0..a.len() {
            a[n] = f(a[n] as i64, b[n] as i64) as _;
        }
        a
    })
}

/// A shift to the left, or to the right if `by` is negative. It works as if numbers had no
/// end. With `limit`, the result is not greater than that, and also sets the flag.
#[inline(always)]
fn shift_signed(flags: &mut u32, a: i64, by: i32, rounds: bool, limit: Option<i64>) -> i64 {
    if by < 0 {
        let by = -by as u32;
        return match (by, rounds) {
            (..64, true) => (a >> by) + (a >> (by - 1) & 1),
            (_, true) => 0,
            (_, false) => a >> by.min(63),
        };
    }
    let result = if by < 64 { a << by } else { 0 };
    if let Some(limit) = limit
        && a != 0
        && (by >= 64 || result >> by != a || result > limit || result < !limit)
    {
        *flags |= SATURATED;
        return if a < 0 { !limit } else { limit };
    }
    result
}

#[inline(always)]
fn shift_unsigned(flags: &mut u32, a: u64, by: i32, rounds: bool, limit: Option<u64>) -> u64 {
    if by < 0 {
        let by = -by as u32;
        let result = if by < 64 { a >> by } else { 0 };
        return if rounds && by <= 64 { result + (a >> (by - 1) & 1) } else { result };
    }
    let result = if by < 64 { a << by } else { 0 };
    if let Some(limit) = limit
        && a != 0
        && (by >= 64 || result >> by != a || result > limit)
    {
        *flags |= SATURATED;
        return limit;
    }
    result
}

/// SSHL, SRSHL, SQSHL, SQRSHL and the unsigned ones: `b` says how far, in the lowest byte
/// of each lane.
#[inline(never)]
pub fn by_register(
    flags: &mut u32,
    unsigned: bool,
    size: u32,
    opcode: u32,
    a: Vector,
    b: Vector,
) -> Vector {
    let (saturates, rounds) = (opcode & 1 != 0, opcode & 2 != 0);
    let bits = 8 << size;
    if unsigned {
        let limit = saturates.then_some(u64::MAX >> (64 - bits));
        per_lane(size, true, a, b, |a, by| {
            shift_unsigned(flags, a as u64, by as i8 as i32, rounds, limit) as i64
        })
    } else {
        let limit = saturates.then_some(i64::MAX >> (64 - bits));
        per_lane(size, false, a, b, |a, by| shift_signed(flags, a, by as i8 as i32, rounds, limit))
    }
}

/// Can `by_constant` set the flag for saturation?
pub const fn saturates(opcode: u32) -> bool {
    matches!(opcode >> 1, 0b01100 | 0b01110)
}

/// Shifts by a constant that is part of the instruction, for lanes that keep their size.
/// `amount` is `immh:immb`, and `OPCODE` has the bits 15 to 10.
#[inline(always)]
pub fn by_constant<const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32>(
    flags: &mut u32,
    amount: u32,
    a: Vector,
    d: Vector,
) -> Option<Vector> {
    let bits = 8 << SIZE;
    let (left, right) = (amount - bits, 2 * bits - amount);
    let opcode = const { OPCODE >> 1 };
    Some(match const { OPCODE >> 1 } {
        // SSHR, USHR, SSRA, USRA, SRSHR, URSHR, SRSRA, URSRA
        0b00000 | 0b00010 | 0b00100 | 0b00110 => {
            let mut result = shift_right(UNSIGNED, SIZE, right, a);
            if opcode & 0b00100 != 0 {
                let last = shift_right(UNSIGNED, SIZE, right - 1, a);
                result = each_unsigned!(SIZE, T, |result, last| result + (last & T::splat(1)));
            }
            if opcode & 0b00010 != 0 {
                result = each_unsigned!(SIZE, T, |result, d| result + d);
            }
            result
        }
        // SLI, SHL, SRI. SLI and SRI only change the bits that were shifted in.
        0b01010 if UNSIGNED => {
            let kept = shift_left(SIZE, left, Vector::splat(0xFF));
            shift_left(SIZE, left, a) | (d & !kept)
        }
        0b01010 => shift_left(SIZE, left, a),
        0b01000 if UNSIGNED => {
            let kept = shift_right(true, SIZE, right, Vector::splat(0xFF));
            shift_right(true, SIZE, right, a) | (d & !kept)
        }
        // SQSHL, UQSHL, SQSHLU
        0b01110 | 0b01100 if UNSIGNED || opcode == 0b01110 => {
            left_saturating(flags, UNSIGNED, opcode == 0b01100, SIZE, left as i32, a)
        }
        _ => return None,
    })
}

#[inline(never)]
fn left_saturating(
    flags: &mut u32,
    to_unsigned: bool,
    from_signed: bool,
    size: u32,
    by: i32,
    a: Vector,
) -> Vector {
    let bits = 8 << size;
    if !to_unsigned {
        let limit = Some(i64::MAX >> (64 - bits));
        return per_lane(size, false, a, a, |a, _| shift_signed(flags, a, by, false, limit));
    }
    let limit = Some(u64::MAX >> (64 - bits));
    per_lane(size, !from_signed, a, a, |a, _| {
        if from_signed && a < 0 {
            *flags |= SATURATED;
            return 0;
        }
        shift_unsigned(flags, a as u64, by, false, limit) as i64
    })
}

#[inline(always)]
fn shift_left(size: u32, by: u32, a: Vector) -> Vector {
    each_unsigned!(size, T, |a| a << T::splat(by as _))
}

/// `by` may be as large as a lane.
#[inline(always)]
fn shift_right(unsigned: bool, size: u32, by: u32, a: Vector) -> Vector {
    let bits = 8 << size;
    if by == bits {
        return if unsigned { Vector::splat(0) } else { shift_right(false, size, bits - 1, a) };
    }
    each!(unsigned, size, T, |a| a >> T::splat(by as _))
}

/// Shifts by a constant that also make lanes narrower: SHRN and its relatives. `SIZE` is
/// that of the narrow lanes.
#[inline(always)]
pub fn right_and_narrow<const UNSIGNED: bool, const SIZE: u32, const OPCODE: u32>(
    flags: &mut u32,
    amount: u32,
    a: Vector,
    is_upper: bool,
    d: Vector,
) -> Option<Vector> {
    if SIZE == 3 {
        return None;
    }
    let by = (16 << SIZE) - amount;
    let rounds = const { OPCODE >> 1 & 1 != 0 };
    Some(match const { OPCODE >> 2 } {
        // SQSHRUN, SQRSHRUN: from signed to unsigned
        0b1000 if UNSIGNED => {
            narrow_saturating(flags, SIZE, by, rounds, true, false, a, is_upper, d)
        }
        // SHRN, RSHRN
        0b1000 => narrow(rounds, SIZE, by, a, is_upper, d),
        // SQSHRN, SQRSHRN, UQSHRN, UQRSHRN
        0b1001 => narrow_saturating(flags, SIZE, by, rounds, !UNSIGNED, !UNSIGNED, a, is_upper, d),
        _ => return None,
    })
}

/// Shifts each wide lane to the right, and keeps its lower half. `is_upper` puts the
/// result into the upper half, next to the lower half of `d`.
#[inline(always)]
pub fn narrow(rounds: bool, size: u32, by: u32, a: Vector, is_upper: bool, d: Vector) -> Vector {
    let a = if rounds {
        // What overflows here would not be in the result anyway.
        each_unsigned!(size + 1, T, |a| a + T::splat(1 << (by - 1)))
    } else {
        a
    };
    let shifted = shift_right(true, size + 1, by, a);
    place(keep_lower_halves(size, shifted), is_upper, d)
}

/// The same, but numbers that do not fit become the nearest one that does.
#[inline(always)]
pub fn narrow_saturating(
    flags: &mut u32,
    size: u32,
    by: u32,
    rounds: bool,
    from_signed: bool,
    to_signed: bool,
    a: Vector,
    is_upper: bool,
    d: Vector,
) -> Vector {
    let mut shifted = shift_right(!from_signed, size + 1, by, a);
    if rounds {
        let last = shift_right(!from_signed, size + 1, by - 1, a);
        shifted = each_unsigned!(size + 1, T, |shifted, last| shifted + (last & T::splat(1)));
    }
    let bits = 8u32 << size;
    let (first, last) = if to_signed {
        (-1i64 << (bits - 1), (1i64 << (bits - 1)) - 1)
    } else {
        (0, (1i64 << bits) - 1)
    };
    let limited = each!(!from_signed, size + 1, T, |shifted| {
        shifted.simd_clamp(T::splat(first as _), T::splat(last as _))
    });
    let limited = saturated(flags, limited, shifted);
    place(keep_lower_halves(size, limited), is_upper, d)
}

#[inline(always)]
fn keep_lower_halves(size: u32, a: Vector) -> Vector {
    each_narrow_unsigned!(size, T, |a| T::narrow(<T as Narrow>::Wide::of(a.vector())))
}

#[inline(always)]
fn place(half: Vector, is_upper: bool, d: Vector) -> Vector {
    if is_upper { join(d, half) } else { low(half) }
}

/// SSHLL, USHLL, SHLL: takes the lower half of the lanes, makes them twice as wide, and
/// shifts them to the left. `size` is that of the narrow lanes.
#[inline(always)]
pub fn widen(unsigned: bool, size: u32, by: u32, a: Vector) -> Vector {
    let wide = each_narrow!(unsigned, size, T, |a| a.widen());
    shift_left(size + 1, by, wide)
}

/// SUQADD and USQADD: adds unsigned numbers to signed ones, or the other way around.
#[inline(never)]
pub fn add_other_kind(
    flags: &mut u32,
    d_is_unsigned: bool,
    size: u32,
    a: Vector,
    d: Vector,
) -> Vector {
    let bits = 8 << size;
    let (first, last) = if d_is_unsigned {
        (0, (1i128 << bits) - 1)
    } else {
        (-1i128 << (bits - 1), (1i128 << (bits - 1)) - 1)
    };
    let mask = u64::MAX >> (64 - bits);
    per_lane(size, true, a, d, |a, d| {
        let extend = |value: i64, unsigned| {
            if unsigned {
                (value as u64 & mask) as i128
            } else {
                (value << (64 - bits) >> (64 - bits)) as i128
            }
        };
        let sum = extend(a, !d_is_unsigned) + extend(d, d_is_unsigned);
        let result = sum.clamp(first, last);
        if result != sum {
            *flags |= SATURATED;
        }
        result as i64
    })
}
