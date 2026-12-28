//! `cpuid`, the clock, and saving the state of the floating point units.

use super::memory::{address, read, read_vector, write, write_vector};
use super::{Flow, signal};
use crate::Cpu;
use crate::instruction::Instruction;
use crate::state::{RAX, RBX, RCX, RDX};
use core::sync::atomic::{AtomicPtr, Ordering};
use guest::Exit;

static CLOCK: AtomicPtr<()> = AtomicPtr::new(core::ptr::null_mut());

/// Sets the clock that programs read with `rdtsc`: nanoseconds since any point in the past.
/// It never goes back. Without one, the counter is always 0.
pub fn set_clock(clock: fn() -> u64) {
    CLOCK.store(clock as *mut (), Ordering::Relaxed);
}

fn clock() -> u64 {
    let clock = CLOCK.load(Ordering::Relaxed);
    if clock.is_null() {
        return 0;
    }
    unsafe { core::mem::transmute::<*mut (), fn() -> u64>(clock)() }
}

/// The counter goes up by 1 for each nanosecond.
pub fn rdtsc(cpu: &mut Cpu) {
    let now = clock();
    cpu.regs[RAX] = now as u32 as u64;
    cpu.regs[RDX] = now >> 32;
}

pub fn rdtscp(cpu: &mut Cpu) {
    rdtsc(cpu);
    // The number of the CPU.
    cpu.regs[RCX] = 0;
}

/// The bits of `cpuid`'s answers about features.
mod feature {
    // Function 1, edx.
    pub const FPU: u32 = 1;
    pub const TSC: u32 = 1 << 4;
    pub const CX8: u32 = 1 << 8;
    pub const CMOV: u32 = 1 << 15;
    pub const CLFSH: u32 = 1 << 19;
    pub const MMX: u32 = 1 << 23;
    pub const FXSR: u32 = 1 << 24;
    pub const SSE: u32 = 1 << 25;
    pub const SSE2: u32 = 1 << 26;
    // Function 1, ecx.
    pub const SSE3: u32 = 1;
    pub const SSSE3: u32 = 1 << 9;
    pub const CX16: u32 = 1 << 13;
    pub const SSE41: u32 = 1 << 19;
    pub const SSE42: u32 = 1 << 20;
    pub const POPCNT: u32 = 1 << 23;
    // Function 7, ebx and edx: `rep movsb` is fast, also for short lengths.
    pub const ERMS: u32 = 1 << 9;
    pub const FSRM: u32 = 1 << 4;
    // Function 0x8000_0001, ecx.
    pub const LAHF: u32 = 1;
    // Function 0x8000_0001, edx.
    pub const SYSCALL: u32 = 1 << 11;
    pub const NX: u32 = 1 << 20;
    pub const RDTSCP: u32 = 1 << 27;
    pub const LONG_MODE: u32 = 1 << 29;
}

/// What the CPU can do, as function 1 of `cpuid` has it in `edx`. Linux tells this to every
/// program.
pub const FEATURES: u32 = {
    use feature::*;
    FPU | TSC | CX8 | CMOV | CLFSH | MMX | FXSR | SSE | SSE2
};

/// What `cpuid` says. The CPU is like an Intel Nehalem, the first one with SSE4.2 and
/// `popcnt`: programs know how to deal with it, and that it has no AVX. The C library trusts
/// only makers that it knows, and an Intel CPU has fast unaligned accesses.
fn answer(function: u32, part: u32) -> [u32; 4] {
    use feature::*;
    match function {
        // The largest function, and "GenuineIntel".
        0 => [0xB, 0x756E_6547, 0x6C65_746E, 0x4965_6E69],
        // Family 6, model 26, stepping 5. `clflush` works on 64 bytes.
        1 => {
            [0x0001_06A5, 8 << 8 | 1 << 16, SSE3 | SSSE3 | CX16 | SSE41 | SSE42 | POPCNT, FEATURES]
        }
        // The caches are described by function 4.
        2 => [0xFF01, 0, 0, 0],
        // 32 KB for data, 32 KB for code, 256 KB, and 8 MB. The numbers are type and level,
        // ways and line size, sets.
        4 => match part {
            0 => [0x0400_0121, 7 << 22 | 63, 63, 0],
            1 => [0x0400_0122, 3 << 22 | 63, 127, 0],
            2 => [0x0400_0143, 7 << 22 | 63, 511, 0],
            3 => [0x0400_0163, 15 << 22 | 63, 8191, 2],
            _ => [0; 4],
        },
        7 if part == 0 => [0, ERMS, 0, FSRM],
        // One thread in each core.
        0xB => match part {
            0 => [0, 1, 0x100, 0],
            1 => [0, 1, 0x201, 0],
            _ => [0, 0, part, 0],
        },
        0x8000_0000 => [0x8000_0008, 0, 0, 0],
        0x8000_0001 => [0, 0, LAHF, SYSCALL | NX | RDTSCP | LONG_MODE],
        0x8000_0002..=0x8000_0004 => {
            let name = b"Cauldron x86-64-v2 CPU in WebAssembly\0\0\0\0\0\0\0\0\0\0\0";
            let start = (function - 0x8000_0002) as usize * 16;
            [0, 4, 8, 12].map(|at| {
                let at = start + at;
                u32::from_le_bytes([name[at], name[at + 1], name[at + 2], name[at + 3]])
            })
        }
        // 256 KB of cache on the second level, 64 bytes in a line.
        0x8000_0006 => [0, 0, 256 << 16 | 6 << 12 | 64, 0],
        // Addresses have 40 bits outside of the CPU and 48 inside.
        0x8000_0008 => [40 | 48 << 8, 0, 0, 0],
        _ => [0; 4],
    }
}

pub fn cpuid(cpu: &mut Cpu) {
    let [a, b, c, d] = answer(cpu.regs[RAX] as u32, cpu.regs[RCX] as u32);
    cpu.regs[RAX] = a as u64;
    cpu.regs[RBX] = b as u64;
    cpu.regs[RCX] = c as u64;
    cpu.regs[RDX] = d as u64;
}

/// The bits of MXCSR that exist.
pub const MXCSR_MASK: u32 = 0xFFFF;

/// `fxsave` writes 512 bytes, but leaves the last 96 alone.
pub fn fxsave(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let to = address(cpu, i);
    if to & 15 != 0 {
        cpu.control.exit_info = signal::PROTECTION;
        return Err(Exit::Fault);
    }
    for (n, part) in save(cpu).into_iter().enumerate() {
        write_vector(cpu, to + 16 * n as u64, part);
    }
    Ok(())
}

pub fn fxrstor(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let from = address(cpu, i);
    if from & 15 != 0 || read::<u32>(cpu, from + 24) & !MXCSR_MASK != 0 {
        cpu.control.exit_info = signal::PROTECTION;
        return Err(Exit::Fault);
    }
    let mut parts = [0; 26];
    for (n, part) in parts.iter_mut().enumerate() {
        *part = read_vector(cpu, from + 16 * n as u64);
    }
    restore(cpu, &parts);
    Ok(())
}

/// The state of the floating point units, as `fxsave` and signal frames have it.
pub fn save(cpu: &Cpu) -> [u128; 26] {
    let mut parts = [0; 26];
    let x87 = &cpu.x87;
    let status = x87.status & !(7 << 11) | (x87.top as u16 & 7) << 11;
    // The bits say which registers are used, in the order of their fixed places.
    parts[0] = x87.control as u128
        | (status as u128) << 16
        | (x87.used as u128) << 32
        | (x87.opcode as u128) << 48;
    parts[1] = (cpu.mxcsr as u128) << 64 | (MXCSR_MASK as u128) << 96;
    for n in 0..8 {
        let register = &x87.regs[(x87.top as usize + n) & 7];
        parts[2 + n] = register.significand as u128 | (register.exponent as u128) << 64;
    }
    parts[10..].copy_from_slice(&cpu.xmm);
    parts
}

pub fn restore(cpu: &mut Cpu, parts: &[u128; 26]) {
    let x87 = &mut cpu.x87;
    x87.control = parts[0] as u16;
    x87.status = (parts[0] >> 16) as u16;
    x87.top = (x87.status >> 11 & 7) as u8;
    x87.used = (parts[0] >> 32) as u8;
    x87.opcode = (parts[0] >> 48) as u16;
    cpu.mxcsr = (parts[1] >> 64) as u32 & MXCSR_MASK;
    for n in 0..8 {
        let register = &mut x87.regs[(x87.top as usize + n) & 7];
        register.significand = parts[2 + n] as u64;
        register.exponent = (parts[2 + n] >> 64) as u16;
    }
    cpu.xmm.copy_from_slice(&parts[10..]);
}

pub fn ldmxcsr(cpu: &mut Cpu, i: &Instruction) -> Flow {
    let value: u32 = read(cpu, address(cpu, i));
    if value & !MXCSR_MASK != 0 {
        cpu.control.exit_info = signal::PROTECTION;
        return Err(Exit::Fault);
    }
    cpu.mxcsr = value;
    Ok(())
}

pub fn stmxcsr(cpu: &mut Cpu, i: &Instruction) {
    write(cpu, address(cpu, i), cpu.mxcsr);
}
