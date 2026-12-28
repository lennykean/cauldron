//! System registers, barriers, hints, and the instructions for caches.

use super::{EXCLUSIVE_ADDRESS, Rule, flags, get, set};
use crate::Cpu;
use crate::decode::bits;
use crate::interpret::system::LINE;
use crate::state::NO_EXCLUSIVE;
use core::mem::offset_of;
use translate::{Access, Builder};
use wasm::op;

/// The part of an instruction that says which one it is. The rest is a register.
const fn name(i: u32) -> u32 {
    i & !0x1F
}

pub fn rule(i: u32) -> Option<Rule> {
    Some(match name(i) {
        // Hints. All of them do nothing.
        0xD503_2000..=0xD503_2FFF if bits(i, 4, 0) == 31 => |_, _, _| {},
        // `isb`, `dc cvac`, `dc cvau`, `dc civac`
        0xD503_3FC0 if bits(i, 4, 0) == 31 => |_, _, _| {},
        0xD50B_7A20 | 0xD50B_7B20 | 0xD50B_7E20 => |_, _, _| {},
        // `dsb` `dmb`, with any options
        0xD503_3000..=0xD503_3FFF
            if matches!(bits(i, 7, 5), 0b100 | 0b101) && bits(i, 4, 0) == 31 =>
        {
            |b, _, _| b.fence()
        }
        // `clrex`
        0xD503_3000..=0xD503_3FFF if bits(i, 7, 5) == 0b010 && bits(i, 4, 0) == 31 => |b, _, _| {
            let none = b.i64(NO_EXCLUSIVE as i64);
            b.set(EXCLUSIVE_ADDRESS, none);
        },
        // `mrs x0, tpidr_el0`, and `msr`
        0xD53B_D040 => |b, i, _| {
            // The C library puts it there, and everything that belongs to a thread is behind it.
            let value = b.load_state(op::I64_LOAD, offset_of!(Cpu, tpidr));
            b.trust(value);
            set(b, bits(i, 4, 0), value);
        },
        0xD51B_D040 => |b, i, _| {
            let value = get(b, bits(i, 4, 0), true);
            b.store_state(op::I64_STORE, offset_of!(Cpu, tpidr), value);
        },
        // `nzcv`
        0xD53B_4200 => |b, i, _| {
            let nzcv = flags::packed(b);
            set(b, bits(i, 4, 0), nzcv);
        },
        0xD51B_4200 => |b, i, _| {
            let value = get(b, bits(i, 4, 0), true);
            let mask = b.i64(0xF000_0000);
            let nzcv = b.and(value, mask);
            flags::set_packed(b, nzcv);
        },
        // `dczid_el0`: `dc zva` clears 64 bytes.
        0xD53B_00E0 => |b, i, _| {
            let value = b.i64(4);
            set(b, bits(i, 4, 0), value);
        },
        // `dc zva`
        0xD50B_7420 => clear_line,
        _ => return None,
    })
}

fn clear_line(b: &mut Builder, i: u32, _: u32) {
    let address = get(b, bits(i, 4, 0), true);
    b.check_address(address);
    let address = b.place_of(address);
    let mask = b.i32(-(LINE as i32));
    let start = b.and(address, mask);
    let zero = b.v128(0);
    let first = b.address(start, 0, Access::Write(LINE as u32));
    for offset in (0..LINE as u32).step_by(16) {
        let place = b.address_after(first, offset);
        b.store(op::V128_STORE, place, zero);
    }
}
