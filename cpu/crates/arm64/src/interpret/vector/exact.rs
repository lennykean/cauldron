//! Floating point with integers only, exactly as the manual defines it: every way to
//! round, tiny numbers, NaNs, and all flags of FPSR.
//!
//! This is the slow version, and the one that is always right. `float` has the fast one.
//! The functions are named after what they do. The manual's name is next to them.

use super::float::{
    DIVIDE_BY_ZERO, Env, Format, INEXACT, INPUT_TINY, INVALID, OVERFLOW, Rounding, UNDERFLOW,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Zero,
    Finite,
    Infinite,
    Quiet,
    Signaling,
}
use Kind::*;

/// A number, taken apart. A finite one is `mantissa / 2^63 * 2^exponent`, with the
/// highest bit of the mantissa set.
#[derive(Clone, Copy)]
struct Number {
    kind: Kind,
    negative: bool,
    exponent: i32,
    mantissa: u64,
}

impl Number {
    /// FPUnpack
    fn new<F: Format>(env: &mut Env, value: F) -> Number {
        let bits = value.bits();
        let magnitude = bits & !F::SIGN;
        let (mut kind, mut exponent, mut mantissa) = (Finite, 0, 0);
        if magnitude == 0 {
            kind = Zero;
        } else if magnitude < F::SMALLEST {
            if env.drops_tiny::<F>() {
                env.raise(INPUT_TINY);
                kind = Zero;
            } else {
                let zeros = magnitude.leading_zeros();
                mantissa = magnitude << zeros;
                exponent = 64 - zeros as i32 - F::FRACTION as i32 - F::BIAS;
            }
        } else if magnitude < F::INFINITY {
            mantissa = (magnitude & (F::SMALLEST - 1) | F::SMALLEST) << (63 - F::FRACTION);
            exponent = (magnitude >> F::FRACTION) as i32 - F::BIAS;
        } else if magnitude == F::INFINITY {
            kind = Infinite;
        } else {
            kind = if magnitude & F::QUIET != 0 { Quiet } else { Signaling };
        }
        Number { kind, negative: bits & F::SIGN != 0, exponent, mantissa }
    }
}

/// A finite number with twice the precision: `mantissa / 2^126 * 2^exponent`. The highest
/// bit that is set is bit 126, so that there is room to add. Or the mantissa is 0.
#[derive(Clone, Copy)]
struct Wide {
    negative: bool,
    exponent: i32,
    mantissa: u128,
}

impl Wide {
    fn new(number: Number) -> Wide {
        let Number { negative, exponent, mantissa, .. } = number;
        Wide { negative, exponent, mantissa: (mantissa as u128) << 63 }
    }

    fn product(x: Number, y: Number) -> Wide {
        let negative = x.negative != y.negative;
        let exponent = x.exponent + y.exponent;
        // At least 22 of the lowest bits are 0, so nothing gets lost.
        let mantissa = x.mantissa as u128 * y.mantissa as u128;
        if mantissa >> 127 == 0 {
            Wide { negative, exponent, mantissa }
        } else {
            Wide { negative, exponent: exponent + 1, mantissa: mantissa >> 1 }
        }
    }

    /// The bits that do not fit are remembered as one bit at the bottom. That is enough
    /// to round correctly.
    fn sum(mut x: Wide, mut y: Wide) -> Wide {
        if x.exponent < y.exponent {
            (x, y) = (y, x);
        }
        let small = shift_right(y.mantissa, (x.exponent - y.exponent) as u32);
        let (negative, mantissa) = if x.negative == y.negative {
            (x.negative, x.mantissa + small)
        } else if x.mantissa >= small {
            (x.negative, x.mantissa - small)
        } else {
            (y.negative, small - x.mantissa)
        };
        if mantissa == 0 {
            return Wide { negative: false, exponent: 0, mantissa };
        }
        let zeros = mantissa.leading_zeros() as i32;
        let exponent = x.exponent + 1 - zeros;
        let mantissa = if zeros == 0 { shift_right(mantissa, 1) } else { mantissa << (zeros - 1) };
        Wide { negative, exponent, mantissa }
    }

    fn round<F: Format>(self, env: &mut Env) -> F {
        if self.mantissa == 0 {
            return F::zero(env.rounding() == Rounding::Down);
        }
        let mantissa = (self.mantissa >> 63) as u64 | (self.mantissa << 65 != 0) as u64;
        round(env, env.rounding(), self.negative, self.exponent, mantissa)
    }
}

/// If a bit that is set gets lost, the lowest bit of the result is set instead.
fn shift_right(value: u128, by: u32) -> u128 {
    match by {
        0 => value,
        1..128 => value >> by | (value << (128 - by) != 0) as u128,
        _ => (value != 0) as u128,
    }
}

/// FPRound: the nearest number that `F` has. The lowest bit of the mantissa may stand for
/// more bits that got lost.
pub fn round<F: Format>(
    env: &mut Env,
    rounding: Rounding,
    negative: bool,
    exponent: i32,
    mut mantissa: u64,
) -> F {
    let sign = if negative { F::SIGN } else { 0 };
    let mut field = exponent + F::BIAS;
    let is_tiny = field < 1;
    if is_tiny {
        if env.drops_tiny::<F>() {
            env.raise(UNDERFLOW);
            return F::new(sign);
        }
        mantissa = shift_right(mantissa as u128, (1 - field) as u32) as u64;
        field = 1;
    }
    let dropped = 63 - F::FRACTION;
    let rest = mantissa << (64 - dropped);
    let mut kept = mantissa >> dropped;
    kept += rounding.goes_up(negative, kept & 1 != 0, rest) as u64;
    if rest != 0 && rounding == Rounding::Odd {
        kept |= 1;
    }
    // The highest bit of `kept` is part of the exponent. Rounding up may also carry into it.
    let limit = if env.is_alternative::<F>() { F::SIGN } else { F::INFINITY };
    let bits = ((field as u64 - 1) << F::FRACTION) + kept;
    if field > 2 * F::BIAS + 1 || bits >= limit {
        if env.is_alternative::<F>() {
            // This format has no infinity.
            env.raise(INVALID);
            return F::new(sign | (F::SIGN - 1));
        }
        env.raise(OVERFLOW | INEXACT);
        let is_infinite = match rounding {
            Rounding::Nearest | Rounding::Away => true,
            Rounding::Up => !negative,
            Rounding::Down => negative,
            Rounding::Zero | Rounding::Odd => false,
        };
        return F::new(sign | (F::INFINITY - !is_infinite as u64));
    }
    if rest != 0 {
        env.raise(if is_tiny { INEXACT | UNDERFLOW } else { INEXACT });
    }
    F::new(sign | bits)
}

// --- NaNs ---------------------------------------------------------------------------

fn is_nan<F: Format>(value: F) -> bool {
    value.bits() & !F::SIGN > F::INFINITY
}

fn is_signaling<F: Format>(value: F) -> bool {
    is_nan(value) && value.bits() & F::QUIET == 0
}

/// FPProcessNaN
fn quiet<F: Format>(env: &mut Env, nan: F) -> F {
    if is_signaling(nan) {
        env.raise(INVALID);
    }
    if env.uses_default_nan() { F::new(F::NAN) } else { F::new(nan.bits() | F::QUIET) }
}

/// FPProcessNaNs: the result if some operands are NaNs. Signaling ones go first, then the
/// order of the operands counts.
fn nan_among<F: Format, const N: usize>(env: &mut Env, operands: [F; N]) -> Option<F> {
    let find = |matches: fn(F) -> bool| operands.iter().copied().find(|&value| matches(value));
    find(is_signaling).or_else(|| find(is_nan)).map(|nan| quiet(env, nan))
}

/// The result of something like infinity minus infinity.
fn invalid<F: Format>(env: &mut Env) -> F {
    env.raise(INVALID);
    F::new(F::NAN)
}

// --- Arithmetic ---------------------------------------------------------------------

/// FPAdd
pub fn add<F: Format>(env: &mut Env, a: F, b: F) -> F {
    let (x, y) = (Number::new(env, a), Number::new(env, b));
    if let Some(nan) = nan_among(env, [a, b]) {
        return nan;
    }
    match (x.kind, y.kind) {
        (Infinite, Infinite) if x.negative != y.negative => invalid(env),
        (Infinite, _) => a,
        (_, Infinite) => b,
        (Zero, Zero) if x.negative == y.negative => F::zero(x.negative),
        (Zero, Zero) => F::zero(env.rounding() == Rounding::Down),
        (Zero, _) => b,
        (_, Zero) => a,
        _ => Wide::sum(Wide::new(x), Wide::new(y)).round(env),
    }
}

/// FPSub. Not the same as adding the negative number: a NaN keeps its sign.
pub fn sub<F: Format>(env: &mut Env, a: F, b: F) -> F {
    if is_nan(b) { add(env, a, b) } else { add(env, a, b.negated()) }
}

/// FPMul
pub fn mul<F: Format>(env: &mut Env, a: F, b: F) -> F {
    multiply(env, a, b, |env, _| invalid(env))
}

/// FPMulX: like a multiplication, but 0 times infinity is 2.
pub fn mul_extended<F: Format>(env: &mut Env, a: F, b: F) -> F {
    multiply(env, a, b, |_, negative| F::power_of_2(1, negative))
}

fn multiply<F: Format>(
    env: &mut Env,
    a: F,
    b: F,
    zero_times_infinity: fn(&mut Env, bool) -> F,
) -> F {
    let (x, y) = (Number::new(env, a), Number::new(env, b));
    if let Some(nan) = nan_among(env, [a, b]) {
        return nan;
    }
    let negative = x.negative != y.negative;
    match (x.kind, y.kind) {
        (Infinite, Zero) | (Zero, Infinite) => zero_times_infinity(env, negative),
        (Infinite, _) | (_, Infinite) => F::infinity(negative),
        (Zero, _) | (_, Zero) => F::zero(negative),
        _ => Wide::product(x, y).round(env),
    }
}

/// FPDiv
pub fn div<F: Format>(env: &mut Env, a: F, b: F) -> F {
    let (x, y) = (Number::new(env, a), Number::new(env, b));
    if let Some(nan) = nan_among(env, [a, b]) {
        return nan;
    }
    let negative = x.negative != y.negative;
    match (x.kind, y.kind) {
        (Infinite, Infinite) | (Zero, Zero) => invalid(env),
        (Infinite, _) => F::infinity(negative),
        (Zero, _) | (_, Infinite) => F::zero(negative),
        (_, Zero) => {
            env.raise(DIVIDE_BY_ZERO);
            F::infinity(negative)
        }
        _ => {
            let dividend = (x.mantissa as u128) << 63;
            let divisor = y.mantissa as u128;
            let quotient = dividend / divisor;
            let mantissa = quotient as u64;
            // The quotient is between 1/2 and 2.
            let zeros = mantissa.leading_zeros();
            let mantissa = mantissa << zeros | (quotient * divisor != dividend) as u64;
            let exponent = x.exponent - y.exponent - zeros as i32;
            round(env, env.rounding(), negative, exponent, mantissa)
        }
    }
}

/// FPSqrt
pub fn sqrt<F: Format>(env: &mut Env, a: F) -> F {
    let x = Number::new(env, a);
    match x.kind {
        Quiet | Signaling => quiet(env, a),
        Zero => F::zero(x.negative),
        _ if x.negative => invalid(env),
        Infinite => a,
        Finite => {
            let square = (x.mantissa as u128) << (63 + (x.exponent & 1));
            let root = square.isqrt();
            let mantissa = root as u64 | (root * root != square) as u64;
            round(env, env.rounding(), false, x.exponent >> 1, mantissa)
        }
    }
}

/// FPMulAdd: `addend + a * b`, rounded only once.
pub fn fused<F: Format>(env: &mut Env, addend: F, a: F, b: F) -> F {
    let (x, y, z) = (Number::new(env, a), Number::new(env, b), Number::new(env, addend));
    let is_undefined = matches!((x.kind, y.kind), (Infinite, Zero) | (Zero, Infinite));
    // A quiet NaN that is added does not hide this.
    if z.kind == Quiet && is_undefined {
        return invalid(env);
    }
    if let Some(nan) = nan_among(env, [addend, a, b]) {
        return nan;
    }
    let negative = x.negative != y.negative;
    let is_infinite = x.kind == Infinite || y.kind == Infinite;
    if is_undefined || (is_infinite && z.kind == Infinite && z.negative != negative) {
        return invalid(env);
    }
    if is_infinite {
        return F::infinity(negative);
    }
    let is_zero = x.kind == Zero || y.kind == Zero;
    match z.kind {
        Infinite => addend,
        Zero if is_zero && z.negative == negative => F::zero(negative),
        Zero if is_zero => F::zero(env.rounding() == Rounding::Down),
        Zero => Wide::product(x, y).round(env),
        _ if is_zero => addend,
        _ => Wide::sum(Wide::new(z), Wide::product(x, y)).round(env),
    }
}

/// FPRecipStepFused: `2 - a * b`, one step towards `1 / b`.
pub fn reciprocal_step<F: Format>(env: &mut Env, a: F, b: F) -> F {
    step(env, a, b, 1, 1 << 126, 0)
}

/// FPRSqrtStepFused: `(3 - a * b) / 2`, one step towards the reciprocal of a root.
pub fn root_step<F: Format>(env: &mut Env, a: F, b: F) -> F {
    step(env, a, b, 1, 3 << 125, 1)
}

fn step<F: Format>(env: &mut Env, a: F, b: F, exponent: i32, mantissa: u128, halve: i32) -> F {
    let a = a.negated();
    let (x, y) = (Number::new(env, a), Number::new(env, b));
    if let Some(nan) = nan_among(env, [a, b]) {
        return nan;
    }
    let constant = Wide { negative: false, exponent, mantissa };
    let mut result = match (x.kind, y.kind) {
        (Infinite, Zero) | (Zero, Infinite) | (Zero, _) | (_, Zero) => constant,
        (Infinite, _) | (_, Infinite) => return F::infinity(x.negative != y.negative),
        _ => Wide::sum(constant, Wide::product(x, y)),
    };
    result.exponent -= halve;
    result.round(env)
}

// --- Estimates ----------------------------------------------------------------------

/// RecipEstimate: `a` and the result have 9 bits. They stand for 0.5 to 1 and for 1 to 2.
const fn reciprocal_of(a: u32) -> u32 {
    ((1 << 19) / (2 * a + 1) + 1) / 2
}

/// RecipSqrtEstimate: 128 to 511 stand for 0.25 to 1.
fn root_of(a: u32) -> u32 {
    static ROOTS: [u16; 512] = {
        let mut roots = [0; 512];
        let mut a = 128;
        while a < 512 {
            let scaled = if a < 256 { 2 * a + 1 } else { 2 * (a | 1) };
            let mut b = 512;
            while scaled * (b + 1) * (b + 1) < 1 << 28 {
                b += 1;
            }
            roots[a as usize] = (b as u16 + 1) / 2;
            a += 1;
        }
        roots
    };
    ROOTS[a as usize & 511] as u32
}

/// FPRecipEstimate
pub fn reciprocal_estimate<F: Format>(env: &mut Env, a: F) -> F {
    let x = Number::new(env, a);
    match x.kind {
        Quiet | Signaling => return quiet(env, a),
        Infinite => return F::zero(x.negative),
        Zero => {
            env.raise(DIVIDE_BY_ZERO);
            return F::infinity(x.negative);
        }
        Finite => {}
    }
    if x.exponent < -F::BIAS - 1 {
        // The result is too big. This gives the largest number or infinity, and the flags.
        return round(env, env.rounding(), x.negative, F::BIAS + 1, 1 << 63);
    }
    if x.exponent >= F::BIAS - 1 && env.drops_tiny::<F>() {
        env.raise(UNDERFLOW);
        return F::zero(x.negative);
    }
    let estimate = reciprocal_of((x.mantissa >> 55) as u32) as u64;
    // The estimate has few digits, so nothing is rounded, even if it is tiny.
    let mut unused = Env::default();
    round(&mut unused, Rounding::Zero, x.negative, -1 - x.exponent, estimate << 55)
}

/// FPRSqrtEstimate
pub fn root_estimate<F: Format>(env: &mut Env, a: F) -> F {
    let x = Number::new(env, a);
    match x.kind {
        Quiet | Signaling => return quiet(env, a),
        Zero => {
            env.raise(DIVIDE_BY_ZERO);
            return F::infinity(x.negative);
        }
        _ if x.negative => return invalid(env),
        Infinite => return F::zero(false),
        Finite => {}
    }
    // An odd exponent makes the number 0.5 to 1, an even one 0.25 to 0.5.
    let is_odd = x.exponent & 1;
    let estimate = root_of((x.mantissa >> (56 - is_odd)) as u32) as u64;
    let exponent = (-1 - x.exponent) >> 1;
    F::new((((exponent + F::BIAS) as u64) << F::FRACTION) | (estimate & 0xFF) << (F::FRACTION - 8))
}

/// FPRecpX: turns the exponent around, to keep a number from getting too big or tiny.
pub fn turned_exponent<F: Format>(env: &mut Env, a: F) -> F {
    let x = Number::new(env, a);
    if matches!(x.kind, Quiet | Signaling) {
        return quiet(env, a);
    }
    let sign = a.bits() & F::SIGN;
    let exponent = a.bits() & F::INFINITY;
    F::new(sign | if exponent == 0 { F::INFINITY - F::SMALLEST } else { exponent ^ F::INFINITY })
}

/// UnsignedRecipEstimate
pub fn unsigned_reciprocal(a: u32) -> u32 {
    if a >> 31 == 0 { u32::MAX } else { reciprocal_of(a >> 23) << 23 }
}

/// UnsignedRSqrtEstimate
pub fn unsigned_root(a: u32) -> u32 {
    if a >> 30 == 0 { u32::MAX } else { root_of(a >> 23) << 23 }
}

// --- Conversions --------------------------------------------------------------------

/// FPConvert: between formats.
pub fn convert<A: Format, B: Format>(env: &mut Env, value: A, rounding: Rounding) -> B {
    let bits = value.bits();
    let negative = bits & A::SIGN != 0;
    if env.is_alternative::<A>() && bits & A::INFINITY == A::INFINITY {
        // Not an infinity or a NaN, but one more step of the exponent.
        let mantissa = (bits & (A::SMALLEST - 1) | A::SMALLEST) << (63 - A::FRACTION);
        return round(env, rounding, negative, A::BIAS + 1, mantissa);
    }
    let x = Number::new(env, value);
    match x.kind {
        Zero => B::zero(negative),
        Finite => round(env, rounding, negative, x.exponent, x.mantissa),
        Infinite if env.is_alternative::<B>() => {
            env.raise(INVALID);
            B::new(if negative { 2 * B::SIGN - 1 } else { B::SIGN - 1 })
        }
        Infinite => B::infinity(negative),
        Quiet | Signaling => {
            if x.kind == Signaling || env.is_alternative::<B>() {
                env.raise(INVALID);
            }
            if env.is_alternative::<B>() {
                return B::zero(negative);
            }
            if env.uses_default_nan() {
                return B::new(B::NAN);
            }
            // The highest bits of the fraction stay.
            let fraction = (bits & (A::QUIET - 1)) << (63 - A::FRACTION) >> (63 - B::FRACTION);
            B::new(B::zero(negative).bits() | B::NAN | fraction)
        }
    }
}

/// FPToFixed: an integer with `bits` bits, the lowest `fraction` of which stand for
/// digits after the point. What does not fit becomes the nearest number that does.
pub fn to_fixed<F: Format>(
    env: &mut Env,
    value: F,
    rounding: Rounding,
    bits: u32,
    is_signed: bool,
    fraction: u32,
) -> u64 {
    let x = Number::new(env, value);
    if x.kind == Zero {
        return 0;
    }
    let largest = u64::MAX >> (64 - bits + is_signed as u32);
    let limit = match (x.negative, is_signed) {
        (false, _) => largest,
        (true, true) => largest + 1,
        (true, false) => 0,
    };
    let exponent = x.exponent + fraction as i32;
    let (mut magnitude, rest) = match x.kind {
        Quiet | Signaling => {
            env.raise(INVALID);
            return 0;
        }
        Finite if exponent < 64 => split(x.mantissa, exponent),
        _ => (u64::MAX, 0),
    };
    let is_too_big = x.kind == Infinite || exponent >= 64;
    magnitude += rounding.goes_up(x.negative, magnitude & 1 != 0, rest) as u64;
    if is_too_big || magnitude > limit {
        env.raise(INVALID);
        magnitude = limit;
    } else if rest != 0 {
        env.raise(INEXACT);
    }
    let result = if x.negative { magnitude.wrapping_neg() } else { magnitude };
    result & u64::MAX >> (64 - bits)
}

/// The digits before and after the point. `exponent` is at most 63.
fn split(mantissa: u64, exponent: i32) -> (u64, u64) {
    let fixed = shift_right((mantissa as u128) << 64, (63 - exponent) as u32);
    ((fixed >> 64) as u64, fixed as u64)
}

/// FixedToFP: from an integer, the lowest `fraction` bits of which are digits after the
/// point.
pub fn from_fixed<F: Format>(env: &mut Env, negative: bool, magnitude: u64, fraction: u32) -> F {
    if magnitude == 0 {
        return F::zero(false);
    }
    let zeros = magnitude.leading_zeros();
    let exponent = 63 - zeros as i32 - fraction as i32;
    round(env, env.rounding(), negative, exponent, magnitude << zeros)
}

/// FPRoundInt: to an integer that is still a floating point number. The instruction
/// decides whether it reports that something got lost.
pub fn to_integral<F: Format>(env: &mut Env, value: F, rounding: Rounding, reports: bool) -> F {
    let x = Number::new(env, value);
    match x.kind {
        Quiet | Signaling => return quiet(env, value),
        Infinite => return value,
        Zero => return F::zero(x.negative),
        Finite if x.exponent >= F::FRACTION as i32 => return value,
        Finite => {}
    }
    let (mut magnitude, rest) = split(x.mantissa, x.exponent);
    magnitude += rounding.goes_up(x.negative, magnitude & 1 != 0, rest) as u64;
    if rest != 0 && reports {
        env.raise(INEXACT);
    }
    if magnitude == 0 {
        return F::zero(x.negative);
    }
    from_fixed(&mut Env::default(), x.negative, magnitude, 0)
}
