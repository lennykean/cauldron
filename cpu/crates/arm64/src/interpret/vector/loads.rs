//! Loads and stores that only exist for vector registers: LD1 to LD4 and ST1 to ST4. The
//! ordinary ones are in `../loads.rs`, and use [`Part`].
//!
//! If memory cannot be accessed, wasm traps in the middle of an instruction. So registers
//! only change after the last access.

use super::lanes::{Lanes, Vector, lane, low, set_lane, single, splat, store};
use crate::Cpu;
use crate::decode::{bit, bits};
use crate::interpret::loads::{LOAD, Unit, read as read_unit, write as write_unit};
use core::simd::u64x2;
use guest::memory::{self, Number, read, write};

/// The lowest bytes of a vector register, such as `s0`. Loading them sets the rest to 0.
#[derive(Clone, Copy, Default)]
#[repr(transparent)]
pub struct Part<T>(T);

macro_rules! part {
    ($($t:ty, |$value:ident| $register:expr;)*) => {$(
        impl Number for Part<$t> {}
        impl Unit for Part<$t> {
            const IS_VECTOR: bool = true;
            #[inline(always)]
            fn from_register(cpu: &Cpu, register: u32) -> Self {
                unsafe { (&raw const cpu.v[register as usize & 31]).cast::<Self>().read() }
            }
            #[inline(always)]
            fn to_register<const KIND: u32>(self, cpu: &mut Cpu, register: u32) {
                let $value = self.0;
                store(&mut cpu.v[register as usize & 31], $register);
            }
        }
    )*};
}
part! {
    u8, |value| single(0, value as u64);
    u16, |value| single(1, value as u64);
    u32, |value| single(2, value as u64);
    u64, |value| single(3, value);
    Vector, |value| value;
}

/// Reads `1 << scale` bytes. The rest is 0.
#[inline(always)]
fn load(cpu: &Cpu, address: u64, scale: u32) -> Vector {
    match scale {
        0 => single(0, read::<u8>(&cpu.control, address) as u64),
        1 => single(1, read::<u16>(&cpu.control, address) as u64),
        2 => single(2, read::<u32>(&cpu.control, address) as u64),
        3 => single(3, read::<u64>(&cpu.control, address)),
        _ => read::<Part<Vector>>(&cpu.control, address).0,
    }
}

#[inline(always)]
fn save(cpu: &Cpu, address: u64, scale: u32, value: u64) {
    match scale {
        0 => write(&cpu.control, address, value as u8),
        1 => write(&cpu.control, address, value as u16),
        2 => write(&cpu.control, address, value as u32),
        _ => write(&cpu.control, address, value),
    }
}

/// The base register after one of the instructions below. They add either the size of what
/// was accessed, or another register.
#[inline(always)]
fn advance(cpu: &mut Cpu, i: u32, size: u64) {
    if bit(i, 23) {
        let m = bits(i, 20, 16) as usize;
        let by = if m == 31 { size } else { cpu.x[m] };
        let n = bits(i, 9, 5) as usize;
        cpu.x[n] = cpu.x[n].wrapping_add(by);
    }
}

/// LD1 to LD4 and ST1 to ST4 with whole registers.
#[inline(always)]
pub fn structures<const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool {
    let (q, has_index) = (bit(i, 30), bits(i, 20, 16) != 0);
    if has_index && !bit(i, 23) {
        return false;
    }
    match bits(i, 15, 12) {
        0b0111 if q => in_order::<Vector, 1, FAST>(cpu, i),
        0b1010 if q => in_order::<Vector, 2, FAST>(cpu, i),
        0b0110 if q => in_order::<Vector, 3, FAST>(cpu, i),
        0b0010 if q => in_order::<Vector, 4, FAST>(cpu, i),
        0b0111 => in_order::<u64, 1, FAST>(cpu, i),
        0b1010 => in_order::<u64, 2, FAST>(cpu, i),
        0b0110 => in_order::<u64, 3, FAST>(cpu, i),
        0b0010 => in_order::<u64, 4, FAST>(cpu, i),
        _ if FAST || bits(i, 11, 10) == 3 && !q => false,
        0b1000 => taking_turns(cpu, i, 2),
        0b0100 => taking_turns(cpu, i, 3),
        0b0000 => taking_turns(cpu, i, 4),
        _ => false,
    }
}

/// LD1 and ST1: `COUNT` registers, one after the other. `T` is what they use of each.
#[inline(always)]
fn in_order<T, const COUNT: usize, const FAST: bool>(cpu: &mut Cpu, i: u32) -> bool
where
    Part<T>: Unit,
{
    let size = size_of::<T>() as u64;
    let base = cpu.x[bits(i, 9, 5) as usize];
    if FAST {
        let length = size * COUNT as u64;
        let is_simple = if bit(i, 22) {
            memory::may_read(base, length)
        } else {
            memory::may_write(base, length)
        };
        if !is_simple {
            return false;
        }
    }
    let place = |k: usize| base.wrapping_add(size * k as u64);
    let register = |k: usize| bits(i, 4, 0) + k as u32;
    if bit(i, 22) {
        let values: [Part<T>; COUNT] = {
            let mut values = [Part::<T>::default(); COUNT];
            for k in 0..COUNT {
                values[k] = read_unit::<_, FAST>(cpu, place(k));
            }
            values
        };
        for k in 0..COUNT {
            values[k].to_register::<LOAD>(cpu, register(k));
        }
    } else {
        for k in 0..COUNT {
            let value = Part::<T>::from_register(cpu, register(k));
            write_unit::<_, FAST>(cpu, place(k), value);
        }
    }
    advance(cpu, i, size * COUNT as u64);
    true
}

/// LD2 to LD4 and ST2 to ST4: the lanes of the registers take turns in memory.
#[inline(never)]
fn taking_turns(cpu: &mut Cpu, i: u32, count: usize) -> bool {
    let (q, is_load, size) = (bit(i, 30), bit(i, 22), bits(i, 11, 10));
    let base = cpu.x[bits(i, 9, 5) as usize];
    let scale = if q { 4 } else { 3 };
    let place = |k: usize| base.wrapping_add((k as u64) << scale);
    let register = |k: usize| (bits(i, 4, 0) as usize + k) & 31;
    let mut registers = [Vector::splat(0); 4];
    // All of it, in the order of memory.
    let mut block = [Vector::splat(0); 4];
    if is_load {
        for k in 0..count {
            block[k] = load(cpu, place(k), scale);
        }
        for_each_byte(q, size, count, |k, byte, part, place| {
            registers[k][byte] = block[part][place];
        });
        for k in 0..count {
            store(&mut cpu.v[register(k)], registers[k]);
        }
    } else {
        for k in 0..count {
            registers[k] = super::lanes::load(&cpu.v[register(k)]);
        }
        for_each_byte(q, size, count, |k, byte, part, place| {
            block[part][place] = registers[k][byte];
        });
        for k in 0..count {
            if q {
                write(&cpu.control, place(k), Part(block[k]));
            } else {
                write(&cpu.control, place(k), Part(u64x2::of(block[k])[0]));
            }
        }
    }
    advance(cpu, i, (count as u64) << scale);
    true
}

/// Calls a function for each lane of registers that take turns: with the register and the
/// byte in it, and with the part of the block in memory and the byte in that. A part has as
/// many bytes as a register uses.
#[inline(always)]
fn for_each_byte(q: bool, size: u32, turns: usize, mut f: impl FnMut(usize, usize, usize, usize)) {
    let bytes = if q { 16 } else { 8 };
    for byte in 0..bytes {
        let (lane, rest) = (byte >> size, byte & ((1 << size) - 1));
        for k in 0..turns {
            let place = (lane * turns + k) << size | rest;
            f(k, byte, place / bytes, place % bytes);
        }
    }
}

/// LD1 to LD4 and ST1 to ST4 with one lane of each register, and LD1R to LD4R, which fill
/// all lanes with the same value.
pub fn one_lane(cpu: &mut Cpu, i: u32) -> bool {
    let (q, is_load, size) = (bit(i, 30), bit(i, 22), bits(i, 11, 10));
    let count = (bits(i, 13, 13) << 1 | bits(i, 21, 21)) as usize + 1;
    let place = (q as u32) << 3 | bits(i, 12, 10);
    if bits(i, 20, 16) != 0 && !bit(i, 23) {
        return false;
    }
    let mut fills = false;
    let (size, index) = match bits(i, 15, 14) {
        0 => (0, place),
        1 if size & 1 == 0 => (1, place >> 1),
        2 if size == 0 => (2, place >> 2),
        2 if size == 1 && !bit(i, 12) => (3, place >> 3),
        3 if is_load && !bit(i, 12) => {
            fills = true;
            (size, 0)
        }
        _ => return false,
    };
    let (n, t) = (bits(i, 9, 5) as usize, bits(i, 4, 0) as usize);
    let base = cpu.x[n];
    let place = |k: usize| base.wrapping_add((k as u64) << size);
    let register = |k: usize| (t + k) & 31;
    if is_load {
        let mut values = [0u64; 4];
        for k in 0..count {
            values[k] = u64x2::of(load(cpu, place(k), size))[0];
        }
        for k in 0..count {
            let target = &mut cpu.v[register(k)];
            if fills {
                let result = splat(size, values[k]);
                store(target, if q { result } else { low(result) });
            } else {
                set_lane(target, size, index, values[k]);
            }
        }
    } else {
        for k in 0..count {
            save(cpu, place(k), size, lane(&cpu.v[register(k)], size, index));
        }
    }
    advance(cpu, i, (count as u64) << size);
    true
}
