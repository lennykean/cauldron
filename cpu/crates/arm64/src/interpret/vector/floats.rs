//! Lanes that are floating point numbers.
//!
//! `VARIANT` is bit 23 of the instruction. `count` is the number of lanes that it uses. All
//! others are 0 in the result, and nobody may calculate with them, because that could set
//! flags.
//!
//! As in `float`, there is a fast version and a complete one. The fast one calculates with
//! all lanes at once, if they are ordinary numbers. The other one looks at each lane.

use super::float::{self, Env, Format, Host, Order, Rounding};
use super::lanes::{Lanes, Vector, high, join, low, single, splat};
use super::scalar::integral_rounding;
use core::simd::prelude::*;

/// Formats as lanes.
pub trait FloatLane: Host {
    fn lane(vector: Vector, index: usize) -> Self;
    fn set_lane(vector: &mut Vector, index: usize, value: Self);

    /// A register with one number in the lowest lane, and 0 everywhere else.
    #[inline(always)]
    fn alone(self) -> Vector {
        single(Self::BITS.ilog2() - 3, self.bits())
    }
}

macro_rules! float_lane {
    ($bits:ty, $lanes:ty) => {
        impl FloatLane for $bits {
            #[inline(always)]
            fn lane(vector: Vector, index: usize) -> Self {
                <$lanes>::of(vector)[index]
            }
            #[inline(always)]
            fn set_lane(vector: &mut Vector, index: usize, value: Self) {
                let mut lanes = <$lanes>::of(*vector);
                lanes[index] = value;
                *vector = lanes.vector();
            }
        }
    };
}
float_lane!(u32, u32x4);
float_lane!(u64, u64x2);

/// Runs an expression with lanes of the host's floating point numbers, `f32x4` or `f64x2`.
macro_rules! with_host_lanes {
    ($F:ident, $T:ident => $body:expr) => {
        if $F::BITS == 64 {
            type $T = f64x2;
            $body
        } else {
            type $T = f32x4;
            $body
        }
    };
}

/// Calculates each lane on its own. `None` if one of them is.
#[inline(always)]
fn per_lane<F: FloatLane>(count: usize, mut f: impl FnMut(usize) -> Option<F>) -> Option<Vector> {
    let mut result = Vector::splat(0);
    for n in 0..count {
        F::set_lane(&mut result, n, f(n)?);
    }
    Some(result)
}

#[inline(always)]
fn map<F: FloatLane>(
    env: &mut Env,
    count: usize,
    a: Vector,
    f: impl Fn(&mut Env, F) -> Option<F>,
) -> Option<Vector> {
    per_lane(count, |n| f(env, F::lane(a, n)))
}

/// FABS. Also for NaNs.
#[inline(always)]
fn magnitudes<F: Format>(a: Vector) -> Vector {
    if F::BITS == 64 {
        (u64x2::of(a) & u64x2::splat(!u64::SIGN)).vector()
    } else {
        (u32x4::of(a) & u32x4::splat(!u32::SIGN as u32)).vector()
    }
}

/// FNEG. Also for NaNs.
#[inline(always)]
fn negated<F: Format>(a: Vector) -> Vector {
    if F::BITS == 64 {
        (u64x2::of(a) ^ u64x2::splat(u64::SIGN)).vector()
    } else {
        (u32x4::of(a) ^ u32x4::splat(u32::SIGN as u32)).vector()
    }
}

/// The operands of an instruction for all lanes at once. If it only uses the lower half of
/// the registers, that is also in the upper half here, so that nothing there is special.
#[inline(always)]
fn operand<F: Format>(count: usize, a: Vector) -> Vector {
    if count as u32 * F::BITS == 64 { join(a, a) } else { a }
}

/// The result of an instruction from all lanes.
#[inline(always)]
fn used_part<F: Format>(count: usize, result: Vector) -> Vector {
    if count as u32 * F::BITS == 64 { low(result) } else { result }
}

/// `addend + a * b` for all lanes, rounded only once. `None` if the host cannot do that.
trait Fused: Sized {
    fn fused(addend: Self, a: Self, b: Self) -> Option<Self>;
}

macro_rules! fused {
    ($lanes:ident, $arm:ident, $wasm:ident) => {
        impl Fused for $lanes {
            #[inline(always)]
            #[allow(unused_variables, unreachable_code)]
            fn fused(addend: Self, a: Self, b: Self) -> Option<Self> {
                #[cfg(target_arch = "aarch64")]
                return Some(unsafe {
                    core::arch::aarch64::$arm(addend.into(), a.into(), b.into()).into()
                });
                #[cfg(all(target_family = "wasm", target_feature = "relaxed-simd"))]
                return float::host_fuses()
                    .then(|| core::arch::wasm32::$wasm(a.into(), b.into(), addend.into()).into());
                None
            }
        }
    };
}
fused!(f32x4, vfmaq_f32, f32x4_relaxed_madd);
fused!(f64x2, vfmaq_f64, f64x2_relaxed_madd);

/// Calculates with all lanes at once. `None` if a lane is not an ordinary number, or if the
/// host cannot do it.
#[inline(always)]
fn all_at_once<F: Format, const UNSIGNED: bool, const VARIANT: bool, const OPCODE: u32>(
    env: &Env,
    a: Vector,
    b: Vector,
    d: Vector,
) -> Option<Vector> {
    with_host_lanes!(F, T => {
        let (x, y, d) = (T::of(a), T::of(b), T::of(d));
        let (zero, infinity) = (T::splat(0.0), T::splat(1.0 / 0.0));
        let is_double = F::BITS == 64;
        let smallest =
            T::splat(if is_double { f64::MIN_POSITIVE as _ } else { f32::MIN_POSITIVE as _ });
        // As in `float`: tests replace all NaNs of the host, to see if one gets out.
        let host = |x: T| {
            let strange = splat(F::BITS.ilog2() - 3, F::INFINITY | F::SIGN | 0x35);
            if cfg!(strange_nans) { x.is_nan().select(T::of(strange), x) } else { x }
        };
        let is_finite = |x: T| x.abs().simd_lt(infinity);
        // Like `Format::is_ordinary`. A result can also be 0 if an operand is.
        let is_ordinary = |x: T, operand: T| {
            let size = x.abs();
            let is_zero = x.simd_eq(zero) & operand.simd_eq(zero);
            size.simd_lt(infinity) & (size.simd_gt(smallest) | is_zero)
        };
        let is_simple = env.allows(|| false);
        // Without NaNs, the host compares in the same way.
        let has_order = || (x.simd_eq(x) & y.simd_eq(y)).all() && !env.drops_tiny::<F>();
        let (result, is_right) = match const { OPCODE >> 1 } {
            // FADD, FSUB, FABD
            0b11010 if VARIANT || !UNSIGNED => {
                let y = if VARIANT { -y } else { y };
                let sum = host(x + y);
                let is_exact = || {
                    let part = sum - x;
                    ((x - (sum - part)) + (y - part)).simd_eq(zero).all()
                };
                let is_right = is_finite(sum).all() && env.allows(is_exact);
                (if UNSIGNED { sum.abs() } else { sum }, is_right)
            }
            // FMUL, FMULX
            0b11011 if !VARIANT => {
                let product = host(x * y);
                // The smaller factor is 0 if one of them is.
                let factor = x.abs().simd_min(y.abs());
                (product, is_simple && is_ordinary(product, factor).all())
            }
            // FDIV
            0b11111 if UNSIGNED && !VARIANT => {
                let quotient = host(x / y);
                (quotient, is_simple && is_ordinary(quotient, x).all())
            }
            // FMLA, FMLS
            0b11001 if !UNSIGNED => {
                let sum = host(T::fused(d, if VARIANT { -x } else { x }, y)?);
                (sum, is_simple && is_ordinary(sum, T::splat(1.0)).all())
            }
            // FCMEQ, FCMGE, FCMGT, and FACGE and FACGT without the signs
            0b11100 if !UNSIGNED && !VARIANT => (T::of(x.simd_eq(y).vector()), has_order()),
            0b11100 if UNSIGNED && VARIANT => (T::of(x.simd_gt(y).vector()), has_order()),
            0b11100 if UNSIGNED => (T::of(x.simd_ge(y).vector()), has_order()),
            0b11101 if UNSIGNED && VARIANT => {
                (T::of(x.abs().simd_gt(y.abs()).vector()), has_order())
            }
            0b11101 if UNSIGNED => (T::of(x.abs().simd_ge(y.abs()).vector()), has_order()),
            // FMAX, FMAXNM, FMIN, FMINNM. Of the two zeros, -0 is the smaller one.
            0b11110 | 0b11000 if !UNSIGNED => {
                let either = if VARIANT { a | b } else { a & b };
                let is_first = if VARIANT { x.simd_lt(y) } else { x.simd_gt(y) };
                let result = x.simd_eq(y).select(T::of(either), is_first.select(x, y));
                (result, has_order())
            }
            _ => return None,
        };
        is_right.then(|| result.vector())
    })
}

/// Which of the instructions below also exist for a single lane? Most calculations with
/// single numbers are in `scalar`.
pub const fn exists_alone(unsigned: bool, variant: bool, opcode: u32) -> bool {
    match (unsigned, variant) {
        (false, false) => matches!(opcode >> 1, 0b11011 | 0b11100 | 0b11111),
        (false, true) => opcode >> 1 == 0b11111,
        (true, false) => matches!(opcode >> 1, 0b11100 | 0b11101),
        (true, true) => matches!(opcode >> 1, 0b11010 | 0b11100 | 0b11101),
    }
}

/// `fadd v0.4s, v1.4s, v2.4s` and everything else with three registers of the same kind. `d`
/// is what the target holds before.
#[inline(always)]
pub fn three_same<
    F: FloatLane,
    const SINGLE: bool,
    const UNSIGNED: bool,
    const VARIANT: bool,
    const OPCODE: u32,
    const FAST: bool,
>(
    env: &mut Env,
    count: usize,
    a: Vector,
    b: Vector,
    d: Vector,
) -> Option<Vector> {
    if SINGLE {
        let (a, b, d) = (F::lane(a, 0), F::lane(b, 0), F::lane(d, 0));
        let result = one_lane::<F, UNSIGNED, VARIANT, OPCODE, FAST>(env, a, b, d)?;
        return Some(F::alone(result));
    }
    let (x, y) = (operand::<F>(count, a), operand::<F>(count, b));
    let z = operand::<F>(count, d);
    if let Some(result) = all_at_once::<F, UNSIGNED, VARIANT, OPCODE>(env, x, y, z) {
        return Some(used_part::<F>(count, result));
    }
    if FAST { None } else { one_by_one::<F, UNSIGNED, VARIANT, OPCODE>(env, count, a, b, d) }
}

#[inline(never)]
fn one_by_one<F: FloatLane, const UNSIGNED: bool, const VARIANT: bool, const OPCODE: u32>(
    env: &mut Env,
    count: usize,
    a: Vector,
    b: Vector,
    d: Vector,
) -> Option<Vector> {
    per_lane(count, |n| {
        let (a, b, d) = (F::lane(a, n), F::lane(b, n), F::lane(d, n));
        one_lane::<F, UNSIGNED, VARIANT, OPCODE, false>(env, a, b, d)
    })
}

#[inline(always)]
fn one_lane<
    F: Host,
    const UNSIGNED: bool,
    const VARIANT: bool,
    const OPCODE: u32,
    const FAST: bool,
>(
    env: &mut Env,
    a: F,
    b: F,
    d: F,
) -> Option<F> {
    let mask = |is_true| Some(F::new(if is_true { u64::MAX } else { 0 }));
    let is_at_least = |order| matches!(order, Order::Greater | Order::Equal);
    match const { OPCODE >> 1 } {
        0b11000 if !UNSIGNED && !VARIANT => float::max_number::<F, FAST>(env, a, b),
        0b11000 if !UNSIGNED => float::min_number::<F, FAST>(env, a, b),
        // FMLA, FMLS
        0b11001 if !UNSIGNED => {
            float::fused::<F, FAST>(env, d, if VARIANT { a.negated() } else { a }, b)
        }
        0b11010 if !UNSIGNED && !VARIANT => float::add::<F, FAST>(env, a, b),
        0b11010 if !UNSIGNED => float::sub::<F, FAST>(env, a, b),
        // FABD
        0b11010 if VARIANT => Some(float::sub::<F, FAST>(env, a, b)?.magnitude()),
        // FMUL, FMULX
        0b11011 if UNSIGNED && !VARIANT => float::mul::<F, FAST>(env, a, b),
        0b11011 if !VARIANT => float::mul_extended::<F, FAST>(env, a, b),
        // FCMEQ, FCMGT, FCMGE, and FACGT and FACGE without the signs
        0b11100 if !UNSIGNED && !VARIANT => mask(float::compare(env, a, b, false) == Order::Equal),
        0b11100 if UNSIGNED && VARIANT => mask(float::compare(env, a, b, true) == Order::Greater),
        0b11100 if UNSIGNED => mask(is_at_least(float::compare(env, a, b, true))),
        0b11101 if UNSIGNED => {
            let order = float::compare(env, a.magnitude(), b.magnitude(), true);
            mask(if VARIANT { order == Order::Greater } else { is_at_least(order) })
        }
        0b11110 if !UNSIGNED && !VARIANT => float::max::<F, FAST>(env, a, b),
        0b11110 if !UNSIGNED => float::min::<F, FAST>(env, a, b),
        0b11111 if UNSIGNED && !VARIANT => float::div::<F, FAST>(env, a, b),
        // FRECPS, FRSQRTS
        0b11111 if !UNSIGNED && !FAST && !VARIANT => Some(float::reciprocal_step(env, a, b)),
        0b11111 if !UNSIGNED && !FAST => Some(float::root_step(env, a, b)),
        _ => None,
    }
}

/// Is this FADDP, FMAXP, FMINP, FMAXNMP or FMINNMP? Without `UNSIGNED`, the same numbers
/// stand for FADD and so on, which do the same between two registers.
pub const fn is_pairwise(unsigned: bool, variant: bool, opcode: u32) -> bool {
    unsigned && (matches!(opcode >> 1, 0b11000 | 0b11110) || opcode >> 1 == 0b11010 && !variant)
}

/// For these: first the lanes of `a` and then those of `b`, divided into the first and the
/// second one of each pair.
#[inline(always)]
pub fn neighbours<F: Format>(count: usize, a: Vector, b: Vector) -> (Vector, Vector) {
    if F::BITS == 64 {
        let (first, second) = u64x2::of(a).deinterleave(u64x2::of(b));
        return (first.vector(), second.vector());
    }
    let (a, b) = if count == 4 { (a, b) } else { (join(a, b), Vector::splat(0)) };
    let (first, second) = u32x4::of(a).deinterleave(u32x4::of(b));
    (first.vector(), second.vector())
}

/// The same with the two lowest lanes: FADDP and so on with one number as the result.
/// `opcode` has the bits 16 to 12.
#[inline(always)]
pub fn pair<F: FloatLane, const VARIANT: bool, const FAST: bool>(
    env: &mut Env,
    opcode: u32,
    a: Vector,
) -> Option<Vector> {
    let (a, b) = (F::lane(a, 0), F::lane(a, 1));
    let result = match (opcode, VARIANT) {
        (0b01100, false) => float::max_number::<F, FAST>(env, a, b),
        (0b01100, true) => float::min_number::<F, FAST>(env, a, b),
        (0b01101, false) => float::add::<F, FAST>(env, a, b),
        (0b01111, false) => float::max::<F, FAST>(env, a, b),
        (0b01111, true) => float::min::<F, FAST>(env, a, b),
        _ => None,
    };
    result.map(F::alone)
}

/// FMAXV, FMINV, FMAXNMV and FMINNMV: combines four lanes.
#[inline(always)]
pub fn across<const VARIANT: bool>(env: &mut Env, opcode: u32, a: Vector) -> Option<Vector> {
    if opcode == 0b01101 {
        return None;
    }
    let first = pair::<u32, VARIANT, false>(env, opcode, a)?;
    let second = pair::<u32, VARIANT, false>(env, opcode, high(a))?;
    let both = u32x4::of(first).interleave(u32x4::of(second)).0;
    pair::<u32, VARIANT, false>(env, opcode, both.vector())
}

/// Is this an instruction for `one_source`? `UPPER` is bit 16, which belongs to its number.
pub const fn has_one_source(opcode: u32, upper: bool) -> bool {
    if upper { opcode >> 2 >= 0b1000 } else { opcode >> 2 >= 0b1100 }
}

/// Which of those also exist for a single lane?
pub const fn exists_alone_with_one_source(
    unsigned: bool,
    variant: bool,
    opcode: u32,
    upper: bool,
) -> bool {
    match (upper, opcode >> 2) {
        (false, 0b1100 | 0b1101 | 0b1110) => true,
        (true, 0b1010 | 0b1011 | 0b1101) => true,
        (true, 0b1100) => !variant,
        // FRECPX. For lanes, FSQRT has the same number, but with `unsigned`.
        (true, 0b1111) => !unsigned,
        _ => false,
    }
}

/// Everything with one source and lanes that keep their size.
#[inline(always)]
pub fn one_source<
    F: FloatLane,
    const SINGLE: bool,
    const UNSIGNED: bool,
    const VARIANT: bool,
    const OPCODE: u32,
    const UPPER: bool,
    const FAST: bool,
>(
    env: &mut Env,
    count: usize,
    a: Vector,
) -> Option<Vector> {
    let zero = Vector::splat(0);
    // FCVTNS, FCVTPS, FCVTMS, FCVTZS, FCVTAS and the unsigned ones
    let to_integer = |env: &mut Env, rounding| {
        map(env, count, a, |env, a: F| {
            float::to_fixed::<F, FAST>(env, a, rounding, F::BITS, !UNSIGNED, 0).map(F::new)
        })
    };
    match const { (UPPER as u32) << 4 | OPCODE >> 2 } {
        // FCMGE, FCMGT, FCMLE, FCMEQ, FCMLT with 0
        0b01100 if VARIANT && UNSIGNED => {
            three_same::<F, SINGLE, true, false, 0b11100_1, FAST>(env, count, a, zero, zero)
        }
        0b01100 if VARIANT => {
            three_same::<F, SINGLE, true, true, 0b11100_1, FAST>(env, count, a, zero, zero)
        }
        0b01101 if VARIANT && UNSIGNED => {
            three_same::<F, SINGLE, true, false, 0b11100_1, FAST>(env, count, zero, a, zero)
        }
        0b01101 if VARIANT => {
            three_same::<F, SINGLE, false, false, 0b11100_1, FAST>(env, count, a, zero, zero)
        }
        0b01110 if VARIANT && !UNSIGNED => {
            three_same::<F, SINGLE, true, true, 0b11100_1, FAST>(env, count, zero, a, zero)
        }
        // FNEG, FABS
        0b01111 if VARIANT && UNSIGNED => Some(used_part::<F>(count, negated::<F>(a))),
        0b01111 if VARIANT => Some(used_part::<F>(count, magnitudes::<F>(a))),
        // FRINTN, FRINTP, FRINTM, FRINTZ, FRINTA, FRINTX, FRINTI
        0b11000 | 0b11001 => {
            // The same three bits as for single numbers, but in other places.
            let kind = const { (UNSIGNED as u32) << 2 | OPCODE >> 1 & 2 | VARIANT as u32 };
            let (rounding, reports) = integral_rounding(env, kind)?;
            map(env, count, a, |env, a: F| float::to_integral::<F, FAST>(env, a, rounding, reports))
        }
        0b11010 if !VARIANT => to_integer(env, Rounding::Nearest),
        0b11010 => to_integer(env, Rounding::Up),
        0b11011 if !VARIANT => to_integer(env, Rounding::Down),
        0b11011 => to_integer(env, Rounding::Zero),
        0b11100 if !VARIANT => to_integer(env, Rounding::Away),
        // SCVTF, UCVTF
        0b11101 if !VARIANT => map(env, count, a, |env, a: F| {
            float::from_fixed::<F, FAST>(env, a.bits(), F::BITS, !UNSIGNED, 0)
        }),
        0b11111 if VARIANT && UNSIGNED => map(env, count, a, float::sqrt::<F, FAST>),
        _ if FAST => None,
        // FRECPX
        0b11111 if VARIANT && SINGLE => {
            map(env, count, a, |env, a: F| Some(float::turned_exponent(env, a)))
        }
        // URSQRTE, URECPE
        0b11100 if F::BITS == 32 => {
            let f = if UNSIGNED { float::unsigned_root } else { float::unsigned_reciprocal };
            map(env, count, a, |_, a: F| Some(F::new(f(a.bits() as u32) as u64)))
        }
        // FRSQRTE, FRECPE
        0b11101 if UNSIGNED => map(env, count, a, |env, a: F| Some(float::root_estimate(env, a))),
        0b11101 => map(env, count, a, |env, a: F| Some(float::reciprocal_estimate(env, a))),
        _ => None,
    }
}

/// SCVTF, UCVTF, FCVTZS and FCVTZU with digits after the point in the integer.
#[inline(never)]
pub fn convert_fixed<F: FloatLane>(
    env: &mut Env,
    unsigned: bool,
    to_integer: bool,
    fraction: u32,
    count: usize,
    a: Vector,
) -> Option<Vector> {
    let zero = Rounding::Zero;
    map(env, count, a, |env, a: F| {
        if to_integer {
            float::to_fixed::<F, false>(env, a, zero, F::BITS, !unsigned, fraction).map(F::new)
        } else {
            float::from_fixed::<F, false>(env, a.bits(), F::BITS, !unsigned, fraction)
        }
    })
}

/// FCVTL: from half to single, or from single to double.
#[inline(always)]
pub fn widen<const FAST: bool>(
    env: &mut Env,
    to_double: bool,
    is_upper: bool,
    a: Vector,
) -> Option<Vector> {
    let a = if is_upper { high(a) } else { a };
    if to_double {
        let a = u32x4::of(a);
        per_lane::<u64>(2, |n| float::convert::<u32, u64, FAST>(env, a[n]))
    } else if FAST {
        None
    } else {
        let a = u16x8::of(a);
        per_lane::<u32>(4, |n| float::convert::<u16, u32, false>(env, a[n]))
    }
}

/// FCVTN and FCVTXN: from single to half, or from double to single. The result is the lower
/// or the upper half of a register.
#[inline(always)]
pub fn narrow<const FAST: bool>(
    env: &mut Env,
    from_double: bool,
    rounding: Rounding,
    is_upper: bool,
    a: Vector,
    d: Vector,
) -> Option<Vector> {
    let half = if from_double {
        let a = u64x2::of(a);
        per_lane::<u32>(2, |n| {
            if rounding == Rounding::Odd {
                return if FAST { None } else { Some(float::convert_with(env, a[n], rounding)) };
            }
            float::convert::<u64, u32, FAST>(env, a[n])
        })?
    } else if FAST {
        return None;
    } else {
        let a = u32x4::of(a);
        let mut result = u16x8::splat(0);
        for n in 0..4 {
            result[n] = float::convert::<u32, u16, false>(env, a[n])?;
        }
        result.vector()
    };
    Some(if is_upper { join(d, half) } else { half })
}
