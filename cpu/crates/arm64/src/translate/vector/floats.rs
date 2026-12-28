//! Calculations with floating point numbers: with one, or with all lanes of a register.

use super::arrange::{gather, join, repeat, unzip};
use super::{
    ASSIST, all_by_interpreter, all_lanes, by_interpreter, d, float_lane, from_host, get_float,
    get_vector, half, is_full, is_single, m, n, set_float, set_vector, with_d, with_n, with_nm,
};
use crate::decode::{bit, bits};
use crate::interpret::vector::float::{self, Rounding};
use translate::{Builder, Value};
use wasm::Type::{F32, F64};
use wasm::{Op, op};

/// What an instruction calculates with. One number is an `f32` or `f64` here, several are a
/// vector.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Numbers {
    is_double: bool,
    /// 1, 2 or 4
    count: u32,
}

/// The same operation for one single, one double, singles and doubles.
type Ops = [Op; 4];

macro_rules! ops {
    ($($name:ident: $single:ident $double:ident $singles:ident $doubles:ident;)*) => {
        $(const $name: Ops = [op::$single, op::$double, op::$singles, op::$doubles];)*
    };
}
ops! {
    ADD: F32_ADD F64_ADD F32X4_ADD F64X2_ADD;
    SUB: F32_SUB F64_SUB F32X4_SUB F64X2_SUB;
    MUL: F32_MUL F64_MUL F32X4_MUL F64X2_MUL;
    DIV: F32_DIV F64_DIV F32X4_DIV F64X2_DIV;
    MAX: F32_MAX F64_MAX F32X4_MAX F64X2_MAX;
    MIN: F32_MIN F64_MIN F32X4_MIN F64X2_MIN;
    ABS: F32_ABS F64_ABS F32X4_ABS F64X2_ABS;
    NEG: F32_NEG F64_NEG F32X4_NEG F64X2_NEG;
    SQRT: F32_SQRT F64_SQRT F32X4_SQRT F64X2_SQRT;
    NEAREST: F32_NEAREST F64_NEAREST F32X4_NEAREST F64X2_NEAREST;
    CEIL: F32_CEIL F64_CEIL F32X4_CEIL F64X2_CEIL;
    FLOOR: F32_FLOOR F64_FLOOR F32X4_FLOOR F64X2_FLOOR;
    TRUNC: F32_TRUNC F64_TRUNC F32X4_TRUNC F64X2_TRUNC;
    EQ: F32_EQ F64_EQ F32X4_EQ F64X2_EQ;
    LT: F32_LT F64_LT F32X4_LT F64X2_LT;
    LE: F32_LE F64_LE F32X4_LE F64X2_LE;
}

impl Numbers {
    pub fn one(is_double: bool) -> Numbers {
        Numbers { is_double, count: 1 }
    }

    /// Those of a SIMD instruction with bit 22 for doubles.
    fn of(i: u32) -> Numbers {
        Numbers::with(i, bit(i, 22))
    }

    fn with(i: u32, is_double: bool) -> Numbers {
        let count = match (is_single(i), is_double) {
            (true, _) => 1,
            (false, true) => 2,
            (false, false) => 2 << is_full(i) as u32,
        };
        Numbers { is_double, count }
    }

    /// The same, but always as vectors, even if only one lane counts.
    fn as_vectors(self) -> Numbers {
        Numbers { count: self.count.max(2), ..self }
    }

    fn op(self, b: &mut Builder, ops: Ops, operands: &[Value]) -> Value {
        b.op(ops[(self.count > 1) as usize * 2 + self.is_double as usize], operands)
    }

    /// The same number everywhere.
    pub fn constant(self, b: &mut Builder, value: f64) -> Value {
        match (self.count, self.is_double) {
            (1, true) => b.f64(value),
            (1, false) => b.f32(value as f32),
            (_, true) => all_lanes(b, 3, value.to_bits()),
            (_, false) => all_lanes(b, 2, (value as f32).to_bits() as u64),
        }
    }

    pub fn get(self, b: &mut Builder, number: u32) -> Value {
        if self.count == 1 { get_float(b, number, self.is_double) } else { get_vector(b, number) }
    }

    /// Writes a register. All lanes that do not count have to be 0.
    pub fn set(self, b: &mut Builder, number: u32, value: Value) {
        if self.count == 1 {
            set_float(b, number, value)
        } else {
            set_vector(b, number, true, value)
        }
    }

    /// Sets the lanes to 0 that do not count.
    fn used(self, b: &mut Builder, value: Value) -> Value {
        if !self.is_double && self.count == 2 { half(b, value) } else { value }
    }
}

pub fn power_of_2(exponent: i32) -> f64 {
    f64::from_bits(((1023 + exponent) as u64) << 52)
}

// --- Rare results --------------------------------------------------------------------------------------

/// What makes the interpreter run an instruction.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Rare {
    /// A NaN
    NotNumber,
    /// A NaN or an infinity. The latter may be an overflow, or a division by 0.
    NotFinite,
}

/// The result of an instruction, if no lane is rare. Otherwise, the interpreter runs `i`, with
/// the given operands.
pub fn check(
    b: &mut Builder,
    numbers: Numbers,
    rare: Rare,
    usual: Value,
    i: u32,
    operands: &[Value],
) -> Value {
    let usual = from_host(b, numbers.is_double, usual);
    let usual = numbers.used(b, usual);
    let is_rare = is_rare(b, numbers, rare, usual);
    b.assist_if(is_rare, usual, ASSIST, i, operands)
}

fn is_rare(b: &mut Builder, numbers: Numbers, rare: Rare, value: Value) -> Value {
    b.expect_usual_mode();
    let is_usual = if rare == Rare::NotNumber {
        numbers.op(b, EQ, &[value, value])
    } else {
        let (size, infinity) = (numbers.op(b, ABS, &[value]), numbers.constant(b, f64::INFINITY));
        numbers.op(b, LT, &[size, infinity])
    };
    is_false(b, is_usual)
}

/// Is a comparison false, for any lane?
fn is_false(b: &mut Builder, comparison: Value) -> Value {
    let is_vector = b.type_of(comparison) == wasm::Type::V128;
    let all = if is_vector { b.op(op::I32X4_ALL_TRUE, &[comparison]) } else { comparison };
    b.eqz(all)
}

// --- What to calculate ------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Operation {
    Add,
    Subtract,
    Multiply,
    Divide,
    Max,
    Min,
    /// `-(x * y)`
    MultiplyNegated,
    /// `|x - y|`
    Distance,
}
use Operation::*;

/// Calculates, with the instruction `i` if the result is rare. Its registers have to be those
/// of [`with_nm`].
pub fn calculate(
    b: &mut Builder,
    numbers: Numbers,
    operation: Operation,
    [x, y]: [Value; 2],
    i: u32,
) -> Value {
    let usual = usual_result(b, numbers, operation, x, y);
    check(b, numbers, operation.rare(), usual, i, &[x, y])
}

impl Operation {
    fn rare(self) -> Rare {
        if matches!(self, Max | Min) { Rare::NotNumber } else { Rare::NotFinite }
    }
}

fn usual_result(
    b: &mut Builder,
    numbers: Numbers,
    operation: Operation,
    x: Value,
    y: Value,
) -> Value {
    let (ops, then) = match operation {
        Add => (ADD, None),
        Subtract => (SUB, None),
        Multiply => (MUL, None),
        Divide => (DIV, None),
        // The variants for missing numbers only differ if there is a NaN.
        Max => (MAX, None),
        Min => (MIN, None),
        MultiplyNegated => (MUL, Some(NEG)),
        Distance => (SUB, Some(ABS)),
    };
    let result = numbers.op(b, ops, &[x, y]);
    then.map_or(result, |ops| numbers.op(b, ops, &[result]))
}

/// `addend + x * y`, or `addend - x * y`, rounded only once. `i` has the registers of
/// [`with_nm`], and the addend in the third one.
pub fn fused(
    b: &mut Builder,
    numbers: Numbers,
    subtracts: bool,
    [x, y, addend]: [Value; 3],
    i: u32,
    operands: [Value; 3],
) -> Value {
    if !float::host_fuses() {
        let ty = b.type_of(x);
        return b.assist(ASSIST, ty, i, &operands);
    }
    let sum = fused_by_host(b, numbers, subtracts, [x, y, addend]);
    check(b, numbers, Rare::NotFinite, sum, i, &operands)
}

/// wasm only has this for vectors.
fn fused_by_host(b: &mut Builder, numbers: Numbers, subtracts: bool, xya: [Value; 3]) -> Value {
    const OPS: [[Op; 2]; 2] = [
        [op::F32X4_RELAXED_MADD, op::F64X2_RELAXED_MADD],
        [op::F32X4_RELAXED_NMADD, op::F64X2_RELAXED_NMADD],
    ];
    let vectors = xya.map(|value| if numbers.count == 1 { as_vector(b, value) } else { value });
    let sum = b.op(OPS[subtracts as usize][numbers.is_double as usize], &vectors);
    if numbers.count == 1 { float_lane(b, sum, numbers.is_double, 0) } else { sum }
}

/// A vector that has this number in its lowest lane, and anything in the others.
fn as_vector(b: &mut Builder, value: Value) -> Value {
    if let Some((op::F64X2_EXTRACT_LANE | op::F32X4_EXTRACT_LANE, operands)) = b.origin(value)
        && b.lane_of(value) == 0
    {
        return operands[0];
    }
    let splat = if b.type_of(value) == F64 { op::F64X2_SPLAT } else { op::F32X4_SPLAT };
    b.op(splat, &[value])
}

/// To an integer that is still a floating point number.
pub fn round(b: &mut Builder, numbers: Numbers, rounding: Rounding, x: Value) -> Value {
    let ops = match rounding {
        Rounding::Nearest => NEAREST,
        Rounding::Up => CEIL,
        Rounding::Down => FLOOR,
        Rounding::Zero => TRUNC,
        // Halves away from zero. wasm has nothing for that, so this adds a half with the sign of
        // `x` first. It is the largest number below it, because the sum with 0.5 can be rounded
        // up to the next integer.
        _ => {
            let below =
                if numbers.is_double { 0.5f64.next_down() } else { 0.5f32.next_down() as f64 };
            let below = numbers.constant(b, below);
            let below = copy_sign(b, numbers, below, x);
            let sum = numbers.op(b, ADD, &[x, below]);
            return numbers.op(b, TRUNC, &[sum]);
        }
    };
    numbers.op(b, ops, &[x])
}

fn copy_sign(b: &mut Builder, numbers: Numbers, value: Value, sign: Value) -> Value {
    match b.type_of(value) {
        F64 => b.op(op::F64_COPYSIGN, &[value, sign]),
        F32 => b.op(op::F32_COPYSIGN, &[value, sign]),
        _ => {
            let is_double = numbers.is_double;
            let mask =
                all_lanes(b, 2 + is_double as u32, if is_double { 1 << 63 } else { 1 << 31 });
            b.op(op::V128_BITSELECT, &[sign, value, mask])
        }
    }
}

// --- Integers ---------------------------------------------------------------------------------------------------

/// A number that was rounded before as an integer with 32 or 64 bits. The second value is
/// whether it does not fit, or is a NaN. Then the interpreter knows what to do.
pub fn to_integer(b: &mut Builder, x: Value, is_64: bool, is_signed: bool) -> (Value, Value) {
    const OPS: [[[Op; 2]; 2]; 2] = [
        [
            [op::I32_TRUNC_SAT_F32_U, op::I32_TRUNC_SAT_F32_S],
            [op::I64_TRUNC_SAT_F32_U, op::I64_TRUNC_SAT_F32_S],
        ],
        [
            [op::I32_TRUNC_SAT_F64_U, op::I32_TRUNC_SAT_F64_S],
            [op::I64_TRUNC_SAT_F64_U, op::I64_TRUNC_SAT_F64_S],
        ],
    ];
    let numbers = Numbers::one(b.type_of(x) == F64);
    let result = b.op(OPS[numbers.is_double as usize][is_64 as usize][is_signed as usize], &[x]);
    (result, does_not_fit(b, numbers, x, if is_64 { 64 } else { 32 }, is_signed))
}

fn does_not_fit(b: &mut Builder, numbers: Numbers, x: Value, bits: i32, is_signed: bool) -> Value {
    b.expect_usual_mode();
    let limit = numbers.constant(b, power_of_2(bits - is_signed as i32));
    if is_signed {
        // The smallest number would fit, but it is just as rare.
        let size = numbers.op(b, ABS, &[x]);
        let fits = numbers.op(b, LT, &[size, limit]);
        return is_false(b, fits);
    }
    let (below, above) = (numbers.op(b, LT, &[x, limit]), numbers.constant(b, -1.0));
    let above = numbers.op(b, LT, &[above, x]);
    let and = if numbers.count == 1 { op::I32_AND } else { op::V128_AND };
    let fits = b.op(and, &[below, above]);
    is_false(b, fits)
}

/// The nearest floating point number for an integer.
pub fn from_integer(b: &mut Builder, x: Value, to_double: bool, is_signed: bool) -> Value {
    const OPS: [[[Op; 2]; 2]; 2] = [
        [
            [op::F32_CONVERT_I32_U, op::F32_CONVERT_I32_S],
            [op::F64_CONVERT_I32_U, op::F64_CONVERT_I32_S],
        ],
        [
            [op::F32_CONVERT_I64_U, op::F32_CONVERT_I64_S],
            [op::F64_CONVERT_I64_U, op::F64_CONVERT_I64_S],
        ],
    ];
    let is_64 = b.type_of(x) == wasm::Type::I64;
    b.expect_usual_mode();
    b.op(OPS[is_64 as usize][to_double as usize][is_signed as usize], &[x])
}

/// SCVTF and UCVTF with lanes, also with `fraction` bits after the point.
fn lanes_from_integers(b: &mut Builder, i: u32, numbers: Numbers, fraction: u32) {
    let (x, is_signed) = (get_vector(b, n(i)), !bit(i, 29));
    b.expect_usual_mode();
    if !numbers.is_double && numbers.count > 1 {
        let ops = [op::F32X4_CONVERT_I32X4_U, op::F32X4_CONVERT_I32X4_S];
        let mut result = b.op(ops[is_signed as usize], &[x]);
        if fraction > 0 {
            let scale = numbers.constant(b, power_of_2(-(fraction as i32)));
            result = numbers.op(b, MUL, &[result, scale]);
        }
        let result = numbers.used(b, result);
        return numbers.set(b, d(i), result);
    }
    let extract = if numbers.is_double { op::I64X2_EXTRACT_LANE } else { op::I32X4_EXTRACT_LANE };
    let one = Numbers::one(numbers.is_double);
    let mut result = b.v128(0);
    for lane in 0..numbers.count as u8 {
        let integer = b.lane_op(extract, lane, &[x]);
        let mut number = from_integer(b, integer, numbers.is_double, is_signed);
        if fraction > 0 {
            let scale = one.constant(b, power_of_2(-(fraction as i32)));
            number = one.op(b, MUL, &[number, scale]);
        }
        let replace =
            if numbers.is_double { op::F64X2_REPLACE_LANE } else { op::F32X4_REPLACE_LANE };
        result = b.lane_op(replace, lane, &[result, number]);
    }
    set_vector(b, d(i), true, result);
}

/// FCVTZS and the other conversions to integers with lanes, also with `fraction` bits after the
/// point.
fn lanes_to_integers(b: &mut Builder, i: u32, numbers: Numbers, rounding: Rounding, fraction: u32) {
    let (vector, is_signed) = (get_vector(b, n(i)), !bit(i, 29));
    let bits = if numbers.is_double { 64 } else { 32 };
    let scaled = |b: &mut Builder, numbers: Numbers, x: Value| {
        if fraction == 0 {
            return x;
        }
        // Nothing gets lost. What is too large then would not fit anyway.
        let scale = numbers.constant(b, power_of_2(fraction as i32));
        numbers.op(b, MUL, &[x, scale])
    };
    let (usual, is_rare) = if numbers.count == 1 {
        let x = float_lane(b, vector, numbers.is_double, 0);
        let x = scaled(b, numbers, x);
        let x = round(b, numbers, rounding, x);
        let (integer, is_rare) = to_integer(b, x, numbers.is_double, is_signed);
        let (zero, replace) = (b.v128(0), replace_integer(numbers));
        (b.lane_op(replace, 0, &[zero, integer]), is_rare)
    } else {
        let x = numbers.used(b, vector);
        let x = scaled(b, numbers, x);
        let x = round(b, numbers, rounding, x);
        let is_rare = does_not_fit(b, numbers, x, bits, is_signed);
        let usual = if numbers.is_double {
            let mut usual = b.v128(0);
            for lane in 0..2 {
                let number = float_lane(b, x, true, lane);
                let op = if is_signed { op::I64_TRUNC_SAT_F64_S } else { op::I64_TRUNC_SAT_F64_U };
                let integer = b.op(op, &[number]);
                usual = b.lane_op(op::I64X2_REPLACE_LANE, lane, &[usual, integer]);
            }
            usual
        } else {
            let ops = [op::I32X4_TRUNC_SAT_F32X4_U, op::I32X4_TRUNC_SAT_F32X4_S];
            b.op(ops[is_signed as usize], &[x])
        };
        (usual, is_rare)
    };
    let result = b.assist_if(is_rare, usual, ASSIST, with_n(i), &[vector]);
    set_vector(b, d(i), true, result);
}

fn replace_integer(numbers: Numbers) -> Op {
    if numbers.is_double { op::I64X2_REPLACE_LANE } else { op::I32X4_REPLACE_LANE }
}

/// `scvtf v0.4s, v1.4s, #8` and `fcvtzs v0.4s, v1.4s, #8`
pub fn fixed_point(b: &mut Builder, i: u32, is_double: bool, fraction: u32) {
    let numbers = Numbers::with(i, is_double);
    if bits(i, 15, 11) == 0b11100 {
        lanes_from_integers(b, i, numbers, fraction);
    } else {
        lanes_to_integers(b, i, numbers, Rounding::Zero, fraction);
    }
}

// --- Two registers of the same kind ------------------------------------------------------------------------------

/// `fadd v0.4s, v1.4s, v2.4s`, `fabd d0, d1, d2` and others
pub fn three_same(b: &mut Builder, i: u32, _: u32) {
    let numbers = Numbers::of(i);
    let (unsigned, variant, opcode) = (bit(i, 29), bit(i, 23), bits(i, 15, 11));
    let operation = match (opcode, unsigned, variant) {
        (0b11010, false, false) => Add,
        (0b11010, false, true) => Subtract,
        (0b11010, true, true) => Distance,
        (0b11010, true, false) => return pairwise(b, i, numbers, Add),
        // FMULX only differs from FMUL if it multiplies 0 with infinity.
        (0b11011, _, false) => Multiply,
        (0b11111, true, false) => Divide,
        (0b11000 | 0b11110, true, _) => {
            return pairwise(b, i, numbers, if variant { Min } else { Max });
        }
        (0b11000 | 0b11110, false, _) => {
            if variant {
                Min
            } else {
                Max
            }
        }
        // FCMEQ, FCMGE, FCMGT, FACGE, FACGT
        (0b11100 | 0b11101, ..) => {
            let numbers = numbers.as_vectors();
            let (mut x, mut y) = (get_vector(b, n(i)), get_vector(b, m(i)));
            if opcode == 0b11101 {
                (x, y) = (numbers.op(b, ABS, &[x]), numbers.op(b, ABS, &[y]));
            }
            let ops = match (unsigned, variant) {
                (false, _) => EQ,
                (true, false) => LE,
                (true, true) => LT,
            };
            return compare(b, i, ops, y, x);
        }
        // FMLA, FMLS
        (0b11001, ..) => {
            let y = numbers.get(b, m(i));
            let second = get_vector(b, m(i));
            return multiply_and_add(b, i, numbers, variant, y, second);
        }
        // FRECPS, FRSQRTS
        _ => return step(b, i, numbers, variant),
    };
    let operands = [numbers.get(b, n(i)), numbers.get(b, m(i))];
    let result = calculate(b, numbers, operation, operands, with_nm(i));
    numbers.set(b, d(i), result);
}

/// Compares lanes, and writes ones or zeros to each. Without a NaN, wasm does the same, and
/// with one, no comparison is true.
fn compare(b: &mut Builder, i: u32, ops: Ops, x: Value, y: Value) {
    b.expect_usual_mode();
    let result = Numbers::of(i).as_vectors().op(b, ops, &[x, y]);
    super::set_lanes(b, i, 2 + bit(i, 22) as u32, result);
}

/// FMLA and FMLS. `y` is the second factor, and `second` the register that it comes from.
fn multiply_and_add(
    b: &mut Builder,
    i: u32,
    numbers: Numbers,
    subtracts: bool,
    y: Value,
    second: Value,
) {
    let (x, old) = (numbers.get(b, n(i)), numbers.get(b, d(i)));
    let whole = [get_vector(b, n(i)), second, get_vector(b, d(i))];
    let number = with_d(with_nm(i));
    let result = fused(b, numbers, subtracts, [x, y, old], number, whole);
    numbers.set(b, d(i), result);
}

/// FRECPS and FRSQRTS: `2 - x * y` and `(3 - x * y) / 2`, to make an estimate better.
fn step(b: &mut Builder, i: u32, numbers: Numbers, is_root: bool) {
    if !float::host_fuses() {
        return all_by_interpreter(b, i);
    }
    let (x, y) = (numbers.get(b, n(i)), numbers.get(b, m(i)));
    let addend = numbers.constant(b, if is_root { 3.0 } else { 2.0 });
    let mut result = fused_by_host(b, numbers, true, [x, y, addend]);
    if is_root {
        let half = numbers.constant(b, 0.5);
        result = numbers.op(b, MUL, &[result, half]);
    }
    let result = check(b, numbers, Rare::NotFinite, result, with_nm(i), &[x, y]);
    numbers.set(b, d(i), result);
}

/// FADDP, FMAXP and so on: combines neighbours, first those of `x` and then those of `y`.
fn pairwise(b: &mut Builder, i: u32, numbers: Numbers, operation: Operation) {
    let (x, y) = (get_vector(b, n(i)), get_vector(b, m(i)));
    let size = 2 + numbers.is_double as u32;
    let (first, second) = if numbers.is_double || numbers.count == 4 {
        (unzip(b, x, y, size, 0), unzip(b, x, y, size, 1))
    } else {
        let (both, zero) = (join(b, x, y), b.v128(0));
        (unzip(b, both, zero, size, 0), unzip(b, both, zero, size, 1))
    };
    let usual = usual_result(b, numbers, operation, first, second);
    let result = check(b, numbers, operation.rare(), usual, with_nm(i), &[x, y]);
    numbers.set(b, d(i), result);
}

/// `fmul v0.4s, v1.4s, v2.s[1]` and FMULX, FMLA and FMLS with one lane for all
pub fn by_lane(b: &mut Builder, i: u32, lane: u32) {
    let numbers = Numbers::of(i);
    let second = get_vector(b, m(i));
    let y = if numbers.count == 1 {
        float_lane(b, second, numbers.is_double, lane as u8)
    } else {
        repeat(b, second, 2 + numbers.is_double as u32, lane)
    };
    if bits(i, 15, 12) != 0b1001 {
        return multiply_and_add(b, i, numbers, bit(i, 14), y, second);
    }
    let x = numbers.get(b, n(i));
    let usual = numbers.op(b, MUL, &[x, y]);
    let result = check(b, numbers, Rare::NotFinite, usual, with_nm(i), &[x, second]);
    numbers.set(b, d(i), result);
}

// --- One number from several --------------------------------------------------------------------------------------

/// `faddp d0, v1.2d`, `fmaxv s0, v1.4s` and others
pub fn across(b: &mut Builder, i: u32) {
    let is_double = bit(i, 22);
    let one = Numbers::one(is_double);
    let x = get_vector(b, n(i));
    let operation = match (bits(i, 16, 12), bit(i, 23)) {
        (0b01101, _) => Add,
        (_, false) => Max,
        (_, true) => Min,
    };
    let result = if is_single(i) {
        let lanes = [0, 1].map(|lane| float_lane(b, x, is_double, lane));
        usual_result(b, one, operation, lanes[0], lanes[1])
    } else {
        // The order does not matter, because a NaN gets through in any case.
        let numbers = Numbers { is_double, count: 4 };
        let upper = gather(b, &[x], core::array::from_fn(|k| k as u8 ^ 8));
        let two = usual_result(b, numbers, operation, x, upper);
        let lanes = [0, 1].map(|lane| float_lane(b, two, is_double, lane));
        usual_result(b, one, operation, lanes[0], lanes[1])
    };
    let result = check(b, one, operation.rare(), result, with_n(i), &[x]);
    one.set(b, d(i), result);
}

// --- One source ------------------------------------------------------------------------------------------------------

/// Is this a number of an instruction for the function below? `opcode` has the bits 16 to 12.
pub fn has_one_source(opcode: u32) -> bool {
    matches!(opcode, 0b01100..=0b01111 | 0b10110 | 0b10111 | 0b11000..)
}

/// `fsqrt v0.2d, v1.2d`, `scvtf d0, d1`, `fcvtl v0.2d, v1.2s` and others
pub fn one_source(b: &mut Builder, i: u32) {
    let numbers = Numbers::of(i);
    let (unsigned, variant, opcode) = (bit(i, 29), bit(i, 23), bits(i, 16, 12));
    let rounding = match (opcode, variant) {
        // Comparisons with 0
        (0b01100..=0b01110, true) => {
            let (x, zero) = (get_vector(b, n(i)), b.v128(0));
            return match (opcode & 3, unsigned) {
                (0, false) => compare(b, i, LT, zero, x),
                (0, true) => compare(b, i, LE, zero, x),
                (1, false) => compare(b, i, EQ, x, zero),
                (1, true) => compare(b, i, LE, x, zero),
                _ => compare(b, i, LT, x, zero),
            };
        }
        // FABS, FNEG
        (0b01111, true) => {
            let x = get_vector(b, n(i));
            let result = numbers.as_vectors().op(b, if unsigned { NEG } else { ABS }, &[x]);
            return super::set_lanes(b, i, 2 + numbers.is_double as u32, result);
        }
        // FCVTL, FCVTN
        (0b10111, false) if numbers.is_double && !unsigned => return widen(b, i),
        (0b10110, false) if numbers.is_double && !unsigned => return narrow(b, i),
        // FRINTN, FRINTP, FRINTM, FRINTZ, FRINTA, FRINTX, FRINTI
        (0b11000 | 0b11001, _) => {
            let rounding = match (opcode & 1 != 0, variant, unsigned) {
                (false, false, true) => Rounding::Away,
                (false, true, false) => Rounding::Up,
                (true, false, false) => Rounding::Down,
                (true, true, false) => Rounding::Zero,
                _ => Rounding::Nearest,
            };
            let x = numbers.get(b, n(i));
            let usual = round(b, numbers, rounding, x);
            let result = check(b, numbers, Rare::NotNumber, usual, with_n(i), &[x]);
            return numbers.set(b, d(i), result);
        }
        // FSQRT
        (0b11111, true) if unsigned => {
            let x = numbers.get(b, n(i));
            let usual = numbers.op(b, SQRT, &[x]);
            let result = check(b, numbers, Rare::NotNumber, usual, with_n(i), &[x]);
            return numbers.set(b, d(i), result);
        }
        (0b11101, false) => return lanes_from_integers(b, i, numbers, 0),
        // FCVTNS, FCVTPS, FCVTMS, FCVTZS, FCVTAS and the unsigned ones
        (0b11010, false) => Rounding::Nearest,
        (0b11010, true) => Rounding::Up,
        (0b11011, false) => Rounding::Down,
        (0b11011, true) => Rounding::Zero,
        (0b11100, false) => Rounding::Away,
        // FRECPE, FRSQRTE, FRECPX, URECPE, URSQRTE, FCVTXN, and conversions with 16 bits
        _ => return by_interpreter(b, i),
    };
    lanes_to_integers(b, i, numbers, rounding, 0);
}

/// FCVTL: from singles to doubles.
fn widen(b: &mut Builder, i: u32) {
    let x = get_vector(b, n(i));
    let part = if is_full(i) { unzip(b, x, x, 3, 1) } else { x };
    let usual = b.op(op::F64X2_PROMOTE_LOW_F32X4, &[part]);
    let numbers = Numbers { is_double: true, count: 2 };
    let result = check(b, numbers, Rare::NotNumber, usual, with_n(i), &[x]);
    numbers.set(b, d(i), result);
}

/// FCVTN: from doubles to singles.
fn narrow(b: &mut Builder, i: u32) {
    let x = get_vector(b, n(i));
    let usual = b.op(op::F32X4_DEMOTE_F64X2_ZERO, &[x]);
    let usual = from_host(b, false, usual);
    let is_rare = is_rare(b, Numbers { is_double: false, count: 4 }, Rare::NotFinite, usual);
    let (zero, old) = (b.v128(0), get_vector(b, d(i)));
    let usual = if is_full(i) { join(b, old, usual) } else { usual };
    let number = with_d(with_n(i));
    let result = b.assist_if(is_rare, usual, ASSIST, number, &[x, zero, old]);
    set_vector(b, d(i), true, result);
}
