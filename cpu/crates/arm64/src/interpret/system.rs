//! System registers, barriers, hints, and the instructions for caches.

use super::arithmetic::d as t;
use super::word::Word;
use crate::Cpu;
use crate::decode::bits;
use crate::state::NO_EXCLUSIVE;
use core::sync::atomic::{AtomicPtr, Ordering, fence};
use guest::{Exit, memory};

/// What Linux tells programs about the CPU, as `AT_HWCAP` in the auxiliary vector. An
/// instruction that is not listed there does not have to work.
pub const HWCAP: u64 = hwcap::FP
    | hwcap::ASIMD
    | hwcap::CRC32
    | hwcap::ATOMICS
    | hwcap::CPUID
    | hwcap::ASIMDRDM
    | hwcap::LRCPC
    | hwcap::ASIMDDP
    | hwcap::FLAGM;

/// The bits of [`HWCAP`], from Linux's `asm/hwcap.h`.
pub mod hwcap {
    pub const FP: u64 = 1 << 0;
    pub const ASIMD: u64 = 1 << 1;
    pub const CRC32: u64 = 1 << 7;
    pub const ATOMICS: u64 = 1 << 8;
    pub const CPUID: u64 = 1 << 11;
    pub const ASIMDRDM: u64 = 1 << 12;
    pub const LRCPC: u64 = 1 << 15;
    pub const ASIMDDP: u64 = 1 << 20;
    pub const FLAGM: u64 = 1 << 27;
}

/// The type of the CPU. The manufacturer 0 is for software.
pub const MIDR: u64 = 0x000F_0430;

/// The size of a cache line, for `dc` and `ic`. A changed address means that everything in
/// its line can have changed.
pub const LINE: u64 = 64;

/// How often the counter goes up in a second.
pub const CLOCK_FREQUENCY: u64 = 1_000_000_000;

static CLOCK: AtomicPtr<()> = AtomicPtr::new(core::ptr::null_mut());

/// Sets the clock that programs read with `mrs x0, cntvct_el0`: nanoseconds since any
/// point in the past. It must never go back. Without a clock, the counter is always 0.
pub fn set_clock(clock: fn() -> u64) {
    CLOCK.store(clock as *mut (), Ordering::Relaxed);
}

/// Nanoseconds since some point in the past.
pub fn clock() -> u64 {
    let clock = CLOCK.load(Ordering::Relaxed);
    if clock.is_null() {
        return 0;
    }
    unsafe { core::mem::transmute::<*mut (), fn() -> u64>(clock)() }
}

/// Describes a system register or instruction by its five numbers in the manual.
const fn name(op0: u32, op1: u32, n: u32, m: u32, op2: u32) -> u32 {
    op0 << 14 | op1 << 11 | n << 7 | m << 3 | op2
}

const NZCV: u32 = name(3, 3, 4, 2, 0);
const FPCR: u32 = name(3, 3, 4, 4, 0);
const FPSR: u32 = name(3, 3, 4, 4, 1);
const TPIDR: u32 = name(3, 3, 13, 0, 2);
const TPIDR_READ_ONLY: u32 = name(3, 3, 13, 0, 3);
const CACHE_TYPE: u32 = name(3, 3, 0, 0, 1);
const ZERO_BLOCK: u32 = name(3, 3, 0, 0, 7);
const COUNTER_FREQUENCY: u32 = name(3, 3, 14, 0, 0);
const COUNTER: u32 = name(3, 3, 14, 0, 2);

/// The bits that exist in FPCR: AHP, DN, FZ, the rounding mode, and FZ16.
const FPCR_BITS: u32 = 0x07C8_0000;
/// The bits that exist in FPSR: QC and the six exceptions.
const FPSR_BITS: u32 = 0x0800_009F;

/// `mrs`, `msr`, and everything else that begins with 1101010100.
///
/// `Lookup` means to go on with the next instruction.
#[inline(never)]
pub fn execute(cpu: &mut Cpu, i: u32) -> Exit {
    let name = bits(i, 20, 5);
    let is_done = match (bits(i, 21, 21), bits(i, 20, 19)) {
        (0, 0b00) => without_register(cpu, i),
        (0, 0b01) => return cache(cpu, i),
        (0, 0b10 | 0b11) => write(cpu, name, u64::get(cpu, t(i))),
        (1, 0b10 | 0b11) => match read(cpu, name) {
            Some(value) => {
                value.set(cpu, t(i));
                true
            }
            None => false,
        },
        _ => false,
    };
    if is_done { Exit::Lookup } else { Exit::Undefined }
}

fn read(cpu: &Cpu, register: u32) -> Option<u64> {
    Some(match register {
        NZCV => cpu.nzcv as u64,
        FPCR => cpu.fpcr as u64,
        FPSR => cpu.fpsr as u64,
        TPIDR => cpu.tpidr,
        // Linux does not use it, so it is 0.
        TPIDR_READ_ONLY => 0,
        // Lines of 64 bytes. `dc cvau` is not necessary, but `ic ivau` is.
        CACHE_TYPE => 0x9444_C004,
        // `dc zva` clears 64 bytes.
        ZERO_BLOCK => 4,
        COUNTER_FREQUENCY => CLOCK_FREQUENCY,
        COUNTER => clock(),
        _ => return feature(register),
    })
}

fn write(cpu: &mut Cpu, register: u32, value: u64) -> bool {
    match register {
        NZCV => cpu.nzcv = value as u32 & 0xF000_0000,
        FPCR => cpu.fpcr = value as u32 & FPCR_BITS,
        FPSR => {
            cpu.fpsr = value as u32 & FPSR_BITS;
            cpu.exact_runs = 0;
        }
        TPIDR => cpu.tpidr = value,
        _ => return false,
    }
    true
}

/// The registers that describe the CPU. Programs may not read them, but Linux answers
/// for the CPU, with 0 for everything that it does not know.
#[cold]
fn feature(register: u32) -> Option<u64> {
    const FIRST: u32 = name(3, 0, 0, 0, 0);
    const ISAR0: u32 = name(3, 0, 0, 6, 0);
    const ISAR1: u32 = name(3, 0, 0, 6, 1);
    const PFR0: u32 = name(3, 0, 0, 4, 0);
    Some(match register {
        FIRST => MIDR,
        // MPIDR and REVIDR.
        _ if register == FIRST + 5 => 1 << 31,
        _ if register == FIRST + 6 => 0,
        // CRC32, atomic instructions, SQRDMLAH, the dot product, and flags.
        ISAR0 => 1 << 16 | 2 << 20 | 1 << 28 | 1 << 44 | 1 << 52,
        // LDAPR
        ISAR1 => 1 << 20,
        // Programs run in 64 bits, and floating point and SIMD exist.
        PFR0 => 0x11,
        _ if (FIRST + (2 << 3)..FIRST + (8 << 3)).contains(&register) => 0,
        _ => return None,
    })
}

/// Hints, barriers and `cfinv`.
fn without_register(cpu: &mut Cpu, i: u32) -> bool {
    if t(i) != 31 {
        return false;
    }
    match (bits(i, 18, 16), bits(i, 15, 12), bits(i, 7, 5)) {
        // Hints are for the CPU. All unknown ones do nothing, and so does pointer
        // authentication, as on a CPU that does not have it.
        (3, 2, _) => {}
        (3, 3, 0b010) => cpu.exclusive_address = NO_EXCLUSIVE,
        // `dsb` and `dmb`
        (3, 3, 0b100 | 0b101) => fence(Ordering::SeqCst),
        // `isb`: nothing is prepared that could be outdated.
        (3, 3, 0b110) => {}
        // `cfinv`
        (0, 4, 0b000) => cpu.nzcv ^= 1 << 29,
        _ => return false,
    }
    true
}

/// `dc` and `ic`
fn cache(cpu: &mut Cpu, i: u32) -> Exit {
    const CLEAR: u32 = name(1, 3, 7, 4, 1);
    const FORGET_CODE: u32 = name(1, 3, 7, 5, 1);
    const CLEAN: u32 = name(1, 3, 7, 10, 1);
    const CLEAN_FOR_CODE: u32 = name(1, 3, 7, 11, 1);
    const CLEAN_AND_FORGET: u32 = name(1, 3, 7, 14, 1);
    let address = u64::get(cpu, t(i));
    match bits(i, 20, 5) {
        CLEAR => {
            let start = address & !(LINE - 1);
            for offset in (0..LINE).step_by(16) {
                memory::write(&cpu.control, start.wrapping_add(offset), 0u128);
            }
            Exit::Lookup
        }
        FORGET_CODE => {
            cpu.control.exit_info = address;
            Exit::CodeChanged
        }
        // Every access sees the same memory, so there is nothing to clean.
        CLEAN | CLEAN_FOR_CODE | CLEAN_AND_FORGET => Exit::Lookup,
        _ => Exit::Undefined,
    }
}
