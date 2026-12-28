//! Floating point in vector registers, right to the last bit.
//!
//! Arithmetic has two versions. In the fast one, the PC calculates. That is right if the
//! program rounds to nearest and keeps tiny numbers, and if the result is an ordinary number.
//! For everything else there is [`crate::float`].
//!
//! The PC does not say whether a result was rounded, but MXCSR has a flag for that. It stays
//! set until the program clears it, which programs rarely do. So the slow version works until
//! the flag is set, and the PC after that.
//!
//! No NaN from the PC may ever get out of here: wasm can return any NaN.

use super::super::memory::{address, read, read_sized};
use super::super::{Flow, signal};
use super::lanes::{Lanes, Vector, join, load, store};
use super::{enter_mmx, mmx, set_mmx, source, source_half};
use crate::Cpu;
use crate::flags::{CF, PF, ZF, kind};
use crate::float::{self, Environment, Format, Kind, Number, Rounding};
use crate::instruction::{Instruction, Operation};
use core::simd::prelude::*;
use guest::Exit;

/// MXCSR without the flags. This is the value that programs start with: round to nearest, no
/// error traps, tiny numbers are numbers.
const CONTROL: u32 = 0xFFC0;
const USUAL: u32 = 0x1F80;

/// `f32` or `f64`. Values stay integers wherever a NaN could be changed on the way.
trait Float: Copy + PartialOrd + PartialEq + Default {
    const FORMAT: Format;
    /// The size of the format, as in instructions.
    const SIZE: u32;
    const SIGN: u64 = 1 << ((8 << Self::SIZE) - 1);
    /// The smallest number that is not denormal.
    const SMALLEST: u64 = 1 << (Self::FORMAT.precision - 1);
    const INFINITE: u64 = Self::SIGN - Self::SMALLEST;
    const QUIET: u64 = Self::SMALLEST >> 1;
    const ALL_ONES: u64 = Self::SIGN | (Self::SIGN - 1);

    fn new(bits: u64) -> Self;
    fn bits(self) -> u64;
    fn calculate(kind: Arithmetic, a: Self, b: Self) -> Self;

    fn magnitude(self) -> u64 {
        self.bits() & !Self::SIGN
    }

    /// Can this result not come from something too large or too small? The smallest number
    /// that is not denormal does not count: it may have been rounded up.
    #[inline(always)]
    fn is_ordinary(self) -> bool {
        let first = Self::SMALLEST + 1;
        self.magnitude().wrapping_sub(first) < Self::INFINITE - first
    }

    #[inline(always)]
    fn is_denormal(self) -> bool {
        self.magnitude().wrapping_sub(1) < Self::SMALLEST - 1
    }

    #[inline(always)]
    fn is_nan(self) -> bool {
        self.magnitude() > Self::INFINITE
    }

    fn unpack(self, env: &Environment) -> Number {
        Self::FORMAT.unpack(env, self.bits())
    }

    fn pack(number: Number) -> Self {
        Self::new(Self::FORMAT.pack(number))
    }
}

macro_rules! float {
    ($t:ident, $bits:ty, $size:expr, $format:expr) => {
        impl Float for $t {
            const FORMAT: Format = $format;
            const SIZE: u32 = $size;
            #[inline(always)]
            fn new(bits: u64) -> Self {
                Self::from_bits(bits as $bits)
            }
            #[inline(always)]
            fn bits(self) -> u64 {
                self.to_bits() as u64
            }
            #[inline(always)]
            fn calculate(kind: Arithmetic, a: Self, b: Self) -> Self {
                match kind {
                    Arithmetic::Add => a + b,
                    Arithmetic::Mul => a * b,
                    Arithmetic::Sub => a - b,
                    Arithmetic::Min => {
                        if a < b {
                            a
                        } else {
                            b
                        }
                    }
                    Arithmetic::Div => a / b,
                    Arithmetic::Max => {
                        if a > b {
                            a
                        } else {
                            b
                        }
                    }
                    Arithmetic::Sqrt => core::$t::math::sqrt(b),
                }
            }
        }
    };
}
float!(f32, u32, 2, float::SINGLE);
float!(f64, u64, 3, float::DOUBLE);

/// In the order of [`Operation`], where each one has four versions.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Arithmetic {
    Add,
    Mul,
    Sub,
    Min,
    Div,
    Max,
    Sqrt,
}
use Arithmetic::*;

const ARITHMETIC: [Arithmetic; 7] = [Add, Mul, Sub, Min, Div, Max, Sqrt];

pub fn execute(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let operation = i.operation();
    if operation <= Operation::Sqrtsd {
        let number = operation as usize - Operation::Addps as usize;
        let kind = ARITHMETIC[number / 4];
        return match number % 4 {
            0 => all_lanes::<f32>(cpu, i, |env, a, b| calculate(env, kind, a, b)),
            1 => all_lanes::<f64>(cpu, i, |env, a, b| calculate(env, kind, a, b)),
            2 => one_lane::<f32>(cpu, i, |env, a, b| calculate(env, kind, a, b)),
            _ => one_lane::<f64>(cpu, i, |env, a, b| calculate(env, kind, a, b)),
        };
    }
    others(cpu, i)
}

/// What happened during an instruction, and whether the PC may calculate.
struct Run {
    env: Environment,
    /// MXCSR has its usual value, and says that something was rounded.
    is_fast: bool,
    /// MXCSR has its usual value.
    is_usual: bool,
    /// Nobody has seen a denormal operand yet, so that would be news.
    notes_denormals: bool,
}

impl Run {
    #[inline(always)]
    fn new(mxcsr: u32) -> Run {
        let is_usual = mxcsr & CONTROL == USUAL;
        Run {
            env: Environment::from_mxcsr(mxcsr),
            is_fast: is_usual && mxcsr & float::INEXACT != 0,
            is_usual,
            notes_denormals: mxcsr & float::DENORMAL == 0,
        }
    }

    #[inline(always)]
    fn is_news<T: Float>(&self, a: T, b: T) -> bool {
        self.notes_denormals && (a.is_denormal() || b.is_denormal())
    }

    /// Writes down the flags. An error that the program wants to know about becomes a signal.
    #[inline(always)]
    fn finish(self, cpu: &mut Cpu) -> Flow {
        let flags = self.env.flags;
        if flags == 0 { Ok(()) } else { report(cpu, flags) }
    }
}

#[inline(never)]
fn report(cpu: &mut Cpu, flags: u32) -> Flow {
    cpu.mxcsr |= flags;
    let trapped = flags & !(cpu.mxcsr >> 7) & 0x3F;
    if trapped == 0 {
        return Ok(());
    }
    cpu.control.exit_info = float_signal(trapped);
    Err(Exit::Fault)
}

/// The signal for floating point errors, with the code that Linux gives it.
pub fn float_signal(flags: u32) -> u64 {
    const CODES: [(u32, u64); 5] = [
        (float::INVALID, 7),
        (float::DIVIDE_BY_ZERO, 3),
        (float::OVERFLOW, 4),
        (float::UNDERFLOW | float::DENORMAL, 5),
        (float::INEXACT, 6),
    ];
    let code = CODES.iter().find(|(flag, _)| flags & flag != 0).map_or(0, |(_, code)| *code);
    signal::FLOAT | code << 32
}

#[inline(always)]
fn lanes<T: Float>(vector: Vector) -> impl Fn(usize) -> T {
    let bits = u128::of(vector);
    move |n| T::new((bits >> (n * (8 << T::SIZE))) as u64)
}

/// Puts lanes together. Those that `lane` is not asked for are 0.
#[inline(always)]
fn collect<T: Float>(count: usize, mut lane: impl FnMut(usize) -> T) -> Vector {
    let mut all = 0u128;
    for n in 0..count {
        all |= (lane(n).bits() as u128) << (n * (8 << T::SIZE));
    }
    all.vector()
}

/// The lowest lane of the second operand, which can be in memory.
#[inline(always)]
fn source_lane<T: Float>(cpu: &Cpu, i: &Instruction) -> T {
    T::new(if i.is_memory() {
        read_sized(cpu, address(cpu, i), T::SIZE)
    } else {
        cpu.vector(i.base) as u64
    })
}

/// Changes the lowest lane. The others stay.
#[inline(always)]
fn set_lane<T: Float>(cpu: &mut Cpu, number: u8, value: T) {
    let mask = u128::MAX >> (128 - (8 << T::SIZE));
    cpu.set_vector(number, cpu.vector(number) & !mask | value.bits() as u128);
}

#[inline(always)]
fn all_lanes<T: Float>(
    cpu: &mut Cpu,
    i: &Instruction,
    operation: impl Fn(&mut Run, T, T) -> T,
) -> Flow {
    let a = lanes::<T>(load(&cpu.xmm[i.reg as usize & 15]));
    let b = lanes::<T>(source(cpu, i));
    let mut run = Run::new(cpu.mxcsr);
    let result = collect(16 >> T::SIZE, |n| operation(&mut run, a(n), b(n)));
    run.finish(cpu)?;
    store(&mut cpu.xmm[i.reg as usize & 15], result);
    Ok(())
}

#[inline(always)]
fn one_lane<T: Float>(
    cpu: &mut Cpu,
    i: &Instruction,
    operation: impl Fn(&mut Run, T, T) -> T,
) -> Flow {
    let a = T::new(cpu.vector(i.reg) as u64);
    let b = source_lane::<T>(cpu, i);
    let mut run = Run::new(cpu.mxcsr);
    let result = operation(&mut run, a, b);
    run.finish(cpu)?;
    set_lane(cpu, i.reg, result);
    Ok(())
}

#[inline(always)]
fn calculate<T: Float>(run: &mut Run, kind: Arithmetic, a: T, b: T) -> T {
    let result = T::calculate(kind, a, b);
    let is_right = match kind {
        Min | Max => run.is_usual && !a.is_nan() && !b.is_nan() && !run.is_news(a, b),
        Sqrt => run.is_fast && result.is_ordinary() && !run.is_news(b, b),
        _ => run.is_fast && result.is_ordinary() && !run.is_news(a, b),
    };
    if is_right { result } else { exact(&mut run.env, kind, a, b) }
}

#[cold]
#[inline(never)]
fn exact<T: Float>(env: &mut Environment, kind: Arithmetic, a: T, b: T) -> T {
    let (x, y) = (a.unpack(env), b.unpack(env));
    let format = &T::FORMAT;
    if kind == Sqrt {
        if y.is_nan() {
            return nan(env, b, &y, b, &y);
        }
        return T::pack(float::sqrt(env, format, y));
    }
    if matches!(kind, Min | Max) {
        if x.is_nan() || y.is_nan() {
            // Not only signaling ones.
            env.raise(float::INVALID);
            return b;
        }
        if x.is_denormal || y.is_denormal {
            env.raise(float::DENORMAL);
        }
        let order = float::compare(&x, &y);
        let is_first = if kind == Min { order.is_lt() } else { order.is_gt() };
        return T::pack(if is_first { x } else { y });
    }
    if x.is_nan() || y.is_nan() {
        return nan(env, a, &x, b, &y);
    }
    T::pack(match kind {
        Add => float::add(env, format, x, y),
        Sub => float::sub(env, format, x, y),
        Mul => float::mul(env, format, x, y),
        _ => float::div(env, format, x, y),
    })
}

/// The result if one operand is a NaN: the first one that is, but quiet.
fn nan<T: Float>(env: &mut Environment, a: T, x: &Number, b: T, y: &Number) -> T {
    if x.kind == Kind::Signaling || y.kind == Kind::Signaling {
        env.raise(float::INVALID);
    }
    T::new(if x.is_nan() { a } else { b }.bits() | T::QUIET)
}

/// Everything besides simple arithmetic.
fn others(cpu: &mut Cpu, i: &Instruction) -> Flow {
    use Operation::*;
    let constant = i.imm;
    match i.operation() {
        Cmpps => all_lanes::<f32>(cpu, i, |run, a, b| compare_lanes(run, constant, a, b)),
        Cmppd => all_lanes::<f64>(cpu, i, |run, a, b| compare_lanes(run, constant, a, b)),
        Cmpss => one_lane::<f32>(cpu, i, |run, a, b| compare_lanes(run, constant, a, b)),
        Cmpsd => one_lane::<f64>(cpu, i, |run, a, b| compare_lanes(run, constant, a, b)),
        Roundps => all_lanes::<f32>(cpu, i, |run, _, b| to_integral(run, constant, b)),
        Roundpd => all_lanes::<f64>(cpu, i, |run, _, b| to_integral(run, constant, b)),
        Roundss => one_lane::<f32>(cpu, i, |run, _, b| to_integral(run, constant, b)),
        Roundsd => one_lane::<f64>(cpu, i, |run, _, b| to_integral(run, constant, b)),
        Rsqrtps => all_lanes::<f32>(cpu, i, |_, _, b| root_estimate(b)),
        Rsqrtss => one_lane::<f32>(cpu, i, |_, _, b| root_estimate(b)),
        Rcpps => all_lanes::<f32>(cpu, i, |_, _, b| estimate(b)),
        Rcpss => one_lane::<f32>(cpu, i, |_, _, b| estimate(b)),
        Ucomiss => compare::<f32>(cpu, i, false),
        Ucomisd => compare::<f64>(cpu, i, false),
        Comiss => compare::<f32>(cpu, i, true),
        Comisd => compare::<f64>(cpu, i, true),

        Haddps => neighbours::<f32>(cpu, i, Arithmetic::Add),
        Haddpd => neighbours::<f64>(cpu, i, Arithmetic::Add),
        Hsubps => neighbours::<f32>(cpu, i, Arithmetic::Sub),
        Hsubpd => neighbours::<f64>(cpu, i, Arithmetic::Sub),
        Addsubps => alternate::<f32>(cpu, i),
        Addsubpd => alternate::<f64>(cpu, i),
        Dpps => sum_of_products::<f32>(cpu, i),
        Dppd => sum_of_products::<f64>(cpu, i),
        _ => convert(cpu, i),
    }
}

/// Combines each lane with its neighbour: first those of the first operand.
fn neighbours<T: Float>(cpu: &mut Cpu, i: &Instruction, kind: Arithmetic) -> Flow {
    let a = lanes::<T>(load(&cpu.xmm[i.reg as usize & 15]));
    let b = lanes::<T>(source(cpu, i));
    let count = 16 >> T::SIZE;
    let mut run = Run::new(cpu.mxcsr);
    let result = collect(count, |n| {
        let at = (2 * n) % count;
        let (x, y) = if 2 * n < count { (a(at), a(at + 1)) } else { (b(at), b(at + 1)) };
        calculate(&mut run, kind, x, y)
    });
    run.finish(cpu)?;
    store(&mut cpu.xmm[i.reg as usize & 15], result);
    Ok(())
}

/// Subtracts and adds in turn.
fn alternate<T: Float>(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let a = lanes::<T>(load(&cpu.xmm[i.reg as usize & 15]));
    let b = lanes::<T>(source(cpu, i));
    let mut run = Run::new(cpu.mxcsr);
    let result = collect(16 >> T::SIZE, |n| {
        calculate(&mut run, if n % 2 == 0 { Sub } else { Add }, a(n), b(n))
    });
    run.finish(cpu)?;
    store(&mut cpu.xmm[i.reg as usize & 15], result);
    Ok(())
}

/// `dpps` and `dppd`: the upper half of the constant says which products count, and the lower
/// one where the sum goes.
fn sum_of_products<T: Float>(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let a = lanes::<T>(load(&cpu.xmm[i.reg as usize & 15]));
    let b = lanes::<T>(source(cpu, i));
    let count = 16 >> T::SIZE;
    let mut run = Run::new(cpu.mxcsr);
    let mut products = [T::default(); 4];
    for (n, product) in products[..count].iter_mut().enumerate() {
        if i.imm >> (4 + n) & 1 != 0 {
            *product = calculate(&mut run, Mul, a(n), b(n));
        }
    }
    let mut sum = calculate(&mut run, Add, products[0], products[1]);
    if count == 4 {
        let other = calculate(&mut run, Add, products[2], products[3]);
        sum = calculate(&mut run, Add, sum, other);
    }
    run.finish(cpu)?;
    let zero = T::default();
    let result = collect(count, |n| if i.imm >> n & 1 != 0 { sum } else { zero });
    store(&mut cpu.xmm[i.reg as usize & 15], result);
    Ok(())
}

/// `cmpps` and the like: the result is a mask.
#[inline(always)]
fn compare_lanes<T: Float>(run: &mut Run, constant: u32, a: T, b: T) -> T {
    let is_simple = run.is_usual && !a.is_nan() && !b.is_nan() && !run.is_news(a, b);
    let is_ordered = is_simple || order(run, a, b, matches!(constant & 3, 1 | 2));
    let (a, b) = (flushed(run, a), flushed(run, b));
    let is_true = match constant & 3 {
        0 => a == b,
        1 => a < b,
        2 => a <= b,
        _ => !is_ordered,
    };
    let is_turned = constant & 4 != 0;
    T::new(if is_true != is_turned { T::ALL_ONES } else { 0 })
}

/// 0 instead of a denormal number, if the program wants that.
#[inline(always)]
fn flushed<T: Float>(run: &Run, a: T) -> T {
    if run.env.denormals_are_zero && a.is_denormal() { T::new(a.bits() & T::SIGN) } else { a }
}

/// Reports what is special about the operands of a comparison. Returns whether they have an
/// order.
#[inline(never)]
fn order<T: Float>(run: &mut Run, a: T, b: T, wants_order: bool) -> bool {
    let env = &mut run.env;
    let (x, y) = (a.unpack(env), b.unpack(env));
    if x.is_nan() || y.is_nan() {
        if wants_order || x.kind == Kind::Signaling || y.kind == Kind::Signaling {
            env.raise(float::INVALID);
        }
        return false;
    }
    if x.is_denormal || y.is_denormal {
        env.raise(float::DENORMAL);
    }
    true
}

/// `ucomiss` and the like: the result is in the flags.
fn compare<T: Float>(cpu: &mut Cpu, i: &Instruction, wants_order: bool) -> Flow {
    let a = T::new(cpu.vector(i.reg) as u64);
    let b = source_lane::<T>(cpu, i);
    let mut run = Run::new(cpu.mxcsr);
    let is_simple = run.is_usual && !a.is_nan() && !b.is_nan() && !run.is_news(a, b);
    let is_ordered = is_simple || order(&mut run, a, b, wants_order);
    let (a, b) = (flushed(&run, a), flushed(&run, b));
    let flags = if !is_ordered {
        ZF | PF | CF
    } else if a < b {
        CF
    } else if a == b {
        ZF
    } else {
        0
    };
    run.finish(cpu)?;
    cpu.set_flags(kind::EXPLICIT, flags as u64, 0);
    Ok(())
}

/// `roundss` and the like.
fn to_integral<T: Float>(run: &mut Run, constant: u32, a: T) -> T {
    let env = &mut run.env;
    let x = a.unpack(env);
    if x.is_nan() {
        return nan(env, a, &x, a, &x);
    }
    let usual = env.rounding;
    if constant & 4 == 0 {
        env.rounding = Rounding::from_bits(constant);
    }
    let flags = env.flags;
    let result = float::to_integral(env, x);
    if constant & 8 != 0 {
        env.flags = flags;
    }
    env.rounding = usual;
    T::pack(result)
}

/// `rcpps`: 1 / a. The manual allows a relative error of 1.5 / 2^12, and every CPU has its own.
/// This one is as exact as it can be.
fn estimate(a: f32) -> f32 {
    if a.is_nan() {
        return f32::new(a.bits() | f32::QUIET);
    }
    let sign = (a.bits() & f32::SIGN) as u32;
    if a.magnitude() < f32::SMALLEST {
        return f32::from_bits(sign | f32::INFINITE as u32);
    }
    let result = 1.0 / a;
    if result.is_ordinary() { result } else { f32::from_bits(sign) }
}

/// `rsqrtps`: 1 / sqrt(a)
fn root_estimate(a: f32) -> f32 {
    if a.is_nan() {
        return f32::new(a.bits() | f32::QUIET);
    }
    let sign = a.bits() & f32::SIGN;
    if a.magnitude() < f32::SMALLEST {
        return f32::new(sign | f32::INFINITE);
    }
    if sign != 0 {
        return f32::new(f32::SIGN | f32::INFINITE | f32::QUIET);
    }
    (1.0 / core::f64::math::sqrt(a as f64)) as f32
}

// --- Conversions --------------------------------------------------------------------

fn convert(cpu: &mut Cpu, i: &Instruction) -> Flow {
    use Operation::*;
    let mut run = Run::new(cpu.mxcsr);
    let env = &mut run.env;
    let zero = Vector::splat(0);
    let result = match i.operation() {
        Cvtsi2ss | Cvtsi2sd => return from_general(cpu, i),
        Cvttss2si => return to_general::<f32>(cpu, i, true),
        Cvttsd2si => return to_general::<f64>(cpu, i, true),
        Cvtss2si => return to_general::<f32>(cpu, i, false),
        Cvtsd2si => return to_general::<f64>(cpu, i, false),
        Cvtss2sd => {
            let a = source_lane::<f32>(cpu, i);
            let result = if a.is_ordinary() { a as f64 } else { reformat(env, a) };
            run.finish(cpu)?;
            set_lane(cpu, i.reg, result);
            return Ok(());
        }
        Cvtsd2ss => {
            let a = source_lane::<f64>(cpu, i);
            let result = a as f32;
            let result =
                if run.is_fast && result.is_ordinary() { result } else { reformat(env, a) };
            run.finish(cpu)?;
            set_lane(cpu, i.reg, result);
            return Ok(());
        }
        Cvtps2pd => {
            let a = lanes::<f32>(source_half(cpu, i));
            collect::<f64>(2, |n| reformat(env, a(n)))
        }
        Cvtpd2ps => {
            let a = lanes::<f64>(source(cpu, i));
            collect::<f32>(2, |n| reformat(env, a(n)))
        }
        Cvtdq2ps => {
            let a = i32x4::of(source(cpu, i)).to_array();
            collect::<f32>(4, |n| from_integer(env, a[n] as i64))
        }
        Cvtdq2pd => {
            let a = i32x4::of(source_half(cpu, i)).to_array();
            collect::<f64>(2, |n| a[n] as f64)
        }
        Cvtps2dq => integers::<f32>(env, source(cpu, i)),
        Cvtpd2dq => integers::<f64>(env, source(cpu, i)),
        Cvttps2dq => {
            env.rounding = Rounding::Zero;
            integers::<f32>(env, source(cpu, i))
        }
        Cvttpd2dq => {
            env.rounding = Rounding::Zero;
            integers::<f64>(env, source(cpu, i))
        }
        // The other half of the register stays.
        Cvtpi2ps => {
            // The manual says so for operands in memory too, but not for `cvtpi2pd`.
            enter_mmx(cpu);
            let a = i32x4::of(source_mixed(cpu, i)).to_array();
            let low = collect::<f32>(2, |n| from_integer(env, a[n] as i64));
            let old = load(&cpu.xmm[i.reg as usize & 15]);
            super::lanes::replace_low(low, old)
        }
        Cvtpi2pd => {
            let a = i32x4::of(source_mixed(cpu, i)).to_array();
            collect::<f64>(2, |n| a[n] as f64)
        }
        operation => {
            // To an MMX register.
            if matches!(operation, Cvttps2pi | Cvttpd2pi) {
                env.rounding = Rounding::Zero;
            }
            let result = if matches!(operation, Cvtps2pi | Cvttps2pi) {
                integers::<f32>(env, join(source_half(cpu, i), zero))
            } else {
                integers::<f64>(env, source(cpu, i))
            };
            run.finish(cpu)?;
            enter_mmx(cpu);
            set_mmx(cpu, i.reg, u128::of(result) as u64);
            return Ok(());
        }
    };
    run.finish(cpu)?;
    store(&mut cpu.xmm[i.reg as usize & 15], result);
    Ok(())
}

/// The operand of `cvtpi2ps`: an MMX register or 8 bytes in memory. Memory does not count as
/// the use of MMX.
fn source_mixed(cpu: &mut Cpu, i: &Instruction) -> Vector {
    let value: u64 = if i.is_memory() {
        read(cpu, address(cpu, i))
    } else {
        enter_mmx(cpu);
        mmx(cpu, i.base)
    };
    (value as u128).vector()
}

/// Between `f32` and `f64`.
fn reformat<A: Float, B: Float>(env: &mut Environment, a: A) -> B {
    let number = a.unpack(env);
    B::pack(float::convert(env, &B::FORMAT, number))
}

fn from_integer<T: Float>(env: &mut Environment, value: i64) -> T {
    T::pack(float::convert(env, &T::FORMAT, Number::from_integer(value)))
}

fn from_general(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let value =
        if i.is_memory() { read_sized(cpu, address(cpu, i), i.size()) } else { cpu.reg(i.base) };
    let value = if i.size() == 3 { value as i64 } else { value as i32 as i64 };
    let mut run = Run::new(cpu.mxcsr);
    if i.operation() == Operation::Cvtsi2sd {
        // All integers of 32 bits have room in a `f64`.
        let is_exact = value == value as i32 as i64;
        let result =
            if run.is_fast || is_exact { value as f64 } else { from_integer(&mut run.env, value) };
        run.finish(cpu)?;
        set_lane(cpu, i.reg, result);
    } else {
        let result = if run.is_fast { value as f32 } else { from_integer(&mut run.env, value) };
        run.finish(cpu)?;
        set_lane(cpu, i.reg, result);
    }
    Ok(())
}

/// To a general register. What has no room there becomes the smallest number.
fn to_general<T: Float>(cpu: &mut Cpu, i: &Instruction, cuts: bool) -> Flow {
    let mut run = Run::new(cpu.mxcsr);
    if cuts {
        run.env.rounding = Rounding::Zero;
    }
    let a = source_lane::<T>(cpu, i).unpack(&run.env);
    let bits = 8 << i.size();
    let result = float::to_integer(&mut run.env, a, bits).unwrap_or(1 << (bits - 1));
    run.finish(cpu)?;
    cpu.set_reg(i.reg, result as u64 & u64::MAX >> (64 - bits));
    Ok(())
}

/// Makes 32-bit integers from all lanes.
fn integers<T: Float>(env: &mut Environment, vector: Vector) -> Vector {
    let a = lanes::<T>(vector);
    let mut result = [0; 4];
    for (n, to) in result[..16 >> T::SIZE].iter_mut().enumerate() {
        let number = a(n).unpack(env);
        *to = float::to_integer(env, number, 32).unwrap_or(1 << 31) as i32;
    }
    i32x4::from_array(result).vector()
}
