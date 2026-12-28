//! The x86-64 architecture: CPU state, interpreter and translation rules.
//!
//! The CPU can do what x86-64-v2 describes: everything up to SSE4.2, `popcnt` and
//! `cmpxchg16b`, but no AVX. That is also what `cpuid` says. All other instructions are
//! undefined, so that a program cannot use something that does not work.
#![no_std]
#![feature(portable_simd, core_float_math)]

extern crate alloc;

mod access;
pub mod decode;
pub mod flags;
pub mod float;
pub mod instruction;
pub mod interpret;
pub mod state;
pub mod x87;

pub use interpret::memory::release_locks;
pub use interpret::system::set_clock;
pub use state::Cpu;

use guest::{Architecture, Control, Exit};

pub struct X64;

impl Architecture for X64 {
    const MACHINE: u16 = 62;
    const CALL_LENGTH: u64 = 2;

    type Cpu = Cpu;

    #[inline(always)]
    fn control(cpu: &Cpu) -> &Control {
        &cpu.control
    }

    #[inline(always)]
    fn control_mut(cpu: &mut Cpu) -> &mut Control {
        &mut cpu.control
    }

    #[inline(always)]
    fn interpret(cpu: &mut Cpu) -> Exit {
        interpret::run(cpu)
    }

    #[inline(always)]
    fn step(cpu: &mut Cpu) -> Exit {
        interpret::step(cpu)
    }

    fn access(cpu: &Cpu) -> Option<(u64, u64)> {
        access::access(cpu)
    }
}
