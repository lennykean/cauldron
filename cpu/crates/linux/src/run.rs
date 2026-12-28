//! The loop that every thread is in: run the program's code until something else has to
//! happen, and then do that.

use crate::architecture::{Linux, Place};
use crate::kernel::{self, Doing, number::MADVISE};
use crate::mappings::{EXECUTE, PAGE, WRITE};
use crate::memory::{self, CODE_EPOCH, MODE};
use crate::signals::*;
use crate::threads::{self, Thread};
use crate::{calls, signals};
use core::sync::atomic::Ordering::SeqCst;
use guest::{Control, Exit, memory_mode};

/// What runs the program's code: the interpreter, or the translator with the interpreter
/// behind it. There is one for each worker.
pub trait Engine<A: Linux> {
    /// Runs code until there is something else to do. Can return `Lookup` at any time, which
    /// means that there is nothing, and that it wants to go on. Never returns `CodeChanged`:
    /// nobody else has to know.
    ///
    /// Whatever takes time in here has to be a function that returns now and then, and that
    /// nobody moves into the endless loop of [`run`]. Browsers only use the optimized version
    /// of a function for new calls, never for one that is already running. This made the
    /// interpreter 1.6 times as fast. `#[inline(never)]` is not enough, because wasm-opt does
    /// not know about it. See `--no-inline` in cpu/build.mjs.
    fn run(&mut self, cpu: &mut A::Cpu) -> Exit;

    /// Runs code until the next jump. Every access to memory is checked against the map, which
    /// translated code does not do. Never returns `CodeChanged` either.
    fn interpret(&mut self, cpu: &mut A::Cpu) -> Exit;

    /// Addresses can mean more from now on, see [`guest::memory_mode`]. So translations that do
    /// not know about it are wrong. This comes before `mappings_changed`.
    fn mode_changed(&mut self);

    /// The function table may have nothing to do with this program.
    fn mappings_changed(&mut self);
}

/// Runs a thread until it ends. The thread can also have been held or saved somewhere in
/// here: only what is in memory counts.
pub fn run<A: Linux>(thread: &mut Thread<A>, engine: &mut impl Engine<A>) -> ! {
    // A held thread goes on in `take_signal`.
    signals::take_signals(thread);
    loop {
        if threads::come_back(&thread.common) {
            learn_about_code(thread, engine);
        }
        let steps = thread.common.steps;
        let exit = if steps {
            if core::mem::take(&mut thread.common.has_opened) {
                memory::lock().settle();
            }
            step::<A>(&mut thread.cpu)
        } else if thread.common.has_opened {
            run_until_settled(thread, engine)
        } else {
            engine.run(&mut thread.cpu)
        };
        threads::go_away(&thread.common);
        memory::note_stack_pointer(A::stack_pointer(&thread.cpu));
        let pc = thread.control().pc;
        match exit {
            Exit::Call => {
                let number = A::call_number(&thread.cpu);
                if thread.common.stops_at_calls && !stop_before(thread, Doing::Call) {
                    continue;
                }
                let is_over = calls::carry_out(thread);
                // The thread may stand for another process now, see `Thread::vfork`.
                if is_over && thread.common.stops_at_calls && kernel::announce(Doing::CallIsOver) {
                    thread.common.stop_at = Some(Place::AfterCall(number));
                    signals::take_signals(thread);
                }
                if is_over && thread.common.steps {
                    fault(thread, SIGTRAP, A::STEP_OVER_CALL, thread.control().pc);
                    continue;
                }
                if !guest::memory::flag(thread.control()) {
                    continue;
                }
                answer_flag(thread);
            }
            Exit::Interrupt => answer_flag(thread),
            Exit::Break => fault(thread, SIGTRAP, TRAP_BRKPT, pc),
            Exit::Undefined => {
                let (signal, code) = why_undefined::<A>(pc);
                fault(thread, signal, code, pc);
            }
            Exit::Fault => {
                let info = thread.control().exit_info;
                fault(thread, info as u32 as i32, (info >> 32) as i32, pc);
            }
            Exit::Lookup | Exit::CodeChanged if steps => fault(thread, SIGTRAP, TRAP_TRACE, pc),
            Exit::Lookup | Exit::CodeChanged => {}
        }
    }
}

/// Runs one instruction, because a debugger wants to see what each of them does.
fn step<A: Linux>(cpu: &mut A::Cpu) -> Exit {
    let exit = A::step(cpu);
    if exit == Exit::CodeChanged {
        // Usually, the engine does this.
        guest::changes::changed(A::control(cpu).exit_info & !63, 64);
    }
    exit
}

/// Runs the code behind a call that has made a large area writable, see `Memory::protect`. If the
/// program gives it back right away, `madvise` settles it.
#[inline(never)]
fn run_until_settled<A: Linux>(thread: &mut Thread<A>, engine: &mut impl Engine<A>) -> Exit {
    const MOST_JUMPS: u32 = 500;
    let mut exit = Exit::Lookup;
    for _ in 0..MOST_JUMPS {
        // `Engine::run` knows what to do then.
        let is_unusual =
            guest::memory::flag(thread.control()) || thread.control().pc > u32::MAX as u64;
        if is_unusual || exit != Exit::Lookup {
            break;
        }
        exit = engine.interpret(&mut thread.cpu);
    }
    thread.common.has_opened = false;
    if exit != Exit::Call || A::call(&thread.cpu).number != MADVISE {
        memory::lock().settle();
    }
    exit
}

/// Stops at a call if a debugger wants to see it. Returns whether to make it now. Otherwise, the
/// thread is somewhere else.
#[inline(never)]
pub fn stop_before<A: Linux>(thread: &mut Thread<A>, doing: Doing) -> bool {
    if !kernel::announce(doing) {
        return true;
    }
    // Like this, the thread can also be saved, and it makes the call when it is there again.
    let control = thread.control_mut();
    control.pc -= A::CALL_LENGTH;
    let pc = control.pc;
    thread.common.was_interrupted = true;
    thread.common.stop_at = Some(Place::BeforeCall);
    signals::take_signals(thread);
    let control = thread.control_mut();
    if control.pc != pc {
        return false;
    }
    control.pc += A::CALL_LENGTH;
    true
}

fn answer_flag<A: Linux>(thread: &mut Thread<A>) {
    if kernel::check_in() || guest::memory::flag(thread.control()) {
        signals::take_signals(thread);
    }
}

/// The program did something wrong. If it has a handler, it goes on there.
fn fault<A: Linux>(thread: &mut Thread<A>, signal: i32, code: i32, address: u64) {
    kernel::fault(signal, code, address);
    signals::take_signals(thread);
}

/// The CPU found no instruction. Often that is because there is no code at all, for example
/// after a call through a null pointer.
fn why_undefined<A: Linux>(pc: u64) -> (i32, i32) {
    why_no_code::<A>(pc).unwrap_or((SIGILL, A::UNDEFINED))
}

/// The signal and its code if nothing can run at this address.
fn why_no_code<A: Linux>(pc: u64) -> Option<(i32, i32)> {
    if !pc.is_multiple_of(A::CODE_ALIGNMENT) {
        return Some((SIGBUS, BUS_ADRALN));
    }
    let memory = memory::lock();
    if memory.runs_by_name(pc) {
        return None;
    }
    match memory.find_for_program(pc) {
        None => Some((SIGSEGV, SEGV_MAPERR)),
        Some(found) if found.is_past_file() => Some((SIGBUS, BUS_ADRERR)),
        Some(found) if found.protection & EXECUTE == 0 => Some((SIGSEGV, SEGV_ACCERR)),
        Some(_) => None,
    }
}

/// Tells the function table what code there is now.
fn learn_about_code<A: Linux>(thread: &mut Thread<A>, engine: &mut impl Engine<A>) {
    let epoch = CODE_EPOCH.load(SeqCst);
    let (mode, before) = (MODE.load(SeqCst), thread.control().memory_mode);
    if mode != before {
        thread.control_mut().memory_mode = mode;
        if mode & !before & memory_mode::SHARED != 0 {
            A::shares_memory(&mut thread.cpu);
        }
        engine.mode_changed();
    }
    engine.mappings_changed();
    memory::lock().each_code(kernel::map_code);
    thread.control_mut().code_epoch = epoch;
    thread.common.seen_epoch.store(epoch, SeqCst);
    crate::lock::wake(&thread.common.seen_epoch);
}

/// wasm code trapped while this thread ran. Usually, the program gets a signal for it.
///
/// The interpreter traps before it changes anything, so everything is exact, also for a handler
/// that repairs something and goes back. Translated code keeps registers to itself. Then the
/// signal frame has the state from when that code began, or from its last call.
pub fn trapped<A: Linux>(thread: &mut Thread<A>, signal: i32) {
    threads::go_away(&thread.common);
    A::after_trap(&mut thread.cpu);
    let control = thread.control_mut();
    let was_in_region = control.pc & Control::IN_REGION != 0;
    control.pc &= !Control::IN_REGION;
    let fault = if was_in_region {
        Some((signal, usual_code(signal), control.pc))
    } else {
        why_trapped(thread, signal)
    };
    if let Some((signal, code, address)) = fault {
        kernel::fault(signal, code, address);
    }
}

fn usual_code(signal: i32) -> i32 {
    match signal {
        SIGSEGV => SEGV_MAPERR,
        SIGBUS => BUS_ADRALN,
        _ => ILL_ILLOPC,
    }
}

/// What was wrong with the instruction at `pc`: the signal, its code, and the first address
/// that the program may not use. `None` means that the instruction has to run again.
fn why_trapped<A: Linux>(thread: &mut Thread<A>, signal: i32) -> Option<(i32, i32, u64)> {
    let pc = thread.control().pc;
    if let Some((signal, code)) = why_no_code::<A>(pc) {
        return Some((signal, code, pc));
    }
    if signal == SIGSEGV && memory::lock().settle() {
        // Everything was only forbidden to find out whether the program writes there.
        return None;
    }
    let Some((start, length)) = A::access(&thread.cpu) else {
        return Some((signal, usual_code(signal), pc));
    };
    if signal != SIGSEGV {
        return Some((signal, usual_code(signal), start));
    }
    // The second page counts from its beginning.
    let second = (start.saturating_add(length - 1) & !(PAGE as u64 - 1)).max(start);
    let mut read_only = None;
    for address in [start, second] {
        let mut memory = memory::lock();
        match memory.find_for_program(address) {
            None if memory.open_on_demand(address) => return None,
            None => return Some((SIGSEGV, SEGV_MAPERR, address)),
            Some(found) if found.is_past_file() => return Some((SIGBUS, BUS_ADRERR, address)),
            Some(found) if found.protection == 0 => return Some((SIGSEGV, SEGV_ACCERR, address)),
            Some(found) if found.protection & WRITE == 0 => read_only = read_only.or(Some(address)),
            Some(_) => {}
        }
    }
    // The program may read here. So either another thread has just added this memory, and this
    // one did not know yet, see `guest::memory::notice_growth`. Or it is a page that can only
    // be read. Then the same thing happens again.
    if thread.common.repeated == [pc, start] {
        thread.common.repeated = [0; 2];
        return Some((SIGSEGV, SEGV_ACCERR, read_only.unwrap_or(start)));
    }
    #[cfg(target_family = "wasm")]
    guest::memory::look_again();
    thread.common.repeated = [pc, start];
    None
}
