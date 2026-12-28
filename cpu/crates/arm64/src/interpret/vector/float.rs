//! Floating point arithmetic, right to the last bit.
//!
//! Each operation has two versions. In the fast one, the host calculates. That is right if
//! the program rounds to nearest and keeps tiny numbers, and if the result is an ordinary
//! number. For everything else there is [`exact`]. With the parameter `FAST`, a function
//! returns `None` where it would need `exact`, and so it never makes a call.
//!
//! The host does not tell whether a result was rounded, but FPSR has a flag for that. It
//! stays set until the program clears it, which programs rarely do. While it is not set,
//! the host's result only counts if a second calculation proves that nothing was lost.
//!
//! No NaN from the host may ever get out of here: wasm can return any NaN.

use super::exact;

/// Flags of FPSR.
pub const INVALID: u32 = 1 << 0;
pub const DIVIDE_BY_ZERO: u32 = 1 << 1;
pub const OVERFLOW: u32 = 1 << 2;
pub const UNDERFLOW: u32 = 1 << 3;
pub const INEXACT: u32 = 1 << 4;
pub const INPUT_TINY: u32 = 1 << 7;
/// Not about floating point: an integer did not fit, and became the largest one.
pub const SATURATED: u32 = 1 << 27;

/// Bits of FPCR.
const ALTERNATIVE_HALF: u32 = 1 << 26;
const DEFAULT_NAN: u32 = 1 << 25;
const DROP_TINY: u32 = 1 << 24;
const ROUNDING: u32 = 3 << 22;

/// The two registers that arithmetic depends on.
#[derive(Clone, Copy, Default)]
pub struct Env {
    /// FPCR
    pub control: u32,
    /// FPSR
    pub flags: u32,
}

impl Env {
    #[inline(always)]
    pub fn raise(&mut self, flags: u32) {
        self.flags |= flags;
    }

    #[inline(always)]
    pub fn rounding(&self) -> Rounding {
        match self.control >> 22 & 3 {
            0 => Rounding::Nearest,
            1 => Rounding::Up,
            2 => Rounding::Down,
            _ => Rounding::Zero,
        }
    }

    /// Does the program want 0 instead of numbers that are too small for full precision?
    /// This never applies to the half format, for which FPCR has a bit of its own.
    #[inline(always)]
    pub fn drops_tiny<F: Format>(&self) -> bool {
        self.control & DROP_TINY != 0 && F::BITS != 16
    }

    pub fn uses_default_nan(&self) -> bool {
        self.control & DEFAULT_NAN != 0
    }

    /// Is this the half format without infinities and NaNs?
    #[inline(always)]
    pub fn is_alternative<F: Format>(&self) -> bool {
        F::BITS == 16 && self.control & ALTERNATIVE_HALF != 0
    }

    /// Does the host round in the same way?
    #[inline(always)]
    pub fn is_usual(&self) -> bool {
        self.control & (ROUNDING | DROP_TINY) == 0
    }

    /// May the host calculate, although its result can be rounded? `is_exact` is only
    /// asked if FPSR does not say already that something was rounded.
    #[inline(always)]
    pub fn allows(&self, is_exact: impl FnOnce() -> bool) -> bool {
        // Both at once, because this is nearly always true.
        let is_simple = self.control & (ROUNDING | DROP_TINY) | !self.flags & INEXACT == 0;
        is_simple || self.is_usual() && is_exact()
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Rounding {
    /// To the nearest number, and to the even one if there are two.
    Nearest,
    Up,
    Down,
    Zero,
    /// To the nearest number, and away from zero if there are two.
    Away,
    /// Sets the lowest bit if anything gets lost. After this, rounding again is right.
    Odd,
}

impl Rounding {
    /// Does the magnitude go up by one? `rest` is what gets lost, in units of 2^-64.
    #[inline(always)]
    pub fn goes_up(self, negative: bool, is_odd: bool, rest: u64) -> bool {
        const HALF: u64 = 1 << 63;
        match self {
            Rounding::Nearest => rest > HALF || rest == HALF && is_odd,
            Rounding::Away => rest >= HALF,
            Rounding::Up => rest != 0 && !negative,
            Rounding::Down => rest != 0 && negative,
            Rounding::Zero | Rounding::Odd => false,
        }
    }
}

/// A floating point format, by the integer that holds it: `u16`, `u32` or `u64`. Numbers
/// are integers everywhere, so that nobody changes a NaN on the way.
pub trait Format: Copy + PartialEq + 'static {
    const BITS: u32;
    /// The number of bits of the fraction.
    const FRACTION: u32;
    const BIAS: i32 = (1 << (Self::BITS - Self::FRACTION - 2)) - 1;

    const SIGN: u64 = 1 << (Self::BITS - 1);
    /// The smallest number with full precision. Smaller ones are called tiny here.
    const SMALLEST: u64 = 1 << Self::FRACTION;
    /// Also the bits of the exponent.
    const INFINITY: u64 = Self::SIGN - Self::SMALLEST;
    /// The bit that tells quiet NaNs from signaling ones.
    const QUIET: u64 = Self::SMALLEST >> 1;
    /// The NaN that comes out if none went in.
    const NAN: u64 = Self::INFINITY | Self::QUIET;

    fn new(bits: u64) -> Self;
    fn bits(self) -> u64;

    #[inline(always)]
    fn zero(negative: bool) -> Self {
        Self::new(if negative { Self::SIGN } else { 0 })
    }

    #[inline(always)]
    fn infinity(negative: bool) -> Self {
        Self::new(Self::INFINITY | if negative { Self::SIGN } else { 0 })
    }

    fn power_of_2(exponent: i32, negative: bool) -> Self {
        let bits = ((exponent + Self::BIAS) as u64) << Self::FRACTION;
        Self::new(bits | if negative { Self::SIGN } else { 0 })
    }

    /// FPNeg. Also for NaNs.
    #[inline(always)]
    fn negated(self) -> Self {
        Self::new(self.bits() ^ Self::SIGN)
    }

    /// FPAbs. Also for NaNs.
    #[inline(always)]
    fn magnitude(self) -> Self {
        Self::new(self.bits() & !Self::SIGN)
    }

    #[inline(always)]
    fn is_nan(self) -> bool {
        self.bits() & !Self::SIGN > Self::INFINITY
    }

    /// Is this neither infinite nor a NaN?
    #[inline(always)]
    fn is_finite(self) -> bool {
        self.bits() & Self::INFINITY != Self::INFINITY
    }

    #[inline(always)]
    fn is_zero(self) -> bool {
        self.bits() & !Self::SIGN == 0
    }

    /// From the first 1 to the last one, how many digits does the number have? This can be
    /// too high for a tiny number. A product is exact if its factors have few enough.
    #[inline(always)]
    fn digits(self) -> u32 {
        Self::FRACTION + 1 - (self.bits() | Self::SMALLEST).trailing_zeros()
    }

    /// Is this a number that cannot be the result of something too big or too small? The
    /// smallest number with full precision does not count: it may have been rounded up.
    #[inline(always)]
    fn is_ordinary(self) -> bool {
        let first = Self::SMALLEST + 1;
        (self.bits() & !Self::SIGN).wrapping_sub(first) < Self::INFINITY - first
    }
}

macro_rules! format {
    ($bits:ty, $fraction:expr) => {
        impl Format for $bits {
            const BITS: u32 = <$bits>::BITS;
            const FRACTION: u32 = $fraction;
            #[inline(always)]
            fn new(bits: u64) -> Self {
                bits as Self
            }
            #[inline(always)]
            fn bits(self) -> u64 {
                self as u64
            }
        }
    };
}
format!(u16, 10);
format!(u32, 23);
format!(u64, 52);

/// The formats that the host can calculate with.
pub trait Host: Format {
    /// wasm may return any NaN. With `--cfg strange_nans`, this really does, so that tests
    /// notice if one gets out of here. See `cpu/test/build-trial.mjs`.
    #[inline(always)]
    fn from_host(result: Self) -> Self {
        if cfg!(strange_nans) && result.is_nan() {
            return Self::new(Self::INFINITY | Self::SIGN | 0x35);
        }
        result
    }
    fn host_add(self, other: Self) -> Self;
    fn host_sub(self, other: Self) -> Self;
    fn host_mul(self, other: Self) -> Self;
    fn host_div(self, other: Self) -> Self;
    fn host_sqrt(self) -> Self;
    /// `addend + a * b`, rounded once. `None` if this is not certain.
    fn host_fused(env: &Env, addend: Self, a: Self, b: Self) -> Option<Self>;
    /// To an integer, for numbers that are not NaNs.
    fn host_integral(self, rounding: Rounding) -> Self;
    fn host_less(self, other: Self) -> bool;
    fn host_equal(self, other: Self) -> bool;
    fn from_i64(value: i64) -> Self;
    fn from_u64(value: u64) -> Self;
    /// What does not fit becomes the nearest number that does, and a NaN becomes 0.
    fn to_i64(self) -> i64;
    fn to_u64(self) -> u64;
    fn to_i32(self) -> i32;
    fn to_u32(self) -> u32;
}

macro_rules! host {
    ($bits:ty, $float:ident, $fused:ident) => {
        impl Host for $bits {
            #[inline(always)]
            fn host_add(self, other: Self) -> Self {
                Self::from_host(($float::from_bits(self) + $float::from_bits(other)).to_bits())
            }
            #[inline(always)]
            fn host_sub(self, other: Self) -> Self {
                Self::from_host(($float::from_bits(self) - $float::from_bits(other)).to_bits())
            }
            #[inline(always)]
            fn host_mul(self, other: Self) -> Self {
                Self::from_host(($float::from_bits(self) * $float::from_bits(other)).to_bits())
            }
            #[inline(always)]
            fn host_div(self, other: Self) -> Self {
                Self::from_host(($float::from_bits(self) / $float::from_bits(other)).to_bits())
            }
            #[inline(always)]
            fn host_sqrt(self) -> Self {
                Self::from_host(core::$float::math::sqrt($float::from_bits(self)).to_bits())
            }
            #[inline(always)]
            fn host_fused(env: &Env, addend: Self, a: Self, b: Self) -> Option<Self> {
                $fused(env, addend, a, b)
            }
            #[inline(always)]
            fn host_integral(self, rounding: Rounding) -> Self {
                use core::$float::math::{ceil, floor, round_ties_even, trunc};
                let value = $float::from_bits(self);
                let result = match rounding {
                    Rounding::Nearest => round_ties_even(value),
                    Rounding::Up => ceil(value),
                    Rounding::Down => floor(value),
                    Rounding::Zero | Rounding::Odd => trunc(value),
                    Rounding::Away => {
                        let result = trunc(value);
                        let next = result + (1.0 as $float).copysign(value);
                        if (value - result).abs() >= 0.5 { next } else { result }
                    }
                };
                Self::from_host(result.to_bits())
            }
            #[inline(always)]
            fn host_less(self, other: Self) -> bool {
                $float::from_bits(self) < $float::from_bits(other)
            }
            #[inline(always)]
            fn host_equal(self, other: Self) -> bool {
                $float::from_bits(self) == $float::from_bits(other)
            }
            #[inline(always)]
            fn from_i64(value: i64) -> Self {
                (value as $float).to_bits()
            }
            #[inline(always)]
            fn from_u64(value: u64) -> Self {
                (value as $float).to_bits()
            }
            #[inline(always)]
            fn to_i64(self) -> i64 {
                $float::from_bits(self) as i64
            }
            #[inline(always)]
            fn to_u64(self) -> u64 {
                $float::from_bits(self) as u64
            }
            #[inline(always)]
            fn to_i32(self) -> i32 {
                $float::from_bits(self) as i32
            }
            #[inline(always)]
            fn to_u32(self) -> u32 {
                $float::from_bits(self) as u32
            }
        }
    };
}
host!(u32, f32, fused_single);
host!(u64, f64, fused_double);

// --- Arithmetic ---------------------------------------------------------------------

/// Is a sum of the host exact? This calculates what was lost (2Sum by Knuth and Moller).
#[inline(always)]
fn is_exact_sum<F: Host>(a: F, b: F, sum: F) -> bool {
    let part = sum.host_sub(a);
    a.host_sub(sum.host_sub(part)).host_add(b.host_sub(part)).is_zero()
}

/// Is a product exact? It has at most as many digits as both factors together.
#[inline(always)]
fn is_exact_product<F: Format>(a: F, b: F) -> bool {
    a.digits() + b.digits() <= F::FRACTION + 1
}

#[inline(always)]
pub fn add<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    let sum = a.host_add(b);
    // A sum that is tiny is always exact.
    if sum.is_finite() && env.allows(|| is_exact_sum(a, b, sum)) {
        return Some(sum);
    }
    if FAST { None } else { Some(exact::add(env, a, b)) }
}

#[inline(always)]
pub fn sub<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    let difference = a.host_sub(b);
    if difference.is_finite() && env.allows(|| is_exact_sum(a, b.negated(), difference)) {
        return Some(difference);
    }
    if FAST { None } else { Some(exact::sub(env, a, b)) }
}

/// A product of the host, if it is certainly right.
#[inline(always)]
fn quick_product<F: Host>(env: &Env, a: F, b: F) -> Option<F> {
    let product = a.host_mul(b);
    let is_right = if product.is_ordinary() {
        env.allows(|| is_exact_product(a, b))
    } else {
        product.is_zero() && (a.is_zero() || b.is_zero()) && env.is_usual()
    };
    is_right.then_some(product)
}

#[inline(always)]
pub fn mul<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    let product = quick_product(env, a, b);
    if FAST || product.is_some() { product } else { Some(exact::mul(env, a, b)) }
}

/// Like [`mul`], but 0 times infinity is 2.
#[inline(always)]
pub fn mul_extended<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    let product = quick_product(env, a, b);
    if FAST || product.is_some() { product } else { Some(exact::mul_extended(env, a, b)) }
}

#[inline(always)]
pub fn div<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    let quotient = a.host_div(b);
    let is_right = if quotient.is_ordinary() {
        env.allows(|| a.is_ordinary() && is_exact_product(quotient, b) && quotient.host_mul(b) == a)
    } else {
        quotient.is_zero() && a.is_zero() && env.is_usual()
    };
    if is_right {
        return Some(quotient);
    }
    if FAST { None } else { Some(exact::div(env, a, b)) }
}

#[inline(always)]
pub fn sqrt<F: Host, const FAST: bool>(env: &mut Env, a: F) -> Option<F> {
    let root = a.host_sqrt();
    let is_exact = || {
        root.is_zero()
            || a.is_ordinary() && is_exact_product(root, root) && root.host_mul(root) == a
    };
    if root.is_finite() && env.allows(is_exact) {
        return Some(root);
    }
    if FAST { None } else { Some(exact::sqrt(env, a)) }
}

/// `addend + a * b`, rounded only once.
#[inline(always)]
pub fn fused<F: Host, const FAST: bool>(env: &mut Env, addend: F, a: F, b: F) -> Option<F> {
    let result = F::host_fused(env, addend, a, b);
    if FAST || result.is_some() { result } else { Some(exact::fused(env, addend, a, b)) }
}

/// With twice the precision, the product is exact, and only the sum is rounded. Rounding
/// it again to single precision is right, except if it is just between two numbers and
/// something was lost.
#[inline(always)]
fn fused_single(env: &Env, addend: u32, a: u32, b: u32) -> Option<u32> {
    let wide = |value: u32| f32::from_bits(value) as f64;
    let product = wide(a) * wide(b);
    let sum = product + wide(addend);
    let result = u32::from_host((sum as f32).to_bits());
    let is_exact_sum = || is_exact_sum(product.to_bits(), wide(addend).to_bits(), sum.to_bits());
    let is_between = sum.to_bits() << 35 == 1 << 63;
    let is_right = if result.is_ordinary() {
        (!is_between || is_exact_sum()) && env.allows(|| wide(result) == sum && is_exact_sum())
    } else {
        // A sum that is 0 is always exact.
        sum == 0.0 && env.is_usual()
    };
    is_right.then_some(result)
}

#[inline(always)]
fn fused_double(env: &Env, addend: u64, a: u64, b: u64) -> Option<u64> {
    if let Some(result) =
        fused_by_host(f64::from_bits(addend), f64::from_bits(a), f64::from_bits(b))
    {
        let result = u64::from_host(result.to_bits());
        if result.is_ordinary() && env.allows(|| false) {
            return Some(result);
        }
    }
    // If the product is exact, only the sum is rounded.
    if !is_exact_product(a, b) && !a.is_zero() && !b.is_zero() {
        return None;
    }
    let product = quick_product(env, a, b)?;
    let sum = product.host_add(addend);
    (sum.is_finite() && env.allows(|| is_exact_sum(product, addend, sum))).then_some(sum)
}

/// The host's own instruction for this, if it has one that rounds only once.
#[cfg(target_arch = "aarch64")]
#[inline(always)]
fn fused_by_host(addend: f64, a: f64, b: f64) -> Option<f64> {
    Some(core::f64::math::mul_add(a, b, addend))
}

/// wasm leaves it open whether this rounds once or twice, because older CPUs can only do
/// the latter. So the second lane does something where that makes a difference.
#[cfg(all(target_family = "wasm", target_feature = "relaxed-simd"))]
#[inline(always)]
fn fused_by_host(addend: f64, a: f64, b: f64) -> Option<f64> {
    use core::arch::wasm32::{f64x2, f64x2_extract_lane, f64x2_relaxed_madd};
    const STEP: f64 = 1.0 / (1u64 << 30) as f64;
    // 1 - STEP * STEP, minus 1. The square is lost if the product is rounded.
    let both = f64x2_relaxed_madd(f64x2(a, 1.0 + STEP), f64x2(b, 1.0 - STEP), f64x2(addend, -1.0));
    (f64x2_extract_lane::<1>(both) != 0.0).then_some(f64x2_extract_lane::<0>(both))
}

/// Does the host round only once when it multiplies and adds?
#[inline(always)]
pub fn host_fuses() -> bool {
    fused_by_host(0.0, 0.0, 0.0).is_some()
}

#[cfg(not(any(
    target_arch = "aarch64",
    all(target_family = "wasm", target_feature = "relaxed-simd")
)))]
#[inline(always)]
fn fused_by_host(_: f64, _: f64, _: f64) -> Option<f64> {
    None
}

pub use exact::{
    reciprocal_estimate, reciprocal_step, root_estimate, root_step, turned_exponent,
    unsigned_reciprocal, unsigned_root,
};

// --- Comparing ----------------------------------------------------------------------

/// Which of two numbers is larger? The values are the condition flags that `fcmp` sets.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u32)]
pub enum Order {
    Equal = 0b0110 << 28,
    Less = 0b1000 << 28,
    Greater = 0b0010 << 28,
    /// One of them is a NaN.
    None = 0b0011 << 28,
}

/// What an instruction reads: tiny numbers become 0, if the program wants that.
#[inline(always)]
fn read<F: Format>(env: &mut Env, value: F) -> F {
    if env.drops_tiny::<F>() && value.magnitude().bits().wrapping_sub(1) < F::SMALLEST - 1 {
        env.raise(INPUT_TINY);
        return F::zero(value.bits() & F::SIGN != 0);
    }
    value
}

/// A number that has the same order as the floating point numbers. -0 is below 0.
#[inline(always)]
fn rank<F: Format>(value: F) -> i64 {
    let magnitude = value.magnitude().bits() as i64;
    if value.bits() & F::SIGN != 0 { !magnitude } else { magnitude }
}

/// FPCompare. A quiet NaN is only an error if `is_strict`.
#[inline(always)]
pub fn compare<F: Host>(env: &mut Env, a: F, b: F, is_strict: bool) -> Order {
    let (a, b) = (read(env, a), read(env, b));
    if a.is_nan() || b.is_nan() {
        let is_signaling = |value: F| value.is_nan() && value.bits() & F::QUIET == 0;
        if is_strict || is_signaling(a) || is_signaling(b) {
            env.raise(INVALID);
        }
        return Order::None;
    }
    let greater_or_equal = if a.host_equal(b) { Order::Equal } else { Order::Greater };
    if a.host_less(b) { Order::Less } else { greater_or_equal }
}

/// FPMax
#[inline(always)]
pub fn max<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    if a.is_nan() || b.is_nan() {
        // An addition does the right thing with NaNs.
        return if FAST { None } else { Some(exact::add(env, a, b)) };
    }
    let (a, b) = (read(env, a), read(env, b));
    Some(if rank(a) > rank(b) { a } else { b })
}

/// FPMin
#[inline(always)]
pub fn min<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    if a.is_nan() || b.is_nan() {
        return if FAST { None } else { Some(exact::add(env, a, b)) };
    }
    let (a, b) = (read(env, a), read(env, b));
    Some(if rank(a) < rank(b) { a } else { b })
}

/// FPMaxNum: a quiet NaN stands for a missing number.
#[inline(always)]
pub fn max_number<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    let (a, b) = without_missing(a, b, F::infinity(true));
    max::<F, FAST>(env, a, b)
}

/// FPMinNum
#[inline(always)]
pub fn min_number<F: Host, const FAST: bool>(env: &mut Env, a: F, b: F) -> Option<F> {
    let (a, b) = without_missing(a, b, F::infinity(false));
    min::<F, FAST>(env, a, b)
}

#[inline(always)]
fn without_missing<F: Format>(a: F, b: F, replacement: F) -> (F, F) {
    let is_missing = |value: F| value.is_nan() && value.bits() & F::QUIET != 0;
    match (is_missing(a), is_missing(b)) {
        (true, false) => (replacement, b),
        (false, true) => (a, replacement),
        _ => (a, b),
    }
}

// --- Conversions --------------------------------------------------------------------

/// From one format to another, rounded as FPCR says.
#[inline(always)]
pub fn convert<A: Format, B: Format, const FAST: bool>(env: &mut Env, value: A) -> Option<B> {
    if A::BITS == 32 && B::BITS == 64 {
        // This is always exact.
        if value.is_ordinary() || value.is_zero() {
            return Some(B::new((f32::from_bits(value.bits() as u32) as f64).to_bits()));
        }
    } else if A::BITS == 64 && B::BITS == 32 {
        let value = f64::from_bits(value.bits());
        let result = u32::from_host((value as f32).to_bits());
        let is_exact = || f32::from_bits(result) as f64 == value;
        if (result.is_ordinary() || value == 0.0) && env.allows(is_exact) {
            return Some(B::new(result as u64));
        }
    }
    let rounding = env.rounding();
    if FAST { None } else { Some(exact::convert(env, value, rounding)) }
}

pub use exact::convert as convert_with;

/// To an integer of 32 or 64 bits. `fraction` of the bits are digits after the point.
#[inline(always)]
pub fn to_fixed<F: Host, const FAST: bool>(
    env: &mut Env,
    value: F,
    rounding: Rounding,
    bits: u32,
    is_signed: bool,
    fraction: u32,
) -> Option<u64> {
    if fraction == 0 {
        // The host's conversion rounds to zero, so rounding in another way comes first.
        let integral =
            if rounding == Rounding::Zero { value } else { value.host_integral(rounding) };
        // The largest number also stands for everything that does not fit, and so does the
        // smallest one.
        let fits_unsigned = F::power_of_2(0, true).host_less(integral);
        let (result, back, is_certain) = match (bits, is_signed) {
            (64, true) => {
                let result = integral.to_i64();
                (result as u64, F::from_i64(result), result != i64::MIN && result != i64::MAX)
            }
            (64, false) => {
                let result = integral.to_u64();
                (result, F::from_u64(result), result != u64::MAX && fits_unsigned)
            }
            (_, true) => {
                let result = integral.to_i32();
                let is_certain = result != i32::MIN && result != i32::MAX;
                (result as u32 as u64, F::from_i64(result as i64), is_certain)
            }
            (_, false) => {
                let result = integral.to_u32() as u64;
                (result, F::from_u64(result), result != u32::MAX as u64 && fits_unsigned)
            }
        };
        if is_certain && !value.is_nan() && env.allows(|| back.host_equal(value)) {
            return Some(result);
        }
    }
    if FAST { None } else { Some(exact::to_fixed(env, value, rounding, bits, is_signed, fraction)) }
}

/// From an integer of 32 or 64 bits. `fraction` of its bits are digits after the point.
#[inline(always)]
pub fn from_fixed<F: Host, const FAST: bool>(
    env: &mut Env,
    value: u64,
    bits: u32,
    is_signed: bool,
    fraction: u32,
) -> Option<F> {
    let value = match (bits, is_signed) {
        (64, _) => value,
        (_, true) => value as i32 as i64 as u64,
        (_, false) => value as u32 as u64,
    };
    let negative = is_signed && (value as i64) < 0;
    let magnitude = if negative { value.wrapping_neg() } else { value };
    if fraction == 0 && (magnitude <= F::SMALLEST || env.allows(|| false)) {
        return Some(if is_signed { F::from_i64(value as i64) } else { F::from_u64(value) });
    }
    if FAST { None } else { Some(exact::from_fixed(env, negative, magnitude, fraction)) }
}

/// To an integer that is still a floating point number. `reports` is whether this can set
/// the flag for inexact results.
#[inline(always)]
pub fn to_integral<F: Host, const FAST: bool>(
    env: &mut Env,
    value: F,
    rounding: Rounding,
    reports: bool,
) -> Option<F> {
    let result = value.host_integral(rounding);
    let is_right = if reports { env.allows(|| result == value) } else { !env.drops_tiny::<F>() };
    if value.is_finite() && is_right {
        return Some(result);
    }
    if FAST { None } else { Some(exact::to_integral(env, value, rounding, reports)) }
}
