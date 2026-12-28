//! The instructions D9 F0 to D9 FF: roots, remainders, logarithms, powers of 2 and angles.
//!
//! The manual promises an error below one unit in the last place for the functions that can
//! only be approximated. Real CPUs differ in the last bit, so there is no single right result.
//! These here calculate with 128 bits, which leaves an error of little more than half a unit.

use super::wide::{self, HALF_PI, LN_2, ONE, Wide, series};
use super::{C0, C1, C2, C3, Extended, X87, nan, nan_alone};
use crate::Cpu;
use crate::float::{
    self, DENORMAL, DIVIDE_BY_ZERO, EXTENDED, Environment, INDEFINITE, INFINITY, INVALID, Kind,
    Number, Rounding,
};

/// `number` is the last hexadecimal digit of the opcode.
pub fn execute(cpu: &mut Cpu, number: u8) {
    let x87 = &mut cpu.x87;
    match number {
        0 => alone(x87, power_minus_1),
        1 => with_next(x87, multiplied_logarithm),
        2 => to_two(x87, tangent),
        3 => with_next(x87, |env, y, x| angle_of(env, y, x)),
        4 => to_two(x87, |env, a| Some(parts_of(env, a))),
        5 => remainder(x87, true),
        8 => remainder(x87, false),
        9 => with_next(x87, multiplied_logarithm_of_next),
        10 => {
            let format = x87.format();
            alone(x87, |env, a| float::sqrt(env, &format, a));
        }
        11 => to_two(x87, sine_and_cosine),
        12 => alone(x87, |env, a| {
            note_denormal(env, &a, &a);
            float::to_integral(env, a)
        }),
        13 => scale(x87),
        14 => of_angle(x87, |env, a| Some(sine_and_cosine(env, a)?.0)),
        _ => of_angle(x87, |env, a| Some(sine_and_cosine(env, a)?.1)),
    }
}

fn note_denormal(env: &mut Environment, a: &Number, b: &Number) {
    if a.is_denormal || b.is_denormal {
        env.raise(DENORMAL);
    }
}

/// Rounds a result. It is never exact, even if the bits that are left look like it.
fn rounded(env: &mut Environment, value: Wide) -> Number {
    if value.is_zero() {
        return float::ZERO.with_sign(value.negative);
    }
    float::round(env, &EXTENDED, value.negative, value.exponent, value.significand | 1)
}

/// The next register is empty. The result of an invalid operation goes to `to`.
fn misses(x87: &mut X87, to: u8) -> bool {
    let goes_on = x87.misses_register();
    if goes_on {
        x87.set(to, Extended::pack(INDEFINITE));
    }
    goes_on
}

/// Changes the top of the stack.
fn alone(x87: &mut X87, function: impl Fn(&mut Environment, Number) -> Number) {
    if !x87.is_used(0) {
        misses(x87, 0);
        return;
    }
    let a = x87.get(0).unpack();
    let mut env = x87.environment();
    let result = nan_alone(&mut env, &a).unwrap_or_else(|| function(&mut env, a));
    if x87.finish(&env) {
        x87.set(0, Extended::pack(result));
    }
}

/// Calculates with the next register and the top. The result takes the place of both.
fn with_next(x87: &mut X87, function: impl Fn(&mut Environment, Number, Number) -> Number) {
    if !x87.is_used(0) || !x87.is_used(1) {
        if misses(x87, 1) {
            x87.pop();
        }
        return;
    }
    let (x, y) = (x87.get(0).unpack(), x87.get(1).unpack());
    let mut env = x87.environment();
    let result = nan(&mut env, &x, &y).unwrap_or_else(|| {
        let result = function(&mut env, y, x);
        // Other errors go first.
        if env.flags & (INVALID | DIVIDE_BY_ZERO) == 0 {
            note_denormal(&mut env, &x, &y);
        }
        result
    });
    if x87.finish(&env) {
        x87.set(1, Extended::pack(result));
        x87.pop();
    }
}

/// `None` if the angle is too large. Then nothing changes, and C2 is set.
fn of_angle(x87: &mut X87, function: impl Fn(&mut Environment, Number) -> Option<Number>) {
    if !x87.is_used(0) {
        misses(x87, 0);
        return;
    }
    let a = x87.get(0).unpack();
    let mut env = x87.environment();
    let result = nan_alone(&mut env, &a).or_else(|| function(&mut env, a));
    let Some(result) = result else { return is_too_large(x87) };
    x87.status &= !C2;
    if x87.finish(&env) {
        x87.set(0, Extended::pack(result));
    }
}

/// For instructions with two results. The first one replaces the top of the stack, and the
/// second one is pushed.
fn to_two(x87: &mut X87, function: impl Fn(&mut Environment, Number) -> Option<(Number, Number)>) {
    if !x87.is_used(0) || x87.is_used(7) {
        let goes_on = if x87.is_used(0) { x87.is_too_full() } else { x87.misses_register() };
        if goes_on {
            x87.set(0, Extended::pack(INDEFINITE));
            x87.top = x87.top.wrapping_sub(1) & 7;
            x87.set(0, Extended::pack(INDEFINITE));
        }
        return;
    }
    let a = x87.get(0).unpack();
    let mut env = x87.environment();
    let results = nan_alone(&mut env, &a).map(|nan| (nan, nan));
    let Some((first, second)) = results.or_else(|| function(&mut env, a)) else {
        return is_too_large(x87);
    };
    x87.status &= !C2;
    if x87.finish(&env) {
        let conditions = x87.status & C1;
        x87.set(0, Extended::pack(first));
        x87.push(Extended::pack(second));
        x87.status |= conditions;
    }
}

fn is_too_large(x87: &mut X87) {
    x87.status = x87.status & !C1 | C2;
}

// --- Powers and logarithms ----------------------------------------------------------

/// `f2xm1`: 2^a - 1. The manual only defines it from -1 to 1.
fn power_minus_1(env: &mut Environment, a: Number) -> Number {
    match a.kind {
        Kind::Zero => return a,
        Kind::Infinite => return if a.negative { float::ONE.negated() } else { a },
        _ => {}
    }
    note_denormal(env, &a, &a);
    if a.exponent > 0 || a.exponent == 0 && a.significand << 1 != 0 {
        return a;
    }
    if a.exponent == 0 {
        // Exactly 1 or 1/2.
        return if a.negative { Number::finite(true, -1, 1 << 63) } else { a };
    }
    let t = Wide::from(&a).mul(LN_2);
    let result = series(t, |term, n| term.mul(t).div_by(n + 1));
    rounded(env, result)
}

/// ln((1 + z) / (1 - z)) for a small z.
fn logarithm_of_ratio(z: Wide) -> Wide {
    let square = z.mul(z);
    let mut power = z;
    let mut sum = z;
    for n in 1..100 {
        power = power.mul(square);
        if power.is_zero() || power.exponent < sum.exponent - 100 {
            break;
        }
        sum = sum.add(power.div_by(2 * n + 1));
    }
    sum.scaled(1)
}

/// log2(a) for a number above 0.
fn logarithm(a: Wide) -> Wide {
    // From 3/4 to 3/2, so that nothing cancels out if `a` is near 1.
    let is_large = a.significand >> 126 == 3;
    let exponent = a.exponent + is_large as i32;
    let x = Wide { exponent: -(is_large as i32), ..a };
    let ratio = x.sub(ONE).div(x.add(ONE));
    let logarithm = if ratio.is_zero() { wide::ZERO } else { logarithm_of_ratio(ratio).div(LN_2) };
    Wide::from_integer(exponent).add(logarithm)
}

/// `fyl2x`: y * log2(x)
fn multiplied_logarithm(env: &mut Environment, y: Number, x: Number) -> Number {
    if x.negative && x.kind != Kind::Zero {
        return env.invalid();
    }
    let is_one = x.kind == Kind::Finite && x.exponent == 0 && x.significand == 1 << 63;
    // Is the logarithm negative?
    let negative = x.kind == Kind::Zero || x.kind == Kind::Finite && x.exponent < 0;
    match (y.kind, x.kind) {
        (Kind::Zero, Kind::Zero | Kind::Infinite) => env.invalid(),
        (Kind::Infinite, _) if is_one => env.invalid(),
        (Kind::Infinite, _) | (_, Kind::Infinite) => INFINITY.with_sign(y.negative != negative),
        (_, Kind::Zero) => {
            env.raise(DIVIDE_BY_ZERO);
            INFINITY.with_sign(!y.negative)
        }
        (Kind::Zero, _) => y.with_sign(y.negative != negative),
        _ if is_one => float::ZERO.with_sign(y.negative),
        // The logarithm is an integer, so the result can be exact.
        _ if x.significand == 1 << 63 => {
            float::mul(env, &EXTENDED, y, Number::from_integer(x.exponent as i64))
        }
        _ => rounded(env, logarithm(Wide::from(&x)).mul(Wide::from(&y))),
    }
}

/// `fyl2xp1`: y * log2(x + 1). The manual only defines it for a small x.
fn multiplied_logarithm_of_next(env: &mut Environment, y: Number, x: Number) -> Number {
    let is_minus_1 = x.negative && x.exponent == 0 && x.significand == 1 << 63;
    let is_below =
        x.negative && (x.kind == Kind::Infinite || x.kind == Kind::Finite && x.exponent >= 0);
    if is_below && !is_minus_1 {
        return env.invalid();
    }
    let negative = y.negative != x.negative;
    match (y.kind, x.kind) {
        (Kind::Infinite, Kind::Zero) | (Kind::Zero, Kind::Infinite) => env.invalid(),
        (Kind::Zero, _) | (_, Kind::Zero) => float::ZERO.with_sign(negative),
        (Kind::Infinite, _) | (_, Kind::Infinite) => INFINITY.with_sign(negative),
        _ if is_minus_1 => {
            env.raise(DIVIDE_BY_ZERO);
            INFINITY.with_sign(negative)
        }
        _ => {
            let a = Wide::from(&x);
            let logarithm = if a.exponent < -2 {
                // x / (x + 2) keeps all bits of a small x.
                logarithm_of_ratio(a.div(a.add(ONE.scaled(1)))).div(LN_2)
            } else {
                logarithm(a.add(ONE))
            };
            rounded(env, logarithm.mul(Wide::from(&y)))
        }
    }
}

// --- Angles -------------------------------------------------------------------------

/// Half of what the unit takes for pi, times 2^65. The manual gives these 66 bits, and says
/// that larger angles are made smaller with them. So the sine of a large angle is not that of
/// the real pi.
const HALF_PI_66: u128 = 0x3_243F_6A88_85A3_08D3;

/// The rest after a division by pi / 2, and in which quarter of the circle the angle is. The
/// rest is between -pi / 4 and pi / 4. `None` if the angle is 2^63 or more.
fn reduce(a: &Number) -> Option<(Wide, u32)> {
    if a.exponent >= 63 {
        return None;
    }
    let exact = Wide::from(a);
    if a.exponent < -1 {
        return Some((exact, 0));
    }
    // The angle is `significand * 2^(exponent - 63)`, and pi / 2 is `HALF_PI_66 * 2^-65`. So
    // this divides `significand * 2^(exponent + 2)` by `HALF_PI_66`, bit by bit.
    let (mut rest, mut quarter) = (a.significand as u128, 0u128);
    for _ in 0..a.exponent + 2 {
        rest <<= 1;
        quarter <<= 1;
        if rest >= HALF_PI_66 {
            rest -= HALF_PI_66;
            quarter |= 1;
        }
    }
    let mut negative = false;
    if 2 * rest > HALF_PI_66 {
        rest = HALF_PI_66 - rest;
        quarter += 1;
        negative = true;
    }
    let quarter = quarter as u32 & 3;
    // sin(-a) = -sin(a): turn around both the rest and the quarter.
    let quarter = if a.negative { quarter.wrapping_neg() & 3 } else { quarter };
    Some((Wide::new(negative != a.negative, 127 - 65, rest), quarter))
}

/// The sine and the cosine of an angle between -pi / 4 and pi / 4.
fn sine_and_cosine_of(a: Wide) -> (Wide, Wide) {
    let square = a.mul(a).negated();
    let sine = series(a, |term, n| term.mul(square).div_by(2 * n * (2 * n + 1)));
    let cosine = series(ONE, |term, n| term.mul(square).div_by(2 * n * (2 * n - 1)));
    (sine, cosine)
}

fn sine_and_cosine(env: &mut Environment, a: Number) -> Option<(Number, Number)> {
    match a.kind {
        Kind::Zero => return Some((a, float::ONE)),
        Kind::Infinite => {
            let nan = env.invalid();
            return Some((nan, nan));
        }
        _ => {}
    }
    let (rest, quarter) = reduce(&a)?;
    note_denormal(env, &a, &a);
    let (sine, cosine) = sine_and_cosine_of(rest);
    let (sine, cosine) = match quarter {
        0 => (sine, cosine),
        1 => (cosine, sine.negated()),
        2 => (sine.negated(), cosine.negated()),
        _ => (cosine.negated(), sine),
    };
    Some((rounded(env, sine), rounded(env, cosine)))
}

/// `fptan`: the tangent, and 1.
fn tangent(env: &mut Environment, a: Number) -> Option<(Number, Number)> {
    match a.kind {
        Kind::Zero => return Some((a, float::ONE)),
        Kind::Infinite => {
            let nan = env.invalid();
            return Some((nan, nan));
        }
        _ => {}
    }
    let (rest, quarter) = reduce(&a)?;
    note_denormal(env, &a, &a);
    let (sine, cosine) = sine_and_cosine_of(rest);
    let tangent = if quarter & 1 == 0 { sine.div(cosine) } else { cosine.div(sine).negated() };
    Some((rounded(env, tangent), float::ONE))
}

/// The angle whose tangent is `a`, for `a` from 0 to 1.
fn arc_tangent(a: Wide) -> Wide {
    // Above tan(pi / 8), the angle to the diagonal is smaller.
    let is_large =
        a.exponent >= 0 || a.exponent == -1 || a.exponent == -2 && a.significand >> 124 > 13;
    let small = if is_large { ONE.sub(a).div(ONE.add(a)) } else { a };
    let angle = if small.is_zero() {
        wide::ZERO
    } else {
        // Euler's series.
        let square = small.mul(small);
        let ratio = square.div(ONE.add(square));
        let first = small.div(ONE.add(square));
        series(first, |term, n| {
            term.mul(ratio).mul(Wide::from_integer(2 * n as i32)).div_by(2 * n + 1)
        })
    };
    if is_large { HALF_PI.scaled(-1).sub(angle) } else { angle }
}

/// `fpatan`: the angle of the point (x, y).
fn angle_of(env: &mut Environment, y: Number, x: Number) -> Number {
    let pi = HALF_PI.scaled(1);
    let angle = match (y.kind, x.kind) {
        (Kind::Zero, Kind::Zero) | (Kind::Zero, _) | (Kind::Finite, Kind::Infinite) => {
            if !x.negative {
                return float::ZERO.with_sign(y.negative);
            }
            pi
        }
        (Kind::Infinite, Kind::Infinite) => {
            let quarter = HALF_PI.scaled(-1);
            if x.negative { pi.sub(quarter) } else { quarter }
        }
        (Kind::Infinite, _) | (_, Kind::Zero) => HALF_PI,
        _ => {
            let (a, b) = (Wide::from(&y.with_sign(false)), Wide::from(&x.with_sign(false)));
            let is_steep = float::compare(&y.with_sign(false), &x.with_sign(false)).is_gt();
            let angle =
                if is_steep { HALF_PI.sub(arc_tangent(b.div(a))) } else { arc_tangent(a.div(b)) };
            if x.negative { pi.sub(angle) } else { angle }
        }
    };
    rounded(env, Wide { negative: y.negative, ..angle })
}

// --- Exact functions ----------------------------------------------------------------

/// `fxtract`: the exponent as a number, and the significand.
fn parts_of(env: &mut Environment, a: Number) -> (Number, Number) {
    note_denormal(env, &a, &a);
    match a.kind {
        Kind::Zero => {
            env.raise(DIVIDE_BY_ZERO);
            (INFINITY.with_sign(true), a)
        }
        Kind::Infinite => (INFINITY, a),
        _ => {
            let significand = Number::finite(a.negative, 0, a.significand);
            (Number::from_integer(a.exponent as i64), significand)
        }
    }
}

/// `fscale`: the top of the stack times 2 to the power of the next register, which is cut off
/// to an integer.
fn scale(x87: &mut X87) {
    if !x87.is_used(0) || !x87.is_used(1) {
        misses(x87, 0);
        return;
    }
    let (a, by) = (x87.get(0).unpack(), x87.get(1).unpack());
    let mut env = x87.environment();
    let result = nan(&mut env, &a, &by).unwrap_or_else(|| {
        let is_invalid = match (a.kind, by.kind) {
            (Kind::Infinite, Kind::Infinite) => by.negative,
            (Kind::Zero, Kind::Infinite) => !by.negative,
            _ => false,
        };
        if is_invalid {
            return env.invalid();
        }
        note_denormal(&mut env, &a, &by);
        match (a.kind, by.kind) {
            (Kind::Zero | Kind::Infinite, _) => a,
            (_, Kind::Infinite) if by.negative => float::ZERO.with_sign(a.negative),
            (_, Kind::Infinite) => INFINITY.with_sign(a.negative),
            _ => {
                let mut cut = Environment::new(Rounding::Zero);
                let limit = if by.negative { -0x1_0000 } else { 0x1_0000 };
                let by = float::to_integer(&mut cut, by, 32).unwrap_or(limit);
                let exponent = a.exponent + by.clamp(-0x1_0000, 0x1_0000) as i32;
                let significand = (a.significand as u128) << 64;
                float::round(&mut env, &EXTENDED, a.negative, exponent, significand)
            }
        }
    });
    if x87.finish(&env) {
        x87.set(0, Extended::pack(result));
    }
}

/// `fprem` and `fprem1`: the rest of a division, whose result is cut off or rounded to the
/// nearest integer. If the exponents are too far apart, this is only one step. The program
/// repeats it while C2 is set.
fn remainder(x87: &mut X87, is_nearest: bool) {
    if !x87.is_used(0) || !x87.is_used(1) {
        misses(x87, 0);
        return;
    }
    let (a, b) = (x87.get(0).unpack(), x87.get(1).unpack());
    let mut env = x87.environment();
    let mut conditions = 0;
    let result = nan(&mut env, &a, &b).unwrap_or_else(|| {
        if a.kind == Kind::Infinite || b.kind == Kind::Zero {
            return env.invalid();
        }
        note_denormal(&mut env, &a, &b);
        if a.kind == Kind::Zero || b.kind == Kind::Infinite {
            return a;
        }
        let distance = a.exponent - b.exponent;
        if distance < -1 || distance < 0 && !is_nearest {
            return a;
        }
        let (result, quotient) = divide_step(&a, &b, distance, is_nearest);
        conditions = match quotient {
            None => C2,
            // The lowest bits of the quotient tell a program which part of a circle it is in.
            Some(quotient) => {
                let bit = |n: u32, flag: u16| if quotient >> n & 1 != 0 { flag } else { 0 };
                bit(0, C1) | bit(1, C3) | bit(2, C0)
            }
        };
        result
    });
    if x87.finish(&env) {
        x87.set_conditions(conditions);
        x87.set(0, Extended::pack(result));
    }
}

/// The quotient is `None` if there is more to do.
fn divide_step(a: &Number, b: &Number, distance: i32, is_nearest: bool) -> (Number, Option<u64>) {
    let is_complete = distance < 64;
    // The manual leaves open how far one step goes, between 32 and 63 bits. This is what
    // CPUs do.
    let bits = if is_complete { distance } else { distance & 31 | 32 };
    let (dividend, divisor) = if bits < 0 {
        (a.significand as u128, (b.significand as u128) << 1)
    } else {
        ((a.significand as u128) << bits, b.significand as u128)
    };
    let mut quotient = (dividend / divisor) as u64;
    let mut rest = dividend % divisor;
    let mut negative = a.negative;
    if is_complete && is_nearest && (2 * rest > divisor || 2 * rest == divisor && quotient & 1 != 0)
    {
        quotient = quotient.wrapping_add(1);
        rest = divisor - rest;
        negative = !negative;
    }
    if rest == 0 {
        return (float::ZERO.with_sign(a.negative), is_complete.then_some(quotient));
    }
    // One unit of the rest is the lowest bit of the dividend.
    let exponent = a.exponent - bits.max(0);
    let zeros = (rest as u64).leading_zeros() as i32;
    let has_65_bits = rest >> 64 != 0;
    debug_assert!(!has_65_bits, "The rest is smaller than half of the divisor then.");
    let result = Number::finite(negative, exponent - zeros, (rest as u64) << zeros);
    (result, is_complete.then_some(quotient))
}
