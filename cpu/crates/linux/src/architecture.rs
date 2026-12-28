//! What this crate has to know about an architecture's Linux: where the arguments of
//! a call are, and what a signal frame looks like. Everything else is the same on all
//! of them.

use crate::kernel::{self, Delivery};
use crate::signals::ILL_ILLOPC;
use alloc::vec::Vec;
use guest::Architecture;

/// A Linux call, as the program made it.
#[derive(Clone, Copy, Debug)]
pub struct Call {
    /// The generic number, which is that of arm64.
    pub number: u32,
    pub arguments: [u64; 6],
}

/// What `clone` was asked for.
#[derive(Clone, Copy, Debug, Default)]
pub struct CloneRequest {
    pub flags: u64,
    /// The end of the child's stack, or 0 to stay on this one.
    pub stack: u64,
    pub parent_tid: u64,
    pub child_tid: u64,
    pub thread_pointer: u64,
}

/// A stack for signal handlers, as `sigaltstack` sets it.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AltStack {
    pub start: u64,
    pub flags: u32,
    pub padding: u32,
    pub size: u64,
}

/// What a signal handler gets.
pub struct SignalFrame<'a> {
    pub delivery: &'a Delivery,
    /// `siginfo`, which has the same layout on all 64-bit architectures.
    pub info: &'a [u8; 128],
    pub alt_stack: AltStack,
    /// The code that the handler returns to, if the program does not bring its own.
    pub return_code: u64,
}

/// What `rt_sigreturn` takes out of a frame, besides the registers.
pub struct Restored {
    /// Where the blocked signals are, for `rt_sigprocmask`.
    pub mask: u64,
    pub alt_stack: AltStack,
}

/// Where a thread is while a debugger looks at it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// Between two instructions.
    Code,
    /// A call was interrupted and is going to be made again. `pc` is at its instruction.
    Interrupted,
    /// It is going to make a call, and the debugger wants to see that. `pc` is at its instruction.
    BeforeCall,
    /// It has made the call with this number, as the program knows it.
    AfterCall(u32),
}

pub trait Linux: Architecture {
    /// `AT_PLATFORM`.
    const PLATFORM: &'static str;
    /// `AT_HWCAP` and `AT_HWCAP2`: which instructions a program may use.
    const FEATURES: [u64; 2];
    /// The code that a signal handler returns to: it calls `rt_sigreturn`.
    const RETURN_FROM_SIGNAL: &'static [u8];
    /// Every instruction begins at a multiple of this.
    const CODE_ALIGNMENT: u64;
    /// How much a signal frame needs at most, for `AT_MINSIGSTKSZ`.
    const SIGNAL_FRAME_SIZE: u64;
    /// The smallest stack that `sigaltstack` accepts.
    const SMALLEST_SIGNAL_STACK: u64;
    /// `si_code` for an instruction that does not exist.
    const UNDEFINED: i32 = ILL_ILLOPC;
    /// `si_code` of the SIGTRAP after a call, if a debugger has the thread run one instruction at
    /// a time.
    const STEP_OVER_CALL: i32;

    /// The state in which Linux starts a program.
    fn new_cpu(entry: u64, stack: u64) -> Self::Cpu;

    fn call(cpu: &Self::Cpu) -> Call;
    /// The number of the call as the program knows it.
    fn call_number(cpu: &Self::Cpu) -> u32;
    fn set_result(cpu: &mut Self::Cpu, result: i64);
    /// The order of the arguments of `clone` is not the same everywhere.
    fn clone_request(arguments: &[u64; 6]) -> CloneRequest;

    fn stack_pointer(cpu: &Self::Cpu) -> u64;
    fn set_stack_pointer(cpu: &mut Self::Cpu, address: u64);
    fn set_thread_pointer(cpu: &mut Self::Cpu, address: u64);

    /// Where the frame begins if the handler's stack ends at `stack`.
    fn frame_address(stack: u64) -> u64;
    /// Writes a signal frame, and continues at the handler. The caller has made sure that
    /// the memory from `address` to `stack` exists.
    fn enter_handler(cpu: &mut Self::Cpu, address: u64, stack: u64, frame: &SignalFrame);
    /// Takes the registers back from the frame that the stack pointer is at. The caller
    /// has made sure that the frame's memory exists. Returns `None` if it is not a frame.
    fn leave_handler(cpu: &mut Self::Cpu) -> Option<Restored>;
    /// The memory of the frame that `leave_handler` is going to read.
    fn frame_to_leave(cpu: &Self::Cpu) -> core::ops::Range<u64>;

    // --- For debuggers ------------------------------------------------------------------

    /// A set of registers, in the layout that it has in a core file, which is also where its number
    /// comes from. `None` if there is no such set.
    fn registers(cpu: &Self::Cpu, set: u32, place: Place) -> Option<Vec<u8>>;
    /// Changes all registers of a set. `bytes` is as long as what `registers` returns. Returns
    /// whether the interrupted call is still made again: not if the thread is somewhere else now.
    fn set_registers(cpu: &mut Self::Cpu, set: u32, bytes: &[u8], place: Place) -> bool;

    // --- Only for some architectures ----------------------------------------------------

    /// Makes a call that the emulator has nothing else to do with.
    #[inline(always)]
    fn kernel_call(_: &mut Self::Cpu, call: &Call) -> i64 {
        kernel::call(call.number, call.arguments)
    }

    /// Other threads or processes see this thread's memory accesses from now on.
    fn shares_memory(_: &mut Self::Cpu) {}

    /// Gives a new thread the registers of the one that starts it.
    ///
    /// # Safety
    /// `child` is what the last thread in this place has left behind, or zeros.
    unsafe fn copy_cpu(cpu: &Self::Cpu, child: *mut Self::Cpu) {
        unsafe { child.copy_from_nonoverlapping(cpu, 1) }
    }

    /// This process is the child of a `fork`. The other threads of its parent are not in it,
    /// whatever they were doing.
    fn after_fork(_: &mut Self::Cpu) {}

    /// wasm code trapped. `pc` becomes the address of the instruction that did it.
    fn after_trap(_: &mut Self::Cpu) {}
}
