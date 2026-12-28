//! The condition flags in translated code.
//!
//! Most flags are never read, and those that are, by the next instruction. So an
//! instruction that sets flags only writes down what they follow from: a [`Kind`] and two
//! numbers. `cmp x0, x1` followed by `b.lt` becomes one comparison of the two numbers.

use super::get;
use crate::Cpu;
use crate::decode::{bit, bits};
use crate::interpret::word::Word;
use translate::{Builder, Helper, Value};
use wasm::Type::{F64, I32, I64};
use wasm::op;

/// How the flags follow from the numbers `a` and `b`. Those with 32 bits are extended with
/// zeros.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Kind {
    /// `a - b`
    Sub64 = 1,
    Sub32 = 2,
    /// `a + b`
    Add64 = 3,
    Add32 = 4,
    /// `a + b + 1`
    Carry64 = 5,
    Carry32 = 6,
    /// `a` is the result of `and` or something like it. `b` can be anything.
    Logic64 = 7,
    Logic32 = 8,
    /// `a` has the flags themselves, in bits 31 to 28. `b` can be anything.
    Packed = 9,
    /// A comparison of two floating point numbers.
    Float64 = 10,
    Float32 = 11,
}
use Kind::*;

const KINDS: [Kind; 11] =
    [Sub64, Sub32, Add64, Add32, Carry64, Carry32, Logic64, Logic32, Packed, Float64, Float32];

impl Kind {
    fn from_number(number: u64) -> Option<Kind> {
        KINDS.get((number as usize).wrapping_sub(1)).copied()
    }

    fn is_64(self) -> bool {
        matches!(self, Sub64 | Add64 | Carry64 | Logic64 | Float64)
    }
}

/// The conditions by their numbers in instructions. The odd ones are the opposites.
pub mod condition {
    pub const EQUAL: u32 = 0;
    /// For numbers without a sign: greater or equal.
    pub const CARRY: u32 = 2;
    pub const NEGATIVE: u32 = 4;
    pub const OVERFLOW: u32 = 6;
    /// Without a sign.
    pub const HIGHER: u32 = 8;
    pub const GREATER_EQUAL: u32 = 10;
    pub const GREATER: u32 = 12;
    pub const ALWAYS: u32 = 14;
}
use condition::*;

// --- Instructions that set flags --------------------------------------------------------------

/// `a - b`. Returns the result, which has the type of the operands.
pub fn subtract(b: &mut Builder, x: Value, y: Value) -> Value {
    set(b, if b.type_of(x) == I64 { Sub64 } else { Sub32 }, x, y);
    b.sub(x, y)
}

/// `a + b`
pub fn add(b: &mut Builder, x: Value, y: Value) -> Value {
    let is_64 = b.type_of(x) == I64;
    let sum = b.add(x, y);
    if let Some(n) = b.constant(y)
        && n != 0
        && n != if is_64 { 1 << 63 } else { 1 << 31 }
    {
        // `cmn x0, #5` compares with -5. All flags are the same.
        let minus = b.like(x, (n as i64).wrapping_neg());
        set(b, if is_64 { Sub64 } else { Sub32 }, x, minus);
    } else {
        set(b, if is_64 { Add64 } else { Add32 }, x, y);
    }
    sum
}

/// `a + b + carry`. The carry is 0 or 1.
pub fn add_with_carry(b: &mut Builder, x: Value, y: Value, carry: Value) -> Value {
    let (with, without) = if b.type_of(x) == I64 { (Carry64, Add64) } else { (Carry32, Add32) };
    let (with, without) = (b.i64(with as i64), b.i64(without as i64));
    let kind = b.select(carry, with, without);
    let (wide_x, wide_y) = (b.extend_u(x), b.extend_u(y));
    b.set_flags_from(kind, wide_x, wide_y);
    sum_with_carry(b, x, y, carry)
}

pub fn sum_with_carry(b: &mut Builder, x: Value, y: Value, carry: Value) -> Value {
    let sum = b.add(x, y);
    let carry = if b.type_of(x) == I64 { b.extend_u(carry) } else { carry };
    b.add(sum, carry)
}

/// The flags for the result of `and` and other logic.
pub fn logic(b: &mut Builder, result: Value) {
    let kind = if b.type_of(result) == I64 { Logic64 } else { Logic32 };
    let result = b.extend_u(result);
    b.set_flags_from_one(kind as u32, result);
}

/// Compares two numbers of type `F64` or `F32`.
pub fn compare_floats(b: &mut Builder, x: Value, y: Value) {
    let kind = if b.type_of(x) == F64 { Float64 } else { Float32 };
    let (x, y) = (b.to_bits(x), b.to_bits(y));
    set(b, kind, x, y);
}

/// Sets the flags to a number that has them in bits 31 to 28. All other bits have to be 0.
pub fn set_packed(b: &mut Builder, nzcv: Value) {
    let nzcv = b.extend_u(nzcv);
    b.set_flags_from_one(Packed as u32, nzcv);
}

/// What [`Builder::flags`] returns for four known flags.
pub fn constant(b: &mut Builder, nzcv: u32) -> (Value, Value, Value) {
    (b.i64(Packed as i64), b.i64((nzcv as i64) << 28), b.i64(0))
}

fn set(b: &mut Builder, kind: Kind, x: Value, y: Value) {
    let (x, y) = (b.extend_u(x), b.extend_u(y));
    b.set_flags(kind as u32, x, y);
}

/// `ccmp`: if the condition is true, the flags stay as they are now. Otherwise they become
/// what they were before, which was given by three values.
pub fn keep_if(b: &mut Builder, condition: Value, otherwise: (Value, Value, Value)) {
    let (kind, x, y) = b.flags();
    let kind = b.select(condition, kind, otherwise.0);
    let x = b.select(condition, x, otherwise.1);
    let y = b.select(condition, y, otherwise.2);
    b.set_flags_from(kind, x, y);
}

// --- Instructions that read flags ---------------------------------------------------------------

/// Is a condition true? The result is 0 or 1, as an `i32`.
pub fn holds(b: &mut Builder, condition: u32) -> Value {
    let flags = b.flags();
    evaluate(b, condition, flags)
}

/// All flags in bits 31 to 28, as an `i32`.
pub fn packed(b: &mut Builder) -> Value {
    let (kind, x, _) = b.flags();
    if b.constant(kind) == Some(Packed as u64) {
        return b.wrap(x);
    }
    let mut all = b.i32(0);
    for (condition, place) in [(NEGATIVE, 31), (EQUAL, 30), (CARRY, 29), (OVERFLOW, 28)] {
        let flag = holds(b, condition);
        let flag = b.shl_by(flag, place);
        all = b.or(all, flag);
    }
    all
}

fn evaluate(b: &mut Builder, condition: u32, (kind, x, y): (Value, Value, Value)) -> Value {
    if condition >= ALWAYS {
        return b.i32(1);
    }
    if condition & 1 != 0 {
        let opposite = evaluate(b, condition - 1, (kind, x, y));
        return b.eqz(opposite);
    }
    if let Some(kind) = b.constant(kind).and_then(Kind::from_number) {
        return evaluate_known(b, condition, kind, x, y);
    }
    // After `ccmp` or `adcs`. Both sides are known.
    if let Some((choice, kind1, kind2)) = b.as_select(kind) {
        let side = |b: &Builder, value: Value, is_first: bool| match b.as_select(value) {
            Some((other, first, second)) if other == choice => {
                if is_first {
                    first
                } else {
                    second
                }
            }
            _ => value,
        };
        let first = (kind1, side(b, x, true), side(b, y, true));
        let second = (kind2, side(b, x, false), side(b, y, false));
        let first = evaluate(b, condition, first);
        let second = evaluate(b, condition, second);
        return b.select(choice, first, second);
    }
    // Nobody knows before the code runs. This is very rare.
    let in_state = b.load_state(op::I32_LOAD, core::mem::offset_of!(Cpu, nzcv));
    let worked_out = b.call(SETTLE, I32, &[kind, x, y]);
    let is_settled = b.eqz(kind);
    let nzcv = b.select(is_settled, in_state, worked_out);
    let nzcv = b.extend_u(nzcv);
    let zero = b.i64(0);
    evaluate_known(b, condition, Packed, nzcv, zero)
}

/// For the even conditions.
fn evaluate_known(b: &mut Builder, condition: u32, kind: Kind, x: Value, y: Value) -> Value {
    let (x, y) = if kind.is_64() { (x, y) } else { (b.wrap(x), b.wrap(y)) };
    match kind {
        Sub64 | Sub32 => after_subtract(b, condition, x, y),
        Add64 | Add32 => {
            let sum = b.add(x, y);
            let carry = |b: &mut Builder| b.lt_u(sum, x);
            after_add(b, condition, x, y, sum, carry)
        }
        Carry64 | Carry32 => {
            let sum = b.add(x, y);
            let sum = b.add_constant(sum, 1);
            let carry = |b: &mut Builder| b.le_u(sum, x);
            after_add(b, condition, x, y, sum, carry)
        }
        Logic64 | Logic32 => {
            let zero = b.like(x, 0);
            match condition {
                EQUAL => b.eqz(x),
                CARRY | OVERFLOW | HIGHER => b.i32(0),
                NEGATIVE => b.lt_s(x, zero),
                GREATER_EQUAL => b.ge_s(x, zero),
                _ => b.gt_s(x, zero),
            }
        }
        Packed => in_packed(b, condition, x),
        Float64 | Float32 => after_floats(b, condition, kind, x, y),
    }
}

fn after_subtract(b: &mut Builder, condition: u32, x: Value, y: Value) -> Value {
    match condition {
        // `subs x0, x0, #1` also needs the difference. Then this does not need the old `x0`.
        EQUAL => match b.find_sub(x, y) {
            Some(difference) => b.eqz(difference),
            None => b.eq(x, y),
        },
        CARRY => b.ge_u(x, y),
        HIGHER => b.gt_u(x, y),
        GREATER_EQUAL => b.ge_s(x, y),
        GREATER => b.gt_s(x, y),
        _ => {
            let difference = b.sub(x, y);
            let zero = b.like(x, 0);
            if condition == NEGATIVE {
                return b.lt_s(difference, zero);
            }
            let (a, c) = (b.xor(x, y), b.xor(x, difference));
            let overflow = b.and(a, c);
            b.lt_s(overflow, zero)
        }
    }
}

fn after_add(
    b: &mut Builder,
    condition: u32,
    x: Value,
    y: Value,
    sum: Value,
    carry: impl Fn(&mut Builder) -> Value,
) -> Value {
    let zero = b.like(x, 0);
    let overflow = |b: &mut Builder| {
        let (a, c) = (b.xor(x, sum), b.xor(y, sum));
        b.and(a, c)
    };
    match condition {
        EQUAL => b.eqz(sum),
        CARRY => carry(b),
        NEGATIVE => b.lt_s(sum, zero),
        OVERFLOW => {
            let overflow = overflow(b);
            b.lt_s(overflow, zero)
        }
        HIGHER => {
            let (carry, is_other) = (carry(b), b.ne(sum, zero));
            b.and(carry, is_other)
        }
        _ => {
            // The sign that the sum would have without an overflow.
            let overflow = overflow(b);
            let sign = b.xor(sum, overflow);
            let is_positive = b.ge_s(sign, zero);
            if condition == GREATER_EQUAL {
                return is_positive;
            }
            let is_other = b.ne(sum, zero);
            b.and(is_positive, is_other)
        }
    }
}

fn in_packed(b: &mut Builder, condition: u32, nzcv: Value) -> Value {
    let flag = |b: &mut Builder, place| {
        let flag = b.shr_u_by(nzcv, place);
        let one = b.i32(1);
        b.and(flag, one)
    };
    match condition {
        EQUAL => flag(b, 30),
        CARRY => flag(b, 29),
        NEGATIVE => flag(b, 31),
        OVERFLOW => flag(b, 28),
        HIGHER => {
            let (carry, zero) = (flag(b, 29), flag(b, 30));
            b.gt_u(carry, zero)
        }
        _ => {
            let (negative, overflow) = (flag(b, 31), flag(b, 28));
            let is_same = b.eq(negative, overflow);
            if condition == GREATER_EQUAL {
                return is_same;
            }
            let zero = flag(b, 30);
            b.gt_u(is_same, zero)
        }
    }
}

/// If one of them is not a number, carry and overflow are set, and the others are not.
fn after_floats(b: &mut Builder, condition: u32, kind: Kind, x: Value, y: Value) -> Value {
    let (x, y) = (b.to_float(x), b.to_float(y));
    let [eq, ne, lt, gt, le, ge] = if kind == Float64 {
        [op::F64_EQ, op::F64_NE, op::F64_LT, op::F64_GT, op::F64_LE, op::F64_GE]
    } else {
        [op::F32_EQ, op::F32_NE, op::F32_LT, op::F32_GT, op::F32_LE, op::F32_GE]
    };
    match condition {
        EQUAL => b.op(eq, &[x, y]),
        NEGATIVE => b.op(lt, &[x, y]),
        GREATER_EQUAL => b.op(ge, &[x, y]),
        GREATER => b.op(gt, &[x, y]),
        CARRY => {
            let is_less = b.op(lt, &[x, y]);
            b.eqz(is_less)
        }
        HIGHER => {
            let is_less = b.op(le, &[x, y]);
            b.eqz(is_less)
        }
        _ => {
            let (a, c) = (b.op(ne, &[x, x]), b.op(ne, &[y, y]));
            b.or(a, c)
        }
    }
}

// --- In the emulator ---------------------------------------------------------------------------------

/// The helper for flags whose kind is not known. The number is its place in `HELPERS`.
pub const SETTLE: usize = 0;
pub const SETTLE_HELPER: Helper =
    Helper { name: "arm64_flags", takes: &[I64, I64, I64], returns: I32 };

#[cfg(target_family = "wasm")]
#[unsafe(no_mangle)]
extern "C" fn arm64_flags(kind: u64, a: u64, b: u64) -> u32 {
    work_out(kind, a, b)
}

/// The flags in bits 31 to 28.
fn work_out(kind: u64, a: u64, b: u64) -> u32 {
    let Some(kind) = Kind::from_number(kind) else { return 0 };
    let (short_a, short_b) = (a as u32, b as u32);
    match kind {
        Sub64 => a.sub_flags(b).1,
        Sub32 => short_a.sub_flags(short_b).1,
        Add64 => a.add_flags(b).1,
        Add32 => short_a.add_flags(short_b).1,
        Carry64 => a.carry_flags(b, true).1,
        Carry32 => short_a.carry_flags(short_b, true).1,
        Logic64 => a.logic_flags(),
        Logic32 => short_a.logic_flags(),
        Packed => short_a,
        Float64 => float_flags(f64::from_bits(a).partial_cmp(&f64::from_bits(b))),
        Float32 => float_flags(f32::from_bits(short_a).partial_cmp(&f32::from_bits(short_b))),
    }
}

fn float_flags(order: Option<core::cmp::Ordering>) -> u32 {
    use core::cmp::Ordering::*;
    let flags = match order {
        Some(Less) => 0b1000,
        Some(Equal) => 0b0110,
        Some(Greater) => 0b0010,
        None => 0b0011,
    };
    flags << 28
}

/// Puts the flags into `nzcv`, where everybody else expects them.
pub fn settle(cpu: &mut Cpu) {
    let control = &mut cpu.control;
    if control.flags != 0 {
        cpu.nzcv = work_out(control.flags, control.flags_a, control.flags_b);
        control.flags = 0;
    }
}

/// `ccmp` and others compare general registers. They are here so that all of it is in one
/// place.
pub fn compare_if(b: &mut Builder, i: u32) {
    let is_64 = bit(i, 31);
    let condition = holds(b, bits(i, 15, 12));
    let otherwise = constant(b, bits(i, 3, 0));
    let x = get(b, bits(i, 9, 5), is_64);
    let y = match bit(i, 11) {
        true => b.like(x, bits(i, 20, 16) as i64),
        false => get(b, bits(i, 20, 16), is_64),
    };
    if bit(i, 30) {
        subtract(b, x, y);
    } else {
        add(b, x, y);
    }
    keep_if(b, condition, otherwise);
}
