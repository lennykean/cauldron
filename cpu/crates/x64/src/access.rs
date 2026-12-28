//! Which memory an instruction accesses. Only needed after it has trapped: the signal tells
//! the program the address. Go, for example, turns it into an error that the program can
//! handle only if the address is small, and Java looks up whether it means something.

use crate::Cpu;
use crate::decode::decode;
use crate::instruction::{Instruction, Operation, SHORT_ADDRESS};
use crate::interpret::memory::whole_address;
use crate::interpret::{fetch, masked_address, xlat_address};
use crate::state::{RBP, RDI, RSI, RSP};
use guest::{code, memory};

#[derive(Clone, Copy)]
struct Place {
    start: u64,
    /// In bytes.
    length: u64,
    /// Only matters if there are two places.
    is_written: bool,
}

/// What the instruction at `pc` accesses: the first address, and how many bytes. If those are
/// two places, the one where the program may not do it. `None` if it does not access memory.
pub fn access(cpu: &Cpu) -> Option<(u64, u64)> {
    let pc = cpu.control.pc;
    let bytes = fetch(&cpu.control, pc, code::find(pc).end).ok()?;
    let i = decode(&bytes, pc)?;
    let (first, second) = places(cpu, &i);
    let place = second.filter(|_| first.is_none_or(is_allowed)).or(first)?;
    Some((place.start, place.length))
}

fn is_allowed(place: Place) -> bool {
    let Place { start, length, is_written } = place;
    memory::may_access(start, length, is_written)
}

fn places(cpu: &Cpu, i: &Instruction) -> (Option<Place>, Option<Place>) {
    use Operation::*;
    let read = |start, length| Some(Place { start, length, is_written: false });
    let write = |start, length| Some(Place { start, length, is_written: true });
    let size = 1u64 << i.size().min(4);
    let operand = i.is_memory().then(|| whole_address(cpu, i));
    let (stack, frame) = (cpu.regs[RSP], cpu.regs[RBP]);
    match i.operation() {
        Lea | Nop => (None, None),
        Push | PushConstant | PushFlags | Enter => {
            (operand.and_then(|start| read(start, size)), write(stack.wrapping_sub(size), size))
        }
        Call | CallTo => {
            (operand.and_then(|start| read(start, 8)), write(stack.wrapping_sub(8), 8))
        }
        Pop | PopFlags => (read(stack, size), operand.and_then(|start| write(start, size))),
        Ret => (read(stack, 8), None),
        Leave => (read(frame, size), None),
        Xlat => (read(xlat_address(cpu, i), 1), None),
        Maskmov => (write(masked_address(cpu, i), size), None),
        Movs => (read(string(cpu, i, RSI), size), write(string(cpu, i, RDI), size)),
        Cmps => (read(string(cpu, i, RSI), size), read(string(cpu, i, RDI), size)),
        Lods => (read(string(cpu, i, RSI), size), None),
        Stos => (write(string(cpu, i, RDI), size), None),
        Scas => (read(string(cpu, i, RDI), size), None),
        _ => (operand.and_then(|start| read(start, length(i))), None),
    }
}

/// Where the next step of a string instruction is. If it traps, the registers are those from
/// before that step.
fn string(cpu: &Cpu, i: &Instruction, register: usize) -> u64 {
    let address = cpu.regs[register];
    let address = if i.imm & SHORT_ADDRESS != 0 { address as u32 as u64 } else { address };
    if register == RSI { address.wrapping_add(cpu.reg(i.base)) } else { address }
}

/// How long the memory operand is.
fn length(i: &Instruction) -> u64 {
    match i.operation() {
        Operation::Fxsave | Operation::Fxrstor => 512,
        Operation::X87 => {
            let is_word = i.size() == 1;
            match (i.imm >> 8, i.imm >> 3 & 7) {
                // The state of the unit, with or without its registers.
                (1, 4 | 6) => [28, 14][is_word as usize],
                (5, 4 | 6) => [108, 94][is_word as usize],
                (3, 5 | 7) | (7, 4 | 6) => 10,
                (1, 5 | 7) | (5, 7) | (6, _) | (7, 0..=3) => 2,
                (0..=3, _) => 4,
                _ => 8,
            }
        }
        _ => 1 << i.size().min(4),
    }
}
