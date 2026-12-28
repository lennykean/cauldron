//! Linux on x86-64.

mod calls;

use crate::architecture::*;
use crate::kernel::errno::ENOSYS;
use crate::mappings::READ;
use crate::signals::{
    ILL_ILLOPN, SEGV_MAPERR, SI_KERNEL, SIGFPE, SIGILL, SIGSEGV, SIGTRAP, TRAP_BRKPT,
};
use alloc::vec::Vec;
use core::ops::Range;
use guest::{Architecture, Control, memory};
use x64::interpret::system;
use x64::state::{FS, GS, MXCSR_START, RAX, RDI, RDX, RSI, RSP};
use x64::x87::X87;
use x64::{Cpu, X64};

// The parts of a signal frame, from arch/x86/include/asm/sigframe.h and
// arch/x86/include/uapi/asm/sigcontext.h.

/// `struct rt_sigframe`: where the handler returns to, ucontext, then siginfo.
const RETURN_TO: u64 = 0;
const CONTEXT: u64 = 8;
// In ucontext:
const CONTEXT_FLAGS: u64 = CONTEXT;
const CONTEXT_STACK: u64 = CONTEXT + 16;
const MACHINE: u64 = CONTEXT + 40;
const CONTEXT_MASK: u64 = CONTEXT + 296;
const INFO: u64 = CONTEXT + 304;
const FRAME_SIZE: u64 = INFO + 128;
// In its `uc_mcontext`. The registers come first.
const PC: u64 = MACHINE + 128;
const FLAGS: u64 = MACHINE + 136;
/// `cs`, `gs`, `fs` and `ss`, 2 bytes each.
const SEGMENTS: u64 = MACHINE + 144;
const TRAP: u64 = MACHINE + 160;
const OLD_MASK: u64 = MACHINE + 168;
const FAULT_ADDRESS: u64 = MACHINE + 176;
/// The address of what `fxsave` writes. It is above the frame.
const FLOATS: u64 = MACHINE + 184;
const FLOATS_SIZE: u64 = 512;

/// The numbers of the registers in the order of the frame: r8 to r15, rdi, rsi, rbp, rbx, rdx,
/// rax, rcx and rsp.
const ORDER: [usize; 16] = [8, 9, 10, 11, 12, 13, 14, 15, 7, 6, 5, 3, 2, 0, 1, 4];

/// UC_SIGCONTEXT_SS and UC_STRICT_RESTORE_SS: `ss` is in the frame.
const HAS_STACK_SEGMENT: u64 = 6;
/// The segments of every 64-bit program, `cs` and `ss`.
const CODE_SEGMENT: u64 = 0x33;
const STACK_SEGMENT: u64 = 0x2B;
const USER_SEGMENTS: u64 = CODE_SEGMENT | STACK_SEGMENT << 48;

// Sets of registers for debuggers, from include/uapi/linux/elf.h.

/// `struct user_regs_struct`, see arch/x86/include/asm/user_64.h.
const NT_PRSTATUS: u32 = 1;
/// What `fxsave` writes.
const NT_PRFPREG: u32 = 2;
/// How many registers `struct user_regs_struct` has.
const USER_REGISTERS: usize = 27;
/// The numbers of those that it begins with: r15 to r12, rbp, rbx, r11 to r8, rax, rcx, rdx, rsi
/// and rdi.
const USER_ORDER: [usize; 15] = [15, 14, 13, 12, 5, 3, 11, 10, 9, 8, 0, 1, 2, 6, 7];
// Where some of them are.
const USER_RAX: usize = 10;
/// The number of the call that the thread is in, or -1.
const USER_CALL: usize = 15;
const USER_RIP: usize = 16;
const USER_FLAGS: usize = 18;
const USER_RSP: usize = 19;
const USER_FS: usize = 21;
const USER_GS: usize = 22;

/// What Linux has in `rax` while it is not clear yet whether an interrupted call is made again:
/// ERESTARTSYS, ERESTARTNOINTR, ERESTARTNOHAND and ERESTART_RESTARTBLOCK.
const MADE_AGAIN: [i64; 4] = [-512, -513, -514, -516];

/// Functions use this much below their stack pointer, without saying so.
const RED_ZONE: u64 = 128;

const FLAG_RESTORER: u64 = 0x0400_0000;

/// The direction and the trap flag. A handler starts without them.
const DIRECTION_AND_TRAP: u64 = 0x500;

fn write<T: memory::Number>(control: &Control, address: u64, value: T) {
    memory::write(control, address, value);
}

fn read<T: memory::Number>(control: &Control, address: u64) -> T {
    memory::read(control, address)
}

/// Where the floating point registers are if the handler's stack ends at `stack`.
fn floats_address(stack: u64) -> u64 {
    (stack - RED_ZONE - FLOATS_SIZE) & !63
}

/// Which trap it was, for programs that look at `trapno`.
fn trap_number(signal: i32, code: i32) -> u64 {
    const FPE_INTDIV: i32 = 1;
    match (signal, code) {
        (_, ..=0) => 0,
        (SIGFPE, FPE_INTDIV) => 0,
        (SIGFPE, _) => 19,
        (SIGTRAP, SI_KERNEL) => 3,
        (SIGTRAP, _) => 1,
        (SIGILL, _) => 6,
        (SIGSEGV, SI_KERNEL) => 13,
        (SIGSEGV, _) => 14,
        _ => 0,
    }
}

fn clear_floats(cpu: &mut Cpu) {
    cpu.x87 = X87::default();
    cpu.xmm = [0; 16];
    cpu.mxcsr = MXCSR_START;
}

impl Linux for X64 {
    const PLATFORM: &'static str = "x86_64";
    /// What `cpuid` says about features in `edx`.
    const FEATURES: [u64; 2] = [system::FEATURES as u64, 0];
    /// `mov rax, 15` and `syscall`, as in every C library: debuggers and libgcc recognize a
    /// signal handler's caller by exactly these bytes.
    const RETURN_FROM_SIGNAL: &'static [u8] = &[0x48, 0xC7, 0xC0, 15, 0, 0, 0, 0x0F, 0x05];
    const CODE_ALIGNMENT: u64 = 1;
    const SIGNAL_FRAME_SIZE: u64 = FRAME_SIZE + FLOATS_SIZE + 64 + RED_ZONE + 16;
    const SMALLEST_SIGNAL_STACK: u64 = 2048;
    const STEP_OVER_CALL: i32 = TRAP_BRKPT;
    const UNDEFINED: i32 = ILL_ILLOPN;

    fn new_cpu(entry: u64, stack: u64) -> Cpu {
        let mut cpu = Cpu::default();
        cpu.control.pc = entry;
        cpu.regs[RSP] = stack;
        cpu
    }

    #[inline(always)]
    fn call_number(cpu: &Cpu) -> u32 {
        cpu.regs[RAX] as u32
    }

    #[inline(always)]
    fn call(cpu: &Cpu) -> Call {
        let [rdi, rsi, rdx, r10, r8, r9] = [7, 6, 2, 10, 8, 9].map(|number| cpu.regs[number]);
        calls::to_generic(cpu.regs[RAX] as u32, [rdi, rsi, rdx, r10, r8, r9])
    }

    #[inline(always)]
    fn set_result(cpu: &mut Cpu, result: i64) {
        cpu.regs[RAX] = result as u64;
    }

    fn clone_request(
        &[flags, stack, parent_tid, child_tid, thread_pointer, _]: &[u64; 6],
    ) -> CloneRequest {
        CloneRequest { flags, stack, parent_tid, child_tid, thread_pointer }
    }

    fn stack_pointer(cpu: &Cpu) -> u64 {
        cpu.regs[RSP]
    }

    fn set_stack_pointer(cpu: &mut Cpu, address: u64) {
        cpu.regs[RSP] = address;
    }

    fn set_thread_pointer(cpu: &mut Cpu, address: u64) {
        cpu.regs[FS as usize] = address;
    }

    fn frame_address(stack: u64) -> u64 {
        // As after a call: the return address is below a multiple of 16.
        ((floats_address(stack) - FRAME_SIZE) & !15) - 8
    }

    fn enter_handler(cpu: &mut Cpu, address: u64, stack: u64, frame: &SignalFrame) {
        let control = &cpu.control;
        let delivery = frame.delivery;
        // Everything that is not written below has to be 0.
        memory::fill(control, address, 0, (stack - address) as usize - RED_ZONE as usize);

        let has_restorer = delivery.flags & FLAG_RESTORER != 0;
        let return_to = if has_restorer { delivery.restorer } else { frame.return_code };
        write(control, address + RETURN_TO, return_to);
        write(control, address + CONTEXT_FLAGS, HAS_STACK_SEGMENT);
        write(control, address + CONTEXT_STACK, frame.alt_stack.start);
        write(control, address + CONTEXT_STACK + 8, frame.alt_stack.flags);
        write(control, address + CONTEXT_STACK + 16, frame.alt_stack.size);
        write(control, address + CONTEXT_MASK, delivery.old_mask);
        memory::write_bytes(control, address + INFO, frame.info);

        for (index, number) in ORDER.into_iter().enumerate() {
            write(control, address + MACHINE + 8 * index as u64, cpu.regs[number]);
        }
        write(control, address + PC, control.pc);
        write(control, address + FLAGS, cpu.rflags());
        write(control, address + SEGMENTS, USER_SEGMENTS);
        let trap = trap_number(delivery.signal, delivery.code);
        write(control, address + TRAP, trap);
        write(control, address + OLD_MASK, delivery.old_mask);
        if delivery.signal == SIGSEGV && delivery.code >= SEGV_MAPERR && delivery.code != SI_KERNEL
        {
            write(control, address + FAULT_ADDRESS, delivery.address);
        }

        let floats = floats_address(stack);
        write(control, address + FLOATS, floats);
        for (index, part) in system::save(cpu).into_iter().enumerate() {
            write(control, floats + 16 * index as u64, part);
        }

        cpu.regs[RAX] = 0;
        cpu.regs[RDI] = delivery.signal as u64;
        cpu.regs[RSI] = address + INFO;
        cpu.regs[RDX] = address + CONTEXT;
        cpu.regs[RSP] = address;
        cpu.set_rflags(cpu.rflags() & !DIRECTION_AND_TRAP);
        clear_floats(cpu);
        cpu.control.pc = delivery.handler;
    }

    fn frame_to_leave(cpu: &Cpu) -> Range<u64> {
        // The handler's `ret` has taken the first part.
        let start = cpu.regs[RSP].wrapping_sub(CONTEXT);
        start..start.saturating_add(FRAME_SIZE)
    }

    fn leave_handler(cpu: &mut Cpu) -> Option<Restored> {
        let address = Self::frame_to_leave(cpu).start;
        let control = &cpu.control;
        let floats: u64 = read(control, address + FLOATS);
        let mut parts = None;
        if floats != 0 {
            let end = floats.saturating_add(FLOATS_SIZE);
            if floats % 16 != 0 || !crate::memory::allows(floats..end, READ) {
                return None;
            }
            let part = |index: usize| read(control, floats + 16 * index as u64);
            parts = Some(core::array::from_fn(part));
        }
        let alt_stack = AltStack {
            start: read(control, address + CONTEXT_STACK),
            flags: read(control, address + CONTEXT_STACK + 8),
            padding: 0,
            size: read(control, address + CONTEXT_STACK + 16),
        };
        for (index, number) in ORDER.into_iter().enumerate() {
            cpu.regs[number] = read(&cpu.control, address + MACHINE + 8 * index as u64);
        }
        cpu.set_rflags(read(&cpu.control, address + FLAGS));
        match parts {
            Some(parts) => system::restore(cpu, &parts),
            None => clear_floats(cpu),
        }
        cpu.control.pc = read(&cpu.control, address + PC);
        Some(Restored { mask: address + CONTEXT_MASK, alt_stack })
    }

    /// On Linux, `pc` is behind the instruction of an interrupted call. Debuggers know that, and
    /// can tell by the first number of `MADE_AGAIN`.
    fn registers(cpu: &Cpu, set: u32, place: Place) -> Option<Vec<u8>> {
        Some(match set {
            NT_PRSTATUS => {
                let mut all = [0; USER_REGISTERS];
                for (to, number) in all.iter_mut().zip(USER_ORDER) {
                    *to = cpu.regs[number];
                }
                (all[USER_CALL], all[USER_RIP]) = (-1i64 as u64, cpu.control.pc);
                match place {
                    Place::Code => {}
                    Place::Interrupted | Place::BeforeCall => {
                        let is_new = place == Place::BeforeCall;
                        all[USER_CALL] = cpu.regs[RAX];
                        all[USER_RAX] = if is_new { -ENOSYS as i64 } else { MADE_AGAIN[0] } as u64;
                        all[USER_RIP] += X64::CALL_LENGTH;
                    }
                    Place::AfterCall(number) => all[USER_CALL] = number as u64,
                }
                (all[USER_RIP + 1], all[USER_RSP + 1]) = (CODE_SEGMENT, STACK_SEGMENT);
                (all[USER_FLAGS], all[USER_RSP]) = (cpu.rflags(), cpu.regs[RSP]);
                (all[USER_FS], all[USER_GS]) = (cpu.regs[FS as usize], cpu.regs[GS as usize]);
                all.iter().flat_map(|value| value.to_le_bytes()).collect()
            }
            NT_PRFPREG => {
                let mut bytes: Vec<u8> =
                    system::save(cpu).iter().flat_map(|part| part.to_le_bytes()).collect();
                bytes.resize(FLOATS_SIZE as usize, 0);
                bytes
            }
            _ => return None,
        })
    }

    fn set_registers(cpu: &mut Cpu, set: u32, bytes: &[u8], place: Place) -> bool {
        if set != NT_PRSTATUS {
            let part = |index: usize| bytes[16 * index..].first_chunk().unwrap();
            let parts = core::array::from_fn(|index| u128::from_le_bytes(*part(index)));
            system::restore(cpu, &parts);
            return place == Place::Interrupted;
        }
        let long = |index: usize| u64::from_le_bytes(*bytes[8 * index..].first_chunk().unwrap());
        for (index, number) in USER_ORDER.into_iter().enumerate() {
            cpu.regs[number] = long(index);
        }
        cpu.regs[RSP] = long(USER_RSP);
        (cpu.regs[FS as usize], cpu.regs[GS as usize]) = (long(USER_FS), long(USER_GS));
        cpu.set_rflags(long(USER_FLAGS));
        cpu.control.pc = long(USER_RIP);
        // The debugger may also put back what it has seen in the middle of a call.
        let call = long(USER_CALL);
        if place == Place::BeforeCall {
            // -1 is no call at all.
            cpu.regs[RAX] = call;
            cpu.control.pc = cpu.control.pc.wrapping_sub(X64::CALL_LENGTH);
            return false;
        }
        let is_made_again = call as i64 >= 0 && MADE_AGAIN.contains(&(long(USER_RAX) as i64));
        if is_made_again {
            cpu.regs[RAX] = call;
            cpu.control.pc = cpu.control.pc.wrapping_sub(X64::CALL_LENGTH);
        }
        is_made_again
    }

    fn kernel_call(cpu: &mut Cpu, call: &Call) -> i64 {
        calls::carry_out(cpu, call)
    }

    unsafe fn copy_cpu(cpu: &Cpu, child: *mut Cpu) {
        unsafe { cpu.copy_to(child) }
    }

    fn shares_memory(cpu: &mut Cpu) {
        cpu.keep_order();
    }

    fn after_fork(_: &mut Cpu) {
        // Another thread of the parent may have had one of them.
        x64::release_locks();
    }

    fn after_trap(cpu: &mut Cpu) {
        x64::interpret::after_trap(cpu);
    }
}
