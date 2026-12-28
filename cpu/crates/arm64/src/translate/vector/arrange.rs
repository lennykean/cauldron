//! Moving lanes around, and constants.

use super::{
    all_lanes, d, float_lane, get_vector, is_full, is_single, m, n, set_float, set_vector,
};
use crate::decode::{bit, bits};
use crate::interpret::vector::expand;
use crate::translate::{get, set};
use translate::{Builder, Value};
use wasm::{Op, op};

/// For each byte of a vector, which byte of some others it gets: 0 to 15 are in the first one,
/// 16 to 31 in the second one, and so on.
pub type Bytes = [u8; 16];

/// The byte is 0.
pub const ZERO: u8 = 0xFF;

pub const LOWER_HALF: Bytes =
    [0, 1, 2, 3, 4, 5, 6, 7, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO, ZERO];

/// A vector with any bytes of up to four others.
pub fn gather(b: &mut Builder, sources: &[Value], mut bytes: Bytes) -> Value {
    // The sources that it really needs, each of them once.
    let mut used = [b.v128(0); 4];
    let mut count = 0;
    for byte in bytes.iter_mut().filter(|byte| **byte != ZERO) {
        let source = sources[*byte as usize >> 4];
        let place = used[..count].iter().position(|other| *other == source).unwrap_or_else(|| {
            used[count] = source;
            count += 1;
            count - 1
        });
        *byte = (place as u8) << 4 | *byte & 15;
    }
    let has_zeros = bytes.contains(&ZERO);
    match used[..count] {
        [] => b.v128(0),
        [x] if has_zeros => {
            if let Some(order) = with_zeros(bytes) {
                let zero = b.v128(0);
                return shuffle(b, x, zero, order);
            }
            // Bytes that do not exist are 0 here.
            let bytes = b.v128(u128::from_le_bytes(bytes));
            b.op(op::I8X16_SWIZZLE, &[x, bytes])
        }
        [x] => shuffle(b, x, x, bytes),
        [x, y] if !has_zeros => shuffle(b, x, y, bytes),
        [x, y, ..] => {
            // First the bytes of these two, each in its final place.
            let is_here = |byte: u8| byte < 32;
            let first =
                core::array::from_fn(|k| if is_here(bytes[k]) { bytes[k] } else { k as u8 });
            used[1] = shuffle(b, x, y, first);
            let rest = core::array::from_fn(|k| match bytes[k] {
                ZERO => ZERO,
                byte if is_here(byte) => k as u8,
                byte => byte - 16,
            });
            gather(b, &used[1..count], rest)
        }
    }
}

fn shuffle(b: &mut Builder, x: Value, y: Value, bytes: Bytes) -> Value {
    if (0..16).all(|k| bytes[k] == k as u8) {
        return x;
    }
    b.shuffle(x, y, u128::from_le_bytes(bytes))
}

/// Finds an order for which the CPU has a single instruction, with the zeros from a second
/// vector.
fn with_zeros(bytes: Bytes) -> Option<Bytes> {
    let halves = core::array::from_fn(|k| if k < 8 { k as u8 } else { k as u8 + 8 });
    let orders = [halves, order(0, 0), order(0, 1), order(1, 0), order(1, 1), order(2, 0)];
    let fits =
        |order: &Bytes| (0..16).all(|k| bytes[k] == order[k] || bytes[k] == ZERO && order[k] >= 16);
    orders.into_iter().find(fits)
}

/// Every second lane of two vectors, beginning with lane 0 or 1.
const fn order(size: u32, first: usize) -> Bytes {
    let mut bytes = [0; 16];
    let mut k = 0;
    while k < 16 {
        bytes[k] = (((k >> size) * 2 + first << size) + (k & (1 << size) - 1)) as u8;
        k += 1;
    }
    bytes
}

/// UZP1 and UZP2.
pub fn unzip(b: &mut Builder, x: Value, y: Value, size: u32, first: usize) -> Value {
    gather(b, &[x, y], order(size, first))
}

/// ZIP1 and ZIP2: the lanes of the lower or the upper halves, taking turns.
pub fn zip(b: &mut Builder, x: Value, y: Value, size: u32, half: usize) -> Value {
    let bytes = core::array::from_fn(|k| {
        let lane = k >> size;
        let within = (lane / 2 << size) + (k & (1 << size) - 1);
        ((lane & 1) * 16 + half * 8 + within) as u8
    });
    gather(b, &[x, y], bytes)
}

/// The lower halves of two vectors as one.
pub fn join(b: &mut Builder, x: Value, y: Value) -> Value {
    unzip(b, x, y, 3, 0)
}

/// All lanes get the value of one lane.
pub fn repeat(b: &mut Builder, x: Value, size: u32, lane: u32) -> Value {
    let start = (lane << size) as usize;
    gather(b, &[x], core::array::from_fn(|k| (start + (k & (1 << size) - 1)) as u8))
}

/// The lowest lane, with up to 32 bits, and zeros above.
pub fn lowest(b: &mut Builder, x: Value, size: u32) -> Value {
    const EXTRACT: [Op; 3] =
        [op::I8X16_EXTRACT_LANE_U, op::I16X8_EXTRACT_LANE_U, op::I32X4_EXTRACT_LANE];
    let (zero, value) = (b.v128(0), b.lane_op(EXTRACT[size as usize], 0, &[x]));
    b.lane_op(op::I32X4_REPLACE_LANE, 0, &[zero, value])
}

/// Turns the order of the lanes around in each group of `1 << group` bytes.
pub fn reverse(b: &mut Builder, x: Value, group: u32, size: u32) -> Value {
    let turned = (1u8 << group) - (1 << size);
    gather(b, &[x], core::array::from_fn(|k| k as u8 ^ turned))
}

// --- Copies of one lane ----------------------------------------------------------------------------

/// DUP, INS, SMOV and UMOV
pub fn copy(b: &mut Builder, i: u32, _: u32) {
    let place = bits(i, 20, 16);
    // The lowest 1 is the size, and what is above it is the number of the lane.
    let size = place.trailing_zeros();
    let lane = place >> (size + 1);
    let kind = bits(i, 14, 11);
    if is_single(i) {
        // `mov d0, v1.d[1]`
        let x = get_vector(b, n(i));
        if size >= 2 {
            let value = float_lane(b, x, size == 3, lane as u8);
            return set_float(b, d(i), value);
        }
        let start = lane << size;
        let byte = |k: u32| if k < 1 << size { (start + k) as u8 } else { ZERO };
        let value = gather(b, &[x], core::array::from_fn(|k| byte(k as u32)));
        return set_vector(b, d(i), true, value);
    }
    if bit(i, 29) {
        // `mov v0.s[1], v1.s[2]`
        let (old, x) = (get_vector(b, d(i)), get_vector(b, n(i)));
        let (start, from) = (lane << size, kind >> size << size);
        let bytes = core::array::from_fn(|k| match (k as u32).wrapping_sub(start) {
            offset if offset < 1 << size => 16 + (from + offset) as u8,
            _ => k as u8,
        });
        let value = gather(b, &[old, x], bytes);
        return set_vector(b, d(i), true, value);
    }
    match kind {
        0b0000 => {
            let x = get_vector(b, n(i));
            let value = repeat(b, x, size, lane);
            set_vector(b, d(i), is_full(i), value);
        }
        0b0001 => {
            let x = get(b, n(i), size == 3);
            let value = splat(b, size, x);
            set_vector(b, d(i), is_full(i), value);
        }
        0b0011 => {
            const REPLACE: [Op; 4] = [
                op::I8X16_REPLACE_LANE,
                op::I16X8_REPLACE_LANE,
                op::I32X4_REPLACE_LANE,
                op::I64X2_REPLACE_LANE,
            ];
            let (old, x) = (get_vector(b, d(i)), get(b, n(i), size == 3));
            let value = b.lane_op(REPLACE[size as usize], lane as u8, &[old, x]);
            set_vector(b, d(i), true, value);
        }
        _ => {
            let is_signed = kind == 0b0101;
            const SIGNED: [Op; 3] =
                [op::I8X16_EXTRACT_LANE_S, op::I16X8_EXTRACT_LANE_S, op::I32X4_EXTRACT_LANE];
            const UNSIGNED: [Op; 4] = [
                op::I8X16_EXTRACT_LANE_U,
                op::I16X8_EXTRACT_LANE_U,
                op::I32X4_EXTRACT_LANE,
                op::I64X2_EXTRACT_LANE,
            ];
            let extract = if is_signed { SIGNED[size as usize] } else { UNSIGNED[size as usize] };
            let x = get_vector(b, n(i));
            let value = b.lane_op(extract, lane as u8, &[x]);
            let value = if is_signed && bit(i, 30) { b.extend_s(value) } else { value };
            set(b, d(i), value);
        }
    }
}

/// All lanes get the same number. It is an `i64` for lanes with 64 bits, otherwise an `i32`.
fn splat(b: &mut Builder, size: u32, value: Value) -> Value {
    if let Some(n) = b.constant(value) {
        return all_lanes(b, size, n);
    }
    const SPLAT: [Op; 4] = [op::I8X16_SPLAT, op::I16X8_SPLAT, op::I32X4_SPLAT, op::I64X2_SPLAT];
    b.op(SPLAT[size as usize], &[value])
}

// --- Permutations -------------------------------------------------------------------------------------

/// UZP, TRN and ZIP
pub fn permute(b: &mut Builder, i: u32, _: u32) {
    let (size, second) = (bits(i, 23, 22), bits(i, 14, 14) as usize);
    let (mut x, mut y) = (get_vector(b, n(i)), get_vector(b, m(i)));
    let value = match bits(i, 13, 12) {
        0b01 => {
            if !is_full(i) {
                (x, y) = (join(b, x, y), b.v128(0));
            }
            unzip(b, x, y, size, second)
        }
        0b10 => {
            let bytes = core::array::from_fn(|k| {
                let lane = k >> size;
                let within = ((lane & !1) + second << size) + (k & (1 << size) - 1);
                ((lane & 1) * 16 + within) as u8
            });
            gather(b, &[x, y], bytes)
        }
        _ if is_full(i) => zip(b, x, y, size, second),
        _ => {
            // The second half of the lower halves.
            let both = zip(b, x, y, size, 0);
            let bytes = core::array::from_fn(|k| if k < 8 { (8 * second + k) as u8 } else { ZERO });
            gather(b, &[both], bytes)
        }
    };
    set_vector(b, d(i), is_full(i), value);
}

/// EXT: bytes from the middle of two registers
pub fn extract(b: &mut Builder, i: u32, _: u32) {
    let (x, y) = (get_vector(b, n(i)), get_vector(b, m(i)));
    let (start, width) = (bits(i, 14, 11) as usize, if is_full(i) { 16 } else { 8 });
    let bytes = core::array::from_fn(|k| match start + k {
        _ if k >= width => ZERO,
        place if place < width => place as u8,
        place => (16 + place - width) as u8,
    });
    let value = gather(b, &[x, y], bytes);
    set_vector(b, d(i), true, value);
}

/// TBL and TBX. An index that is too large gives 0, as in wasm's own instruction.
pub fn look_up(b: &mut Builder, i: u32, _: u32) {
    let (count, keeps) = (bits(i, 14, 13) + 1, bit(i, 12));
    let numbers = get_vector(b, m(i));
    let mut result = b.v128(0);
    for k in 0..count {
        let part = get_vector(b, (n(i) + k) & 31);
        let mut index = numbers;
        if k > 0 {
            let before = all_lanes(b, 0, 16 * k as u64);
            index = b.op(op::I8X16_SUB, &[numbers, before]);
        }
        let found = b.op(op::I8X16_SWIZZLE, &[part, index]);
        result = if k == 0 { found } else { b.op(op::V128_OR, &[result, found]) };
    }
    if keeps {
        let (old, size) = (get_vector(b, d(i)), all_lanes(b, 0, 16 * count as u64));
        let is_inside = b.op(op::I8X16_LT_U, &[numbers, size]);
        result = b.op(op::V128_BITSELECT, &[result, old, is_inside]);
    }
    set_vector(b, d(i), is_full(i), result);
}

// --- Constants ------------------------------------------------------------------------------------------

/// MOVI, MVNI, FMOV, ORR and BIC with a constant
pub fn constant(b: &mut Builder, i: u32, _: u32) {
    let (is_opposite, mode) = (bit(i, 29), bits(i, 15, 12));
    let value = expand(is_opposite, mode, bits(i, 18, 16) << 5 | bits(i, 9, 5));
    let value = all_lanes(b, 3, value);
    let result = if mode & 1 != 0 && mode < 12 {
        let old = get_vector(b, d(i));
        b.op(if is_opposite { op::V128_ANDNOT } else { op::V128_OR }, &[old, value])
    } else if is_opposite && mode < 14 {
        let bits = b.wide_constant(value).unwrap();
        b.v128(!bits)
    } else {
        value
    };
    set_vector(b, d(i), is_full(i), result);
}
