//! The interpreter. It runs all code that is not hot, and every instruction that the
//! translator does not know.
//!
//! - [`blocks`] decodes code and remembers the result.
//! - [`fast`] has the loop that runs it, with the most frequent instructions inside.
//! - All other instructions are functions in the modules next to it.

mod blocks;
mod fast;
mod integer;
pub mod memory;
mod strings;
pub mod system;
mod vector;

pub use blocks::Decoded;
pub(crate) use blocks::fetch;
pub(crate) use integer::xlat_address;
pub(crate) use vector::{float_signal, masked_address};

use crate::flags::CF;
use crate::instruction::{Instruction, Operation};
use crate::state::{R11, RCX};
use crate::{Cpu, x87};
use alloc::boxed::Box;
use blocks::Missing;
use core::ptr::null;
use core::sync::atomic::{Ordering, fence};
use guest::Exit;
use guest::code::{self, CodeKind};

/// `Ok` if the next instruction comes next. `Err(Exit::Lookup)` after a jump.
///
/// Whoever returns `Err` for a jump or a system call has set `pc`. For everything else, `pc`
/// becomes the address of the instruction.
pub type Flow = Result<(), Exit>;

/// Signals and their codes, for [`Exit::Fault`].
pub mod signal {
    /// SIGFPE, FPE_INTDIV
    pub const DIVISION: u64 = 8 | 1 << 32;
    /// SIGSEGV, SEGV_MAPERR
    pub const NOT_MAPPED: u64 = 11 | 1 << 32;
    /// SIGSEGV, SI_KERNEL: what Linux makes of a "general protection fault".
    pub const PROTECTION: u64 = 11 | 0x80 << 32;
    /// SIGTRAP, SI_KERNEL: `int3`.
    pub const BREAKPOINT: u64 = 5 | 0x80 << 32;
    /// SIGTRAP, TRAP_BRKPT: `int1`.
    pub const DEBUG: u64 = 5 | 1 << 32;
    /// SIGFPE, for floating point errors that the program wants to know about. The code is
    /// in the upper half.
    pub const FLOAT: u64 = 8;
}

/// Runs until a jump was taken, or until something else has to happen.
pub fn run(cpu: &mut Cpu) -> Exit {
    loop {
        if let Err(exit) = run_block(cpu, false) {
            cpu.current = null();
            return exit;
        }
    }
}

/// Runs the one instruction at `pc`. `Lookup` means that it is done.
pub fn step(cpu: &mut Cpu) -> Exit {
    let flow = run_block(cpu, true);
    cpu.current = null();
    match flow {
        Ok(()) => Exit::Lookup,
        Err(exit) => exit,
    }
}

/// Has to be called when wasm has trapped. Sets `pc` to the instruction that did it: inside of
/// a block, `pc` is still the block's beginning.
pub fn after_trap(cpu: &mut Cpu) {
    if !cpu.current.is_null() {
        cpu.control.pc = fast::current_pc(cpu);
        cpu.current = null();
    }
}

#[inline(always)]
fn run_block(cpu: &mut Cpu, is_step: bool) -> Flow {
    let pc = cpu.control.pc;
    let decoded = decoded(cpu);
    decoded.check_epoch(&cpu.control);
    let mut block = match decoded.find(pc, is_step) {
        Some(block) => block,
        None => add_block(cpu, is_step)?,
    };
    let first = unsafe { &*block };
    if fast::is_verify(first) {
        if !blocks::is_unchanged(&cpu.control, pc, first) {
            block = add_block(cpu, is_step)?;
        }
        block = unsafe { block.add(1) };
    }
    fast::execute(cpu, block)
}

#[cold]
#[inline(never)]
fn add_block(cpu: &mut Cpu, is_step: bool) -> Result<*const Instruction, Exit> {
    let pc = cpu.control.pc;
    decoded(cpu).add(&cpu.control, pc, is_step).map_err(|missing| match missing {
        Missing::Undefined => Exit::Undefined,
        // Linux looks at the memory there to find out what is wrong.
        Missing::NotCode if code::find(pc).kind == CodeKind::None => Exit::Undefined,
        Missing::NotCode => {
            cpu.control.exit_info = signal::NOT_MAPPED;
            Exit::Fault
        }
    })
}

/// The blocks of this thread. They are in memory of their own, so they can be used next to
/// the rest of the state.
#[inline(always)]
fn decoded<'a>(cpu: &mut Cpu) -> &'a mut Decoded {
    if cpu.decoded.is_null() {
        cpu.decoded = Box::into_raw(Box::new(Decoded::new()));
    }
    unsafe { &mut *cpu.decoded }
}

/// Gives back the memory that the interpreter has used for this thread.
pub fn release(cpu: &mut Cpu) {
    if !cpu.decoded.is_null() {
        drop(unsafe { Box::from_raw(cpu.decoded) });
        cpu.decoded = core::ptr::null_mut();
    }
}

/// Runs an instruction that is not in the fast loop.
#[inline(never)]
fn general(cpu: &mut Cpu, i: &Instruction) -> Flow {
    use Operation::*;
    match i.operation() {
        Add | Or | Adc | Sbb | And | Sub | Xor | Cmp => integer::arithmetic(cpu, i),
        Rol | Ror | Rcl | Rcr | Shl | Shr | Sal | Sar => integer::shift(cpu, i),
        Shld | Shrd | ShldCl | ShrdCl => integer::double_shift(cpu, i),
        Bt | Bts | Btr | Btc => integer::bit_test(cpu, i),
        Not => integer::not(cpu, i),
        Neg => integer::neg(cpu, i),
        Inc => integer::step_by(cpu, i, 1),
        Dec => integer::step_by(cpu, i, u64::MAX),
        Mul | ImulWide => integer::multiply(cpu, i),
        Div | Idiv => return integer::divide(cpu, i),
        Test => integer::test(cpu, i),
        Imul => integer::multiply_short(cpu, i),
        Bsf | Bsr => integer::bit_scan(cpu, i),
        Popcnt => integer::popcnt(cpu, i),
        Bswap => integer::bswap(cpu, i),
        Crc32Byte | Crc32 => integer::crc32(cpu, i),

        Mov => integer::mov(cpu, i),
        MovWide => cpu.set_reg(i.reg, i.wide_constant()),
        MovzxByte | MovzxWord | MovsxByte | MovsxWord | MovsxDword => integer::extend(cpu, i),
        Lea => integer::lea(cpu, i),
        Xchg => integer::xchg(cpu, i),
        Xadd => integer::xadd(cpu, i),
        Cmpxchg => integer::cmpxchg(cpu, i),
        CmpxchgPair => return integer::cmpxchg_pair(cpu, i),
        Cmov => integer::cmov(cpu, i),
        Set => integer::set(cpu, i),
        ExtendA => integer::extend_a(cpu, i),
        ExtendDa => integer::extend_da(cpu, i),
        Push => integer::push_operand(cpu, i),
        PushConstant => integer::push_sized(cpu, i, i.constant()),
        Pop => integer::pop_operand(cpu, i),
        PushFlags => integer::push_flags(cpu, i),
        PopFlags => integer::pop_flags(cpu, i),
        Lahf => integer::lahf(cpu),
        Sahf => integer::sahf(cpu),
        Clc => cpu.change_flags(CF, 0),
        Stc => cpu.change_flags(CF, CF),
        Cmc => cpu.change_flags(CF, !cpu.flags().arithmetic()),
        Cld => cpu.direction = 0,
        Std => cpu.direction = 1,
        Enter => integer::enter(cpu, i),
        Leave => integer::leave(cpu, i),
        Xlat => integer::xlat(cpu, i),
        MovFromSegment => integer::from_segment(cpu, i),
        MovToSegment => integer::to_segment(cpu, i),
        Movs | Cmps | Stos | Lods | Scas => strings::run(cpu, i),

        Loop => return integer::count_and_jump(cpu, i),
        JmpTo => return integer::jump_to(cpu, i),
        CallTo => return integer::call_to(cpu, i),
        Syscall => {
            // The return address and the flags are part of the interface.
            cpu.control.pc = i.disp as u64;
            cpu.regs[RCX] = i.disp as u64;
            cpu.regs[R11] = cpu.rflags();
            return Err(Exit::Call);
        }
        Breakpoint => {
            // The signal comes after it, so the program goes on behind it.
            cpu.current = unsafe { core::ptr::from_ref(i).add(1) };
            cpu.control.exit_info = if i.imm == 0 { signal::BREAKPOINT } else { signal::DEBUG };
            return Err(Exit::Fault);
        }
        Privileged => {
            cpu.control.exit_info = signal::PROTECTION;
            return Err(Exit::Fault);
        }
        Undefined => return Err(Exit::Undefined),
        Nop => {}
        Fence => fence(Ordering::SeqCst),
        Cpuid => system::cpuid(cpu),
        Rdtsc => system::rdtsc(cpu),
        Rdtscp => system::rdtscp(cpu),
        X87 => return x87::execute(cpu, i),
        Emms => x87::emms(cpu),
        Fxsave => return system::fxsave(cpu, i),
        Fxrstor => return system::fxrstor(cpu, i),
        Ldmxcsr => return system::ldmxcsr(cpu, i),
        Stmxcsr => system::stmxcsr(cpu, i),
        _ => return vector::execute(cpu, i),
    }
    Ok(())
}
