//! The arm64 architecture: CPU state, interpreter and translation rules.
//!
//! The CPU is an ARMv8.0 with floating point and SIMD, the atomic instructions of
//! ARMv8.1 (LSE), CRC32, LDAPR, the flag instructions of ARMv8.4, SQRDMLAH and the
//! dot product (`asimdrdm` and `asimddp` in Linux's list of features). Whatever else
//! exists is undefined here, so that a program cannot use something that does not work.
#![no_std]
#![feature(portable_simd, core_float_math)]

extern crate alloc;

mod access;
pub mod decode;
pub mod interpret;
pub mod state;
pub mod translate;

pub use access::access;
pub use interpret::atomics::release_locks;
pub use interpret::system::set_clock;
pub use state::Cpu;

use guest::{Architecture, Control, Exit};

pub struct Arm64;

impl Architecture for Arm64 {
    const MACHINE: u16 = 183;
    const CALL_LENGTH: u64 = 4;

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
        access(cpu, guest::memory::read(&cpu.control, cpu.control.pc))
    }
}
