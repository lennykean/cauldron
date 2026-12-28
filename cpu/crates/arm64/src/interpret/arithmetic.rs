//! Instructions that calculate with general registers.
//!
//! The constant parameters are bits of the instruction. They are known when the
//! dispatcher has looked at the upper 11 bits.

use super::word::Word;
use crate::Cpu;
use crate::decode::{bit, bits, condition_holds, extend, logical_pattern, signed_bits};

pub const AND: u32 = 0;
pub const OR: u32 = 1;
pub const XOR: u32 = 2;
/// Like `AND`, and sets the flags.
pub const ANDS: u32 = 3;

/// The fields that nearly all instructions have in the same place.
#[inline(always)]
pub fn d(i: u32) -> u32 {
    bits(i, 4, 0)
}
#[inline(always)]
pub fn n(i: u32) -> u32 {
    bits(i, 9, 5)
}
#[inline(always)]
pub fn m(i: u32) -> u32 {
    bits(i, 20, 16)
}
#[inline(always)]
pub fn a(i: u32) -> u32 {
    bits(i, 14, 10)
}

// --- With a constant ----------------------------------------------------------------

/// `add` `sub` `adds` `subs`: a register that can be the stack pointer, and 12 bits, which
/// can be shifted.
#[inline(always)]
pub fn add_immediate<W: Word, const SUB: bool, const FLAGS: bool, const SHIFT: u32>(
    cpu: &mut Cpu,
    i: u32,
) {
    let immediate = W::from_u64((bits(i, 21, 10) << SHIFT) as u64);
    let left = W::get_sp(cpu, n(i));
    if FLAGS {
        let (result, flags) =
            if SUB { left.sub_flags(immediate) } else { left.add_flags(immediate) };
        cpu.nzcv = flags;
        result.set(cpu, d(i));
    } else {
        let result = if SUB { left.sub(immediate) } else { left.add(immediate) };
        result.set_sp(cpu, d(i));
    }
}

/// `and` `orr` `eor` `ands` with a pattern of ones. False if there is no such pattern.
#[inline(always)]
pub fn logical_immediate<W: Word, const OP: u32>(cpu: &mut Cpu, i: u32) -> bool {
    let pattern = logical_pattern(bits(i, 22, 22), bits(i, 21, 16), bits(i, 15, 10));
    let result = logic::<W, OP>(W::get(cpu, n(i)), W::from_u64(pattern));
    if pattern == 0 {
        return false;
    }
    if OP == ANDS {
        cpu.nzcv = result.logic_flags();
        result.set(cpu, d(i));
    } else {
        result.set_sp(cpu, d(i));
    }
    true
}

#[inline(always)]
fn logic<W: Word, const OP: u32>(left: W, right: W) -> W {
    match OP {
        OR => left.or(right),
        XOR => left.xor(right),
        _ => left.and(right),
    }
}

/// `movz`, and `movn` with `NOT`.
#[inline(always)]
pub fn move_wide<W: Word, const NOT: bool>(cpu: &mut Cpu, i: u32) {
    let value = W::from_u64((bits(i, 20, 5) as u64) << (16 * bits(i, 22, 21)));
    (if NOT { value.not() } else { value }).set(cpu, d(i));
}

/// `movk`: changes 16 bits, and keeps the rest.
#[inline(always)]
pub fn move_keep<W: Word>(cpu: &mut Cpu, i: u32) {
    let shift = 16 * bits(i, 22, 21);
    let old = W::get(cpu, d(i)).to_u64();
    W::from_u64(old & !(0xFFFF << shift) | (bits(i, 20, 5) as u64) << shift).set(cpu, d(i));
}

/// `adr`, and `adrp` with `PAGE`.
#[inline(always)]
pub fn address<const PAGE: bool>(cpu: &mut Cpu, i: u32, pc: u64) {
    let offset = (signed_bits(i, 23, 5) << 2) as i64 | bits(i, 30, 29) as i64;
    let result = if PAGE {
        (pc & !0xFFF).wrapping_add((offset << 12) as u64)
    } else {
        pc.wrapping_add(offset as u64)
    };
    result.set(cpu, d(i));
}

/// `ubfm`, and `sbfm` with `SIGNED`: takes bits out of a register, or moves its lowest
/// bits up. Most shifts by a constant are this instruction.
#[inline(always)]
pub fn bit_field<W: Word, const SIGNED: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let (rotate, last) = (bits(i, 21, 16), bits(i, 15, 10));
    if last >= W::BITS {
        return false;
    }
    let (up, down) = field_shifts::<W>(rotate, last);
    let value = W::get(cpu, n(i)).shl(up);
    (if SIGNED { value.sar(down) } else { value.shr(down) }).set(cpu, d(i));
    true
}

/// `bfm`: like `ubfm`, but keeps the bits of the target around them.
#[inline(always)]
pub fn bit_field_insert<W: Word>(cpu: &mut Cpu, i: u32) -> bool {
    let (rotate, last) = (bits(i, 21, 16), bits(i, 15, 10));
    if last >= W::BITS {
        return false;
    }
    let (up, down) = field_shifts::<W>(rotate, last);
    let mask = W::ONES.shl(up).shr(down);
    let value = W::get(cpu, n(i)).shl(up).shr(down);
    W::get(cpu, d(i)).and(mask.not()).or(value).set(cpu, d(i));
    true
}

/// How far to shift up and then down again. If `last >= rotate`, the field goes to the
/// bottom of the result. Otherwise it goes up, and modulo the width it is one formula.
#[inline(always)]
fn field_shifts<W: Word>(rotate: u32, last: u32) -> (u32, u32) {
    let up = W::BITS - 1 - last;
    (up, rotate.wrapping_add(up) & (W::BITS - 1))
}

/// `extr`: the middle of two registers. With twice the same one, a rotation.
#[inline(always)]
pub fn extract<W: Word>(cpu: &mut Cpu, i: u32) -> bool {
    let lowest = bits(i, 15, 10);
    if lowest >= W::BITS {
        return false;
    }
    let (high, low) = (W::get(cpu, n(i)), W::get(cpu, m(i)));
    // Shifting by the whole width in one step does nothing, but has to give 0.
    high.shl(1).shl(W::BITS - 1 - lowest).or(low.shr(lowest)).set(cpu, d(i));
    true
}

// --- With registers -----------------------------------------------------------------

/// The last operand of many instructions: a register, shifted by a constant. `LSL` says
/// that it is a shift to the left, by far the most common one.
#[inline(always)]
fn shifted<W: Word, const LSL: bool>(cpu: &Cpu, i: u32) -> W {
    let (value, count) = (W::get(cpu, m(i)), bits(i, 15, 10));
    if LSL {
        return value.shl(count);
    }
    match bits(i, 23, 22) {
        0 => value.shl(count),
        1 => value.shr(count),
        2 => value.sar(count),
        _ => value.ror(count),
    }
}

/// `and` `orr` `eor` `ands`, and `bic` `orn` `eon` `bics` with `NOT`.
#[inline(always)]
pub fn logical<W: Word, const OP: u32, const NOT: bool, const LSL: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    if W::BITS == 32 && bit(i, 15) {
        return false;
    }
    let right = shifted::<W, LSL>(cpu, i);
    let right = if NOT { right.not() } else { right };
    let result = logic::<W, OP>(W::get(cpu, n(i)), right);
    if OP == ANDS {
        cpu.nzcv = result.logic_flags();
    }
    result.set(cpu, d(i));
    true
}

/// `add` `sub` `adds` `subs` with a shifted register.
#[inline(always)]
pub fn add_shifted<W: Word, const SUB: bool, const FLAGS: bool, const LSL: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    if W::BITS == 32 && bit(i, 15) {
        return false;
    }
    let (left, right) = (W::get(cpu, n(i)), shifted::<W, LSL>(cpu, i));
    add::<W, SUB, FLAGS>(cpu, left, right).set(cpu, d(i));
    true
}

#[inline(always)]
fn add<W: Word, const SUB: bool, const FLAGS: bool>(cpu: &mut Cpu, left: W, right: W) -> W {
    if FLAGS {
        let (result, flags) = if SUB { left.sub_flags(right) } else { left.add_flags(right) };
        cpu.nzcv = flags;
        result
    } else if SUB {
        left.sub(right)
    } else {
        left.add(right)
    }
}

/// `add` `sub` `adds` `subs` with a part of a register, such as `add x0, sp, w1, sxtw #2`.
#[inline(always)]
pub fn add_extended<W: Word, const SUB: bool, const FLAGS: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let shift = bits(i, 12, 10);
    if shift > 4 {
        return false;
    }
    let right = W::from_u64(extend(u64::get(cpu, m(i)), bits(i, 15, 13), shift));
    let left = W::get_sp(cpu, n(i));
    let result = add::<W, SUB, FLAGS>(cpu, left, right);
    if FLAGS {
        result.set(cpu, d(i))
    } else {
        result.set_sp(cpu, d(i))
    }
    true
}

/// `adc` `sbc` `adcs` `sbcs`, and in the same place `rmif` and `setf8`.
#[inline(always)]
pub fn add_with_carry<W: Word, const SUB: bool, const FLAGS: bool>(cpu: &mut Cpu, i: u32) -> bool {
    if bits(i, 15, 10) != 0 {
        return !SUB && FLAGS && set_flags::<W>(cpu, i);
    }
    let right = W::get(cpu, m(i));
    let right = if SUB { right.not() } else { right };
    let (result, flags) = W::get(cpu, n(i)).carry_flags(right, bit(cpu.nzcv, 29));
    if FLAGS {
        cpu.nzcv = flags;
    }
    result.set(cpu, d(i));
    true
}

/// `rmif` `setf8` `setf16`: sets flags from bits of a register (FEAT_FlagM).
#[cold]
fn set_flags<W: Word>(cpu: &mut Cpu, i: u32) -> bool {
    let value = u64::get(cpu, n(i));
    if W::BITS == 64 && bits(i, 14, 10) == 1 && !bit(i, 4) {
        let mask = bits(i, 3, 0) << 28;
        let bits = (value.rotate_right(bits(i, 20, 15)) as u32) << 28;
        cpu.nzcv = cpu.nzcv & !mask | bits & mask;
        return true;
    }
    if W::BITS == 32 && bits(i, 20, 15) == 0 && bits(i, 13, 10) == 2 && bits(i, 4, 0) == 13 {
        let size = if bit(i, 14) { 16 } else { 8 };
        let value = (value as u32) << (32 - size);
        let overflow = (u64::get(cpu, n(i)) >> size) as u32 ^ value >> 31;
        cpu.nzcv = cpu.nzcv & 1 << 29
            | value & 1 << 31
            | ((value == 0) as u32) << 30
            | (overflow & 1) << 28;
        return true;
    }
    false
}

/// `ccmp`, and `ccmn` without `SUB`: compares if a condition is true, and otherwise sets
/// the flags to a constant.
#[inline(always)]
pub fn compare_if<W: Word, const SUB: bool>(cpu: &mut Cpu, i: u32) -> bool {
    if bit(i, 10) || bit(i, 4) {
        return false;
    }
    if !condition_holds(bits(i, 15, 12), cpu.nzcv) {
        cpu.nzcv = bits(i, 3, 0) << 28;
        return true;
    }
    let right = if bit(i, 11) { W::from_u64(m(i) as u64) } else { W::get(cpu, m(i)) };
    let left = W::get(cpu, n(i));
    add::<W, SUB, true>(cpu, left, right);
    true
}

/// `csel` `csinc`, and `csinv` `csneg` with `NOT`.
#[inline(always)]
pub fn select<W: Word, const NOT: bool>(cpu: &mut Cpu, i: u32) -> bool {
    if bit(i, 11) {
        return false;
    }
    let (left, right) = (W::get(cpu, n(i)), W::get(cpu, m(i)));
    let right = if NOT { right.not() } else { right };
    let right = right.add(W::from_u64(bits(i, 10, 10) as u64));
    let is_true = condition_holds(bits(i, 15, 12), cpu.nzcv);
    (if is_true { left } else { right }).set(cpu, d(i));
    true
}

/// `madd`, and `msub` if bit 15 is set.
#[inline(always)]
pub fn multiply<W: Word>(cpu: &mut Cpu, i: u32) {
    let product = W::get(cpu, n(i)).mul(W::get(cpu, m(i)));
    let base = W::get(cpu, a(i));
    (if bit(i, 15) { base.sub(product) } else { base.add(product) }).set(cpu, d(i));
}

/// `smaddl` `umaddl` `smsubl` `umsubl`: 32 bits times 32 bits.
#[inline(always)]
pub fn multiply_long<const SIGNED: bool>(cpu: &mut Cpu, i: u32) {
    let (left, right) = (u32::get(cpu, n(i)), u32::get(cpu, m(i)));
    let product = if SIGNED {
        (left as i32 as i64 * right as i32 as i64) as u64
    } else {
        left as u64 * right as u64
    };
    let base = u64::get(cpu, a(i));
    (if bit(i, 15) { base.sub(product) } else { base.add(product) }).set(cpu, d(i));
}

/// `smulh` `umulh`: the upper half of 64 bits times 64 bits.
#[inline(always)]
pub fn multiply_high<const SIGNED: bool>(cpu: &mut Cpu, i: u32) -> bool {
    if bit(i, 15) {
        return false;
    }
    let (left, right) = (u64::get(cpu, n(i)), u64::get(cpu, m(i)));
    let high = if SIGNED {
        (left as i64 as i128 * right as i64 as i128 >> 64) as u64
    } else {
        (left as u128 * right as u128 >> 64) as u64
    };
    high.set(cpu, d(i));
    true
}

/// `udiv` `sdiv` `lslv` `lsrv` `asrv` `rorv` `crc32*`
#[inline(always)]
pub fn two_sources<W: Word, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let (left, right) = (W::get(cpu, n(i)), W::get(cpu, m(i)));
    let count = right.to_u64() as u32;
    let result = match bits(i, 15, 10) {
        0b000010 => left.unsigned_div(right),
        0b000011 => left.signed_div(right),
        0b001000 => left.shl(count),
        0b001001 => left.shr(count),
        0b001010 => left.sar(count),
        0b001011 => left.ror(count),
        // Only the form for 64 bits takes an `x` register.
        0b010000..=0b010111 if !FAST && (bits(i, 11, 10) == 3) == (W::BITS == 64) => {
            let bytes = 1 << bits(i, 11, 10);
            W::from_u64(crc32(left.to_u64() as u32, right.to_u64(), bytes, bit(i, 12)) as u64)
        }
        _ => return false,
    };
    result.set(cpu, d(i));
    true
}

/// The checksum of a few more bytes. `castagnoli` selects the other polynomial.
#[inline(never)]
fn crc32(crc: u32, value: u64, bytes: u32, castagnoli: bool) -> u32 {
    const fn table(polynomial: u32) -> [u32; 256] {
        let mut table = [0; 256];
        let mut i = 0;
        while i < 256 {
            let mut crc = i as u32;
            let mut bit = 0;
            while bit < 8 {
                crc = crc >> 1 ^ if crc & 1 != 0 { polynomial } else { 0 };
                bit += 1;
            }
            table[i] = crc;
            i += 1;
        }
        table
    }
    static TABLES: [[u32; 256]; 2] = [table(0xEDB8_8320), table(0x82F6_3B78)];
    let table = &TABLES[castagnoli as usize];
    (0..bytes).fold(crc, |crc, i| crc >> 8 ^ table[(crc as u8 ^ (value >> (8 * i)) as u8) as usize])
}

/// `rbit` `rev16` `rev32` `rev` `clz` `cls`
#[inline(always)]
pub fn one_source<W: Word>(cpu: &mut Cpu, i: u32) -> bool {
    let value = W::get(cpu, n(i));
    let swap = |value: W, unit: u64| {
        // Swaps the bytes of each unit, by swapping all and putting the units back.
        let odd = |unit: u32, value: W| {
            let mask =
                W::from_u64(if unit == 8 { 0x00FF_00FF_00FF_00FF } else { 0x0000_FFFF_0000_FFFF });
            value.shr(unit).and(mask).or(value.and(mask).shl(unit))
        };
        let pairs = odd(8, value);
        if unit == 2 { pairs } else { odd(16, pairs) }
    };
    let result = match bits(i, 20, 10) {
        0 => value.reverse_bits(),
        1 => swap(value, 2),
        2 if W::BITS == 64 => swap(value, 4),
        2 => value.swap_bytes(),
        3 if W::BITS == 64 => value.swap_bytes(),
        4 => W::from_u64(value.leading_zeros() as u64),
        // How many bits after the first are the same as the first.
        5 => {
            let changes = value.xor(value.sar(1));
            W::from_u64(changes.leading_zeros() as u64 - 1)
        }
        _ => return false,
    };
    result.set(cpu, d(i));
    true
}
