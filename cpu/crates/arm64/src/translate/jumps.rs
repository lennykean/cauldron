//! Jumps, calls and exceptions.

use super::{Rule, flags, get};
use crate::Cpu;
use crate::decode::{bit, bits, signed_bits};
use core::mem::offset_of;
use guest::{Control, Exit};
use translate::{Builder, Flow, Value};
use wasm::op;

const LINK: usize = 30;

pub fn rule(i: u32) -> Option<Rule> {
    Some(match i >> 24 {
        0x14..=0x17 => |_, _, _| {},
        0x94..=0x97 => |b, _, pc| link(b, pc),
        0x54 if !bit(i, 4) => |b, i, _| {
            let condition = flags::holds(b, bits(i, 3, 0));
            b.branch_if(condition);
        },
        0x34 | 0x35 | 0xB4 | 0xB5 => if_zero,
        0x36 | 0x37 | 0xB6 | 0xB7 => if_bit,
        0xD6 if i & 0x001F_FC1F == 0x001F_0000 && bits(i, 23, 21) <= 2 => to_register,
        0xD4 if matches!(i & 0xFFE0_001F, 0xD400_0001 | 0xD420_0000) => exception,
        _ => return None,
    })
}

/// What comes after an instruction that has a rule.
pub fn flow(i: u32, pc: u32) -> Flow {
    let to = |distance: i32| pc.wrapping_add((distance as u32) << 2);
    match i >> 24 {
        0x14..=0x17 => Flow::Jump(to(signed_bits(i, 25, 0))),
        0x94..=0x97 => Flow::Call(to(signed_bits(i, 25, 0))),
        0x54 if bits(i, 3, 1) == 0b111 => Flow::Jump(to(signed_bits(i, 23, 5))),
        0x54 | 0x34 | 0x35 | 0xB4 | 0xB5 => Flow::Branch(to(signed_bits(i, 23, 5))),
        0x36 | 0x37 | 0xB6 | 0xB7 => Flow::Branch(to(signed_bits(i, 18, 5))),
        0xD6 => match (bits(i, 22, 21), bits(i, 9, 5)) {
            (1, _) => Flow::CallIndirect,
            (_, 30) => Flow::Return,
            // Only linkers use these registers for it, on the way to a function that is far away.
            (_, 16 | 17) => Flow::TailCall,
            _ => Flow::JumpIndirect,
        },
        0xD4 => Flow::Leave,
        _ => Flow::Next,
    }
}

fn link(b: &mut Builder, pc: u32) {
    let back = b.i64(pc.wrapping_add(4) as i64);
    b.set(LINK, back);
}

/// `cbz` `cbnz`
fn if_zero(b: &mut Builder, i: u32, _: u32) {
    let value = get(b, bits(i, 4, 0), bit(i, 31));
    let is_zero = b.eqz(value);
    let condition = if bit(i, 24) { b.eqz(is_zero) } else { is_zero };
    b.branch_if(condition);
}

/// `tbz` `tbnz`
fn if_bit(b: &mut Builder, i: u32, _: u32) {
    let is_64 = bit(i, 31);
    let value = get(b, bits(i, 4, 0), is_64);
    let mask = b.like(value, 1i64 << (bits(i, 23, 19) | (is_64 as u32) << 5));
    let value = b.and(value, mask);
    let is_zero = b.eqz(value);
    let condition = if bit(i, 24) { b.eqz(is_zero) } else { is_zero };
    b.branch_if(condition);
}

/// `br` `blr` `ret`. A jump to an address with more than 32 bits is for the interpreter, because
/// regions only know 32.
fn to_register(b: &mut Builder, i: u32, pc: u32) {
    let target = get(b, bits(i, 9, 5), true);
    let upper = b.shr_u_by(target, 32);
    let upper = b.wrap(upper);
    b.leave_here_if(upper);
    b.jump_to(target);
    if bits(i, 22, 21) == 1 {
        link(b, pc);
    }
}

/// `svc` `brk`
fn exception(b: &mut Builder, i: u32, pc: u32) {
    let number: Value = b.i64(bits(i, 20, 5) as i64);
    b.store_state(op::I64_STORE, offset_of!(Cpu, control) + offset_of!(Control, exit_info), number);
    if bit(i, 0) {
        b.leave(Exit::Call, pc.wrapping_add(4));
    } else {
        b.leave(Exit::Break, pc);
    }
}
