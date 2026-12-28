//! Floating point with single numbers.

use super::arrange::expand_float;
use super::float::{self, Env, Format, Host, Rounding};
use super::lanes::{single, store};
use crate::Cpu;
use crate::decode::{bit, bits, condition_holds};

#[inline(always)]
fn get<F: Format>(cpu: &Cpu, register: u32) -> F {
    F::new(cpu.v[register as usize & 31] as u64)
}

#[inline(always)]
fn set<F: Format>(cpu: &mut Cpu, register: u32, value: F) {
    cpu.v[register as usize & 31] = value.bits() as u128;
}

/// Lets a function use FPCR and FPSR.
#[inline(always)]
pub fn with_env<T>(cpu: &mut Cpu, f: impl FnOnce(&mut Cpu, &mut Env) -> T) -> T {
    let mut env = Env { control: cpu.fpcr, flags: cpu.fpsr };
    let result = f(cpu, &mut env);
    cpu.fpsr = env.flags;
    result
}

/// Calculates a number, and puts it into the target register. False if there is none.
#[inline(always)]
fn result<F: Format>(cpu: &mut Cpu, i: u32, f: impl FnOnce(&Cpu, &mut Env) -> Option<F>) -> bool {
    let Some(result) = with_env(cpu, |cpu, env| f(cpu, env)) else { return false };
    set(cpu, bits(i, 4, 0), result);
    true
}

/// `fadd d0, d1, d2` and nearly everything else with single numbers.
#[inline(always)]
pub fn numbers<F: Host, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    // Every number is here, so that it takes one jump.
    match bits(i, 15, 10) {
        0b0000_10 => two_sources(cpu, i, float::mul::<F, FAST>),
        0b0001_10 => two_sources(cpu, i, float::div::<F, FAST>),
        0b0010_10 => two_sources(cpu, i, float::add::<F, FAST>),
        0b0011_10 => two_sources(cpu, i, float::sub::<F, FAST>),
        0b0100_10 => two_sources(cpu, i, float::max::<F, FAST>),
        0b0101_10 => two_sources(cpu, i, float::min::<F, FAST>),
        0b0110_10 => two_sources(cpu, i, float::max_number::<F, FAST>),
        0b0111_10 => two_sources(cpu, i, float::min_number::<F, FAST>),
        // FNMUL
        0b1000_10 => {
            two_sources(cpu, i, |env, a: F, b| Some(float::mul::<F, FAST>(env, a, b)?.negated()))
        }
        0b0000_11 | 0b0001_11 | 0b0010_11 | 0b0011_11 | 0b0100_11 | 0b0101_11 | 0b0110_11
        | 0b0111_11 | 0b1000_11 | 0b1001_11 | 0b1010_11 | 0b1011_11 | 0b1100_11 | 0b1101_11
        | 0b1110_11 | 0b1111_11 => select::<F>(cpu, i),
        0b0000_01 | 0b0001_01 | 0b0010_01 | 0b0011_01 | 0b0100_01 | 0b0101_01 | 0b0110_01
        | 0b0111_01 | 0b1000_01 | 0b1001_01 | 0b1010_01 | 0b1011_01 | 0b1100_01 | 0b1101_01
        | 0b1110_01 | 0b1111_01 => compare_if::<F>(cpu, i),
        0b000_100 | 0b001_100 | 0b010_100 | 0b011_100 | 0b100_100 | 0b101_100 | 0b110_100
        | 0b111_100 => constant::<F>(cpu, i),
        0b00_1000 => compare::<F>(cpu, i),
        0b0_10000 | 0b1_10000 => one_source::<F, FAST>(cpu, i),
        0b000000 => convert_integer::<F, FAST>(cpu, i),
        _ => false,
    }
}

/// Conversions from and to 64-bit integers.
#[inline(always)]
pub fn with_general<F: Host, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    bits(i, 15, 10) == 0 && convert_integer::<F, FAST>(cpu, i)
}

#[inline(always)]
fn two_sources<F: Host>(
    cpu: &mut Cpu,
    i: u32,
    f: impl FnOnce(&mut Env, F, F) -> Option<F>,
) -> bool {
    let (a, b) = (get::<F>(cpu, bits(i, 9, 5)), get::<F>(cpu, bits(i, 20, 16)));
    result(cpu, i, |_, env| f(env, a, b))
}

/// FMADD, FMSUB, FNMADD, FNMSUB
#[inline(always)]
pub fn three_sources<F: Host, const NEGATES: bool, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    let (a, b) = (get::<F>(cpu, bits(i, 9, 5)), get::<F>(cpu, bits(i, 20, 16)));
    let addend = get::<F>(cpu, bits(i, 14, 10));
    // Turning signs around without a jump: which one it is varies a lot.
    let sign = |is_negative: bool, value: F| {
        F::new(value.bits() ^ ((is_negative as u64) << (F::BITS - 1)))
    };
    let (a, addend) = (sign(bit(i, 15) != NEGATES, a), sign(NEGATES, addend));
    result(cpu, i, |_, env| float::fused::<F, FAST>(env, addend, a, b))
}

/// FCSEL
#[inline(always)]
fn select<F: Format>(cpu: &mut Cpu, i: u32) -> bool {
    let is_true = condition_holds(bits(i, 15, 12), cpu.nzcv);
    let (a, b) = (get::<F>(cpu, bits(i, 9, 5)), get::<F>(cpu, bits(i, 20, 16)));
    set(cpu, bits(i, 4, 0), if is_true { a } else { b });
    true
}

/// FMOV with a constant.
#[inline(always)]
fn constant<F: Format>(cpu: &mut Cpu, i: u32) -> bool {
    if bits(i, 9, 5) != 0 {
        return false;
    }
    set(cpu, bits(i, 4, 0), F::new(expand_float(bits(i, 20, 13), F::BITS)));
    true
}

/// FCMP, FCMPE
#[inline(always)]
fn compare<F: Host>(cpu: &mut Cpu, i: u32) -> bool {
    if bits(i, 2, 0) != 0 {
        return false;
    }
    let (is_strict, with_zero) = (bit(i, 4), bit(i, 3));
    let (a, b) = (get::<F>(cpu, bits(i, 9, 5)), get::<F>(cpu, bits(i, 20, 16)));
    let b = if with_zero { F::zero(false) } else { b };
    cpu.nzcv = with_env(cpu, |_, env| float::compare(env, a, b, is_strict)) as u32;
    true
}

/// FCCMP, FCCMPE
#[inline(always)]
fn compare_if<F: Host>(cpu: &mut Cpu, i: u32) -> bool {
    if condition_holds(bits(i, 15, 12), cpu.nzcv) {
        let (a, b) = (get::<F>(cpu, bits(i, 9, 5)), get::<F>(cpu, bits(i, 20, 16)));
        cpu.nzcv = with_env(cpu, |_, env| float::compare(env, a, b, bit(i, 4))) as u32;
    } else {
        cpu.nzcv = i << 28;
    }
    true
}

/// FMOV, FABS, FNEG, FSQRT, FCVT and FRINT
#[inline(always)]
fn one_source<F: Host, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let (opcode, d) = (bits(i, 20, 15), bits(i, 4, 0));
    let a = get::<F>(cpu, bits(i, 9, 5));
    match opcode {
        0 => set(cpu, d, a),
        1 => set(cpu, d, a.magnitude()),
        2 => set(cpu, d, a.negated()),
        3 => return result(cpu, i, |_, env| float::sqrt::<F, FAST>(env, a)),
        // FCVT: to single, double and half
        4 if F::BITS == 64 => {
            return result(cpu, i, |_, env| float::convert::<F, u32, FAST>(env, a));
        }
        5 if F::BITS == 32 => {
            return result(cpu, i, |_, env| float::convert::<F, u64, FAST>(env, a));
        }
        7 if !FAST => return result(cpu, i, |_, env| float::convert::<F, u16, false>(env, a)),
        8..=15 => {
            return result(cpu, i, |_, env| {
                let (rounding, reports) = integral_rounding(env, opcode & 7)?;
                float::to_integral::<F, FAST>(env, a, rounding, reports)
            });
        }
        _ => return false,
    }
    true
}

/// How FRINTN, FRINTP, FRINTM, FRINTZ, FRINTA, FRINTX and FRINTI round. The second value is
/// whether they set the flag for inexact results.
#[inline(always)]
pub fn integral_rounding(env: &Env, kind: u32) -> Option<(Rounding, bool)> {
    Some(match kind {
        0 => (Rounding::Nearest, false),
        1 => (Rounding::Up, false),
        2 => (Rounding::Down, false),
        3 => (Rounding::Zero, false),
        4 => (Rounding::Away, false),
        6 => (env.rounding(), true),
        7 => (env.rounding(), false),
        _ => return None,
    })
}

/// FCVT from the half format, which only exists for this.
pub fn from_half(cpu: &mut Cpu, i: u32) -> bool {
    let a = get::<u16>(cpu, bits(i, 9, 5));
    match bits(i, 20, 10) {
        0b000100_10000 => result(cpu, i, |_, env| float::convert::<u16, u32, false>(env, a)),
        0b000101_10000 => result(cpu, i, |_, env| float::convert::<u16, u64, false>(env, a)),
        _ => false,
    }
}

#[inline(always)]
fn general(cpu: &Cpu, register: u32) -> u64 {
    let value = cpu.x[register as usize & 31];
    if register == 31 { 0 } else { value }
}

#[inline(always)]
fn set_general(cpu: &mut Cpu, register: u32, value: u64) {
    if register != 31 {
        cpu.x[register as usize & 31] = value;
    }
}

/// Between a floating point register and a general one: FCVTZS, SCVTF, FMOV and so on.
#[inline(always)]
fn convert_integer<F: Host, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let (is_64, n, d) = (bit(i, 31), bits(i, 9, 5), bits(i, 4, 0));
    let (mode, opcode) = (bits(i, 20, 19), bits(i, 18, 16));
    let size = if is_64 { 64 } else { 32 };
    let rounding = match (mode, opcode) {
        (0b11, 0b000 | 0b001) => Rounding::Zero,
        // FMOV
        (0b00, 0b110) if is_64 == (F::BITS == 64) => {
            set_general(cpu, d, get::<F>(cpu, n).bits());
            return true;
        }
        (0b00, 0b111) if is_64 == (F::BITS == 64) => {
            // As one store of the whole register: SIMD instructions often follow.
            let value = general(cpu, n);
            store(&mut cpu.v[d as usize & 31], single(F::BITS.ilog2() - 3, value));
            return true;
        }
        // SCVTF, UCVTF
        (0b00, 0b010 | 0b011) => {
            let value = general(cpu, n);
            return result(cpu, i, |_, env| {
                float::from_fixed::<F, FAST>(env, value, size, opcode & 1 == 0, 0)
            });
        }
        // Programs nearly always round to zero.
        _ if FAST => return false,
        (0b00, 0b000 | 0b001) => Rounding::Nearest,
        (0b01, 0b000 | 0b001) => Rounding::Up,
        (0b10, 0b000 | 0b001) => Rounding::Down,
        (0b00, 0b100 | 0b101) => Rounding::Away,
        // FJCVTZS and other extensions have the rest of these numbers.
        _ => return false,
    };
    let value = get::<F>(cpu, n);
    let integer = with_env(cpu, |_, env| {
        float::to_fixed::<F, FAST>(env, value, rounding, size, opcode & 1 == 0, 0)
    });
    if let Some(integer) = integer {
        set_general(cpu, d, integer);
    }
    integer.is_some()
}

/// `fmov x0, v0.d[1]` and `fmov v0.d[1], x0`
#[inline(always)]
pub fn move_upper_half(cpu: &mut Cpu, i: u32) -> bool {
    let (n, d) = (bits(i, 9, 5), bits(i, 4, 0));
    match bits(i, 20, 10) {
        0b01_110_000000 => set_general(cpu, d, (cpu.v[n as usize & 31] >> 64) as u64),
        0b01_111_000000 => {
            let value = general(cpu, n);
            super::lanes::set_lane(&mut cpu.v[d as usize & 31], 3, 1, value);
        }
        _ => return false,
    }
    true
}

/// Between integers with some digits after the point and floating point numbers.
pub fn convert_fixed<F: Host>(cpu: &mut Cpu, i: u32) -> bool {
    let (is_64, n, d) = (bit(i, 31), bits(i, 9, 5), bits(i, 4, 0));
    let fraction = 64 - bits(i, 15, 10);
    let size = if is_64 { 64 } else { 32 };
    if fraction > size {
        return false;
    }
    let is_signed = !bit(i, 16);
    match bits(i, 20, 17) {
        0b0001 => {
            let value = general(cpu, n);
            result(cpu, i, |_, env| {
                float::from_fixed::<F, false>(env, value, size, is_signed, fraction)
            })
        }
        0b1100 => {
            let value = get::<F>(cpu, n);
            let integer = with_env(cpu, |_, env| {
                float::to_fixed::<F, false>(env, value, Rounding::Zero, size, is_signed, fraction)
            });
            if let Some(integer) = integer {
                set_general(cpu, d, integer);
            }
            integer.is_some()
        }
        _ => false,
    }
}
