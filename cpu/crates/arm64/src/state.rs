//! The state of one arm64 CPU, as the interpreter and translated code see it.

use core::mem::offset_of;
use guest::Control;

/// Translated code uses the fields at these offsets, so they are fixed.
#[repr(C, align(64))]
#[derive(Clone, Copy, Debug)]
pub struct Cpu {
    /// 0
    pub control: Control,
    /// 64: `x[31]` is the stack pointer. Where an instruction means the zero register
    /// by the number 31, the decoder has to notice.
    pub x: [u64; 32],
    /// 320
    pub v: [u128; 32],
    /// 832: The condition flags in bits 31 to 28. All other bits are 0.
    pub nzcv: u32,
    /// 836: How floating point works: rounding, and what happens to tiny numbers.
    pub fpcr: u32,
    /// 840: What has happened in floating point: inexact, overflow and so on.
    pub fpsr: u32,
    /// 844: How often the interpreter had to run translated code, because all results were
    /// exact. See `translate::vector`.
    pub exact_runs: u32,
    /// 848: The thread pointer.
    pub tpidr: u64,
    /// 856: The address of the last exclusive load, or [`NO_EXCLUSIVE`].
    pub exclusive_address: u64,
    /// 864: What the last exclusive load has read.
    pub exclusive_value: u128,
    /// 880: Nobody reads this. An exclusive store that must fail writes here instead.
    pub scratch: u64,
}

/// The value of [`Cpu::exclusive_address`] if there was no exclusive load.
pub const NO_EXCLUSIVE: u64 = u64::MAX;

/// The number of the stack pointer in [`Cpu::x`].
pub const SP: usize = 31;

const _: () = {
    assert!(offset_of!(Cpu, control) == 0);
    assert!(offset_of!(Cpu, x) == 64);
    assert!(offset_of!(Cpu, v) == 320);
    assert!(offset_of!(Cpu, nzcv) == 832);
    assert!(offset_of!(Cpu, fpcr) == 836);
    assert!(offset_of!(Cpu, fpsr) == 840);
    assert!(offset_of!(Cpu, exact_runs) == 844);
    assert!(offset_of!(Cpu, tpidr) == 848);
    assert!(offset_of!(Cpu, exclusive_address) == 856);
    assert!(offset_of!(Cpu, exclusive_value) == 864);
    assert!(offset_of!(Cpu, scratch) == 880);
    assert!(size_of::<Cpu>() == 896);
};

impl Default for Cpu {
    /// As Linux starts a program: everything is 0.
    fn default() -> Self {
        Cpu {
            control: Control::default(),
            x: [0; 32],
            v: [0; 32],
            nzcv: 0,
            fpcr: 0,
            fpsr: 0,
            exact_runs: 0,
            tpidr: 0,
            exclusive_address: NO_EXCLUSIVE,
            exclusive_value: 0,
            scratch: 0,
        }
    }
}
