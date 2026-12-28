//! Floating point with integers only, as the manual defines it: all ways to round, tiny
//! numbers and all flags.
//!
//! The x87 unit uses this for everything, and SSE for whatever wasm's own operations cannot
//! do. Operands of all formats become a [`Number`]. The functions round their result for a
//! [`Format`], so that nothing gets lost when it is packed again.

/// What an operation reports. The bits are those of MXCSR and of the x87 status word.
pub const INVALID: u32 = 1;
/// An operand was denormal.
pub const DENORMAL: u32 = 1 << 1;
pub const DIVIDE_BY_ZERO: u32 = 1 << 2;
pub const OVERFLOW: u32 = 1 << 3;
pub const UNDERFLOW: u32 = 1 << 4;
pub const INEXACT: u32 = 1 << 5;

/// The numbers are those of MXCSR and of the x87 control word.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rounding {
    Nearest = 0,
    Down = 1,
    Up = 2,
    Zero = 3,
}

impl Rounding {
    pub fn from_bits(bits: u32) -> Self {
        [Rounding::Nearest, Rounding::Down, Rounding::Up, Rounding::Zero][bits as usize & 3]
    }

    /// Is the next larger magnitude the right result? `rest` is what gets lost, as a part of
    /// 2^128.
    #[inline(always)]
    fn goes_up(self, negative: bool, is_odd: bool, rest: u128) -> bool {
        const HALF: u128 = 1 << 127;
        match self {
            Rounding::Nearest => rest > HALF || rest == HALF && is_odd,
            Rounding::Down => negative && rest != 0,
            Rounding::Up => !negative && rest != 0,
            Rounding::Zero => false,
        }
    }
}

/// How to compute, and what happened.
#[derive(Clone, Copy, Debug)]
pub struct Environment {
    pub rounding: Rounding,
    /// Tiny results become 0.
    pub flush_to_zero: bool,
    /// Denormal operands become 0.
    pub denormals_are_zero: bool,
    pub flags: u32,
    /// Is the last result larger than the exact one, regardless of the sign?
    pub is_rounded_up: bool,
}

impl Environment {
    pub fn new(rounding: Rounding) -> Self {
        Environment {
            rounding,
            flush_to_zero: false,
            denormals_are_zero: false,
            flags: 0,
            is_rounded_up: false,
        }
    }

    pub fn from_mxcsr(mxcsr: u32) -> Self {
        Environment {
            flush_to_zero: mxcsr >> 15 & 1 != 0,
            denormals_are_zero: mxcsr >> 6 & 1 != 0,
            ..Environment::new(Rounding::from_bits(mxcsr >> 13))
        }
    }

    pub fn raise(&mut self, flags: u32) {
        self.flags |= flags;
    }

    /// The result of something like infinity minus infinity.
    pub fn invalid(&mut self) -> Number {
        self.raise(INVALID);
        INDEFINITE
    }

    fn note_denormals(&mut self, a: &Number, b: &Number) {
        if a.is_denormal || b.is_denormal {
            self.raise(DENORMAL);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Zero,
    Finite,
    Infinite,
    Quiet,
    Signaling,
    /// Only in x87 registers: a number without its first bit. Everything about it is invalid.
    Unsupported,
}
use Kind::*;

/// A number of any format, taken apart.
#[derive(Clone, Copy, Debug)]
pub struct Number {
    pub kind: Kind,
    pub negative: bool,
    /// Was it denormal in its format?
    pub is_denormal: bool,
    /// The value is `significand / 2^63 * 2^exponent`.
    pub exponent: i32,
    /// The highest bit is always set, except for 0. For a NaN, the rest of its fraction comes
    /// next. All formats keep the upper end of it.
    pub significand: u64,
}

const FIRST_BIT: u64 = 1 << 63;
const QUIET_BIT: u64 = 1 << 62;

pub const ZERO: Number =
    Number { kind: Zero, negative: false, is_denormal: false, exponent: 0, significand: 0 };
pub const INFINITY: Number = Number { kind: Infinite, significand: FIRST_BIT, ..ZERO };
/// The result of invalid operations.
pub const INDEFINITE: Number =
    Number { kind: Quiet, negative: true, significand: FIRST_BIT | QUIET_BIT, ..ZERO };
pub const ONE: Number = Number { kind: Finite, significand: FIRST_BIT, ..ZERO };

impl Number {
    pub const fn with_sign(self, negative: bool) -> Number {
        Number { negative, ..self }
    }

    pub fn negated(self) -> Number {
        self.with_sign(!self.negative)
    }

    pub const fn finite(negative: bool, exponent: i32, significand: u64) -> Number {
        Number { kind: Finite, negative, is_denormal: false, exponent, significand }
    }

    pub fn is_nan(&self) -> bool {
        matches!(self.kind, Quiet | Signaling)
    }

    pub fn quiet(self) -> Number {
        Number { kind: Quiet, significand: self.significand | QUIET_BIT, ..self }
    }

    pub fn from_integer(value: i64) -> Number {
        Number::from_magnitude(value < 0, value.unsigned_abs())
    }

    pub fn from_magnitude(negative: bool, value: u64) -> Number {
        if value == 0 {
            return ZERO.with_sign(negative);
        }
        let zeros = value.leading_zeros();
        Number::finite(negative, 63 - zeros as i32, value << zeros)
    }

    /// The significand with 64 more bits.
    fn wide(&self) -> u128 {
        (self.significand as u128) << 64
    }
}

/// What a format has room for.
#[derive(Clone, Copy, Debug)]
pub struct Format {
    /// How many bits the significand has, with the first one, which most formats leave out.
    pub precision: u32,
    /// The largest exponent. The smallest one is `1 - bias`.
    pub bias: i32,
}

pub const SINGLE: Format = Format { precision: 24, bias: 127 };
pub const DOUBLE: Format = Format { precision: 53, bias: 1023 };
pub const EXTENDED: Format = Format { precision: 64, bias: 16383 };

impl Format {
    /// Takes a number of 32 or 64 bits apart.
    pub fn unpack(&self, env: &Environment, bits: u64) -> Number {
        let fraction_bits = self.precision - 1;
        let all_ones = 2 * self.bias as u64 + 1;
        let sign_place = fraction_bits + all_ones.count_ones();
        let negative = bits >> sign_place & 1 != 0;
        let field = bits >> fraction_bits & all_ones;
        let fraction = bits << (64 - fraction_bits) >> 1;
        let significand = fraction | FIRST_BIT;
        if field == all_ones {
            let kind = match fraction {
                0 => Infinite,
                _ if fraction & QUIET_BIT != 0 => Quiet,
                _ => Signaling,
            };
            return Number { kind, negative, is_denormal: false, exponent: 0, significand };
        }
        if field != 0 {
            return Number::finite(negative, field as i32 - self.bias, significand);
        }
        if fraction == 0 || env.denormals_are_zero {
            return ZERO.with_sign(negative);
        }
        let zeros = fraction.leading_zeros();
        Number {
            is_denormal: true,
            ..Number::finite(negative, 1 - self.bias - zeros as i32, fraction << zeros)
        }
    }

    /// Puts a number of 32 or 64 bits together. It has been rounded for this format, unless it
    /// is a NaN.
    pub fn pack(&self, number: Number) -> u64 {
        let fraction_bits = self.precision - 1;
        let all_ones = 2 * self.bias as u64 + 1;
        let sign = (number.negative as u64) << (fraction_bits + all_ones.count_ones());
        let fraction = number.significand << 1 >> (64 - fraction_bits);
        sign | match number.kind {
            Zero => 0,
            Infinite => all_ones << fraction_bits,
            Quiet | Signaling | Unsupported => all_ones << fraction_bits | fraction,
            Finite if number.exponent > -self.bias => {
                ((number.exponent + self.bias) as u64) << fraction_bits | fraction
            }
            Finite => {
                let missing = 1 - self.bias - number.exponent;
                number.significand >> (64 - self.precision + missing as u32)
            }
        }
    }

    fn largest(&self) -> Number {
        Number::finite(false, self.bias, u64::MAX << (64 - self.precision))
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

/// The nearest number that the format has. The highest bit of the significand is set, and the
/// lowest one may stand for more bits that got lost.
pub fn round(
    env: &mut Environment,
    format: &Format,
    negative: bool,
    mut exponent: i32,
    significand: u128,
) -> Number {
    // Returns the upper bits as a number, what got lost, and whether it was rounded up.
    let cut = |significand: u128| {
        let kept = (significand >> (128 - format.precision)) as u64;
        let rest = significand << format.precision;
        let up = env.rounding.goes_up(negative, kept & 1 != 0, rest);
        (kept as u128 + up as u128, rest, up)
    };
    let (mut kept, mut rest, mut up) = cut(significand);
    let smallest = 1 - format.bias;
    let has_carry = kept >> format.precision != 0;
    // Whether a number is tiny is decided after it was rounded as if there were no limit.
    if exponent + (has_carry as i32) < smallest {
        if env.flush_to_zero {
            env.raise(UNDERFLOW | INEXACT);
            env.is_rounded_up = false;
            return ZERO.with_sign(negative);
        }
        (kept, rest, up) = cut(shift_right(significand, (smallest - exponent) as u32));
        exponent = smallest;
        if rest != 0 {
            env.raise(UNDERFLOW);
        }
    }
    env.is_rounded_up = up;
    if rest != 0 {
        env.raise(INEXACT);
    }
    if kept == 0 {
        return ZERO.with_sign(negative);
    }
    // The first bit of `kept` is at `precision - 1`, or somewhere else if it is tiny or has
    // a carry.
    let first = 127 - kept.leading_zeros() as i32;
    exponent += first - (format.precision as i32 - 1);
    if exponent > format.bias {
        env.raise(OVERFLOW | INEXACT);
        let is_infinite = match env.rounding {
            Rounding::Nearest => true,
            Rounding::Down => negative,
            Rounding::Up => !negative,
            Rounding::Zero => false,
        };
        env.is_rounded_up = is_infinite;
        let result = if is_infinite { INFINITY } else { format.largest() };
        return result.with_sign(negative);
    }
    let significand = if first == 64 { FIRST_BIT } else { (kept as u64) << (63 - first) };
    Number::finite(negative, exponent, significand)
}

/// Rounds a number for a format. NaNs become quiet.
pub fn convert(env: &mut Environment, format: &Format, a: Number) -> Number {
    match a.kind {
        Zero | Infinite | Quiet => a,
        Signaling => {
            env.raise(INVALID);
            a.quiet()
        }
        Unsupported => env.invalid(),
        Finite => {
            env.note_denormals(&a, &a);
            round(env, format, a.negative, a.exponent, a.wide())
        }
    }
}

// The operands of the following functions are not NaNs. The rules for NaNs are not the same for
// SSE and x87.

pub fn add(env: &mut Environment, format: &Format, a: Number, b: Number) -> Number {
    if a.kind == Infinite && b.kind == Infinite && a.negative != b.negative {
        return env.invalid();
    }
    env.note_denormals(&a, &b);
    match (a.kind, b.kind) {
        (Infinite, _) => a,
        (_, Infinite) => b,
        (Zero, Zero) if a.negative == b.negative => a,
        (Zero, Zero) => ZERO.with_sign(env.rounding == Rounding::Down),
        (Zero, _) => round(env, format, b.negative, b.exponent, b.wide()),
        (_, Zero) => round(env, format, a.negative, a.exponent, a.wide()),
        _ => sum(env, format, a, b),
    }
}

fn sum(env: &mut Environment, format: &Format, a: Number, b: Number) -> Number {
    let (large, small) = if a.exponent >= b.exponent { (a, b) } else { (b, a) };
    let distance = (large.exponent - small.exponent) as u32;
    // One bit of room for the carry.
    let x = large.wide() >> 1;
    let y = shift_right(small.wide() >> 1, distance);
    let (negative, result) = if large.negative == small.negative {
        (large.negative, x + y)
    } else if x >= y {
        (large.negative, x - y)
    } else {
        (small.negative, y - x)
    };
    if result == 0 {
        return ZERO.with_sign(env.rounding == Rounding::Down);
    }
    let zeros = result.leading_zeros();
    round(env, format, negative, large.exponent + 1 - zeros as i32, result << zeros)
}

pub fn sub(env: &mut Environment, format: &Format, a: Number, b: Number) -> Number {
    add(env, format, a, b.negated())
}

pub fn mul(env: &mut Environment, format: &Format, a: Number, b: Number) -> Number {
    if matches!((a.kind, b.kind), (Zero, Infinite) | (Infinite, Zero)) {
        return env.invalid();
    }
    env.note_denormals(&a, &b);
    let negative = a.negative != b.negative;
    match (a.kind, b.kind) {
        (Infinite, _) | (_, Infinite) => INFINITY.with_sign(negative),
        (Zero, _) | (_, Zero) => ZERO.with_sign(negative),
        _ => {
            let product = a.significand as u128 * b.significand as u128;
            let zeros = product.leading_zeros();
            let exponent = a.exponent + b.exponent + 1 - zeros as i32;
            round(env, format, negative, exponent, product << zeros)
        }
    }
}

pub fn div(env: &mut Environment, format: &Format, a: Number, b: Number) -> Number {
    if matches!((a.kind, b.kind), (Zero, Zero) | (Infinite, Infinite)) {
        return env.invalid();
    }
    let negative = a.negative != b.negative;
    if b.kind == Zero && a.kind == Finite {
        env.raise(DIVIDE_BY_ZERO);
        return INFINITY.with_sign(negative);
    }
    env.note_denormals(&a, &b);
    match (a.kind, b.kind) {
        (Infinite, _) => INFINITY.with_sign(negative),
        (Zero, _) | (_, Infinite) => ZERO.with_sign(negative),
        _ => {
            let divisor = b.significand as u128;
            // The first part of the quotient has 63 or 64 bits, and the second one 64.
            let dividend = (a.significand as u128) << 63;
            let (upper, rest) = (dividend / divisor, dividend % divisor);
            let dividend = rest << 64;
            let (lower, rest) = (dividend / divisor, dividend % divisor);
            let quotient = upper << 64 | lower | (rest != 0) as u128;
            let zeros = quotient.leading_zeros();
            let exponent = a.exponent - b.exponent - zeros as i32;
            round(env, format, negative, exponent, quotient << zeros)
        }
    }
}

pub fn sqrt(env: &mut Environment, format: &Format, a: Number) -> Number {
    if a.negative && a.kind != Zero {
        return env.invalid();
    }
    env.note_denormals(&a, &a);
    if a.kind != Finite {
        return a;
    }
    // The number under the root is between 1 and 4 and has 128 bits, so the root has 64.
    let square = (a.significand as u128) << (63 + (a.exponent & 1));
    let root = square.isqrt();
    let rest = square - root * root;
    // The next bit of the root is 1 if the rest is larger than the root. What comes behind it
    // is never 0 then.
    let next = if rest > root { FIRST_BIT } else { 0 };
    let significand = root << 64 | next as u128 | (rest != 0) as u128;
    round(env, format, false, a.exponent >> 1, significand)
}

/// To an integer that is still a floating point number.
pub fn to_integral(env: &mut Environment, a: Number) -> Number {
    if a.kind != Finite || a.exponent >= 63 {
        return a;
    }
    let (magnitude, _) = integer_part(env, a);
    Number::from_magnitude(a.negative, magnitude)
}

/// To an integer of `bits` bits with a sign. `None` if it has no room there.
pub fn to_integer(env: &mut Environment, a: Number, bits: u32) -> Option<i64> {
    let limit = 1u64 << (bits - 1);
    let before = env.flags;
    let magnitude = match a.kind {
        Zero => 0,
        Finite if a.exponent < 64 => integer_part(env, a).0,
        _ => u64::MAX,
    };
    if magnitude > limit - !a.negative as u64 {
        env.flags = before | INVALID;
        env.is_rounded_up = false;
        return None;
    }
    Some(if a.negative { magnitude.wrapping_neg() } else { magnitude } as i64)
}

/// Rounds a number below 2^64. Returns whether it is exact, too.
fn integer_part(env: &mut Environment, a: Number) -> (u64, bool) {
    let fixed = shift_right(a.wide(), (63 - a.exponent) as u32);
    let (integer, rest) = ((fixed >> 64) as u64, fixed << 64);
    let up = env.rounding.goes_up(a.negative, integer & 1 != 0, rest);
    env.is_rounded_up = up;
    if rest != 0 {
        env.raise(INEXACT);
    }
    // Only above 2^63 there is no room for the carry, and then there is no rest.
    (integer.saturating_add(up as u64), rest == 0)
}

/// Compares two numbers that are not NaNs.
pub fn compare(a: &Number, b: &Number) -> core::cmp::Ordering {
    let key = |n: &Number| {
        let magnitude = match n.kind {
            Zero => 0,
            Infinite => u128::MAX >> 1,
            _ => ((n.exponent + 0x10000) as u128) << 64 | n.significand as u128,
        };
        if n.negative { -(magnitude as i128) } else { magnitude as i128 }
    };
    key(a).cmp(&key(b))
}
