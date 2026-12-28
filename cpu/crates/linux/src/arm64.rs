//! Linux on arm64.

use crate::architecture::*;
use crate::signals::SI_USER;
use alloc::vec::Vec;
use arm64::interpret::system::HWCAP;
use arm64::state::{NO_EXCLUSIVE, SP};
use arm64::{Arm64, Cpu};
use core::ops::Range;
use guest::Architecture;
use guest::{Control, memory};

// The parts of a signal frame, from arch/arm64/include/uapi/asm/sigcontext.h and
// arch/arm64/kernel/signal.c.

/// `struct rt_sigframe`: siginfo, then ucontext.
const INFO: u64 = 0;
const CONTEXT: u64 = 128;
// In ucontext:
const CONTEXT_STACK: u64 = CONTEXT + 16;
const CONTEXT_MASK: u64 = CONTEXT + 40;
/// `uc_mcontext`, behind room for 1024 signals, at a multiple of 16.
const MACHINE: u64 = CONTEXT + 176;
const FAULT_ADDRESS: u64 = MACHINE;
const REGISTERS: u64 = MACHINE + 8;
const STACK_POINTER: u64 = MACHINE + 256;
const PC: u64 = MACHINE + 264;
const PSTATE: u64 = MACHINE + 272;
/// Records with a number and a size each. The last one is empty.
const RECORDS: u64 = MACHINE + 288;
const RECORDS_SIZE: u64 = 4096;
const FRAME_SIZE: u64 = RECORDS + RECORDS_SIZE;
/// The frame pointer and the return address of the interrupted function, so that a
/// debugger can follow the calls through the handler. It is right above the frame.
const FRAME_RECORD_SIZE: u64 = 16;

const FPSIMD_MAGIC: u32 = 0x4650_8001;
const FPSIMD_SIZE: u32 = 528;

const FLAG_SIGINFO: u64 = 4;
const FLAG_RESTORER: u64 = 0x0400_0000;

/// The condition flags. The other bits of the state are 0 in a user program.
const NZCV: u64 = 0xF000_0000;

// Sets of registers for debuggers, from include/uapi/linux/elf.h and
// arch/arm64/include/uapi/asm/ptrace.h.

/// `struct user_pt_regs`: x0 to x30, sp, pc and pstate.
const NT_PRSTATUS: u32 = 1;
/// `struct user_fpsimd_state`: v0 to v31, fpsr, fpcr, and 8 bytes that nobody uses.
const NT_PRFPREG: u32 = 2;
/// The register for the thread's own data, and a second one that only newer processors have.
const NT_ARM_TLS: u32 = 0x401;
/// The number of a call, while the thread is stopped before or after it.
const NT_ARM_SYSTEM_CALL: u32 = 0x404;

fn write<T: memory::Number>(control: &Control, address: u64, value: T) {
    memory::write(control, address, value);
}

fn read<T: memory::Number>(control: &Control, address: u64) -> T {
    memory::read(control, address)
}

impl Linux for Arm64 {
    const PLATFORM: &'static str = "aarch64";
    const FEATURES: [u64; 2] = [HWCAP, 0];
    /// `mov x8, #139` and `svc #0`. Debuggers and libgcc recognize a signal handler's
    /// caller by exactly these two instructions.
    const RETURN_FROM_SIGNAL: &'static [u8] = &[0x68, 0x11, 0x80, 0xd2, 0x01, 0x00, 0x00, 0xd4];
    const CODE_ALIGNMENT: u64 = 4;
    const SIGNAL_FRAME_SIZE: u64 = FRAME_SIZE + FRAME_RECORD_SIZE + 16;
    const SMALLEST_SIGNAL_STACK: u64 = 5120;
    const STEP_OVER_CALL: i32 = SI_USER;

    fn new_cpu(entry: u64, stack: u64) -> Cpu {
        let mut cpu = Cpu::default();
        cpu.control.pc = entry;
        cpu.x[SP] = stack;
        cpu
    }

    #[inline(always)]
    fn call_number(cpu: &Cpu) -> u32 {
        cpu.x[8] as u32
    }

    #[inline(always)]
    fn call(cpu: &Cpu) -> Call {
        Call { number: cpu.x[8] as u32, arguments: cpu.x[..6].try_into().unwrap() }
    }

    #[inline(always)]
    fn set_result(cpu: &mut Cpu, result: i64) {
        cpu.x[0] = result as u64;
    }

    fn clone_request(
        &[flags, stack, parent_tid, thread_pointer, child_tid, _]: &[u64; 6],
    ) -> CloneRequest {
        CloneRequest { flags, stack, parent_tid, child_tid, thread_pointer }
    }

    fn stack_pointer(cpu: &Cpu) -> u64 {
        cpu.x[SP]
    }

    fn set_stack_pointer(cpu: &mut Cpu, address: u64) {
        cpu.x[SP] = address;
    }

    fn set_thread_pointer(cpu: &mut Cpu, address: u64) {
        cpu.tpidr = address;
    }

    fn frame_address(stack: u64) -> u64 {
        ((stack & !15) - FRAME_RECORD_SIZE - FRAME_SIZE) & !15
    }

    fn enter_handler(cpu: &mut Cpu, address: u64, _stack: u64, frame: &SignalFrame) {
        let control = &cpu.control;
        // Everything that is not written below has to be 0.
        memory::fill(control, address, 0, FRAME_SIZE as usize);
        memory::write_bytes(control, address + INFO, frame.info);

        write(control, address + CONTEXT_STACK, frame.alt_stack.start);
        write(control, address + CONTEXT_STACK + 8, frame.alt_stack.flags);
        write(control, address + CONTEXT_STACK + 16, frame.alt_stack.size);
        write(control, address + CONTEXT_MASK, frame.delivery.old_mask);

        write(control, address + FAULT_ADDRESS, frame.delivery.address);
        for (index, &value) in cpu.x[..31].iter().enumerate() {
            write(control, address + REGISTERS + 8 * index as u64, value);
        }
        write(control, address + STACK_POINTER, cpu.x[SP]);
        write(control, address + PC, control.pc);
        write(control, address + PSTATE, cpu.nzcv as u64 & NZCV);

        let vectors = address + RECORDS;
        write(control, vectors, FPSIMD_MAGIC);
        write(control, vectors + 4, FPSIMD_SIZE);
        write(control, vectors + 8, cpu.fpsr);
        write(control, vectors + 12, cpu.fpcr);
        for (index, &value) in cpu.v.iter().enumerate() {
            write(control, vectors + 16 + 16 * index as u64, value);
        }

        let record = address + FRAME_SIZE;
        write(control, record, cpu.x[29]);
        write(control, record + 8, cpu.x[30]);

        let delivery = frame.delivery;
        cpu.x[0] = delivery.signal as u64;
        if delivery.flags & FLAG_SIGINFO != 0 {
            cpu.x[1] = address + INFO;
            cpu.x[2] = address + CONTEXT;
        }
        cpu.x[SP] = address;
        cpu.x[29] = record;
        cpu.x[30] =
            if delivery.flags & FLAG_RESTORER != 0 { delivery.restorer } else { frame.return_code };
        cpu.control.pc = delivery.handler;
        // An exclusive store must not succeed after a signal came in between.
        cpu.exclusive_address = NO_EXCLUSIVE;
    }

    fn frame_to_leave(cpu: &Cpu) -> Range<u64> {
        cpu.x[SP]..cpu.x[SP].saturating_add(FRAME_SIZE)
    }

    fn after_fork(_: &mut Cpu) {
        arm64::release_locks();
    }

    fn leave_handler(cpu: &mut Cpu) -> Option<Restored> {
        let address = cpu.x[SP];
        if address % 16 != 0 {
            return None;
        }
        let control = &cpu.control;
        let vectors = find_vectors(control, address)?;
        let pstate: u64 = read(control, address + PSTATE);
        let alt_stack = AltStack {
            start: read(control, address + CONTEXT_STACK),
            flags: read(control, address + CONTEXT_STACK + 8),
            padding: 0,
            size: read(control, address + CONTEXT_STACK + 16),
        };
        cpu.fpsr = read(control, vectors + 8);
        cpu.fpcr = read(control, vectors + 12);
        for (index, value) in cpu.v.iter_mut().enumerate() {
            *value = read(control, vectors + 16 + 16 * index as u64);
        }
        for (index, value) in cpu.x[..31].iter_mut().enumerate() {
            *value = read(control, address + REGISTERS + 8 * index as u64);
        }
        cpu.x[SP] = read(control, address + STACK_POINTER);
        let pc = read(control, address + PC);
        cpu.nzcv = (pstate & NZCV) as u32;
        cpu.control.pc = pc;
        cpu.exclusive_address = NO_EXCLUSIVE;
        Some(Restored { mask: address + CONTEXT_MASK, alt_stack })
    }

    fn registers(cpu: &Cpu, set: u32, place: Place) -> Option<Vec<u8>> {
        // On Linux, it is behind the instruction by then.
        let is_ahead = place == Place::BeforeCall;
        let pc = if is_ahead { cpu.control.pc + Self::CALL_LENGTH } else { cpu.control.pc };
        let state = [pc, cpu.nzcv as u64 & NZCV];
        Some(match set {
            NT_PRSTATUS => {
                cpu.x.iter().chain(&state).flat_map(|value| value.to_le_bytes()).collect()
            }
            NT_PRFPREG => {
                let control = cpu.fpsr as u128 | (cpu.fpcr as u128) << 32;
                cpu.v.iter().chain(&[control]).flat_map(|value| value.to_le_bytes()).collect()
            }
            NT_ARM_TLS => [cpu.tpidr, 0].iter().flat_map(|value| value.to_le_bytes()).collect(),
            NT_ARM_SYSTEM_CALL => match place {
                Place::BeforeCall | Place::AfterCall(_) => (cpu.x[8] as u32).to_le_bytes().into(),
                _ => (-1i32).to_le_bytes().into(),
            },
            _ => return None,
        })
    }

    fn set_registers(cpu: &mut Cpu, set: u32, bytes: &[u8], place: Place) -> bool {
        let is_in_call = place == Place::Interrupted;
        let long = |index: usize| u64::from_le_bytes(*bytes[8 * index..].first_chunk().unwrap());
        let vector =
            |index: usize| u128::from_le_bytes(*bytes[16 * index..].first_chunk().unwrap());
        // As in a signal handler: an exclusive store must not succeed if somebody else was there.
        cpu.exclusive_address = NO_EXCLUSIVE;
        match set {
            NT_PRSTATUS => {
                let count = cpu.x.len();
                let is_same = cpu.control.pc == long(count);
                cpu.x = core::array::from_fn(long);
                cpu.control.pc = long(count);
                if place == Place::BeforeCall {
                    cpu.control.pc = cpu.control.pc.wrapping_sub(Self::CALL_LENGTH);
                }
                cpu.nzcv = (long(count + 1) & NZCV) as u32;
                return is_in_call && is_same;
            }
            NT_PRFPREG => {
                cpu.v = core::array::from_fn(vector);
                let control = vector(cpu.v.len());
                (cpu.fpsr, cpu.fpcr) = (control as u32, (control >> 32) as u32);
            }
            // -1 is no call at all.
            NT_ARM_SYSTEM_CALL if place == Place::BeforeCall => {
                cpu.x[8] = u32::from_le_bytes(*bytes.first_chunk().unwrap()) as u64;
            }
            NT_ARM_SYSTEM_CALL => {}
            _ => cpu.tpidr = long(0),
        }
        is_in_call
    }
}

/// Finds the record with the vector registers. Linux requires one.
fn find_vectors(control: &Control, frame: u64) -> Option<u64> {
    let mut at = 0;
    while at + 8 <= RECORDS_SIZE {
        let record = frame + RECORDS + at;
        let (magic, size): (u32, u32) = (read(control, record), read(control, record + 4));
        if magic == FPSIMD_MAGIC {
            return (size == FPSIMD_SIZE).then_some(record);
        }
        if magic == 0 || size < 16 || size % 16 != 0 {
            return None;
        }
        at += size as u64;
    }
    None
}
