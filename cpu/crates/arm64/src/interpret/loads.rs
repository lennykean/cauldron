//! Ordinary loads and stores in all their addressing forms, for general and for vector
//! registers.
//!
//! If the address is bad, the access traps. So registers change only after it.
//!
//! The functions return false if the instruction does not exist, or with `FAST` also if the
//! address is not simply in the process's own memory.

use super::arithmetic::{d as t, m, n};
use super::word::Word;
use crate::Cpu;
use crate::decode::{bit, bits, extend, signed_bits};
use guest::memory::{self, Number};

pub const STORE: u32 = 0;
/// The rest of the register becomes 0.
pub const LOAD: u32 = 1;
/// The rest of the 64 or 32 bits gets the sign.
pub const LOAD_SIGNED: u32 = 2;
pub const LOAD_SIGNED_32: u32 = 3;
/// Only a hint for the cache.
pub const PREFETCH: u32 = 4;

/// What one access moves, and which registers it uses: the general ones for `u8` to `u64`,
/// and the vector registers for [`Part`](super::vector::Part).
pub trait Unit: Number {
    /// An access has `1 << SCALE` bytes.
    const SCALE: u32 = size_of::<Self>().ilog2();
    const IS_VECTOR: bool = false;
    fn from_register(cpu: &Cpu, register: u32) -> Self;
    /// Changes the whole register. `KIND` says how the rest is filled.
    fn to_register<const KIND: u32>(self, cpu: &mut Cpu, register: u32);
}

macro_rules! unit {
    ($($unsigned:ident $signed:ident)*) => {$(
        impl Unit for $unsigned {
            #[inline(always)]
            fn from_register(cpu: &Cpu, register: u32) -> Self {
                u64::get(cpu, register) as Self
            }
            #[inline(always)]
            fn to_register<const KIND: u32>(self, cpu: &mut Cpu, register: u32) {
                let value = match KIND {
                    LOAD => self as u64,
                    LOAD_SIGNED => self as $signed as i64 as u64,
                    _ => self as $signed as i64 as u32 as u64,
                };
                value.set(cpu, register);
            }
        }
    )*};
}
unit!(u8 i8 u16 i16 u32 i32 u64 i64);

#[inline(always)]
fn access<T: Unit, const KIND: u32, const FAST: bool>(
    cpu: &mut Cpu,
    address: u64,
    register: u32,
) -> bool {
    let size = size_of::<T>() as u64;
    let is_simple = match KIND {
        STORE => memory::may_write(address, size),
        PREFETCH => true,
        _ => memory::may_read(address, size),
    };
    if FAST && !is_simple {
        return false;
    }
    match KIND {
        STORE => write::<T, FAST>(cpu, address, T::from_register(cpu, register)),
        PREFETCH => {}
        _ => read::<T, FAST>(cpu, address).to_register::<KIND>(cpu, register),
    }
    true
}

/// With `FAST`, the caller knows that the program may access this address, and that it is in the
/// process's own memory.
#[inline(always)]
pub fn read<T: Unit, const FAST: bool>(cpu: &Cpu, address: u64) -> T {
    if FAST { memory::read_own(address) } else { memory::read(&cpu.control, address) }
}

#[inline(always)]
pub fn write<T: Unit, const FAST: bool>(cpu: &Cpu, address: u64, value: T) {
    if FAST {
        memory::write_own(address, value);
    } else {
        memory::write(&cpu.control, address, value);
    }
}

/// `ldr x0, [x1, #8]`: the offset is positive, in units of the access.
#[inline(always)]
pub fn unsigned<T: Unit, const KIND: u32, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let offset = (bits(i, 21, 10) << T::SCALE) as u64;
    access::<T, KIND, FAST>(cpu, u64::get_sp(cpu, n(i)).add(offset), t(i))
}

/// `ldur x0, [x1, #-3]`, `ldr x0, [x1], #8` and `ldr x0, [x1, #8]!`: an offset in bytes,
/// which can change the base register, before or after the access.
#[inline(always)]
pub fn signed<T: Unit, const KIND: u32, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let (is_changed, is_before) = (bit(i, 10), bit(i, 11));
    // The form with only `is_before` is `ldtr`. It uses the rights of a program, and there
    // are no others here.
    if KIND == PREFETCH && (is_changed || is_before) || T::IS_VECTOR && !is_changed && is_before {
        return false;
    }
    let base = u64::get_sp(cpu, n(i));
    let moved = base.add(signed_bits(i, 20, 12) as i64 as u64);
    // 01 is the only form that uses the old address.
    let address = if is_changed && !is_before { base } else { moved };
    let is_done = access::<T, KIND, FAST>(cpu, address, t(i));
    if is_done && is_changed {
        moved.set_sp(cpu, n(i));
    }
    is_done
}

/// `ldr x0, [x1, w2, sxtw #3]`
#[inline(always)]
pub fn indexed<T: Unit, const KIND: u32, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let option = bits(i, 15, 13);
    if option & 2 == 0 {
        return false;
    }
    let shift = if bit(i, 12) { T::SCALE } else { 0 };
    let offset = extend(u64::get(cpu, m(i)), option, shift);
    access::<T, KIND, FAST>(cpu, u64::get_sp(cpu, n(i)).add(offset), t(i))
}

/// `ldr x0, label`
#[inline(always)]
pub fn literal<T: Unit, const KIND: u32, const FAST: bool>(cpu: &mut Cpu, i: u32, pc: u64) -> bool {
    let offset = (signed_bits(i, 23, 5) << 2) as i64 as u64;
    access::<T, KIND, FAST>(cpu, pc.wrapping_add(offset), t(i))
}

/// `ldp x0, x1, [x2, #16]`: two registers next to each other. `CHANGED` and `BEFORE` are
/// about the base register, as for one register.
#[inline(always)]
pub fn pair<T: Unit, const KIND: u32, const CHANGED: bool, const BEFORE: bool, const FAST: bool>(
    cpu: &mut Cpu,
    i: u32,
) -> bool {
    let base = u64::get_sp(cpu, n(i));
    let moved = base.add(((signed_bits(i, 21, 15)) << T::SCALE) as i64 as u64);
    let address = if BEFORE { moved } else { base };
    let size = size_of::<T>() as u64;
    let next = address.wrapping_add(size);
    let is_simple = if KIND == STORE {
        memory::may_write(address, 2 * size)
    } else {
        memory::may_read(address, 2 * size)
    };
    if FAST && !is_simple {
        return false;
    }
    let (first, second) = (t(i), bits(i, 14, 10));
    if KIND == STORE {
        access::<T, STORE, FAST>(cpu, address, first);
        access::<T, STORE, FAST>(cpu, next, second);
    } else {
        // Nothing may change if the second access traps.
        let value: T = read::<T, FAST>(cpu, address);
        access::<T, KIND, FAST>(cpu, next, second);
        value.to_register::<KIND>(cpu, first);
    }
    if CHANGED {
        moved.set_sp(cpu, n(i));
    }
    true
}
