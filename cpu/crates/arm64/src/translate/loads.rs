//! Ordinary loads and stores of general registers.

use super::arithmetic::extended;
use super::{Rule, get, get_address, get_sp, set, set_sp};
use crate::decode::{bit, bits, signed_bits};
use translate::{Access, Address, Builder, READ, Value, WRITE};
use wasm::{Op, op};

/// What an access does with a register. It is in bits 23 and 22 of most instructions.
const STORE: u32 = 0;
const LOAD: u32 = 1;
const LOAD_SIGNED: u32 = 2;
/// Extends to 32 bits only.
const LOAD_SIGNED_32: u32 = 3;

/// Instructions with 100 in bits 27 to 25, except for atomic and exclusive ones.
pub fn rule(i: u32) -> Option<Rule> {
    let (size, kind) = (bits(i, 31, 30), bits(i, 23, 22));
    let is_prefetch = size == 3 && kind == LOAD_SIGNED;
    let exists = !(size >= 2 && kind == LOAD_SIGNED_32);
    Some(match bits(i, 29, 27) {
        0b111 if !exists => return None,
        0b111 if bits(i, 25, 24) == 1 => {
            if is_prefetch {
                nothing
            } else {
                with_constant
            }
        }
        0b111 if bits(i, 25, 24) == 0 && !bit(i, 21) => match bits(i, 11, 10) {
            0b00 | 0b10 if is_prefetch => return (bits(i, 11, 10) == 0).then_some(nothing),
            _ if is_prefetch => return None,
            0b00 | 0b10 => with_signed_constant,
            0b01 => change_after,
            _ => change_before,
        },
        0b111 if bits(i, 25, 24) == 0 && bits(i, 11, 10) == 2 && bit(i, 14) => {
            if is_prefetch {
                nothing
            } else {
                with_index
            }
        }
        0b011 if bits(i, 25, 24) == 0 => {
            if size == 3 {
                nothing
            } else {
                from_literal
            }
        }
        0b101 if bits(i, 25, 25) == 0 && (size == 0 || size == 2 || size == 1 && bit(i, 22)) => {
            // There is no pair of signed numbers without an offset for the cache.
            if size == 1 && bits(i, 24, 23) == 0 {
                return None;
            }
            pair
        }
        _ => return None,
    })
}

fn nothing(_: &mut Builder, _: u32, _: u32) {}

fn t(i: u32) -> u32 {
    bits(i, 4, 0)
}
fn n(i: u32) -> u32 {
    bits(i, 9, 5)
}

/// The value of the base register, for an access to `base + offset`. If the program may not do
/// that, some accesses leave the region here.
fn base_for(b: &mut Builder, i: u32, kind: u32, offset: i64, registers: &[u32]) -> Value {
    let base = get_address(b, n(i));
    if is_watched(b, kind, n(i), base, offset, registers) {
        let is_forbidden = is_forbidden(b, base, offset, kind);
        b.leave_here_if(is_forbidden);
    }
    base
}

/// Looking at the page of every access would cost too much. These are the ones that programs use
/// to find out that a page is forbidden:
/// - Nearly every function begins with storing its return address. If the stack is full, this is
///   what touches the page without access below it.
/// - Java stops its threads at a load without a result. The page that it reads becomes forbidden
///   when it wants that.
/// - A zero that is written a page or more below where the stack pointer was. Java does this before a method
///   runs, and C and Rust do it for functions with much on their stack. So a full stack shows before the
///   function has changed anything.
///
/// A process that takes rights away from pages that it has used gets a check for all accesses, see
/// [`Builder::address`].
fn is_watched(b: &Builder, kind: u32, n: u32, base: Value, offset: i64, registers: &[u32]) -> bool {
    const LINK: u32 = 30;
    const ZERO: u32 = 31;
    const STACK: u32 = 31;
    const PAGE: i64 = 4096;
    let is_below_stack =
        || b.distance_from(STACK as usize, base).is_some_and(|by| by.wrapping_add(offset) <= -PAGE);
    match kind {
        STORE => n == STACK && registers.contains(&LINK) || registers == [ZERO] && is_below_stack(),
        _ => registers == [ZERO],
    }
}

/// Not 0 if the page of an address is forbidden. Behind the program's own memory, the answer means
/// nothing. But then the interpreter only looks for itself.
fn is_forbidden(b: &mut Builder, base: Value, offset: i64, kind: u32) -> Value {
    let rights = b.rights(base, offset);
    b.lacks(rights, if kind == STORE { WRITE } else { READ })
}

fn does(kind: u32, length: u32) -> Access {
    if kind == STORE { Access::Write(length) } else { Access::Read(length) }
}

/// Moves 1, 2, 4 or 8 bytes between a register and memory. `size` is 0, 1, 2 or 3.
fn access(b: &mut Builder, size: u32, kind: u32, address: Address, register: u32) {
    if kind == STORE {
        let value = get(b, register, true);
        const STORES: [Op; 4] = [op::I64_STORE8, op::I64_STORE16, op::I64_STORE32, op::I64_STORE];
        return b.store(STORES[size as usize], address, value);
    }
    let value = load(b, size, kind, address);
    set(b, register, value);
}

fn load(b: &mut Builder, size: u32, kind: u32, address: Address) -> Value {
    const LOADS: [[Op; 4]; 3] = [
        [op::I64_LOAD8_U, op::I64_LOAD16_U, op::I64_LOAD32_U, op::I64_LOAD],
        [op::I64_LOAD8_S, op::I64_LOAD16_S, op::I64_LOAD32_S, op::I64_LOAD],
        [op::I32_LOAD8_S, op::I32_LOAD16_S, op::I32_LOAD, op::I32_LOAD],
    ];
    b.load(LOADS[kind as usize - 1][size as usize], address)
}

/// `ldr x0, [x1, #8]`
fn with_constant(b: &mut Builder, i: u32, _: u32) {
    let (size, kind) = (bits(i, 31, 30), bits(i, 23, 22));
    let offset = (bits(i, 21, 10) << size) as i64;
    let base = base_for(b, i, kind, offset, &[t(i)]);
    let address = b.address(base, offset, does(kind, 1 << size));
    access(b, size, kind, address, t(i));
}

/// `ldur x0, [x1, #-3]`
fn with_signed_constant(b: &mut Builder, i: u32, _: u32) {
    let (kind, offset) = (bits(i, 23, 22), signed_bits(i, 20, 12) as i64);
    let base = base_for(b, i, kind, offset, &[t(i)]);
    let address = b.address(base, offset, does(kind, 1 << bits(i, 31, 30)));
    access(b, bits(i, 31, 30), kind, address, t(i));
}

/// `ldr x0, [x1], #8`
fn change_after(b: &mut Builder, i: u32, _: u32) {
    let kind = bits(i, 23, 22);
    let base = base_for(b, i, kind, 0, &[t(i)]);
    let address = b.address(base, 0, does(kind, 1 << bits(i, 31, 30)));
    access(b, bits(i, 31, 30), kind, address, t(i));
    let moved = b.add_constant(base, signed_bits(i, 20, 12) as i64);
    set_sp(b, n(i), moved);
}

/// `ldr x0, [x1, #8]!`
fn change_before(b: &mut Builder, i: u32, _: u32) {
    let (kind, offset) = (bits(i, 23, 22), signed_bits(i, 20, 12) as i64);
    let base = base_for(b, i, kind, offset, &[t(i)]);
    let address = b.address(base, offset, does(kind, 1 << bits(i, 31, 30)));
    access(b, bits(i, 31, 30), kind, address, t(i));
    let moved = b.add_constant(base, offset);
    set_sp(b, n(i), moved);
}

/// `ldr x0, [x1, w2, sxtw #3]`
fn with_index(b: &mut Builder, i: u32, _: u32) {
    let (size, kind) = (bits(i, 31, 30), bits(i, 23, 22));
    let address = indexed(b, i, size, does(kind, 1 << size));
    access(b, size, kind, address, t(i));
}

/// The address of an access with an index. Usually only its lower half counts, so this calculates
/// with 32 bits.
///
/// If the index is multiplied or extended, only the base is checked. An address that is right
/// plus an index that is wrong goes unnoticed. Without that, nobody can see which of the two
/// registers has the address, see [`Builder::check_sum`].
pub fn indexed(b: &mut Builder, i: u32, scale: u32, access: Access) -> Address {
    let is_plain = bits(i, 15, 13) == 0b011 && (!bit(i, 12) || scale == 0);
    if is_plain && n(i) != 31 {
        let (base, index) = (get_sp(b, n(i), true), get(b, bits(i, 20, 16), true));
        b.check_sum(base, index);
        let sum = b.add(base, index);
        return b.address(sum, 0, access);
    }
    let base = get_address(b, n(i));
    let mut index = extended(b, bits(i, 20, 16), bits(i, 15, 13), 0);
    if b.has_far_addresses() {
        // Then the upper half counts too, and the index may be the address.
        let index = if bit(i, 12) { b.shl_by(index, scale) } else { index };
        let sum = b.add(base, index);
        return b.address(sum, 0, access);
    }
    let base = b.wrap(base);
    index = b.wrap(index);
    let index = if bit(i, 12) { b.shl_by(index, scale) } else { index };
    let sum = b.add(base, index);
    b.address(sum, 0, access)
}

/// `ldr x0, label`
fn from_literal(b: &mut Builder, i: u32, pc: u32) {
    let base = b.i64(pc as i64);
    let (size, kind) = match bits(i, 31, 30) {
        0 => (2, LOAD),
        1 => (3, LOAD),
        _ => (2, LOAD_SIGNED),
    };
    let address = b.address(base, (signed_bits(i, 23, 5) as i64) << 2, does(kind, 1 << size));
    access(b, size, kind, address, t(i));
}

/// `ldp x0, x1, [x2, #16]`, also with a change of the base register
fn pair(b: &mut Builder, i: u32, _: u32) {
    let size = if bit(i, 31) { 3 } else { 2 };
    let (first, second) = (t(i), bits(i, 14, 10));
    let is_load = bit(i, 22);
    let offset = (signed_bits(i, 21, 15) as i64) << size;
    let mode = bits(i, 24, 23);
    let from_base = if mode == 1 { 0 } else { offset };
    let base = base_for(b, i, if is_load { LOAD } else { STORE }, from_base, &[first, second]);
    let kind = if is_load { LOAD } else { STORE };
    let address = b.address(base, from_base, does(kind, 2 << size));
    let next = b.address_after(address, 1 << size);
    if !is_load {
        access(b, size, STORE, address, first);
        access(b, size, STORE, next, second);
    } else {
        let kind = if bit(i, 30) { LOAD_SIGNED } else { LOAD };
        let value = load(b, size, kind, address);
        access(b, size, kind, next, second);
        set(b, first, value);
    }
    if mode & 1 != 0 {
        let moved = b.add_constant(base, offset);
        set_sp(b, n(i), moved);
    }
}
