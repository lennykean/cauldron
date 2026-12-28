//! Calculations with one number, and everything that moves it to or from a general register.

use super::floats::{self, Numbers, Operation, Rare, calculate, check, power_of_2, round};
use super::{
    ASSIST, d, get_float, get_vector, m, n, set_float, set_vector, with_n, with_nm, with_nma,
};
use crate::decode::{bit, bits};
use crate::interpret::vector::expand_float;
use crate::interpret::vector::float::Rounding;
use crate::translate::{Rule, flags, get, set};
use translate::{Builder, Value};
use wasm::op;

/// The rule for an instruction with 0011110 in bits 30 to 24. It has to exist.
pub fn rule(i: u32) -> Rule {
    let kind = bits(i, 15, 10);
    match kind & 3 {
        _ if !bit(i, 21) => fixed_point,
        _ if bits(i, 23, 22) == 2 => upper_half,
        0b01 => compare_if,
        0b10 => two_sources,
        0b11 => select,
        _ if kind & 4 != 0 => constant,
        _ if kind & 8 != 0 => compare,
        _ if kind & 16 != 0 => one_source,
        _ => with_general,
    }
}

fn numbers(i: u32) -> Numbers {
    Numbers::one(is_double(i))
}

/// Double precision, in most instructions.
fn is_double(i: u32) -> bool {
    bits(i, 23, 22) == 1
}

/// `fmul d0, d1, d2` and others like it
fn two_sources(b: &mut Builder, i: u32, _: u32) {
    use Operation::*;
    let numbers = numbers(i);
    let operands = [numbers.get(b, n(i)), numbers.get(b, m(i))];
    const OPERATIONS: [Operation; 9] =
        [Multiply, Divide, Add, Subtract, Max, Min, Max, Min, MultiplyNegated];
    let operation = OPERATIONS[bits(i, 15, 12) as usize];
    let result = calculate(b, numbers, operation, operands, with_nm(i));
    numbers.set(b, d(i), result);
}

/// `fmadd d0, d1, d2, d3` and its three variants
pub fn three_sources(b: &mut Builder, i: u32, _: u32) {
    let numbers = numbers(i);
    let (negates, subtracts) = (bit(i, 21), bit(i, 15));
    let [x, y, a] = [n(i), m(i), bits(i, 14, 10)].map(|number| numbers.get(b, number));
    // `-a - x * y` for the negated FMADD. To turn the result around would give the wrong sign
    // for 0.
    let addend = if negates { negated(b, a) } else { a };
    let result =
        floats::fused(b, numbers, subtracts != negates, [x, y, addend], with_nma(i), [x, y, a]);
    numbers.set(b, d(i), result);
}

fn negated(b: &mut Builder, x: Value) -> Value {
    b.op(if b.type_of(x) == wasm::Type::F64 { op::F64_NEG } else { op::F32_NEG }, &[x])
}

/// `fcsel d0, d1, d2, lt`
fn select(b: &mut Builder, i: u32, _: u32) {
    let numbers = numbers(i);
    let (x, y) = (numbers.get(b, n(i)), numbers.get(b, m(i)));
    let is_true = flags::holds(b, bits(i, 15, 12));
    let result = b.select(is_true, x, y);
    numbers.set(b, d(i), result);
}

/// `fmov d0, #1.5`
fn constant(b: &mut Builder, i: u32, _: u32) {
    let value = expand_float(bits(i, 20, 13), if is_double(i) { 64 } else { 32 });
    let value = b.v128(value as u128);
    set_vector(b, d(i), true, value);
}

/// `fcmp d0, d1` and `fcmp d0, #0.0`
fn compare(b: &mut Builder, i: u32, _: u32) {
    let numbers = numbers(i);
    let x = numbers.get(b, n(i));
    let y = if bit(i, 3) { numbers.constant(b, 0.0) } else { numbers.get(b, m(i)) };
    b.expect_usual_mode();
    flags::compare_floats(b, x, y);
}

/// `fccmp d0, d1, #4, ne`
fn compare_if(b: &mut Builder, i: u32, _: u32) {
    let numbers = numbers(i);
    let condition = flags::holds(b, bits(i, 15, 12));
    let otherwise = flags::constant(b, bits(i, 3, 0));
    let (x, y) = (numbers.get(b, n(i)), numbers.get(b, m(i)));
    b.expect_usual_mode();
    flags::compare_floats(b, x, y);
    flags::keep_if(b, condition, otherwise);
}

/// FMOV, FABS, FNEG, FSQRT, FCVT and FRINT
fn one_source(b: &mut Builder, i: u32, _: u32) {
    let numbers = numbers(i);
    let kind = bits(i, 20, 15);
    if bits(i, 23, 22) == 3 || kind == 7 {
        // Half of the usual bits. wasm has nothing for that.
        let x = get_vector(b, n(i));
        let ty = if kind == 5 { wasm::Type::F64 } else { wasm::Type::F32 };
        let result = b.assist(ASSIST, ty, with_n(i), &[x]);
        return set_float(b, d(i), result);
    }
    let x = numbers.get(b, n(i));
    let (op, rare) = match kind {
        0 => return numbers.set(b, d(i), x),
        1 | 2 => {
            let ops = [[op::F32_ABS, op::F32_NEG], [op::F64_ABS, op::F64_NEG]];
            let result = b.op(ops[is_double(i) as usize][kind as usize - 1], &[x]);
            return numbers.set(b, d(i), result);
        }
        3 => (if is_double(i) { op::F64_SQRT } else { op::F32_SQRT }, Rare::NotNumber),
        4 => (op::F32_DEMOTE_F64, Rare::NotFinite),
        5 => (op::F64_PROMOTE_F32, Rare::NotNumber),
        _ => {
            let rounding = match kind & 7 {
                1 => Rounding::Up,
                2 => Rounding::Down,
                3 => Rounding::Zero,
                4 => Rounding::Away,
                _ => Rounding::Nearest,
            };
            let usual = round(b, numbers, rounding, x);
            let result = check(b, numbers, Rare::NotNumber, usual, with_n(i), &[x]);
            return numbers.set(b, d(i), result);
        }
    };
    let usual = b.op(op, &[x]);
    let to = Numbers::one(b.type_of(usual) == wasm::Type::F64);
    let result = check(b, to, rare, usual, with_n(i), &[x]);
    to.set(b, d(i), result);
}

// --- General registers ------------------------------------------------------------------------------------

/// `fmov x0, d1`, `scvtf d0, x1`, `fcvtzs x0, d1` and others
fn with_general(b: &mut Builder, i: u32, _: u32) {
    let (is_64, numbers) = (bit(i, 31), numbers(i));
    let is_signed = !bit(i, 16);
    let rounding = match (bits(i, 18, 17), bits(i, 20, 19)) {
        // FMOV
        (0b11, _) if is_signed => {
            let x = numbers.get(b, n(i));
            let bits = b.to_bits(x);
            return set(b, d(i), bits);
        }
        (0b11, _) => {
            let x = get(b, n(i), is_64);
            let number = b.to_float(x);
            return numbers.set(b, d(i), number);
        }
        // SCVTF, UCVTF
        (0b01, _) => {
            let x = get(b, n(i), is_64);
            let result = floats::from_integer(b, x, is_double(i), is_signed);
            return numbers.set(b, d(i), result);
        }
        (0b10, _) => Rounding::Away,
        (_, 0) => Rounding::Nearest,
        (_, 1) => Rounding::Up,
        (_, 2) => Rounding::Down,
        _ => Rounding::Zero,
    };
    let x = numbers.get(b, n(i));
    let rounded = if rounding == Rounding::Zero { x } else { round(b, numbers, rounding, x) };
    to_general(b, i, x, rounded);
}

/// Converts the second number to an integer. `x` is the operand.
fn to_general(b: &mut Builder, i: u32, x: Value, rounded: Value) {
    let (usual, is_rare) = floats::to_integer(b, rounded, bit(i, 31), !bit(i, 16));
    let result = b.assist_if(is_rare, usual, ASSIST, with_n(i), &[x]);
    set(b, d(i), result);
}

/// `fmov x0, v1.d[1]` and `fmov v0.d[1], x1`
fn upper_half(b: &mut Builder, i: u32, _: u32) {
    if bit(i, 16) {
        let (old, x) = (get_vector(b, d(i)), get(b, n(i), true));
        let result = b.lane_op(op::I64X2_REPLACE_LANE, 1, &[old, x]);
        return set_vector(b, d(i), true, result);
    }
    let x = get_vector(b, n(i));
    let result = b.lane_op(op::I64X2_EXTRACT_LANE, 1, &[x]);
    set(b, d(i), result);
}

/// `scvtf d0, x1, #8` and `fcvtzs x0, d1, #8`: integers with some digits after the point
fn fixed_point(b: &mut Builder, i: u32, _: u32) {
    let (is_64, numbers) = (bit(i, 31), numbers(i));
    let fraction = 64 - bits(i, 15, 10) as i32;
    let multiply = |b: &mut Builder, x: Value, factor: f64| {
        // Nothing gets lost, unless it is too large. Then the integer would be, too.
        let factor = numbers.constant(b, factor);
        b.op(if is_double(i) { op::F64_MUL } else { op::F32_MUL }, &[x, factor])
    };
    if bit(i, 17) {
        let x = get(b, n(i), is_64);
        let number = floats::from_integer(b, x, is_double(i), !bit(i, 16));
        let result = multiply(b, number, power_of_2(-fraction));
        return numbers.set(b, d(i), result);
    }
    let x = get_float(b, n(i), is_double(i));
    let scaled = multiply(b, x, power_of_2(fraction));
    to_general(b, i, x, scaled);
}
