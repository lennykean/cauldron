//! Arithmetic with lanes that are integers.

use super::arrange::{gather, join, repeat, reverse, unzip};
use super::{
    Lanes, all_by_interpreter, all_lanes, by_interpreter, d, floats, get_vector, half, is_full,
    is_single, m, n, note_saturation, set_integer, set_lanes, set_vector, shift, used,
};
use crate::decode::{bit, bits};
use translate::{Builder, Value};
use wasm::{Op, op};

pub const ADD: Lanes = [op::I8X16_ADD, op::I16X8_ADD, op::I32X4_ADD, op::I64X2_ADD];
pub const SUB: Lanes = [op::I8X16_SUB, op::I16X8_SUB, op::I32X4_SUB, op::I64X2_SUB];
const NEG: Lanes = [op::I8X16_NEG, op::I16X8_NEG, op::I32X4_NEG, op::I64X2_NEG];
const ABS: Lanes = [op::I8X16_ABS, op::I16X8_ABS, op::I32X4_ABS, op::I64X2_ABS];
const EQ: Lanes = [op::I8X16_EQ, op::I16X8_EQ, op::I32X4_EQ, op::I64X2_EQ];
const GT: Lanes = [op::I8X16_GT_S, op::I16X8_GT_S, op::I32X4_GT_S, op::I64X2_GT_S];
const GE: Lanes = [op::I8X16_GE_S, op::I16X8_GE_S, op::I32X4_GE_S, op::I64X2_GE_S];
const GT_U: Lanes<3> = [op::I8X16_GT_U, op::I16X8_GT_U, op::I32X4_GT_U];
const GE_U: Lanes<3> = [op::I8X16_GE_U, op::I16X8_GE_U, op::I32X4_GE_U];
/// The second index is 1 for numbers without a sign.
const MAX: [[Op; 2]; 3] = [
    [op::I8X16_MAX_S, op::I8X16_MAX_U],
    [op::I16X8_MAX_S, op::I16X8_MAX_U],
    [op::I32X4_MAX_S, op::I32X4_MAX_U],
];
const MIN: [[Op; 2]; 3] = [
    [op::I8X16_MIN_S, op::I8X16_MIN_U],
    [op::I16X8_MIN_S, op::I16X8_MIN_U],
    [op::I32X4_MIN_S, op::I32X4_MIN_U],
];
/// Adds neighbours, which makes lanes twice as wide.
const ADD_PAIRS: [[Op; 2]; 2] = [
    [op::I16X8_EXTADD_PAIRWISE_I8X16_S, op::I16X8_EXTADD_PAIRWISE_I8X16_U],
    [op::I32X4_EXTADD_PAIRWISE_I16X8_S, op::I32X4_EXTADD_PAIRWISE_I16X8_U],
];
/// Makes the lanes of the lower or the upper half twice as wide.
const EXTEND: [[[Op; 2]; 2]; 3] = [
    [
        [op::I16X8_EXTEND_LOW_I8X16_S, op::I16X8_EXTEND_LOW_I8X16_U],
        [op::I16X8_EXTEND_HIGH_I8X16_S, op::I16X8_EXTEND_HIGH_I8X16_U],
    ],
    [
        [op::I32X4_EXTEND_LOW_I16X8_S, op::I32X4_EXTEND_LOW_I16X8_U],
        [op::I32X4_EXTEND_HIGH_I16X8_S, op::I32X4_EXTEND_HIGH_I16X8_U],
    ],
    [
        [op::I64X2_EXTEND_LOW_I32X4_S, op::I64X2_EXTEND_LOW_I32X4_U],
        [op::I64X2_EXTEND_HIGH_I32X4_S, op::I64X2_EXTEND_HIGH_I32X4_U],
    ],
];
/// Products with twice as many bits, also of the lower or the upper half.
const MUL_WIDE: [[[Op; 2]; 2]; 3] = [
    [
        [op::I16X8_EXTMUL_LOW_I8X16_S, op::I16X8_EXTMUL_LOW_I8X16_U],
        [op::I16X8_EXTMUL_HIGH_I8X16_S, op::I16X8_EXTMUL_HIGH_I8X16_U],
    ],
    [
        [op::I32X4_EXTMUL_LOW_I16X8_S, op::I32X4_EXTMUL_LOW_I16X8_U],
        [op::I32X4_EXTMUL_HIGH_I16X8_S, op::I32X4_EXTMUL_HIGH_I16X8_U],
    ],
    [
        [op::I64X2_EXTMUL_LOW_I32X4_S, op::I64X2_EXTMUL_LOW_I32X4_U],
        [op::I64X2_EXTMUL_HIGH_I32X4_S, op::I64X2_EXTMUL_HIGH_I32X4_U],
    ],
];

fn size_of(i: u32) -> u32 {
    bits(i, 23, 22)
}

fn is_unsigned(i: u32) -> bool {
    bit(i, 29)
}

/// Does an instruction with wide and narrow lanes use the upper half of the narrow ones?
pub fn is_for_upper(i: u32) -> bool {
    is_full(i)
}

/// Makes the lanes of one half twice as wide.
pub fn widen(b: &mut Builder, unsigned: bool, size: u32, is_upper: bool, x: Value) -> Value {
    b.op(EXTEND[size as usize][is_upper as usize][unsigned as usize], &[x])
}

// --- Two registers of the same kind --------------------------------------------------------------

/// `add v0.4s, v1.4s, v2.4s`
pub fn three_same(b: &mut Builder, i: u32, _: u32) {
    let (x, y) = (get_vector(b, n(i)), get_vector(b, m(i)));
    match same(b, i, is_unsigned(i), bits(i, 15, 11), x, y) {
        Some(result) => set_lanes(b, i, size_of(i), result),
        None => all_by_interpreter(b, i),
    }
}

/// `None` if wasm has nothing that helps. The number of the operation is not from the
/// instruction, because that has another one if one of the operands is a single lane.
fn same(b: &mut Builder, i: u32, unsigned: bool, opcode: u32, x: Value, y: Value) -> Option<Value> {
    let size = size_of(i);
    let s = size as usize;
    Some(match opcode {
        // SHADD, UHADD: the average, rounded down. SRHADD, URHADD: rounded up.
        0b00000 => {
            let (both, half) = half_difference(b, unsigned, size, x, y, op::V128_AND);
            b.op(ADD[s], &[both, half])
        }
        0b00010 if unsigned && size < 2 => b.op([op::I8X16_AVGR_U, op::I16X8_AVGR_U][s], &[x, y]),
        0b00010 => {
            let (either, half) = half_difference(b, unsigned, size, x, y, op::V128_OR);
            b.op(SUB[s], &[either, half])
        }
        // SHSUB, UHSUB: half the difference, rounded down.
        0b00100 => {
            let (_, half) = half_difference(b, unsigned, size, x, y, op::V128_AND);
            let only_y = b.op(op::V128_ANDNOT, &[y, x]);
            b.op(SUB[s], &[half, only_y])
        }
        // SQADD, UQADD, SQSUB, UQSUB
        0b00001 | 0b00101 => {
            let (x, y) = (used(b, i, size, x), used(b, i, size, y));
            return Some(saturating(b, i, unsigned, opcode == 0b00101, x, y));
        }
        0b00011 => return Some(logical(b, i, x, y)),
        // CMGT, CMHI, CMGE, CMHS
        0b00110 => compare(b, unsigned, size, false, x, y),
        0b00111 => compare(b, unsigned, size, true, x, y),
        // SMAX, UMAX, SMIN, UMIN
        0b01100 => b.op(MAX[s][unsigned as usize], &[x, y]),
        0b01101 => b.op(MIN[s][unsigned as usize], &[x, y]),
        // SABD, UABD, SABA, UABA
        0b01110 => distance(b, unsigned, size, x, y),
        0b01111 => {
            let (distance, old) = (distance(b, unsigned, size, x, y), get_vector(b, d(i)));
            b.op(ADD[s], &[old, distance])
        }
        0b10000 => b.op(if unsigned { SUB[s] } else { ADD[s] }, &[x, y]),
        // CMEQ, CMTST
        0b10001 if unsigned => b.op(EQ[s], &[x, y]),
        0b10001 => {
            let (both, zero) = (b.op(op::V128_AND, &[x, y]), b.v128(0));
            let is_zero = b.op(EQ[s], &[both, zero]);
            b.op(op::V128_NOT, &[is_zero])
        }
        // MLA, MLS, MUL
        0b10010 => {
            let (product, old) = (multiply(b, size, x, y), get_vector(b, d(i)));
            b.op(if unsigned { SUB[s] } else { ADD[s] }, &[old, product])
        }
        0b10011 if !unsigned => multiply(b, size, x, y),
        // SQDMULH, SQRDMULH
        0b10110 => return product_high(b, i, unsigned, x, y),
        // SMAXP, UMAXP, SMINP, UMINP, ADDP
        0b10100 | 0b10101 | 0b10111 => {
            let (first, second) = neighbours(b, i, size, x, y);
            let op = match opcode {
                0b10100 => MAX[s][unsigned as usize],
                0b10101 => MIN[s][unsigned as usize],
                _ => ADD[s],
            };
            b.op(op, &[first, second])
        }
        // PMUL, and shifts with another distance for each lane: SSHL and others
        _ => return None,
    })
}

/// The bits that are different, divided by 2, and those that `op` gives.
fn half_difference(
    b: &mut Builder,
    unsigned: bool,
    size: u32,
    x: Value,
    y: Value,
    op: Op,
) -> (Value, Value) {
    let different = b.op(op::V128_XOR, &[x, y]);
    let half = shift::right(b, unsigned, size, 1, different);
    (b.op(op, &[x, y]), half)
}

/// AND, BIC, ORR, ORN, EOR, BSL, BIT and BIF. These have no lanes.
fn logical(b: &mut Builder, i: u32, x: Value, y: Value) -> Value {
    let old = |b: &mut Builder| get_vector(b, d(i));
    match (is_unsigned(i), size_of(i)) {
        (false, 0) => b.op(op::V128_AND, &[x, y]),
        (false, 1) => b.op(op::V128_ANDNOT, &[x, y]),
        // `mov v0.16b, v1.16b`
        (false, 2) if x == y => x,
        (false, 2) => b.op(op::V128_OR, &[x, y]),
        (false, _) => {
            let opposite = b.op(op::V128_NOT, &[y]);
            b.op(op::V128_OR, &[x, opposite])
        }
        // Programs write 0 like this.
        (true, 0) if x == y => b.v128(0),
        (true, 0) => b.op(op::V128_XOR, &[x, y]),
        (true, 1) => {
            let old = old(b);
            b.op(op::V128_BITSELECT, &[x, y, old])
        }
        (true, 2) => {
            let old = old(b);
            b.op(op::V128_BITSELECT, &[x, old, y])
        }
        (true, _) => {
            let old = old(b);
            b.op(op::V128_BITSELECT, &[old, x, y])
        }
    }
}

/// Is `x` greater than `y` in each lane, or also equal?
fn compare(
    b: &mut Builder,
    unsigned: bool,
    size: u32,
    or_equal: bool,
    mut x: Value,
    mut y: Value,
) -> Value {
    if unsigned && size < 3 {
        let op = if or_equal { GE_U } else { GT_U }[size as usize];
        return b.op(op, &[x, y]);
    }
    if unsigned {
        // With the first bit turned around, the order is the same as that of signed numbers.
        let sign = all_lanes(b, 3, 1 << 63);
        (x, y) = (b.op(op::V128_XOR, &[x, sign]), b.op(op::V128_XOR, &[y, sign]));
    }
    b.op(if or_equal { GE } else { GT }[size as usize], &[x, y])
}

/// The difference without a sign.
fn distance(b: &mut Builder, unsigned: bool, size: u32, x: Value, y: Value) -> Value {
    let (s, u) = (size as usize, unsigned as usize);
    let (more, less) = (b.op(MAX[s][u], &[x, y]), b.op(MIN[s][u], &[x, y]));
    b.op(SUB[s], &[more, less])
}

/// The lower half of each product.
fn multiply(b: &mut Builder, size: u32, x: Value, y: Value) -> Value {
    if size > 0 {
        return b.op([op::I16X8_MUL, op::I32X4_MUL][size as usize - 1], &[x, y]);
    }
    // wasm has none for bytes. Those with even numbers are in the lower half of a product of
    // 16 bits.
    let lower = all_lanes(b, 1, 0xFF);
    let even = b.op(op::I16X8_MUL, &[x, y]);
    let even = b.op(op::V128_AND, &[even, lower]);
    let (x, y) = (shift::right(b, true, 1, 8, x), b.op(op::V128_ANDNOT, &[y, lower]));
    let odd = b.op(op::I16X8_MUL, &[x, y]);
    b.op(op::V128_OR, &[even, odd])
}

/// The first and the second one of each pair of neighbours, for those of `x` and then `y`.
pub fn neighbours(b: &mut Builder, i: u32, size: u32, x: Value, y: Value) -> (Value, Value) {
    let (x, y) = if is_full(i) { (x, y) } else { (join(b, x, y), b.v128(0)) };
    (unzip(b, x, y, size, 0), unzip(b, x, y, size, 1))
}

// --- Saturated results ------------------------------------------------------------------------------

/// `x + y` or `x - y`, or the nearest number that a lane can hold.
fn saturating(
    b: &mut Builder,
    i: u32,
    unsigned: bool,
    subtracts: bool,
    x: Value,
    y: Value,
) -> Value {
    let size = size_of(i);
    let wrapped = b.op(if subtracts { SUB } else { ADD }[size as usize], &[x, y]);
    if size < 2 {
        const OPS: [[[Op; 2]; 2]; 2] = [
            [
                [op::I8X16_ADD_SAT_S, op::I8X16_ADD_SAT_U],
                [op::I8X16_SUB_SAT_S, op::I8X16_SUB_SAT_U],
            ],
            [
                [op::I16X8_ADD_SAT_S, op::I16X8_ADD_SAT_U],
                [op::I16X8_SUB_SAT_S, op::I16X8_SUB_SAT_U],
            ],
        ];
        let op = OPS[size as usize][subtracts as usize][unsigned as usize];
        let result = b.op(op, &[x, y]);
        note_saturation(b, result, wrapped);
        return result;
    }
    // Lanes with a 1 as their first bit do not fit, and take the limit.
    let (fails, limit) = if unsigned {
        let is_wrong = if subtracts {
            compare(b, true, size, false, y, x)
        } else {
            compare(b, true, size, false, x, wrapped)
        };
        (is_wrong, if subtracts { b.v128(0) } else { b.v128(!0) })
    } else {
        // It has the wrong sign if both operands had the other one.
        let changed = b.op(op::V128_XOR, &[x, wrapped]);
        let other = b.op(op::V128_XOR, &[y, if subtracts { x } else { wrapped }]);
        let is_wrong = b.op(op::V128_AND, &[changed, other]);
        // The largest number, or the smallest one if `x` is negative.
        let sign = shift::right(b, false, size, (8 << size) - 1, x);
        let largest = all_lanes(b, size, (1 << ((8 << size) - 1)) - 1);
        let is_wrong = shift::right(b, false, size, (8 << size) - 1, is_wrong);
        (is_wrong, b.op(op::V128_XOR, &[sign, largest]))
    };
    let result = b.op(op::V128_BITSELECT, &[limit, wrapped, fails]);
    note_saturation(b, result, wrapped);
    result
}

/// SQDMULH and SQRDMULH: the upper half of twice the product, maybe rounded. Only the product
/// of the smallest number with itself does not fit.
fn product_high(b: &mut Builder, i: u32, rounds: bool, x: Value, y: Value) -> Option<Value> {
    let size = size_of(i);
    let (x, y) = (used(b, i, size, x), used(b, i, size, y));
    let mut wide = [x; 2];
    for (is_upper, product) in wide.iter_mut().enumerate() {
        let single = b.op(MUL_WIDE[size as usize][is_upper][0], &[x, y]);
        *product = b.op(ADD[size as usize + 1], &[single, single]);
        if rounds {
            let half = all_lanes(b, size + 1, 1 << ((8 << size) - 1));
            *product = b.op(ADD[size as usize + 1], &[*product, half]);
        }
    }
    // The upper halves of the lanes. The one product that does not fit is also the only one
    // that gives the smallest number, and the largest one is just below it.
    let upper = unzip(b, wide[0], wide[1], size, 1);
    let smallest = all_lanes(b, size, 1 << ((8 << size) - 1));
    let fails = b.op(EQ[size as usize], &[upper, smallest]);
    let result = b.op(op::V128_XOR, &[upper, fails]);
    note_saturation(b, result, upper);
    Some(result)
}

// --- Lanes of different sizes -------------------------------------------------------------------------

/// `smull v0.8h, v1.8b, v2.8b`, `uaddw v0.4s, v1.4s, v2.4h` and others
pub fn three_different(b: &mut Builder, i: u32, _: u32) {
    let (x, y) = (get_vector(b, n(i)), get_vector(b, m(i)));
    match different(b, i, bits(i, 15, 12), x, y) {
        Some(result) => set_vector(b, d(i), true, result),
        None => all_by_interpreter(b, i),
    }
}

fn different(b: &mut Builder, i: u32, opcode: u32, x: Value, y: Value) -> Option<Value> {
    if is_single(i) {
        return None;
    }
    let (unsigned, size, is_upper) = (is_unsigned(i), size_of(i), is_for_upper(i));
    let wide = size as usize + 1;
    let extend = |b: &mut Builder, x| widen(b, unsigned, size, is_upper, x);
    Some(match opcode {
        // SADDL, SADDW, SSUBL, SSUBW and the unsigned ones
        0b0000..=0b0011 => {
            let x = if opcode & 1 == 0 { extend(b, x) } else { x };
            let y = extend(b, y);
            b.op(if opcode & 2 == 0 { ADD } else { SUB }[wide], &[x, y])
        }
        // ADDHN, RADDHN, SUBHN, RSUBHN: the upper half of each sum
        0b0100 | 0b0110 => {
            let sum = b.op(if opcode & 2 == 0 { ADD } else { SUB }[wide], &[x, y]);
            shift::narrow(b, i, size, unsigned, 8 << size, sum)
        }
        // SABAL, UABAL, SABDL, UABDL
        0b0101 | 0b0111 => {
            let distance = distance(b, unsigned, size, x, y);
            let distance = widen(b, true, size, is_upper, distance);
            if opcode == 0b0111 {
                distance
            } else {
                let old = get_vector(b, d(i));
                b.op(ADD[wide], &[old, distance])
            }
        }
        // SMLAL, SMLSL, SMULL and the unsigned ones
        0b1000 | 0b1010 | 0b1100 => {
            let op = MUL_WIDE[size as usize][is_upper as usize][unsigned as usize];
            let product = b.op(op, &[x, y]);
            if opcode == 0b1100 {
                product
            } else {
                let old = get_vector(b, d(i));
                b.op(if opcode == 0b1000 { ADD } else { SUB }[wide], &[old, product])
            }
        }
        // SQDMULL, SQDMLAL, SQDMLSL, PMULL
        _ => return None,
    })
}

/// SDOT and UDOT, SQRDMLAH and SQRDMLSH
pub fn later(b: &mut Builder, i: u32, _: u32) {
    if bits(i, 15, 11) != 0b10010 {
        return all_by_interpreter(b, i);
    }
    let (x, y) = (get_vector(b, n(i)), get_vector(b, m(i)));
    dot_product(b, i, x, y);
}

/// Adds four products of bytes to each lane with 32 bits.
fn dot_product(b: &mut Builder, i: u32, x: Value, y: Value) {
    let u = is_unsigned(i) as usize;
    let sums = [0, 1].map(|half| {
        let products = b.op(MUL_WIDE[0][half][u], &[x, y]);
        b.op(ADD_PAIRS[1][u], &[products])
    });
    let first = unzip(b, sums[0], sums[1], 2, 0);
    let second = unzip(b, sums[0], sums[1], 2, 1);
    let sum = b.op(op::I32X4_ADD, &[first, second]);
    let old = get_vector(b, d(i));
    let sum = b.op(op::I32X4_ADD, &[old, sum]);
    set_vector(b, d(i), is_full(i), sum);
}

// --- One lane for all --------------------------------------------------------------------------------

/// `mul v0.4s, v1.4s, v2.s[1]`: the second operand is one lane of a register, for all lanes of
/// the first one.
pub fn by_lane(b: &mut Builder, i: u32, _: u32) {
    let (unsigned, size, opcode) = (is_unsigned(i), size_of(i), bits(i, 15, 12));
    // Small lanes need more bits for the number of the lane, and have fewer for the register.
    let (h, l) = (bits(i, 11, 11), bits(i, 21, 21));
    let lane = match size {
        1 => h << 2 | l << 1 | bits(i, 20, 20),
        2 => h << 1 | l,
        _ => h,
    };
    if matches!(opcode, 0b0001 | 0b0101) && !unsigned || opcode == 0b1001 {
        return floats::by_lane(b, i, lane);
    }
    let (x, y) = (get_vector(b, n(i)), get_vector(b, m(i)));
    let y = repeat(b, y, size, lane);
    if opcode == 0b1110 && size == 2 {
        return dot_product(b, i, x, y);
    }
    // The same operations have other numbers if the second operand is a whole register.
    if let 0b0010 | 0b0110 | 0b1010 = opcode {
        // SMLAL, SMLSL, SMULL and the unsigned ones
        let number = [0b1000, 0b1010, 0b1100][opcode as usize >> 2];
        let result = different(b, i, number, x, y).expect("a rule for products");
        return set_vector(b, d(i), true, result);
    }
    let result = match opcode {
        // MLA, MLS, MUL
        0b0000 => same(b, i, false, 0b10010, x, y),
        0b0100 => same(b, i, true, 0b10010, x, y),
        0b1000 => same(b, i, false, 0b10011, x, y),
        // SQDMULH, SQRDMULH
        0b1100 | 0b1101 if !unsigned => same(b, i, opcode & 1 != 0, 0b10110, x, y),
        _ => None,
    };
    match result {
        Some(result) => set_lanes(b, i, size, result),
        None => all_by_interpreter(b, i),
    }
}

// --- One number from all lanes -------------------------------------------------------------------------

/// `addv s0, v1.4s`, `umaxv b0, v1.16b`, `uaddlv h0, v1.8b`, `addp d0, v1.2d` and others
pub fn across(b: &mut Builder, i: u32, _: u32) {
    let (unsigned, size, opcode) = (is_unsigned(i), size_of(i), bits(i, 16, 12));
    if unsigned && matches!(opcode, 0b01100 | 0b01101 | 0b01111) {
        return floats::across(b, i);
    }
    let x = get_vector(b, n(i));
    let result = match opcode {
        0b11011 if is_single(i) => add_two(b, x),
        // ADDV
        0b11011 => add_all(b, i, true, x),
        // SADDLV, UADDLV
        0b00011 if size == 2 => {
            let (low, high) = (widen(b, unsigned, 2, false, x), widen(b, unsigned, 2, true, x));
            let sum = b.op(op::I64X2_ADD, &[low, high]);
            add_two(b, sum)
        }
        0b00011 => add_all(b, i, unsigned, x),
        // SMAXV, UMAXV, SMINV, UMINV
        _ => {
            let op = if opcode == 0b01010 { MAX } else { MIN }[size as usize][unsigned as usize];
            let mut x = x;
            let mut half = if is_full(i) { 8 } else { 4 };
            while half >= 1 << size {
                let upper = gather(b, &[x], core::array::from_fn(|k| (k ^ half) as u8));
                x = b.op(op, &[x, upper]);
                half /= 2;
            }
            const EXTRACT: Lanes<3> =
                [op::I8X16_EXTRACT_LANE_U, op::I16X8_EXTRACT_LANE_U, op::I32X4_EXTRACT_LANE];
            b.lane_op(EXTRACT[size as usize], 0, &[x])
        }
    };
    set_integer(b, d(i), result);
}

/// The sum of two lanes with 64 bits.
fn add_two(b: &mut Builder, x: Value) -> Value {
    let [first, second] = [0, 1].map(|lane| b.lane_op(op::I64X2_EXTRACT_LANE, lane, &[x]));
    b.add(first, second)
}

/// The sum of all lanes with up to 32 bits. For ADDV, it has as many bits as a lane, otherwise
/// twice as many.
fn add_all(b: &mut Builder, i: u32, unsigned: bool, x: Value) -> Value {
    let (size, is_long) = (size_of(i), bits(i, 16, 12) == 0b00011);
    let mut x = if is_full(i) { x } else { half(b, x) };
    for pair in &ADD_PAIRS[size as usize..] {
        x = b.op(pair[unsigned as usize], &[x]);
    }
    if is_full(i) {
        let upper = gather(b, &[x], core::array::from_fn(|k| k as u8 ^ 8));
        x = b.op(op::I32X4_ADD, &[x, upper]);
    }
    let second = gather(b, &[x], core::array::from_fn(|k| k as u8 ^ 4));
    x = b.op(op::I32X4_ADD, &[x, second]);
    let sum = b.lane_op(op::I32X4_EXTRACT_LANE, 0, &[x]);
    match size + is_long as u32 {
        2.. => sum,
        size => {
            let mask = b.i32(if size == 0 { 0xFF } else { 0xFFFF });
            b.and(sum, mask)
        }
    }
}

// --- One source --------------------------------------------------------------------------------------------

/// `abs v0.4s, v1.4s`, `cnt v0.8b, v1.8b`, `xtn v0.8b, v1.8h` and others
pub fn one_source(b: &mut Builder, i: u32, _: u32) {
    let (unsigned, size, opcode) = (is_unsigned(i), size_of(i), bits(i, 16, 12));
    if floats::has_one_source(opcode) {
        return floats::one_source(b, i);
    }
    let (s, x) = (size as usize, get_vector(b, n(i)));
    let result = match opcode {
        // REV64, REV32, REV16
        0b00000 => reverse(b, x, if unsigned { 2 } else { 3 }, size),
        0b00001 => reverse(b, x, 1, 0),
        // SADDLP, UADDLP, SADALP, UADALP
        0b00010 | 0b00110 => {
            let sums = if size < 2 {
                b.op(ADD_PAIRS[s][unsigned as usize], &[x])
            } else {
                let upper = shift::right(b, unsigned, 3, 32, x);
                let lower = shift::left(b, 3, 32, x);
                let lower = shift::right(b, unsigned, 3, 32, lower);
                b.op(op::I64X2_ADD, &[lower, upper])
            };
            if opcode == 0b00110 {
                let old = get_vector(b, d(i));
                b.op(ADD[s + 1], &[old, sums])
            } else {
                sums
            }
        }
        // CNT, NOT, RBIT
        0b00101 if !unsigned => b.op(op::I8X16_POPCNT, &[x]),
        0b00101 if size == 0 => b.op(op::V128_NOT, &[x]),
        0b00101 => reverse_bits(b, x),
        // SQABS, SQNEG. The smallest number has no positive counterpart, and stays as it is.
        0b00111 => {
            let x = used(b, i, size, x);
            let wrapped = b.op(if unsigned { NEG[s] } else { ABS[s] }, &[x]);
            let smallest = all_lanes(b, size, 1 << ((8 << size) - 1));
            let fails = b.op(EQ[s], &[wrapped, smallest]);
            let result = b.op(op::V128_XOR, &[wrapped, fails]);
            note_saturation(b, result, wrapped);
            result
        }
        // CMGT, CMGE, CMEQ, CMLE, CMLT with 0
        0b01000..=0b01010 => {
            let zero = b.v128(0);
            match (opcode & 3, unsigned) {
                (0, false) => b.op(GT[s], &[x, zero]),
                (0, true) => b.op(GE[s], &[x, zero]),
                (1, false) => b.op(EQ[s], &[x, zero]),
                (1, true) => b.op(GE[s], &[zero, x]),
                _ => b.op(GT[s], &[zero, x]),
            }
        }
        // ABS, NEG
        0b01011 => b.op(if unsigned { NEG[s] } else { ABS[s] }, &[x]),
        // XTN, SQXTUN, SQXTN, UQXTN
        0b10010 | 0b10100 => {
            let result = if opcode == 0b10010 && !unsigned {
                shift::narrow(b, i, size, false, 0, x)
            } else {
                let from_signed = opcode == 0b10010 || !unsigned;
                let to_signed = opcode == 0b10100 && !unsigned;
                shift::narrow_saturating(b, i, size, from_signed, to_signed, x)
            };
            return set_vector(b, d(i), true, result);
        }
        // SHLL: shifts to the left by the size of a lane.
        0b10011 => {
            let wide = widen(b, true, size, is_for_upper(i), x);
            let result = shift::left(b, size + 1, 8 << size, wide);
            return set_vector(b, d(i), true, result);
        }
        // SUQADD, USQADD, CLS, CLZ
        _ => return by_interpreter(b, i),
    };
    set_lanes(b, i, size, result);
}

/// Turns the bits in each byte around, with a table for each half of it.
fn reverse_bits(b: &mut Builder, x: Value) -> Value {
    let table = |place: u32| {
        (0..16).fold(0, |table, n: u32| {
            table | (((n as u8).reverse_bits() >> 4 << place) as u128) << (8 * n)
        })
    };
    let (for_lower, for_upper) = (b.v128(table(4)), b.v128(table(0)));
    let mask = all_lanes(b, 0, 15);
    let lower = b.op(op::V128_AND, &[x, mask]);
    let upper = shift::right(b, true, 0, 4, x);
    let lower = b.op(op::I8X16_SWIZZLE, &[for_lower, lower]);
    let upper = b.op(op::I8X16_SWIZZLE, &[for_upper, upper]);
    b.op(op::V128_OR, &[lower, upper])
}
