//! Which memory an instruction accesses. Only needed after it has trapped: the signal tells
//! the program the address. Go, for example, turns it into an error that the program can
//! handle only if the address is small, and Java looks up whether it means something.

use crate::Cpu;
use crate::decode::{bit, bits, extend, signed_bits};
use guest::memory;

/// The first address that an instruction accesses, and how many bytes from there. `None` if
/// it does not access memory.
pub fn access(cpu: &Cpu, i: u32) -> Option<(u64, u64)> {
    let base = cpu.x[bits(i, 9, 5) as usize];
    // `dc zva` clears the whole block around the address, but the PC reports the address.
    if i & !31 == 0xD50B_7420 {
        let address = register_or_zero(cpu, bits(i, 4, 0));
        return Some((memory::without_tag(address), 64 - address % 64));
    }
    if !bit(i, 27) || bit(i, 25) {
        return None;
    }
    let (offset, length) = match (bits(i, 29, 28), bit(i, 26)) {
        (0b00, false) => (0, exclusive_length(i)),
        (0b00, true) => (0, structure_length(i)),
        (0b01, is_vector) => {
            let length = [4 << bits(i, 31, 30), [4, 8, 4, 0][bits(i, 31, 30) as usize]];
            let target = cpu.control.pc.wrapping_add((signed_bits(i, 23, 5) << 2) as i64 as u64);
            (target.wrapping_sub(base), length[!is_vector as usize])
        }
        (0b10, is_vector) => {
            let scale = 2 + if is_vector { bits(i, 31, 30) } else { bit(i, 31) as u32 };
            // Only bit 23: the base register changes after the access.
            let is_after = bits(i, 24, 23) == 0b01;
            let offset = ((signed_bits(i, 21, 15)) as i64) << scale;
            (if is_after { 0 } else { offset as u64 }, 2 << scale)
        }
        (_, is_vector) => {
            let is_change = !bit(i, 24) && bit(i, 21) && bits(i, 11, 10) == 0;
            let is_prefetch =
                !is_vector && !is_change && bits(i, 31, 30) == 3 && bits(i, 23, 22) == 2;
            let scale = if is_vector && bit(i, 23) { 4 } else { bits(i, 31, 30) };
            (single_offset(cpu, i, scale), if is_prefetch { 0 } else { 1 << scale })
        }
    };
    let address = memory::without_tag(base.wrapping_add(offset));
    (length != 0).then_some((address, length))
}

/// `ldr x0, [x1, OFFSET]` and all its relatives.
fn single_offset(cpu: &Cpu, i: u32, scale: u32) -> u64 {
    if bit(i, 24) {
        return (bits(i, 21, 10) as u64) << scale;
    }
    match (bit(i, 21), bits(i, 11, 10)) {
        // The base register changes after the access.
        (false, 0b01) => 0,
        (false, _) => signed_bits(i, 20, 12) as i64 as u64,
        (true, 0b10) => {
            let index = register_or_zero(cpu, bits(i, 20, 16));
            extend(index, bits(i, 15, 13), if bit(i, 12) { scale } else { 0 })
        }
        // Atomic changes have no offset.
        (true, _) => 0,
    }
}

fn register_or_zero(cpu: &Cpu, number: u32) -> u64 {
    if number == 31 { 0 } else { cpu.x[number as usize] }
}

/// `ldxr`, `ldar`, `cas` and their relatives, also for two registers.
fn exclusive_length(i: u32) -> u64 {
    let is_pair = bit(i, 21) && !bit(i, 23);
    if is_pair { 8 << bit(i, 30) as u32 } else { 1 << bits(i, 31, 30) }
}

/// `ld1` to `ld4` and `st1` to `st4`.
fn structure_length(i: u32) -> u64 {
    if !bit(i, 24) {
        let registers = match bits(i, 15, 12) {
            0b0000 | 0b0010 => 4,
            0b0100 | 0b0110 => 3,
            0b1000 | 0b1010 => 2,
            _ => 1,
        };
        return registers * (8 << bit(i, 30) as u32);
    }
    // One lane of each register, or one for all lanes.
    let registers = ((bit(i, 13) as u64) << 1 | bit(i, 21) as u64) + 1;
    let scale = match bits(i, 15, 14) {
        0b10 if bits(i, 11, 10) == 0b01 => 3,
        0b11 => bits(i, 11, 10),
        scale => scale,
    };
    registers << scale
}
