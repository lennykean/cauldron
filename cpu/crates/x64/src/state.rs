//! The state of one x86-64 CPU, as the interpreter and translated code see it.

use crate::flags::{ALL, DF, Flags, kind};
use crate::interpret::memory::pc_reorders;
use crate::x87::X87;
use core::mem::offset_of;
use guest::Control;

pub const RAX: usize = 0;
pub const RCX: usize = 1;
pub const RDX: usize = 2;
pub const RBX: usize = 3;
pub const RSP: usize = 4;
pub const RBP: usize = 5;
pub const RSI: usize = 6;
pub const RDI: usize = 7;
pub const R8: usize = 8;
pub const R9: usize = 9;
pub const R10: usize = 10;
pub const R11: usize = 11;

/// Behind the 16 general registers, there are others that only addresses can name. So an
/// address always has the form `base + (index << scale) + disp`, without any special case.
/// This one is always 0, for addresses that lack a base or an index.
pub const ZERO: u8 = 16;
/// The base of the `fs` segment: the thread pointer.
pub const FS: u8 = 17;
/// The base of the `gs` segment.
pub const GS: u8 = 18;
/// For addresses that have more parts than that.
pub const TEMP: u8 = 19;
/// This one is always 4 GB. The constant in an address has a sign, so the upper half of the
/// memory is at `END - n`.
pub const END: u8 = 20;

/// The value of MXCSR when a program starts: no traps, round to nearest.
pub const MXCSR_START: u32 = 0x1F80;

/// Translated code uses the fields at these offsets, so they are fixed. The registers that
/// nearly all code needs come first: a wasm instruction with an offset below 128 is shorter.
#[repr(C, align(64))]
#[derive(Clone, Copy)]
pub struct Cpu {
    /// 0: The last three fields are the flags. See [`Flags`].
    pub control: Control,
    /// 64: In the order of their numbers in instructions, then [`ZERO`] and the others.
    pub regs: [u64; 24],
    /// 256
    pub xmm: [u128; 16],
    /// 512: How SSE rounds, and what has happened.
    pub mxcsr: u32,
    /// 516: Not 0 if other threads can see this one's memory accesses, and the PC may reorder
    /// them. See `memory.rs`.
    pub ordered: u32,
    /// 520: The direction flag: 1 if string instructions go down.
    pub direction: u32,
    /// 524: Flags that programs can set, but that have no effect here. Only the flag ID, by
    /// which old programs find out whether there is `cpuid`, and AC.
    pub other_flags: u32,
    /// 528
    pub x87: X87,
    /// The interpreter's memory of decoded code. Belongs to this thread alone.
    pub(crate) decoded: *mut crate::interpret::Decoded,
    /// The first instruction of the block that is running. `pc` is its address.
    pub(crate) block: *const crate::instruction::Instruction,
    /// The instruction that is running, for the case that it traps.
    pub(crate) current: *const crate::instruction::Instruction,
}

const _: () = {
    assert!(offset_of!(Cpu, control) == 0);
    assert!(offset_of!(Cpu, regs) == 64);
    assert!(offset_of!(Cpu, xmm) == 256);
    assert!(offset_of!(Cpu, mxcsr) == 512);
    assert!(offset_of!(Cpu, ordered) == 516);
    assert!(offset_of!(Cpu, direction) == 520);
    assert!(offset_of!(Cpu, x87) == 528);
};

impl Default for Cpu {
    /// As Linux starts a program: everything is 0, except for how to round.
    fn default() -> Self {
        let mut regs = [0; 24];
        regs[END as usize] = 1 << 32;
        Cpu {
            control: Control::default(),
            regs,
            xmm: [0; 16],
            mxcsr: MXCSR_START,
            ordered: 0,
            direction: 0,
            other_flags: 0,
            x87: X87::default(),
            decoded: core::ptr::null_mut(),
            block: core::ptr::null(),
            current: core::ptr::null(),
        }
    }
}

impl Cpu {
    /// Gives a new thread this one's registers.
    ///
    /// # Safety
    /// `child` is what an earlier thread has left there, or zeros. Its decoded code stays.
    pub unsafe fn copy_to(&self, child: *mut Cpu) {
        unsafe {
            let decoded = (*child).decoded;
            child.write(Cpu { decoded, ..*self });
        }
    }

    /// From now on, others see the memory accesses of this thread. See `memory.rs`.
    pub fn keep_order(&mut self) {
        self.ordered = pc_reorders() as u32;
    }

    #[inline(always)]
    pub fn reg(&self, number: u8) -> u64 {
        debug_assert!(number < 24);
        unsafe { *self.regs.get_unchecked(number as usize) }
    }

    #[inline(always)]
    pub fn set_reg(&mut self, number: u8, value: u64) {
        debug_assert!(number < 16);
        unsafe { *self.regs.get_unchecked_mut(number as usize) = value }
    }

    #[inline(always)]
    pub fn vector(&self, number: u8) -> u128 {
        debug_assert!(number < 16);
        unsafe { *self.xmm.get_unchecked(number as usize) }
    }

    #[inline(always)]
    pub fn set_vector(&mut self, number: u8, value: u128) {
        debug_assert!(number < 16);
        unsafe { *self.xmm.get_unchecked_mut(number as usize) = value }
    }

    #[inline(always)]
    pub fn flags(&self) -> Flags {
        let Control { flags, flags_a, flags_b, .. } = self.control;
        Flags { kind: flags as u32, a: flags_a, b: flags_b }
    }

    /// See [`kind`].
    #[inline(always)]
    pub fn set_flags(&mut self, kind: u32, a: u64, b: u64) {
        self.control.flags = kind as u64;
        self.control.flags_a = a;
        self.control.flags_b = b;
    }

    /// Changes only the flags in `mask`.
    pub fn change_flags(&mut self, mask: u32, flags: u32) {
        let flags = self.flags().arithmetic() & !mask | flags & mask;
        self.set_flags(kind::EXPLICIT, flags as u64, 0);
    }

    /// The register RFLAGS, as `pushf` stores it. Bit 1 is always set, and interrupts are on.
    pub fn rflags(&self) -> u64 {
        let direction = if self.direction != 0 { DF } else { 0 };
        (self.flags().arithmetic() | direction | self.other_flags | 0x202) as u64
    }

    pub fn set_rflags(&mut self, value: u64) {
        let value = value as u32;
        self.set_flags(kind::EXPLICIT, (value & ALL) as u64, 0);
        self.direction = (value & DF != 0) as u32;
        self.other_flags = value & OTHER_FLAGS;
    }
}

/// ID and AC.
const OTHER_FLAGS: u32 = 1 << 21 | 1 << 18;
