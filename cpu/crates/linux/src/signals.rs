//! Signals: taking them from the kernel, running handlers, and going back.
//!
//! The kernel knows which handlers there are and what is blocked. The emulator only
//! builds the frame on the program's stack, as Linux does, and takes it apart again.

use crate::architecture::*;
use crate::kernel::errno::*;
use crate::kernel::{self, Delivery, Doing, Error, Result, number};
use crate::layout;
use crate::mappings::{READ, WRITE};
use crate::memory;
use crate::threads::Thread;
use crate::tracing;
use core::sync::atomic::{AtomicBool, Ordering::SeqCst};
use guest::memory as guest_memory;

pub const SIGILL: i32 = 4;
pub const SIGTRAP: i32 = 5;
pub const SIGBUS: i32 = 7;
pub const SIGFPE: i32 = 8;
pub const SIGSEGV: i32 = 11;
const SIGCHLD: i32 = 17;
pub const SIGSYS: i32 = 31;

/// The program jumped to an address that is not mapped, or that is not code.
pub const SEGV_MAPERR: i32 = 1;
pub const SEGV_ACCERR: i32 = 2;
pub const BUS_ADRALN: i32 = 1;
/// The page is in a mapping, but behind the end of its file.
pub const BUS_ADRERR: i32 = 2;
pub const ILL_ILLOPC: i32 = 1;
pub const ILL_ILLOPN: i32 = 2;
pub const TRAP_BRKPT: i32 = 1;
/// The thread has run one instruction, as a debugger has told it to.
pub const TRAP_TRACE: i32 = 2;
/// The same, but it is at the beginning of a handler now.
const TRAP_HANDLER: i32 = SIGTRAP;
/// `si_code` if a program sends a signal with `kill`.
pub const SI_USER: i32 = 0;
/// `si_code` if the kernel sends a signal by itself.
pub const SI_KERNEL: i32 = 0x80;

const SA_ONSTACK: u64 = 0x0800_0000;
const SA_RESTART: u64 = 0x1000_0000;

// `ss_flags`.
const SS_ONSTACK: u32 = 1;
const SS_DISABLE: u32 = 2;
/// The stack is not used for the next signal while a handler runs on it.
const SS_AUTODISARM: u32 = 1 << 31;

/// Does a call always go on, whatever the handler wants? A new process or thread begins
/// after the handlers of its parent, and programs do not expect that `clone` is interrupted.
fn always_restarts(call: &Call) -> bool {
    matches!(call.number, number::CLONE | number::CLONE3)
}

/// May a call go on after a handler with `SA_RESTART`? Linux decides this for each call:
/// those that wait for a time or for events never do. See signal(7).
fn can_restart(call: &Call) -> bool {
    const FUTEX_COMMAND: u64 = 0x7F;
    const FUTEX_WAIT: u64 = 0;
    const FUTEX_WAIT_BITSET: u64 = 9;
    match call.number {
        number::PSELECT6 | number::PPOLL | number::EPOLL_PWAIT | number::EPOLL_PWAIT2 => false,
        number::IO_GETEVENTS | number::IO_PGETEVENTS => false,
        number::NANOSLEEP | number::CLOCK_NANOSLEEP => false,
        number::RT_SIGTIMEDWAIT | number::RT_SIGSUSPEND => false,
        number::SEMOP | number::SEMTIMEDOP | number::MSGSND | number::MSGRCV => false,
        // Waiting for a futex with a timeout.
        number::FUTEX => {
            let command = call.arguments[1] & FUTEX_COMMAND;
            !(matches!(command, FUTEX_WAIT | FUTEX_WAIT_BITSET) && call.arguments[3] != 0)
        }
        // The old calls of x86-64 that wait are `poll` and `select`.
        number => number < number::OLD,
    }
}

/// Has the process a handler for SIGSEGV that stays? The kernel has it. This is for [`memory::Memory::protect`].
pub static HEARS_OF_FAULTS: AtomicBool = AtomicBool::new(false);

/// `sigaction` has succeeded. `action` is what the program wants from now on, or 0. The child of a `vfork` runs in the
/// memory of its parent, but has handlers of its own: `posix_spawn` and `system` take them all away there.
///
/// A handler for only one signal does not count. Whoever repairs pages needs it again. Such a one writes a report
/// before the program ends, for example in databases that make their settings read-only once they have started.
pub fn note_handler<A: Linux>(thread: &Thread<A>, signal: u64, action: u64) {
    const SIG_IGN: u64 = 1;
    const SA_RESETHAND: u64 = 0x8000_0000;
    if signal == SIGSEGV as u64 && action != 0 && !thread.is_vfork_child() {
        let handler: u64 = guest_memory::read(thread.control(), action);
        let flags: u64 = guest_memory::read(thread.control(), action + 8);
        HEARS_OF_FAULTS.store(handler > SIG_IGN && flags & SA_RESETHAND == 0, SeqCst);
    }
}

/// Runs the handlers of all signals that are waiting. The kernel can hold the thread in
/// here, so at each call of `take_signal`, everything about it has to be in memory.
pub fn take_signals<A: Linux>(thread: &mut Thread<A>) {
    loop {
        let (delivery, wanted) = kernel::take_signal();
        thread.common.steps = wanted.steps;
        thread.common.stops_at_calls = wanted.stops_at_calls;
        let Some(delivery) = delivery else { break };
        if delivery.signal == Delivery::REQUEST {
            tracing::carry_out(thread);
            continue;
        }
        if delivery.signal == 0 && delivery.pid != 0 {
            // Somebody has killed the child of a `vfork`, so whatever it did is over.
            thread.common.was_interrupted = false;
            thread.end_vfork(delivery.pid as i64);
            if thread.common.stops_at_calls {
                kernel::announce(Doing::CallIsOver);
            }
            continue;
        }
        if thread.common.was_interrupted {
            // `pc` is at the instruction, so that the call is made again after the handler.
            let call = A::call(&thread.cpu);
            // If it was not made at all yet, no signal can end it.
            let is_new = thread.common.stop_at == Some(Place::BeforeCall);
            let may_restart = is_new || delivery.flags & SA_RESTART != 0 && can_restart(&call);
            if delivery.done != 0 || !(may_restart || always_restarts(&call)) {
                let is_partly_done = delivery.done != 0;
                let result = if is_partly_done { delivery.done as i64 } else { -EINTR as i64 };
                A::control_mut(&mut thread.cpu).pc += A::CALL_LENGTH;
                A::set_result(&mut thread.cpu, result);
            }
            thread.common.was_interrupted = false;
        }
        // Without a signal, it was a stop that has ended the call.
        if delivery.signal != 0 {
            run_handler(thread, &delivery);
            if wanted.steps {
                kernel::fault(SIGTRAP, TRAP_HANDLER, thread.control().pc);
            }
        }
    }
    // Without a signal, `pc` is still at the instruction, and the call is made again.
    thread.common.was_interrupted = false;
    thread.common.stop_at = None;
}

fn is_on(stack: &AltStack, address: u64) -> bool {
    stack.flags & SS_AUTODISARM == 0 && address > stack.start && address - stack.start <= stack.size
}

fn run_handler<A: Linux>(thread: &mut Thread<A>, delivery: &Delivery) {
    let own = A::stack_pointer(&thread.cpu);
    let alt = thread.common.alt_stack;
    let uses_alt = delivery.flags & SA_ONSTACK != 0 && alt.size != 0 && !is_on(&alt, own);
    let stack = if uses_alt { alt.start + alt.size } else { own };
    // Even below 0, the address stays outside of what is mapped.
    let address = if stack > 2 * A::SIGNAL_FRAME_SIZE { A::frame_address(stack) } else { 0 };
    let overflows = is_on(&alt, own) && address <= alt.start;
    if overflows || !memory::allows(address..stack, WRITE) {
        return give_up(thread, delivery.signal);
    }
    let frame = SignalFrame {
        delivery,
        info: &describe(delivery),
        alt_stack: alt,
        return_code: layout::vdso() as u64,
    };
    A::enter_handler(&mut thread.cpu, address, stack, &frame);
    if alt.flags & SS_AUTODISARM != 0 {
        thread.common.alt_stack = AltStack { flags: SS_DISABLE, ..AltStack::default() };
    }
}

/// There is no room for the frame. The program gets SIGSEGV instead, which it can only
/// handle on another stack. If that was the signal, it ends.
fn give_up<A: Linux>(_: &mut Thread<A>, signal: i32) {
    if signal == SIGSEGV {
        let default = [0u64; 4];
        let action = kernel::address_of(&default) as u64;
        let _ = kernel::call_with(number::RT_SIGACTION, &[SIGSEGV as u64, action, 0, 8]);
    }
    kernel::fault(SIGSEGV, SI_KERNEL, 0);
}

/// `siginfo`. What is in it depends on where the signal comes from.
fn describe(delivery: &Delivery) -> [u8; 128] {
    /// From `timer_create`, `sigqueue`, a finished `mq_notify`, and `SIGIO`.
    const SI_TIMER: i32 = -2;
    const SI_QUEUE: i32 = -1;
    /// A filter of the program did not allow a call.
    const SYS_SECCOMP: i32 = 1;
    let mut info = [0; 128];
    let mut int = |at: usize, value: i32| info[at..at + 4].copy_from_slice(&value.to_le_bytes());
    int(0, delivery.signal);
    int(8, delivery.code);
    let is_fault = delivery.code > 0
        && delivery.code != SI_KERNEL
        && matches!(delivery.signal, SIGILL | SIGTRAP | SIGBUS | SIGFPE | SIGSEGV);
    if is_fault {
        info[16..24].copy_from_slice(&delivery.address.to_le_bytes());
        return info;
    }
    if delivery.signal == SIGSYS && delivery.code == SYS_SECCOMP {
        // What the filter says about it, where it was, and which call for which architecture.
        int(4, delivery.status);
        info[16..24].copy_from_slice(&delivery.address.to_le_bytes());
        info[24..32].copy_from_slice(&delivery.value.to_le_bytes());
        return info;
    }
    int(16, delivery.pid);
    int(20, delivery.uid as i32);
    if delivery.signal == SIGCHLD && delivery.code > 0 {
        int(24, delivery.status);
    } else if delivery.code <= SI_QUEUE {
        if delivery.code == SI_TIMER {
            // Which timer it was, and how often it went off in between.
            int(20, delivery.status);
        }
        info[24..32].copy_from_slice(&delivery.value.to_le_bytes());
    }
    info
}

/// Goes back to where the program was before the signal.
pub fn return_from_handler<A: Linux>(thread: &mut Thread<A>) {
    let frame = A::frame_to_leave(&thread.cpu);
    let restored =
        if memory::allows(frame, READ) { A::leave_handler(&mut thread.cpu) } else { None };
    let Some(Restored { mask, alt_stack }) = restored else {
        kernel::fault(SIGSEGV, SI_KERNEL, 0);
        return take_signals(thread);
    };
    const SIG_SETMASK: u64 = 2;
    let _ = kernel::call_with(number::RT_SIGPROCMASK, &[SIG_SETMASK, mask, 0, 8]);
    // In the program, this call has no arguments and does not return.
    kernel::trace(number::RT_SIGRETURN, &[mask, 0, 0, 0, 0, 0], 0);
    // Linux ignores a stack that it would not accept from `sigaltstack`.
    let _ = set_alt_stack(thread, alt_stack);
}

fn set_alt_stack<A: Linux>(thread: &mut Thread<A>, mut new: AltStack) -> Result<()> {
    if is_on(&thread.common.alt_stack, A::stack_pointer(&thread.cpu)) {
        return Err(Error(EPERM));
    }
    match new.flags & !SS_AUTODISARM {
        SS_DISABLE => (new.start, new.size) = (0, 0),
        0 | SS_ONSTACK if new.size < A::SMALLEST_SIGNAL_STACK => return Err(Error(ENOMEM)),
        0 | SS_ONSTACK => {}
        _ => return Err(Error(EINVAL)),
    }
    new.padding = 0;
    thread.common.alt_stack = new;
    Ok(())
}

/// The call `sigaltstack`.
pub fn sigaltstack<A: Linux>(thread: &mut Thread<A>, new: u64, old: u64) -> Result<i64> {
    const SIZE: u64 = size_of::<AltStack>() as u64;
    let own = A::stack_pointer(&thread.cpu);
    let before = thread.common.alt_stack;
    if new != 0 {
        if !memory::allows(new..new + SIZE, READ) {
            return Err(Error(EFAULT));
        }
        let control = thread.control();
        let new = AltStack {
            start: guest_memory::read(control, new),
            flags: guest_memory::read(control, new + 8),
            padding: 0,
            size: guest_memory::read(control, new + 16),
        };
        set_alt_stack(thread, new)?;
    }
    if old != 0 {
        if !memory::allows(old..old + SIZE, WRITE) {
            return Err(Error(EFAULT));
        }
        let state = match before.size {
            0 => SS_DISABLE,
            _ if is_on(&before, own) => SS_ONSTACK,
            _ => 0,
        };
        let control = thread.control();
        guest_memory::write(control, old, before.start);
        guest_memory::write(control, old + 8, state | before.flags & SS_AUTODISARM);
        guest_memory::write(control, old + 12, 0u32);
        guest_memory::write(control, old + 16, before.size);
    }
    Ok(0)
}
