//! Shifts, and making lanes narrower, which often goes together.

use super::arrange::{ZERO, gather, join};
use super::integer::{ADD, is_for_upper, widen};
use super::{
    ASSIST, Lanes, all_lanes, d, floats, get_vector, is_single, n, note_saturation, set_lanes,
    set_vector, used, with_n,
};
use crate::decode::{bit, bits};
use translate::{Builder, Value};
use wasm::op;

const SHL: Lanes = [op::I8X16_SHL, op::I16X8_SHL, op::I32X4_SHL, op::I64X2_SHL];
const SHR_S: Lanes = [op::I8X16_SHR_S, op::I16X8_SHR_S, op::I32X4_SHR_S, op::I64X2_SHR_S];
const SHR_U: Lanes = [op::I8X16_SHR_U, op::I16X8_SHR_U, op::I32X4_SHR_U, op::I64X2_SHR_U];

/// How to shift to the right.
type Shift = fn(&mut Builder, bool, u32, u32, Value) -> Value;

/// Shifts each lane to the left, by less than its size.
pub fn left(b: &mut Builder, size: u32, by: u32, x: Value) -> Value {
    if by == 0 {
        return x;
    }
    let by = b.i32(by as i32);
    b.op(SHL[size as usize], &[x, by])
}

/// Shifts each lane to the right, by up to its size.
pub fn right(b: &mut Builder, unsigned: bool, size: u32, by: u32, x: Value) -> Value {
    let bits = 8 << size;
    if by == 0 {
        return x;
    }
    if by >= bits && unsigned {
        return b.v128(0);
    }
    let by = b.i32(by.min(bits - 1) as i32);
    b.op(if unsigned { SHR_U } else { SHR_S }[size as usize], &[x, by])
}

/// The same, but rounded to the nearest number.
fn right_rounded(b: &mut Builder, unsigned: bool, size: u32, by: u32, x: Value) -> Value {
    let result = right(b, unsigned, size, by, x);
    // The last bit that is shifted out
    let (last, one) = (right(b, unsigned, size, by - 1, x), all_lanes(b, size, 1));
    let last = b.op(op::V128_AND, &[last, one]);
    b.op(ADD[size as usize], &[result, last])
}

/// `shl v0.4s, v1.4s, #3` and everything else that shifts by a constant
pub fn by_constant(b: &mut Builder, i: u32, _: u32) {
    let (unsigned, opcode, amount) = (bit(i, 29), bits(i, 15, 11), bits(i, 22, 16));
    // The first 1 says how large the lanes are. What follows is the distance.
    let size = amount.ilog2() - 3;
    let lane = 8 << size;
    let (to_left, to_right) = (amount - lane, 2 * lane - amount);
    if opcode >= 0b11100 {
        return floats::fixed_point(b, i, size == 3, to_right);
    }
    let x = get_vector(b, n(i));
    let result = match opcode {
        // SSHR, USHR, SSRA, USRA, SRSHR, URSHR, SRSRA, URSRA
        0b00000 | 0b00010 | 0b00100 | 0b00110 => {
            let shift: Shift = if opcode & 0b00100 != 0 { right_rounded } else { right };
            let result = shift(b, unsigned, size, to_right, x);
            if opcode & 0b00010 != 0 {
                let old = get_vector(b, d(i));
                b.op(ADD[size as usize], &[old, result])
            } else {
                result
            }
        }
        // SHL, SLI, SRI. The last two only change the bits that are shifted in.
        0b01010 if !unsigned => left(b, size, to_left, x),
        0b01010 | 0b01000 => {
            let all = u64::MAX >> (64 - lane);
            let (shifted, mask) = if opcode == 0b01010 {
                (left(b, size, to_left, x), all << to_left)
            } else {
                (right(b, true, size, to_right, x), all.checked_shr(to_right).unwrap_or(0))
            };
            let (mask, old) = (all_lanes(b, size, mask), get_vector(b, d(i)));
            b.op(op::V128_BITSELECT, &[shifted, old, mask])
        }
        // SQSHL, UQSHL, SQSHLU
        0b01110 | 0b01100 => {
            let x = used(b, i, size, x);
            let shifted = left(b, size, to_left, x);
            let back = right(b, unsigned, size, to_left, shifted);
            let mut wrong = b.op(op::V128_XOR, &[back, x]);
            if opcode == 0b01100 {
                // The result has no sign, so negative numbers do not fit.
                let sign = right(b, false, size, lane - 1, x);
                wrong = b.op(op::V128_OR, &[wrong, sign]);
            }
            let is_rare = b.op(op::V128_ANY_TRUE, &[wrong]);
            let result = b.assist_if(is_rare, shifted, ASSIST, with_n(i), &[x]);
            return set_vector(b, d(i), true, result);
        }
        // SSHLL, USHLL
        0b10100 => {
            let wide = widen(b, unsigned, size, is_for_upper(i), x);
            let result = left(b, size + 1, to_left, wide);
            return set_vector(b, d(i), true, result);
        }
        // SHRN, RSHRN
        0b10000 | 0b10001 if !unsigned => {
            let result = narrow(b, i, size, opcode & 1 != 0, to_right, x);
            return set_vector(b, d(i), true, result);
        }
        // SQSHRUN, SQRSHRUN, SQSHRN, SQRSHRN, UQSHRN, UQRSHRN
        _ => {
            let (from_signed, to_signed) = (opcode < 0b10010 || !unsigned, !unsigned);
            let shift: Shift = if opcode & 1 != 0 { right_rounded } else { right };
            let shifted = shift(b, !from_signed, size + 1, to_right, x);
            let result = narrow_saturating(b, i, size, from_signed, to_signed, shifted);
            return set_vector(b, d(i), true, result);
        }
    };
    set_lanes(b, i, size, result);
}

/// Shifts wide lanes to the right, and keeps the lower half of each. `size` is that of the
/// narrow ones.
pub fn narrow(b: &mut Builder, i: u32, size: u32, rounds: bool, by: u32, x: Value) -> Value {
    let x = if rounds {
        // What overflows here would not be in the result anyway.
        let half = all_lanes(b, size + 1, 1 << (by - 1));
        b.op(ADD[size as usize + 1], &[x, half])
    } else {
        x
    };
    // Whole bytes do not have to be shifted.
    let (x, first) = if by % 8 == 0 { (x, by / 8) } else { (right(b, true, size + 1, by, x), 0) };
    let place = |k: usize| ((k >> size << (size + 1)) + (k & (1 << size) - 1)) as u8 + first as u8;
    if is_for_upper(i) {
        let old = get_vector(b, d(i));
        let bytes = core::array::from_fn(|k| if k < 8 { k as u8 } else { 16 + place(k - 8) });
        return gather(b, &[old, x], bytes);
    }
    gather(b, &[x], core::array::from_fn(|k| if k < 8 { place(k) } else { ZERO }))
}

/// Keeps the lower half of each wide lane. Numbers that do not fit become the nearest one that
/// does. `size` is that of the narrow lanes.
pub fn narrow_saturating(
    b: &mut Builder,
    i: u32,
    size: u32,
    from_signed: bool,
    to_signed: bool,
    x: Value,
) -> Value {
    let x = if is_single(i) { used(b, i, size + 1, x) } else { x };
    let zero = b.v128(0);
    let lane = 8 << size;
    let largest = u64::MAX >> (64 - lane) >> to_signed as u32;
    let narrow = if size < 2 && from_signed {
        const NARROW: [[wasm::Op; 2]; 2] = [
            [op::I8X16_NARROW_I16X8_U, op::I8X16_NARROW_I16X8_S],
            [op::I16X8_NARROW_I32X4_U, op::I16X8_NARROW_I32X4_S],
        ];
        let narrow = b.op(NARROW[size as usize][to_signed as usize], &[x, zero]);
        let back = widen(b, !to_signed, size, false, narrow);
        note_saturation(b, back, x);
        narrow
    } else {
        let limited = if size < 2 {
            let largest = all_lanes(b, size + 1, largest);
            b.op([op::I16X8_MIN_U, op::I32X4_MIN_U][size as usize], &[x, largest])
        } else {
            limit_64(b, from_signed, to_signed, x)
        };
        note_saturation(b, limited, x);
        let place = |k: usize| ((k >> size << (size + 1)) + (k & (1 << size) - 1)) as u8;
        gather(b, &[limited], core::array::from_fn(|k| if k < 8 { place(k) } else { ZERO }))
    };
    if is_for_upper(i) {
        let old = get_vector(b, d(i));
        return join(b, old, narrow);
    }
    narrow
}

/// The nearest numbers that fit into 32 bits.
fn limit_64(b: &mut Builder, from_signed: bool, to_signed: bool, x: Value) -> Value {
    let largest = u32::MAX as u64 >> to_signed as u32;
    let limit = all_lanes(b, 3, largest);
    if !from_signed {
        let zero = b.v128(0);
        let upper = right(b, true, 3, 32, x);
        let fits = b.op(op::I64X2_EQ, &[upper, zero]);
        return b.op(op::V128_BITSELECT, &[x, limit, fits]);
    }
    let is_large = b.op(op::I64X2_GT_S, &[x, limit]);
    let x = b.op(op::V128_BITSELECT, &[limit, x, is_large]);
    let limit = all_lanes(b, 3, if to_signed { !largest } else { 0 });
    let is_small = b.op(op::I64X2_GT_S, &[limit, x]);
    b.op(op::V128_BITSELECT, &[limit, x, is_small])
}
