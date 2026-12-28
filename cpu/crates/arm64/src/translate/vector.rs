//! Floating point and SIMD, with their loads and stores.
//!
//! The results are the same to the bit as in the interpreter, which was compared with a real
//! CPU. wasm does not say what a NaN looks like, and knows nothing of the flags in FPSR. So a
//! rule computes the usual result, and checks whether it is one: a NaN, an infinity or a
//! saturated number is rare, and then the interpreter runs the instruction, see [`run`]. It
//! also runs everything that wasm has no instructions for. That is still faster than to leave
//! translated code, because no registers have to be stored.
//!
//! FPCR and the flag for inexact results belong to the [`MODE`]: translated code only runs if
//! numbers are rounded as usual, and something was inexact before. So no rule has to look at
//! them.
//!
//! **What is missing in FPSR:** translated code does not note that a tiny result was inexact
//! (UFC), or that a comparison got a NaN (IOC). Hardly any program reads these flags.
//!
//! - `loads.rs`: loads and stores.
//! - `scalar.rs`: calculations with one number.
//! - `floats.rs`: the same for all lanes of a register.
//! - `integer.rs`, `shift.rs`: integers in all lanes.
//! - `arrange.rs`: everything that only moves lanes around, and constants.

mod arrange;
mod floats;
mod integer;
mod loads;
mod scalar;
mod shift;

use super::{Rule, V};
use crate::decode::{bit, bits};
use crate::{Cpu, interpret};
use core::mem::offset_of;
use guest::Exit;
use translate::{Builder, Helper, Mode, Value};
use wasm::Type::{F32, F64, V128};
use wasm::{Op, op};

/// The rule for an instruction with 111 or 110 in bits 27 to 25.
pub fn rule(i: u32) -> Option<Rule> {
    if !bit(i, 25) {
        return loads::rule(i);
    }
    if !exists(i) {
        return None;
    }
    let has_constant = bit(i, 24);
    if !bit(i, 30) && bit(i, 28) {
        return Some(if has_constant { scalar::three_sources } else { scalar::rule(i) });
    }
    // The rest is for all lanes, or with 1 in bit 28 for a single one.
    Some(match (has_constant, bit(i, 21), bits(i, 11, 10)) {
        (true, _, 0b01 | 0b11) if bits(i, 22, 19) == 0 => arrange::constant,
        (true, _, 0b01 | 0b11) => shift::by_constant,
        (true, ..) => integer::by_lane,
        (false, true, 0b01 | 0b11) if bits(i, 15, 14) == 3 => floats::three_same,
        (false, true, 0b01 | 0b11) => integer::three_same,
        (false, true, 0b00) => integer::three_different,
        (false, true, _) if bit(i, 20) => integer::across,
        (false, true, _) => integer::one_source,
        (false, false, 0b01 | 0b11) if bit(i, 15) => integer::later,
        (false, false, 0b01 | 0b11) => arrange::copy,
        (false, false, _) if bit(i, 29) => arrange::extract,
        (false, false, 0b10) => arrange::permute,
        (false, false, _) => arrange::look_up,
    })
}

/// Does the interpreter know this calculation? Then every rule can rely on that.
fn exists(i: u32) -> bool {
    interpret::execute(&mut Cpu::default(), i) == Exit::Lookup
}

// --- The usual mode -----------------------------------------------------------------------------

/// The flag for inexact results in FPSR.
const INEXACT: u32 = 1 << 4;
/// The flag for saturated results.
const SATURATED: u32 = 1 << 27;

/// FPCR is 0, and the flag for inexact results is set. FPSR is right behind FPCR.
pub const MODE: Mode = Mode {
    offset: offset_of!(Cpu, fpcr) as u32,
    mask: (INEXACT as u64) << 32 | u32::MAX as u64,
    usual: (INEXACT as u64) << 32,
};

const _: () = assert!(offset_of!(Cpu, fpsr) == offset_of!(Cpu, fpcr) + 4);

/// How many times the interpreter runs hot code to find out if anything in it is inexact.
const PATIENCE: u32 = 1000;

/// Nearly every program that calculates gets an inexact result soon. If not, translated code
/// has to run some time, too. Then the flag is set although nothing was inexact. A program can
/// only notice after a lot of exact work without a pause, and has to look for it.
pub fn is_unusual(cpu: &mut Cpu) {
    if cpu.fpcr != 0 || cpu.fpsr & INEXACT != 0 {
        return;
    }
    cpu.exact_runs += 1;
    if cpu.exact_runs > PATIENCE {
        cpu.fpsr |= INEXACT;
        cpu.exact_runs = 0;
    }
}

// --- Help from the interpreter ----------------------------------------------------------------------

/// The place of the function below in `HELPERS`.
const ASSIST: usize = 1;
pub const ASSIST_HELPER: Helper = Helper::assist("arm64_vector");

/// The registers of an instruction for [`run`]. It does not matter which ones it really uses.
const N: u32 = 1;
const M: u32 = 2;
/// `a`, or `d` if that is also an operand.
const THIRD: u32 = 3;
/// `d` if it is only the result.
const D: u32 = 0;

/// Runs a vector instruction with these values in the registers above, and returns what its
/// target holds then. Sets flags in FPSR.
#[cfg(target_family = "wasm")]
fn run(cpu: &mut Cpu, i: u32, operands: [u128; 3]) -> u128 {
    let (pc, x, v) = (cpu.control.pc, cpu.x[D as usize], *cpu.v.first_chunk::<4>().unwrap());
    cpu.v[N as usize..][..3].copy_from_slice(&operands);
    let exit = interpret::execute(cpu, i);
    assert!(exit == Exit::Lookup, "{i:08x} is not for this");
    let is_general = is_to_general(i);
    let result = if is_general { cpu.x[D as usize] as u128 } else { cpu.v[d(i) as usize] };
    (cpu.control.pc, cpu.x[D as usize]) = (pc, x);
    cpu.v[..4].copy_from_slice(&v);
    result
}

/// Does it convert a number to an integer in a general register?
#[cfg(target_family = "wasm")]
fn is_to_general(i: u32) -> bool {
    let has_general = bits(i, 30, 24) == 0b0011110 && (!bit(i, 21) || bits(i, 15, 10) == 0);
    has_general && !bit(i, 17)
}

#[cfg(target_family = "wasm")]
#[unsafe(no_mangle)]
#[expect(improper_ctypes_definitions, reason = "translated code is wasm, too")]
extern "C" fn arm64_vector(
    cpu: &mut Cpu,
    i: u32,
    n: core::arch::wasm32::v128,
    m: core::arch::wasm32::v128,
    third: core::arch::wasm32::v128,
) -> core::arch::wasm32::v128 {
    use core::mem::transmute;
    unsafe { transmute(run(cpu, i, [transmute(n), transmute(m), transmute(third)])) }
}

/// The instruction for [`run`] with one operand, `n`.
fn with_n(i: u32) -> u32 {
    i & !(0x1F << 5 | 0x1F) | N << 5 | D
}

/// With the operands `n` and `m`.
fn with_nm(i: u32) -> u32 {
    let field = if has_short_field(i) { 0xF << 16 } else { 0x1F << 16 };
    with_n(i) & !field | M << 16
}

/// With `n`, `m` and `a`, for FMADD.
fn with_nma(i: u32) -> u32 {
    with_nm(i) & !(0x1F << 10) | THIRD << 10
}

/// `d` is the third operand.
fn with_d(i: u32) -> u32 {
    i & !0x1F | THIRD
}

/// The interpreter does all of it, with the operands `n` and `d`.
fn by_interpreter(b: &mut Builder, i: u32) {
    let (x, old, zero) = (get_vector(b, n(i)), get_vector(b, d(i)), b.v128(0));
    let result = b.assist(ASSIST, V128, with_d(with_n(i)), &[x, zero, old]);
    set_vector(b, d(i), true, result);
}

/// The same with `n`, `m` and `d`.
fn all_by_interpreter(b: &mut Builder, i: u32) {
    let operands = [n(i), m(i), d(i)].map(|number| get_vector(b, number));
    let result = b.assist(ASSIST, V128, with_d(with_nm(i)), &operands);
    set_vector(b, d(i), true, result);
}

// --- What many rules need ---------------------------------------------------------------------------

/// Which instruction does something, for lanes of 8, 16, 32 and 64 bits.
type Lanes<const N: usize = 4> = [Op; N];

fn n(i: u32) -> u32 {
    bits(i, 9, 5)
}
fn m(i: u32) -> u32 {
    if has_short_field(i) { bits(i, 19, 16) } else { bits(i, 20, 16) }
}
fn d(i: u32) -> u32 {
    bits(i, 4, 0)
}

/// If the second operand is one lane with 16 bits, the number of the lane also takes the first
/// bit of the register's number.
fn has_short_field(i: u32) -> bool {
    bits(i, 27, 24) == 0b1111 && bit(i, 30) >= bit(i, 28) && !bit(i, 10) && bits(i, 23, 22) == 1
}

/// Does a SIMD instruction use the whole register? Otherwise, it uses the lower half, or a
/// single lane.
fn is_full(i: u32) -> bool {
    bit(i, 30) && !is_single(i)
}

fn is_single(i: u32) -> bool {
    bit(i, 28)
}

/// Sets everything to 0 that a SIMD instruction does not use.
fn used(b: &mut Builder, i: u32, size: u32, value: Value) -> Value {
    if is_single(i) && size < 3 {
        arrange::lowest(b, value, size)
    } else if is_full(i) {
        value
    } else {
        half(b, value)
    }
}

/// Writes the result of an instruction with lanes of one size.
fn set_lanes(b: &mut Builder, i: u32, size: u32, value: Value) {
    let value = used(b, i, size, value);
    set_vector(b, d(i), true, value);
}

fn get_vector(b: &mut Builder, number: u32) -> Value {
    b.get(V + number as usize)
}

/// Writes a register. If the value is only for the lower half, the upper one becomes 0.
fn set_vector(b: &mut Builder, number: u32, is_full: bool, value: Value) {
    let value = if is_full { value } else { half(b, value) };
    b.set(V + number as usize, value);
}

/// The lower half of a vector, with zeros above.
fn half(b: &mut Builder, value: Value) -> Value {
    if is_half(b, value, 4) {
        return value;
    }
    if let Some(bits) = b.wide_constant(value) {
        return b.v128(bits & u64::MAX as u128);
    }
    arrange::gather(b, &[value], arrange::LOWER_HALF)
}

/// Is the upper half certainly 0? Looks at calculations up to some depth.
fn is_half(b: &Builder, value: Value, depth: u32) -> bool {
    if let Some(bits) = b.wide_constant(value) {
        return bits >> 64 == 0;
    }
    if let Some((_, other, lanes)) = b.as_shuffle(value) {
        // The upper half comes from a zero.
        return b.wide_constant(other) == Some(0)
            && (8..16).all(|byte| lanes >> (8 * byte) & 0xFF >= 16);
    }
    let Some((origin, operands)) = b.origin(value) else { return false };
    match origin {
        op::V128_LOAD64_ZERO | op::V128_LOAD32_ZERO => true,
        op::I8X16_SWIZZLE => b
            .wide_constant(operands[1])
            .is_some_and(|order| (8..16).all(|byte| order >> (8 * byte) & 0xFF >= 16)),
        // These only write to lane 0 here if the rest is a zero.
        op::F64X2_REPLACE_LANE | op::I64X2_REPLACE_LANE => {
            b.lane_of(value) == 0 && depth > 0 && is_half(b, operands[0], depth - 1)
        }
        op::F32X4_REPLACE_LANE | op::I32X4_REPLACE_LANE => {
            b.lane_of(value) < 2 && depth > 0 && is_half(b, operands[0], depth - 1)
        }
        op::V128_AND => depth > 0 && operands[..2].iter().any(|x| is_half(b, *x, depth - 1)),
        op::V128_OR
        | op::V128_XOR
        | op::I8X16_ADD
        | op::I16X8_ADD
        | op::I32X4_ADD
        | op::I64X2_ADD
        | op::I8X16_SUB
        | op::I16X8_SUB
        | op::I32X4_SUB
        | op::I64X2_SUB => depth > 0 && operands[..2].iter().all(|x| is_half(b, *x, depth - 1)),
        op::V128_ANDNOT
        | op::I8X16_POPCNT
        | op::I8X16_SHR_U
        | op::I16X8_SHR_U
        | op::I32X4_SHR_U
        | op::I64X2_SHR_U
        | op::I8X16_SHL
        | op::I16X8_SHL
        | op::I32X4_SHL
        | op::I64X2_SHL => depth > 0 && is_half(b, operands[0], depth - 1),
        _ => false,
    }
}

/// A vector where all lanes have the same bits.
fn all_lanes(b: &mut Builder, size: u32, value: u64) -> Value {
    let bits = 8 << size;
    let lane = value as u128 & (u64::MAX >> (64 - bits)) as u128;
    let all = (0..128 / bits).fold(0, |all, _| if bits == 128 { lane } else { all << bits | lane });
    b.v128(all)
}

/// The lowest lane of a vector register, as an `f64` or an `f32`.
fn get_float(b: &mut Builder, number: u32, is_double: bool) -> Value {
    let vector = get_vector(b, number);
    float_lane(b, vector, is_double, 0)
}

fn float_lane(b: &mut Builder, vector: Value, is_double: bool, lane: u8) -> Value {
    let extract = if is_double { op::F64X2_EXTRACT_LANE } else { op::F32X4_EXTRACT_LANE };
    b.lane_op(extract, lane, &[vector])
}

/// Writes the lowest lane. The rest of the register becomes 0.
fn set_float(b: &mut Builder, number: u32, value: Value) {
    let replace = match b.type_of(value) {
        F64 => op::F64X2_REPLACE_LANE,
        F32 => op::F32X4_REPLACE_LANE,
        ty => unreachable!("{ty:?}"),
    };
    let zero = b.v128(0);
    let vector = b.lane_op(replace, 0, &[zero, value]);
    b.set(V + number as usize, vector);
}

/// Writes an integer into the lowest lane. The rest of the register becomes 0.
fn set_integer(b: &mut Builder, number: u32, value: Value) {
    let is_64 = b.type_of(value) == wasm::Type::I64;
    let replace = if is_64 { op::I64X2_REPLACE_LANE } else { op::I32X4_REPLACE_LANE };
    let zero = b.v128(0);
    let vector = b.lane_op(replace, 0, &[zero, value]);
    b.set(V + number as usize, vector);
}

/// Notes in FPSR that a result was saturated, if that made it different.
fn note_saturation(b: &mut Builder, result: Value, unlimited: Value) {
    let different = b.op(op::V128_XOR, &[result, unlimited]);
    let is_different = b.op(op::V128_ANY_TRUE, &[different]);
    let flag = b.shl_by(is_different, SATURATED.trailing_zeros());
    let old = b.load_state(op::I32_LOAD, offset_of!(Cpu, fpsr));
    let new = b.or(old, flag);
    b.store_state(op::I32_STORE, offset_of!(Cpu, fpsr), new);
}

/// A result of wasm's own floating point, as one number or as lanes. If it is a NaN, wasm may
/// return any NaN. With `--cfg strange_nans`, this really does, so that tests notice if one
/// gets into a register.
fn from_host(b: &mut Builder, is_double: bool, result: Value) -> Value {
    if !cfg!(strange_nans) {
        return result;
    }
    // The interpreter has other ones.
    let (double, single) = (0xFFF0_0000_0000_0036, 0xFF80_0036);
    match b.type_of(result) {
        F64 => {
            let (is_nan, strange) = (b.op(op::F64_NE, &[result, result]), f64::from_bits(double));
            let strange = b.f64(strange);
            b.select(is_nan, strange, result)
        }
        F32 => {
            let (is_nan, strange) = (b.op(op::F32_NE, &[result, result]), f32::from_bits(single));
            let strange = b.f32(strange);
            b.select(is_nan, strange, result)
        }
        _ => {
            let differs = if is_double { op::F64X2_NE } else { op::F32X4_NE };
            let is_nan = b.op(differs, &[result, result]);
            let strange = if is_double { double } else { single as u64 };
            let strange = all_lanes(b, 2 + is_double as u32, strange);
            b.op(op::V128_BITSELECT, &[strange, result, is_nan])
        }
    }
}
