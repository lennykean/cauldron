//! How arm64 instructions become wasm, for the `translate` crate.
//!
//! A [`Rule`] says what an instruction does, with the functions of [`Builder`]. Whatever has
//! no rule, the interpreter runs. So a rule has to do exactly the same as the interpreter,
//! and whenever an instruction is unusual, [`rule`] can return `None` for it.
//!
//! - `arithmetic.rs`, `loads.rs`, `atomics.rs`, `jumps.rs`, `system.rs`: general registers.
//! - `vector.rs`: floating point and SIMD.
//! - `flags.rs`: the condition flags, for all of them.
//! - `effects.rs`: what the translator wants to know in advance.

mod arithmetic;
mod atomics;
mod effects;
pub mod flags;
mod jumps;
mod loads;
mod system;
mod vector;

use crate::decode::bits;
use crate::{Arm64, Cpu};
use core::mem::offset_of;
use translate::{Builder, Decoded, FlagUse, Helper, Mode, Register, Source, Translate, Value};
use wasm::Type::{I64, V128};

/// Writes what an instruction does. Gets the instruction and its address.
pub type Rule = fn(&mut Builder, u32, u32);

/// The numbers of registers for [`Builder::get`]. `x0` to `x30` are 0 to 30.
pub const SP: usize = 31;
/// `v0` to `v31` are 32 to 63.
pub const V: usize = 32;
pub const EXCLUSIVE_ADDRESS: usize = 64;
/// The lower and upper half.
pub const EXCLUSIVE_VALUE: usize = 65;
pub const EXCLUSIVE_VALUE_HIGH: usize = 66;

static REGISTERS: [Register; 67] = {
    let mut registers = [Register { ty: I64, offset: 0 }; 67];
    let mut i = 0;
    while i < 32 {
        registers[i].offset = (offset_of!(Cpu, x) + 8 * i) as u32;
        registers[V + i] = Register { ty: V128, offset: (offset_of!(Cpu, v) + 16 * i) as u32 };
        i += 1;
    }
    registers[EXCLUSIVE_ADDRESS].offset = offset_of!(Cpu, exclusive_address) as u32;
    registers[EXCLUSIVE_VALUE].offset = offset_of!(Cpu, exclusive_value) as u32;
    registers[EXCLUSIVE_VALUE_HIGH].offset = offset_of!(Cpu, exclusive_value) as u32 + 8;
    registers
};

impl Translate for Arm64 {
    const REGISTERS: &'static [Register] = &REGISTERS;
    const STEP: &'static str = "arm64_step";
    const HELPERS: &'static [Helper] = &[flags::SETTLE_HELPER, vector::ASSIST_HELPER];
    const MODE: Mode = vector::MODE;

    type Instruction = (Rule, u32);

    fn decode(source: &Source, pc: u32) -> Decoded<(Rule, u32)> {
        let i = u32::from_le_bytes(source.read(pc));
        match rule(i) {
            Some(rule) => Decoded { instruction: (rule, i), length: 4, flow: jumps::flow(i, pc) },
            None => {
                Decoded { instruction: (|_, _, _| {}, i), length: 4, flow: translate::Flow::Step }
            }
        }
    }

    fn translate(b: &mut Builder, (rule, i): &(Rule, u32), pc: u32) {
        rule(b, *i, pc);
    }

    fn settle_flags(cpu: &mut Cpu) {
        flags::settle(cpu);
    }

    fn is_unusual(cpu: &mut Cpu) {
        vector::is_unusual(cpu);
    }

    const STACK_POINTER: usize = SP;
    const ALIGNMENT: u32 = 4;

    fn flag_use((_, i): &(Rule, u32)) -> FlagUse {
        effects::flag_use(*i)
    }

    fn changes((_, i): &(Rule, u32)) -> u128 {
        effects::changes(*i)
    }
}

/// Runs one instruction for translated code. See [`Translate::STEP`].
#[cfg(target_family = "wasm")]
#[unsafe(no_mangle)]
extern "C" fn arm64_step(cpu: &mut Cpu, pc: u32) -> i64 {
    translate::step::<Arm64>(cpu, pc)
}

/// The rule for an instruction, if there is one.
fn rule(i: u32) -> Option<Rule> {
    match bits(i, 28, 25) {
        0b1000 | 0b1001 => arithmetic::constant_rule(i),
        0b0101 | 0b1101 => arithmetic::register_rule(i),
        0b1010 | 0b1011 => jumps::rule(i).or_else(|| system::rule(i)),
        0b0100 | 0b1100 => loads::rule(i).or_else(|| atomics::rule(i)),
        0b0110 | 0b1110 | 0b0111 | 0b1111 => vector::rule(i),
        _ => None,
    }
}

// --- What many rules need -----------------------------------------------------------------------

/// Reads a general register, as an `i64` or its lower half as an `i32`. 31 is the zero
/// register.
fn get(b: &mut Builder, number: u32, is_64: bool) -> Value {
    if number == 31 {
        return if is_64 { b.i64(0) } else { b.i32(0) };
    }
    get_sp(b, number, is_64)
}

/// The same, but 31 is the stack pointer.
fn get_sp(b: &mut Builder, number: u32, is_64: bool) -> Value {
    let value = b.get(number as usize);
    if is_64 { value } else { b.wrap(value) }
}

/// The address in a register, where 31 is the stack pointer. If no program can have it, the region
/// ends here, so this has to come first.
fn get_address(b: &mut Builder, number: u32) -> Value {
    let address = get_sp(b, number, true);
    b.check_address(address);
    address
}

/// Writes a general register. With an `i32`, the upper half becomes 0. 31 is the zero
/// register.
fn set(b: &mut Builder, number: u32, value: Value) {
    if number != 31 {
        b.set(number as usize, value);
    }
}

/// The same, but 31 is the stack pointer.
fn set_sp(b: &mut Builder, number: u32, value: Value) {
    b.set(number as usize, value);
}
