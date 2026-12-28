//! Loads and stores of vector registers.

use super::arrange::{gather, unzip, zip};
use super::{Lanes, float_lane, get_vector, half, set_vector};
use crate::decode::{bit, bits, signed_bits};
use crate::translate::loads::indexed;
use crate::translate::{Rule, get, get_address, set_sp};
use translate::{Access, Address, Builder, Value};
use wasm::{Op, op};

/// Instructions with 110 in bits 27 to 25.
pub fn rule(i: u32) -> Option<Rule> {
    Some(match bits(i, 29, 27) {
        0b111 if scale(i) > 4 => return None,
        0b111 if bit(i, 24) => with_constant,
        0b111 if !bit(i, 21) => match bits(i, 11, 10) {
            0b00 => with_signed_constant,
            0b01 => change_after,
            0b11 => change_before,
            _ => return None,
        },
        0b111 if bits(i, 11, 10) == 2 && bit(i, 14) => with_index,
        0b101 if bits(i, 31, 30) < 3 => pair,
        0b011 if bits(i, 31, 30) < 3 && !bit(i, 24) => from_literal,
        0b001 if !bit(i, 31) && has_structures(i) => structures,
        0b001 if !bit(i, 31) && has_lanes(i) => {
            if bits(i, 15, 14) == 3 {
                to_all_lanes
            } else {
                one_lane
            }
        }
        _ => return None,
    })
}

fn t(i: u32) -> u32 {
    bits(i, 4, 0)
}
fn n(i: u32) -> u32 {
    bits(i, 9, 5)
}

/// An access has `1 << scale` bytes.
fn scale(i: u32) -> u32 {
    bits(i, 31, 30) | bits(i, 23, 23) << 2
}

fn does(i: u32, length: u32) -> Access {
    if is_load(i) { Access::Read(length) } else { Access::Write(length) }
}

fn is_load(i: u32) -> bool {
    bit(i, 22)
}

/// Moves up to 16 bytes between a register and memory.
fn access(b: &mut Builder, scale: u32, is_load: bool, address: Address, register: u32) {
    if is_load {
        let value = load(b, scale, address);
        set_vector(b, register, true, value);
    } else {
        store(b, scale, address, register);
    }
}

fn load(b: &mut Builder, scale: u32, address: Address) -> Value {
    if scale >= 2 {
        const LOADS: [Op; 3] = [op::V128_LOAD32_ZERO, op::V128_LOAD64_ZERO, op::V128_LOAD];
        return b.load(LOADS[scale as usize - 2], address);
    }
    let zero = b.v128(0);
    b.load_lane(LOAD_LANE[scale as usize], address, 0, zero)
}

fn store(b: &mut Builder, scale: u32, address: Address, register: u32) {
    let vector = get_vector(b, register);
    if scale == 4 {
        return b.store(op::V128_STORE, address, vector);
    }
    if scale >= 2 {
        // Numbers that were just calculated are not in a vector yet.
        let value = float_lane(b, vector, scale == 3, 0);
        if !matches!(b.origin(value), Some((op::F32X4_EXTRACT_LANE | op::F64X2_EXTRACT_LANE, _))) {
            return b.store(if scale == 3 { op::F64_STORE } else { op::F32_STORE }, address, value);
        }
    }
    b.store_lane(STORE_LANE[scale as usize], address, 0, vector);
}

const LOAD_LANE: Lanes =
    [op::V128_LOAD8_LANE, op::V128_LOAD16_LANE, op::V128_LOAD32_LANE, op::V128_LOAD64_LANE];
const STORE_LANE: Lanes =
    [op::V128_STORE8_LANE, op::V128_STORE16_LANE, op::V128_STORE32_LANE, op::V128_STORE64_LANE];

/// `ldr q0, [x1, #16]`
fn with_constant(b: &mut Builder, i: u32, _: u32) {
    let base = get_address(b, n(i));
    let address = b.address(base, (bits(i, 21, 10) << scale(i)) as i64, does(i, 1 << scale(i)));
    access(b, scale(i), is_load(i), address, t(i));
}

/// `ldur q0, [x1, #-3]`
fn with_signed_constant(b: &mut Builder, i: u32, _: u32) {
    let base = get_address(b, n(i));
    let address = b.address(base, signed_bits(i, 20, 12) as i64, does(i, 1 << scale(i)));
    access(b, scale(i), is_load(i), address, t(i));
}

/// `ldr q0, [x1], #16`
fn change_after(b: &mut Builder, i: u32, _: u32) {
    let base = get_address(b, n(i));
    let address = b.address(base, 0, does(i, 1 << scale(i)));
    access(b, scale(i), is_load(i), address, t(i));
    let moved = b.add_constant(base, signed_bits(i, 20, 12) as i64);
    set_sp(b, n(i), moved);
}

/// `ldr q0, [x1, #16]!`
fn change_before(b: &mut Builder, i: u32, _: u32) {
    let base = get_address(b, n(i));
    let offset = signed_bits(i, 20, 12) as i64;
    let address = b.address(base, offset, does(i, 1 << scale(i)));
    access(b, scale(i), is_load(i), address, t(i));
    let moved = b.add_constant(base, offset);
    set_sp(b, n(i), moved);
}

/// `ldr d0, [x1, w2, sxtw #3]`
fn with_index(b: &mut Builder, i: u32, _: u32) {
    let address = indexed(b, i, scale(i), does(i, 1 << scale(i)));
    access(b, scale(i), is_load(i), address, t(i));
}

/// `ldr q0, label`
fn from_literal(b: &mut Builder, i: u32, pc: u32) {
    let base = b.i64(pc as i64);
    let scale = bits(i, 31, 30) + 2;
    let address = b.address(base, (signed_bits(i, 23, 5) as i64) << 2, Access::Read(1 << scale));
    access(b, scale, true, address, t(i));
}

/// `ldp q0, q1, [x2, #32]`, also with a change of the base register
fn pair(b: &mut Builder, i: u32, _: u32) {
    let scale = bits(i, 31, 30) + 2;
    let base = get_address(b, n(i));
    let offset = (signed_bits(i, 21, 15) as i64) << scale;
    let mode = bits(i, 24, 23);
    let address = b.address(base, if mode == 1 { 0 } else { offset }, does(i, 2 << scale));
    let next = b.address_after(address, 1 << scale);
    access(b, scale, is_load(i), address, t(i));
    access(b, scale, is_load(i), next, bits(i, 14, 10));
    if mode & 1 != 0 {
        let moved = b.add_constant(base, offset);
        set_sp(b, n(i), moved);
    }
}

// --- Several registers at once ----------------------------------------------------------------

/// Is this one of LD1 to LD4 or ST1 to ST4 with whole registers?
fn has_structures(i: u32) -> bool {
    let is_changed = bit(i, 23);
    !bit(i, 24)
        && !bit(i, 21)
        && (is_changed || bits(i, 20, 16) == 0)
        && match bits(i, 15, 12) {
            0b0111 | 0b1010 | 0b0110 | 0b0010 => true,
            // Lanes with 64 bits only take turns if there are two of them.
            0b1000 | 0b0100 | 0b0000 => bits(i, 11, 10) != 3 || bit(i, 30),
            _ => false,
        }
}

/// How many registers a structure has, and whether their lanes take turns in memory.
fn registers(i: u32) -> (usize, bool) {
    match bits(i, 15, 12) {
        0b0111 => (1, false),
        0b1010 => (2, false),
        0b0110 => (3, false),
        0b0010 => (4, false),
        0b1000 => (2, true),
        0b0100 => (3, true),
        _ => (4, true),
    }
}

/// `ld1 {v0.16b, v1.16b}, [x2], #32`, `st4 {v0.4s, v1.4s, v2.4s, v3.4s}, [x4]`
fn structures(b: &mut Builder, i: u32, _: u32) {
    let (count, takes_turns) = registers(i);
    let scale = 3 + bits(i, 30, 30);
    let length = (count as u32) << scale;
    let base = get_address(b, n(i));
    let first = b.address(base, 0, does(i, length));
    let register = |k: usize| (t(i) + k as u32) & 31;
    if !takes_turns {
        for k in 0..count {
            let address = b.address_after(first, (k as u32) << scale);
            access(b, scale, is_load(i), address, register(k));
        }
    } else {
        // Pieces of 16 bytes. The last one can have 8.
        let pieces = length.div_ceil(16);
        let place =
            |b: &mut Builder, k: u32| (b.address_after(first, 16 * k), length - 16 * k < 16);
        let mut values = [b.v128(0); 4];
        if is_load(i) {
            for k in 0..pieces {
                let (address, is_short) = place(b, k);
                let load = if is_short { op::V128_LOAD64_ZERO } else { op::V128_LOAD };
                values[k as usize] = b.load(load, address);
            }
            take_apart(b, &mut values, count, i);
            for k in 0..count {
                set_vector(b, register(k), true, values[k]);
            }
        } else {
            for k in 0..count {
                values[k] = get_vector(b, register(k));
            }
            put_together(b, &mut values, count, i);
            for k in 0..pieces {
                let (address, is_short) = place(b, k);
                if is_short {
                    b.store_lane(op::V128_STORE64_LANE, address, 0, values[k as usize]);
                } else {
                    b.store(op::V128_STORE, address, values[k as usize]);
                }
            }
        }
    }
    advance(b, i, base, length);
}

/// From the order in memory to registers.
fn take_apart(b: &mut Builder, values: &mut [Value; 4], count: usize, i: u32) {
    let (is_full, size) = (bit(i, 30), bits(i, 11, 10));
    let [x, y, z, w] = *values;
    // With half registers, all even lanes fit into one, and the upper halves of the results are
    // those of zero.
    let zero = b.v128(0);
    match (count, is_full) {
        (2, _) => {
            let y = if is_full { y } else { zero };
            *values = [unzip(b, x, y, size, 0), unzip(b, x, y, size, 1), zero, zero];
        }
        (4, _) => {
            for odd in 0..2 {
                let low = unzip(b, x, y, size, odd);
                let high = if is_full { unzip(b, z, w, size, odd) } else { zero };
                values[odd] = unzip(b, low, high, size, 0);
                values[odd + 2] = unzip(b, low, high, size, 1);
            }
        }
        _ => {
            for k in 0..3 {
                let bytes = core::array::from_fn(|byte| match byte {
                    // The upper half of a short piece is 0.
                    8.. if !is_full => 16 + byte as u8,
                    _ => (((byte >> size) * 3 + k << size) + (byte & (1 << size) - 1)) as u8,
                });
                values[k] = gather(b, &[x, y, z], bytes);
            }
        }
    }
}

/// From registers to the order in memory.
fn put_together(b: &mut Builder, values: &mut [Value; 4], count: usize, i: u32) {
    let (is_full, size) = (bit(i, 30), bits(i, 11, 10));
    let [x, y, z, w] = *values;
    match count {
        2 => {
            values[0] = zip(b, x, y, size, 0);
            values[1] = zip(b, x, y, size, 1);
        }
        4 => {
            for half in 0..2 {
                let (even, odd) = (zip(b, x, z, size, half), zip(b, y, w, size, half));
                values[2 * half] = zip(b, even, odd, size, 0);
                values[2 * half + 1] = zip(b, even, odd, size, 1);
            }
        }
        _ => {
            for part in 0..3 {
                let bytes = core::array::from_fn(|byte| {
                    // Only the lower half of a short piece matters.
                    let byte = if is_full || part == 0 { byte } else { byte & 7 };
                    let place = part * 16 + byte;
                    let lane = place >> size;
                    let within = (lane / 3 << size) + (place & (1 << size) - 1);
                    (lane % 3 * 16 + (within & 15)) as u8
                });
                values[part] = gather(b, &[x, y, z], bytes);
            }
        }
    }
}

/// Is this a load or store of a single lane, or one to all lanes?
fn has_lanes(i: u32) -> bool {
    let is_changed = bit(i, 23);
    let (scale, size) = (bits(i, 15, 14), bits(i, 11, 10));
    bit(i, 24)
        && (is_changed || bits(i, 20, 16) == 0)
        && match scale {
            0 => true,
            1 => size & 1 == 0,
            2 => size == 0 || size == 1 && !bit(i, 12),
            _ => bit(i, 22) && !bit(i, 12),
        }
}

/// How many registers get one lane each.
fn lane_count(i: u32) -> u32 {
    1 + (bits(i, 13, 13) << 1 | bits(i, 21, 21))
}

/// `ld1r {v0.4s}, [x1]`: all lanes get the same value.
fn to_all_lanes(b: &mut Builder, i: u32, _: u32) {
    let (q, size) = (bit(i, 30), bits(i, 11, 10));
    let base = get_address(b, n(i));
    let first = b.address(base, 0, Access::Read(lane_count(i) << size));
    for k in 0..lane_count(i) {
        let address = b.address_after(first, k << size);
        const LOADS: Lanes = [
            op::V128_LOAD8_SPLAT,
            op::V128_LOAD16_SPLAT,
            op::V128_LOAD32_SPLAT,
            op::V128_LOAD64_SPLAT,
        ];
        let load = if size == 3 && !q { op::V128_LOAD64_ZERO } else { LOADS[size as usize] };
        let value = b.load(load, address);
        let value = if q || size == 3 { value } else { half(b, value) };
        set_vector(b, (t(i) + k) & 31, true, value);
    }
    advance(b, i, base, lane_count(i) << size);
}

/// `ld1 {v0.s}[1], [x1]` and `st2 {v0.b, v1.b}[3], [x1]`
fn one_lane(b: &mut Builder, i: u32, _: u32) {
    let is_64 = bits(i, 15, 14) == 2 && bit(i, 10);
    let size = if is_64 { 3 } else { bits(i, 15, 14) };
    // The number of the first byte is in Q, S and the size.
    let byte = bits(i, 30, 30) << 3 | bits(i, 12, 10) & if is_64 { 0 } else { 7 };
    let lane = (byte >> size) as u8;
    let base = get_address(b, n(i));
    let first = b.address(base, 0, does(i, lane_count(i) << size));
    for k in 0..lane_count(i) {
        let address = b.address_after(first, k << size);
        let register = (t(i) + k) & 31;
        let old = get_vector(b, register);
        if is_load(i) {
            let value = b.load_lane(LOAD_LANE[size as usize], address, lane, old);
            set_vector(b, register, true, value);
        } else {
            b.store_lane(STORE_LANE[size as usize], address, lane, old);
        }
    }
    advance(b, i, base, lane_count(i) << size);
}

/// Moves the base register behind everything, or by another register.
fn advance(b: &mut Builder, i: u32, base: Value, size: u32) {
    if !bit(i, 23) {
        return;
    }
    let moved = match bits(i, 20, 16) {
        31 => b.add_constant(base, size as i64),
        m => {
            let by = get(b, m, true);
            b.add(base, by)
        }
    };
    set_sp(b, n(i), moved);
}
