//! Calculating with general registers.

use super::flags::{self, condition};
use super::{Rule, get, get_sp, set, set_sp};
use crate::decode::{bit, bits, logical_immediate, signed_bits};
use translate::{Builder, Value};
use wasm::Type::I64;
use wasm::op;

/// Most instructions exist for 64 and 32 bits.
fn is_64(i: u32) -> bool {
    bit(i, 31)
}
fn width(i: u32) -> u32 {
    if is_64(i) { 64 } else { 32 }
}
fn d(i: u32) -> u32 {
    bits(i, 4, 0)
}
fn n(i: u32) -> u32 {
    bits(i, 9, 5)
}
fn m(i: u32) -> u32 {
    bits(i, 20, 16)
}
fn a(i: u32) -> u32 {
    bits(i, 14, 10)
}

// --- With a constant -------------------------------------------------------------------------

/// Instructions with 100 in bits 28 to 26.
pub fn constant_rule(i: u32) -> Option<Rule> {
    // Shifts by 32 or more do not exist for 32 bits.
    let is_narrow = is_64(i) || bits(i, 21, 21) == 0 && bits(i, 15, 15) == 0;
    Some(match bits(i, 25, 23) {
        0b000 | 0b001 => address,
        0b010 => add_constant,
        0b100 if logical_constant(i).is_some() => logic_constant,
        0b101 if bits(i, 30, 29) != 1 && (is_64(i) || !bit(i, 22)) => move_wide,
        0b110 if bit(i, 31) == bit(i, 22) && is_narrow && bits(i, 30, 29) != 3 => {
            if bits(i, 30, 29) == 1 { insert_bits } else { extract_bits }
        }
        0b111 if bit(i, 31) == bit(i, 22) && is_narrow && bits(i, 30, 29) == 0 && !bit(i, 21) => {
            extract
        }
        _ => return None,
    })
}

/// `adr` `adrp`
fn address(b: &mut Builder, i: u32, pc: u32) {
    let offset = (signed_bits(i, 23, 5) << 2) as i64 | bits(i, 30, 29) as i64;
    let pc = pc as i64;
    let result = if is_64(i) { (pc & !0xFFF) + (offset << 12) } else { pc + offset };
    let result = b.i64(result);
    set(b, d(i), result);
}

/// `add` `sub` `adds` `subs` with 12 bits
fn add_constant(b: &mut Builder, i: u32, _: u32) {
    let constant = (bits(i, 21, 10) << if bit(i, 22) { 12 } else { 0 }) as i64;
    let left = get_sp(b, n(i), is_64(i));
    let right = b.like(left, constant);
    add_or_subtract(b, i, left, right, true);
}

/// Does what bits 30 and 29 say. Without flags, the target can be the stack pointer.
fn add_or_subtract(b: &mut Builder, i: u32, left: Value, right: Value, can_be_sp: bool) {
    let result = match (bit(i, 30), bit(i, 29)) {
        (false, false) => b.add(left, right),
        (true, false) => b.sub(left, right),
        (false, true) => flags::add(b, left, right),
        (true, true) => flags::subtract(b, left, right),
    };
    if can_be_sp && !bit(i, 29) {
        set_sp(b, d(i), result);
    } else {
        set(b, d(i), result);
    }
}

fn logical_constant(i: u32) -> Option<u64> {
    logical_immediate(bits(i, 22, 22), bits(i, 21, 16), bits(i, 15, 10), is_64(i))
}

/// `and` `orr` `eor` `ands` with a pattern of ones
fn logic_constant(b: &mut Builder, i: u32, _: u32) {
    let left = get(b, n(i), is_64(i));
    let right = b.like(left, logical_constant(i).unwrap_or(0) as i64);
    let result = logic(b, i, left, right);
    if bits(i, 30, 29) == 3 {
        set(b, d(i), result);
    } else {
        set_sp(b, d(i), result);
    }
}

/// Does what bits 30 and 29 say.
fn logic(b: &mut Builder, i: u32, left: Value, right: Value) -> Value {
    match bits(i, 30, 29) {
        0 => b.and(left, right),
        1 => b.or(left, right),
        2 => b.xor(left, right),
        _ => {
            let result = b.and(left, right);
            flags::logic(b, result);
            result
        }
    }
}

/// `movz` `movn` `movk`
fn move_wide(b: &mut Builder, i: u32, _: u32) {
    let shift = 16 * bits(i, 22, 21);
    let value = (bits(i, 20, 5) as i64) << shift;
    let result = match bits(i, 30, 29) {
        0 if is_64(i) => b.i64(!value),
        0 => b.i32(!value as i32),
        2 => b.i64(value),
        _ => {
            let old = get(b, d(i), is_64(i));
            let (mask, value) = (b.like(old, !(0xFFFF << shift)), b.like(old, value));
            let kept = b.and(old, mask);
            b.or(kept, value)
        }
    };
    set(b, d(i), result);
}

/// The lowest `count` bits.
fn ones(count: u32) -> i64 {
    (u64::MAX >> (64 - count)) as i64
}

/// `ubfm` `sbfm`, which are most shifts and conversions
fn extract_bits(b: &mut Builder, i: u32, _: u32) {
    let (rotate, last, width) = (bits(i, 21, 16), bits(i, 15, 10), width(i));
    let is_signed = bits(i, 30, 29) == 0;
    let value = get(b, n(i), is_64(i));
    let result = if last >= rotate {
        // Takes bits out of the middle.
        let count = last - rotate + 1;
        if is_signed {
            if last == width - 1 {
                b.shr_s_by(value, rotate)
            } else {
                let value = b.shr_u_by(value, rotate);
                sign_extend(b, value, count, width)
            }
        } else {
            let value = b.shr_u_by(value, rotate);
            if last == width - 1 {
                value
            } else {
                let mask = b.like(value, ones(count));
                b.and(value, mask)
            }
        }
    } else {
        // Moves the lowest bits up.
        let (count, up) = (last + 1, width - rotate);
        let value = if is_signed {
            sign_extend(b, value, count, width)
        } else if count + up == width {
            value
        } else {
            let mask = b.like(value, ones(count));
            b.and(value, mask)
        };
        b.shl_by(value, up)
    };
    set(b, d(i), result);
}

/// Fills everything above the lowest `count` bits with the highest one of them.
fn sign_extend(b: &mut Builder, value: Value, count: u32, width: u32) -> Value {
    let is_64 = width == 64;
    match count {
        8 => b.op(if is_64 { op::I64_EXTEND8_S } else { op::I32_EXTEND8_S }, &[value]),
        16 => b.op(if is_64 { op::I64_EXTEND16_S } else { op::I32_EXTEND16_S }, &[value]),
        32 if is_64 => {
            let low = b.wrap(value);
            b.extend_s(low)
        }
        _ => {
            let value = b.shl_by(value, width - count);
            b.shr_s_by(value, width - count)
        }
    }
}

/// `bfm`: like `ubfm`, but keeps the bits of the target around them
fn insert_bits(b: &mut Builder, i: u32, _: u32) {
    let (rotate, last) = (bits(i, 21, 16), bits(i, 15, 10));
    let (value, old) = (get(b, n(i), is_64(i)), get(b, d(i), is_64(i)));
    let (count, up) =
        if last >= rotate { (last - rotate + 1, 0) } else { (last + 1, width(i) - rotate) };
    let value = if last >= rotate { b.shr_u_by(value, rotate) } else { b.shl_by(value, up) };
    let mask = ones(count) << up;
    let (inside, outside) = (b.like(value, mask), b.like(value, !mask));
    let (value, kept) = (b.and(value, inside), b.and(old, outside));
    let result = b.or(kept, value);
    set(b, d(i), result);
}

/// `extr`: the middle of two registers
fn extract(b: &mut Builder, i: u32, _: u32) {
    let lowest = bits(i, 15, 10);
    let (high, low) = (get(b, n(i), is_64(i)), get(b, m(i), is_64(i)));
    let result = if lowest == 0 {
        low
    } else if n(i) == m(i) {
        b.rotr_by(low, lowest)
    } else {
        let (high, low) = (b.shl_by(high, width(i) - lowest), b.shr_u_by(low, lowest));
        b.or(high, low)
    };
    set(b, d(i), result);
}

// --- With registers ------------------------------------------------------------------------------

/// Instructions with 101 in bits 27 to 25.
pub fn register_rule(i: u32) -> Option<Rule> {
    // The shift of the last operand.
    let is_narrow = is_64(i) || !bit(i, 15);
    Some(match bits(i, 28, 21) {
        0b0101_0000..=0b0101_0111 if is_narrow => logic_shifted,
        0b0101_1000 | 0b0101_1010 | 0b0101_1100 if is_narrow => add_shifted,
        0b0101_1001 if bits(i, 12, 10) <= 4 => add_extended,
        0b1101_0000 if bits(i, 15, 10) == 0 => add_with_carry,
        0b1101_0010 if bit(i, 29) && !bit(i, 10) && !bit(i, 4) => |b, i, _| flags::compare_if(b, i),
        0b1101_0100 if !bit(i, 29) && !bit(i, 11) => select,
        0b1101_0110 if !bit(i, 29) => {
            return if bit(i, 30) { one_source(i) } else { two_sources(i) };
        }
        0b1101_1000 if bits(i, 30, 29) == 0 => multiply,
        0b1101_1001 | 0b1101_1101 if bits(i, 31, 29) == 0b100 => multiply_long,
        0b1101_1010 | 0b1101_1110 if bits(i, 31, 29) == 0b100 && !bit(i, 15) => multiply_high,
        _ => return None,
    })
}

/// The last operand of many instructions: a register, shifted by a constant.
fn shifted(b: &mut Builder, i: u32) -> Value {
    let (value, count) = (get(b, m(i), is_64(i)), bits(i, 15, 10));
    match bits(i, 23, 22) {
        0 => b.shl_by(value, count),
        1 => b.shr_u_by(value, count),
        2 => b.shr_s_by(value, count),
        _ => b.rotr_by(value, count),
    }
}

/// `and` `orr` `eor` `ands`, and with the opposite of the last operand `bic` `orn` `eon` `bics`
fn logic_shifted(b: &mut Builder, i: u32, _: u32) {
    let right = shifted(b, i);
    let right = if bit(i, 21) { b.not(right) } else { right };
    let left = get(b, n(i), is_64(i));
    let result = logic(b, i, left, right);
    set(b, d(i), result);
}

/// `add` `sub` `adds` `subs` with a shifted register
fn add_shifted(b: &mut Builder, i: u32, _: u32) {
    let (left, right) = (get(b, n(i), is_64(i)), shifted(b, i));
    add_or_subtract(b, i, left, right, false);
}

/// A part of a register, and a shift to the left: `w1, sxtw #2`. As an `i64`.
pub fn extended(b: &mut Builder, register: u32, option: u32, shift: u32) -> Value {
    let value = get(b, register, true);
    let value = match option {
        0 | 1 => {
            let mask = b.i64(if option == 0 { 0xFF } else { 0xFFFF });
            b.and(value, mask)
        }
        2 => {
            let low = b.wrap(value);
            b.extend_u(low)
        }
        4 => sign_extend(b, value, 8, 64),
        5 => sign_extend(b, value, 16, 64),
        6 => sign_extend(b, value, 32, 64),
        _ => value,
    };
    b.shl_by(value, shift)
}

/// `add` `sub` `adds` `subs` with a part of a register
fn add_extended(b: &mut Builder, i: u32, _: u32) {
    let right = extended(b, m(i), bits(i, 15, 13), bits(i, 12, 10));
    let right = if is_64(i) { right } else { b.wrap(right) };
    let left = get_sp(b, n(i), is_64(i));
    add_or_subtract(b, i, left, right, true);
}

/// `adc` `sbc` `adcs` `sbcs`
fn add_with_carry(b: &mut Builder, i: u32, _: u32) {
    let carry = flags::holds(b, condition::CARRY);
    let (left, right) = (get(b, n(i), is_64(i)), get(b, m(i), is_64(i)));
    let right = if bit(i, 30) { b.not(right) } else { right };
    let result = if bit(i, 29) {
        flags::add_with_carry(b, left, right, carry)
    } else {
        flags::sum_with_carry(b, left, right, carry)
    };
    set(b, d(i), result);
}

/// `csel` `csinc` `csinv` `csneg`
fn select(b: &mut Builder, i: u32, _: u32) {
    let condition = flags::holds(b, bits(i, 15, 12));
    let left = get(b, n(i), is_64(i));
    // `cset w0, eq` is a `csinc` of the zero register.
    if bit(i, 10) && !bit(i, 30) && n(i) == 31 && m(i) == 31 {
        let is_false = b.eqz(condition);
        return set(b, d(i), is_false);
    }
    let right = get(b, m(i), is_64(i));
    let right = match (bit(i, 30), bit(i, 10)) {
        (false, false) => right,
        (false, true) => b.add_constant(right, 1),
        (true, false) => b.not(right),
        (true, true) => {
            let zero = b.like(right, 0);
            b.sub(zero, right)
        }
    };
    let result = b.select(condition, left, right);
    set(b, d(i), result);
}

/// Adds or subtracts a product, as bit 15 says.
fn add_product(b: &mut Builder, i: u32, base: Value, product: Value) {
    let result = if bit(i, 15) { b.sub(base, product) } else { b.add(base, product) };
    set(b, d(i), result);
}

/// `madd` `msub`
fn multiply(b: &mut Builder, i: u32, _: u32) {
    let (left, right) = (get(b, n(i), is_64(i)), get(b, m(i), is_64(i)));
    let product = b.mul(left, right);
    let base = get(b, a(i), is_64(i));
    add_product(b, i, base, product);
}

/// `smaddl` `umaddl` `smsubl` `umsubl`: 32 bits times 32 bits
fn multiply_long(b: &mut Builder, i: u32, _: u32) {
    let extend = if bit(i, 23) { Builder::extend_u } else { Builder::extend_s };
    let (left, right) = (get(b, n(i), false), get(b, m(i), false));
    let (left, right) = (extend(b, left), extend(b, right));
    let product = b.mul(left, right);
    let base = get(b, a(i), true);
    add_product(b, i, base, product);
}

/// `smulh` `umulh`: the upper half of 64 bits times 64 bits, from four smaller products
fn multiply_high(b: &mut Builder, i: u32, _: u32) {
    let is_unsigned = bit(i, 23);
    let (x, y) = (get(b, n(i), true), get(b, m(i), true));
    let half = |b: &mut Builder, value: Value| {
        let low = b.wrap(value);
        b.extend_u(low)
    };
    // The upper halves have the sign, if there is one.
    let upper = |b: &mut Builder, value: Value| {
        if is_unsigned { b.shr_u_by(value, 32) } else { b.shr_s_by(value, 32) }
    };
    let (x0, x1, y0, y1) = (half(b, x), upper(b, x), half(b, y), upper(b, y));
    let low = b.mul(x0, y0);
    let carry = b.shr_u_by(low, 32);
    // None of these sums can overflow.
    let middle = b.mul(x1, y0);
    let middle = b.add(middle, carry);
    let other = b.mul(x0, y1);
    let part = half(b, middle);
    let other = b.add(other, part);
    let high = b.mul(x1, y1);
    let (middle, other) = (upper(b, middle), upper(b, other));
    let high = b.add(high, middle);
    let high = b.add(high, other);
    set(b, d(i), high);
}

/// `udiv` `sdiv` `lslv` `lsrv` `asrv` `rorv`
fn two_sources(i: u32) -> Option<Rule> {
    Some(match bits(i, 15, 10) {
        0b000010 => |b, i, _| divide(b, i, false),
        0b000011 => |b, i, _| divide(b, i, true),
        0b001000 => |b, i, _| shift(b, i, Builder::shl),
        0b001001 => |b, i, _| shift(b, i, Builder::shr_u),
        0b001010 => |b, i, _| shift(b, i, Builder::shr_s),
        0b001011 => |b, i, _| shift(b, i, Builder::rotr),
        _ => return None,
    })
}

fn shift(b: &mut Builder, i: u32, by: fn(&mut Builder, Value, Value) -> Value) {
    let (left, right) = (get(b, n(i), is_64(i)), get(b, m(i), is_64(i)));
    let result = by(b, left, right);
    set(b, d(i), result);
}

/// arm64 never traps: a division by 0 gives 0, and the smallest number by -1 gives itself.
fn divide(b: &mut Builder, i: u32, is_signed: bool) {
    let (left, right) = (get(b, n(i), is_64(i)), get(b, m(i), is_64(i)));
    let (zero, one) = (b.like(right, 0), b.like(right, 1));
    let is_zero = b.eqz(right);
    let mut by = b.select(is_zero, one, right);
    let mut minus_one = None;
    if is_signed && b.constant(right).is_none_or(|n| n as i32 == -1) {
        let ones = b.like(right, -1);
        let is_minus_one = b.eq(right, ones);
        by = b.select(is_minus_one, one, by);
        minus_one = Some(is_minus_one);
    }
    let op = match (b.type_of(left) == I64, is_signed) {
        (true, true) => op::I64_DIV_S,
        (true, false) => op::I64_DIV_U,
        (false, true) => op::I32_DIV_S,
        (false, false) => op::I32_DIV_U,
    };
    let mut result = b.op(op, &[left, by]);
    if let Some(is_minus_one) = minus_one {
        let negative = b.sub(zero, left);
        result = b.select(is_minus_one, negative, result);
    }
    let result = b.select(is_zero, zero, result);
    set(b, d(i), result);
}

/// `rbit` `rev16` `rev32` `rev` `clz` `cls`
fn one_source(i: u32) -> Option<Rule> {
    Some(match bits(i, 20, 10) {
        0 => reverse_bits,
        1 => |b, i, _| swap_bytes(b, i, 2),
        2 => |b, i, _| swap_bytes(b, i, 4),
        3 if is_64(i) => |b, i, _| swap_bytes(b, i, 8),
        4 => |b, i, _| {
            let value = get(b, n(i), is_64(i));
            let count = b.clz(value);
            set(b, d(i), count);
        },
        5 => |b, i, _| {
            let value = get(b, n(i), is_64(i));
            let sign = b.shr_s_by(value, 1);
            let changes = b.xor(value, sign);
            let count = b.clz(changes);
            let count = b.add_constant(count, -1);
            set(b, d(i), count);
        },
        _ => return None,
    })
}

/// The order of all bytes in units of 2, 4 or 8 bytes.
fn swap_bytes(b: &mut Builder, i: u32, unit: u32) {
    let value = get(b, n(i), is_64(i));
    let mut result = b.swap(value, 8, 0x00FF_00FF_00FF_00FF);
    if unit == 4 && !is_64(i) {
        result = b.rotr_by(result, 16);
    } else if unit > 2 {
        result = b.swap(result, 16, 0x0000_FFFF_0000_FFFF);
    }
    if unit == 8 {
        result = b.rotr_by(result, 32);
    }
    set(b, d(i), result);
}

fn reverse_bits(b: &mut Builder, i: u32, _: u32) {
    let value = get(b, n(i), is_64(i));
    let result = b.reverse_bits(value);
    set(b, d(i), result);
}
