//! Atomic, exclusive and ordered loads and stores. See the interpreter's file with the same
//! name for how they work.

use super::{
    EXCLUSIVE_ADDRESS, EXCLUSIVE_VALUE, EXCLUSIVE_VALUE_HIGH, Rule, get, get_address, set,
};
use crate::Cpu;
use crate::decode::{bit, bits};
use crate::state::NO_EXCLUSIVE;
use core::mem::offset_of;
use translate::{Access, Address, Builder, Value};
use wasm::{Op, op};

fn t(i: u32) -> u32 {
    bits(i, 4, 0)
}
fn n(i: u32) -> u32 {
    bits(i, 9, 5)
}
fn s(i: u32) -> u32 {
    bits(i, 20, 16)
}

/// The operations for 1, 2, 4 and 8 bytes.
type Sizes = [Op; 4];
const LOAD: Sizes =
    [op::I64_ATOMIC_LOAD8_U, op::I64_ATOMIC_LOAD16_U, op::I64_ATOMIC_LOAD32_U, op::I64_ATOMIC_LOAD];
const STORE: Sizes =
    [op::I64_ATOMIC_STORE8, op::I64_ATOMIC_STORE16, op::I64_ATOMIC_STORE32, op::I64_ATOMIC_STORE];
const COMPARE_EXCHANGE: Sizes = [
    op::I64_ATOMIC_RMW8_CMPXCHG_U,
    op::I64_ATOMIC_RMW16_CMPXCHG_U,
    op::I64_ATOMIC_RMW32_CMPXCHG_U,
    op::I64_ATOMIC_RMW_CMPXCHG,
];
const ADD: Sizes = [
    op::I64_ATOMIC_RMW8_ADD_U,
    op::I64_ATOMIC_RMW16_ADD_U,
    op::I64_ATOMIC_RMW32_ADD_U,
    op::I64_ATOMIC_RMW_ADD,
];
const AND: Sizes = [
    op::I64_ATOMIC_RMW8_AND_U,
    op::I64_ATOMIC_RMW16_AND_U,
    op::I64_ATOMIC_RMW32_AND_U,
    op::I64_ATOMIC_RMW_AND,
];
const OR: Sizes = [
    op::I64_ATOMIC_RMW8_OR_U,
    op::I64_ATOMIC_RMW16_OR_U,
    op::I64_ATOMIC_RMW32_OR_U,
    op::I64_ATOMIC_RMW_OR,
];
const XOR: Sizes = [
    op::I64_ATOMIC_RMW8_XOR_U,
    op::I64_ATOMIC_RMW16_XOR_U,
    op::I64_ATOMIC_RMW32_XOR_U,
    op::I64_ATOMIC_RMW_XOR,
];
const EXCHANGE: Sizes = [
    op::I64_ATOMIC_RMW8_XCHG_U,
    op::I64_ATOMIC_RMW16_XCHG_U,
    op::I64_ATOMIC_RMW32_XCHG_U,
    op::I64_ATOMIC_RMW_XCHG,
];

/// Instructions with 100 in bits 27 to 25. Everything with 128 bits is for the interpreter.
pub fn rule(i: u32) -> Option<Rule> {
    if bits(i, 29, 24) == 0b001000 {
        return Some(match (bits(i, 23, 21), bit(i, 15)) {
            (0b000, _) => store_exclusive,
            (0b010, _) => load_exclusive,
            (0b100, true) => store_ordered,
            (0b110, true) => load_ordered,
            (0b101 | 0b111, _) if bits(i, 14, 10) == 31 => compare_and_swap,
            _ => return None,
        });
    }
    if bits(i, 29, 24) != 0b111000 || !bit(i, 21) || bits(i, 11, 10) != 0 {
        return None;
    }
    Some(match bits(i, 15, 12) {
        0b0000 => |b, i, _| change(b, i, ADD),
        0b0001 => |b, i, _| change(b, i, AND),
        0b0010 => |b, i, _| change(b, i, XOR),
        0b0011 => |b, i, _| change(b, i, OR),
        0b1000 => |b, i, _| change(b, i, EXCHANGE),
        // `ldapr`
        0b1100 if bits(i, 23, 22) == 0b10 && s(i) == 31 => load_ordered,
        _ => return None,
    })
}

fn address(b: &mut Builder, i: u32, access: fn(u32) -> Access) -> Address {
    let base = get_address(b, n(i));
    b.address(base, 0, access(1 << bits(i, 31, 30)))
}

/// Picks the operation for the size of an access.
fn sized(i: u32, sizes: Sizes) -> Op {
    sizes[bits(i, 31, 30) as usize]
}

/// Only the bits that the access has.
fn cut(b: &mut Builder, i: u32, value: Value) -> Value {
    let bits = 8 << bits(i, 31, 30);
    let mask = b.i64((u64::MAX >> (64 - bits)) as i64);
    b.and(value, mask)
}

/// `ldar` `ldapr`
fn load_ordered(b: &mut Builder, i: u32, _: u32) {
    let address = address(b, i, Access::Read);
    let value = b.load(sized(i, LOAD), address);
    set(b, t(i), value);
}

/// `stlr`
fn store_ordered(b: &mut Builder, i: u32, _: u32) {
    let (address, value) = (address(b, i, Access::Write), get(b, t(i), true));
    b.store(sized(i, STORE), address, value);
}

/// `ldxr` `ldaxr`
fn load_exclusive(b: &mut Builder, i: u32, _: u32) {
    let base = get_address(b, n(i));
    let address = b.address(base, 0, Access::Read(1 << bits(i, 31, 30)));
    let value = b.load(sized(i, LOAD), address);
    let zero = b.i64(0);
    b.set(EXCLUSIVE_ADDRESS, base);
    b.set(EXCLUSIVE_VALUE, value);
    b.set(EXCLUSIVE_VALUE_HIGH, zero);
    set(b, t(i), value);
}

/// `stxr` `stlxr`: compares with the value that the exclusive load has read. If that was at
/// another address, the memory must not change. Then this goes to a place in the CPU state
/// that nobody uses.
fn store_exclusive(b: &mut Builder, i: u32, _: u32) {
    let (base, last) = (get_address(b, n(i)), b.get(EXCLUSIVE_ADDRESS));
    let is_same = b.eq(base, last);
    let elsewhere = b.state_address(offset_of!(Cpu, scratch));
    let place = b.place_of(base);
    let place = b.select(is_same, place, elsewhere);
    let place = b.address(place, 0, Access::Write(1 << bits(i, 31, 30)));
    let value = b.get(EXCLUSIVE_VALUE);
    let expected = cut(b, i, value);
    let new = get(b, t(i), true);
    let old = b.change(sized(i, COMPARE_EXCHANGE), place, &[expected, new]);
    let (is_other, is_elsewhere) = (b.ne(old, expected), b.eqz(is_same));
    let is_failed = b.or(is_other, is_elsewhere);
    let none = b.i64(NO_EXCLUSIVE as i64);
    b.set(EXCLUSIVE_ADDRESS, none);
    set(b, s(i), is_failed);
}

/// `cas`
fn compare_and_swap(b: &mut Builder, i: u32, _: u32) {
    let address = address(b, i, Access::Write);
    let expected = get(b, s(i), true);
    let expected = cut(b, i, expected);
    let new = get(b, t(i), true);
    let old = b.change(sized(i, COMPARE_EXCHANGE), address, &[expected, new]);
    set(b, s(i), old);
}

/// `ldadd` `ldclr` `ldeor` `ldset` `swp`
fn change(b: &mut Builder, i: u32, sizes: Sizes) {
    let (address, operand) = (address(b, i, Access::Write), get(b, s(i), true));
    // `ldclr` clears the bits that the operand has.
    let operand = if sizes == AND { b.not(operand) } else { operand };
    let old = b.change(sized(i, sizes), address, &[operand]);
    set(b, t(i), old);
}
