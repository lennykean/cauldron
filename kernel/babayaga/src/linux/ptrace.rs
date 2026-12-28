//! `ptrace`: with this call, a debugger holds other programs and looks into them.
//!
//! See process/trace.rs for what that means for their threads, and process/requests.rs for how
//! anybody gets to the registers and to the memory of another process. The errors are those of
//! Linux, see kernel/ptrace.c there.

use super::Args;
use super::processes::check_size;
use super::signals::Info;
use crate::abi::*;
use crate::process::{self, AtCall, Contents, GoOn, MOST_DATA, TRACE_OPTIONS, with_stopped};
use crate::program::{Address, Input};
use crate::signals;
use crate::thread::Thread;
use crate::{Error, Result};

pub fn call(thread: &'static Thread, _: u32, args: &Args) -> Result<i64> {
    let (request, tid) = (args.long(0), args.int(1));
    let (address, data) = (args.long(2) as u64, args.long(3) as u64);
    let to = || args.address(3);
    match request {
        // PTRACE_TRACEME
        0 => process::ask_for_tracer(thread),
        // PTRACE_ATTACH
        16 => process::attach(tid, None),
        // PTRACE_SEIZE
        0x4206 if address != 0 || !are_options(data) => Err(Error(EIO)),
        0x4206 => process::attach(tid, Some(data as u32)),
        // PTRACE_INTERRUPT
        0x4207 => process::interrupt(tid),
        // PTRACE_KILL
        8 => process::kill_traced(tid),
        // PTRACE_CONT, PTRACE_SINGLESTEP, PTRACE_SYSCALL
        7 | 9 | 24 => with_stopped(tid, |_, thread| {
            let how = match request {
                7 => GoOn::Freely,
                9 => GoOn::OneStep,
                _ => GoOn::ToCall,
            };
            Ok(thread.go_on(signal_of(data)?, how))
        }),
        // PTRACE_LISTEN
        0x4208 => with_stopped(tid, |_, thread| thread.listen()),
        // PTRACE_GET_SYSCALL_INFO
        0x420e => return tell_of_call(tid, address, to()?),
        // PTRACE_DETACH
        17 => with_stopped(tid, |table, thread| Ok(table.end_trace(thread, signal_of(data)?))),
        // PTRACE_SETOPTIONS
        0x4200 => with_stopped(tid, |_, thread| {
            if !are_options(data) {
                return Err(Error(EINVAL));
            }
            thread.set_trace_options(data as u32);
            Ok(())
        }),
        // PTRACE_GETEVENTMSG
        0x4201 => to()?.write(&with_stopped(tid, |_, thread| Ok(thread.stop_message()))?),
        // PTRACE_GETSIGINFO, PTRACE_SETSIGINFO
        0x4202 => {
            let (signal, origin) = with_stopped(tid, |_, thread| thread.stop_signal())?;
            to()?.write(&Info::new(signal, &origin))
        }
        0x4203 => {
            let info: Info = to()?.read()?;
            with_stopped(tid, |_, thread| thread.set_stop_signal(info.signal, info.origin(info.signal)))
        }
        // PTRACE_GETSIGMASK, PTRACE_SETSIGMASK
        0x420a => {
            let blocked = with_stopped(tid, |_, thread| Ok(thread.blocked_between_calls()))?;
            check_size(address as i64)?;
            to()?.write(&blocked)
        }
        0x420b => {
            check_size(address as i64)?;
            let signals: u64 = to()?.read()?;
            with_stopped(tid, |_, thread| Ok(thread.block_from_outside(signals)))
        }
        // PTRACE_PEEKTEXT, PTRACE_PEEKDATA. The C library returns the word instead.
        1 | 2 => to()?.write(&peek(tid, address)?),
        // PTRACE_POKETEXT, PTRACE_POKEDATA
        4 | 5 => poke(tid, address, data),
        // PTRACE_GETREGSET, PTRACE_SETREGSET
        0x4204 | 0x4205 => copy_set(tid, address as u32, to()?, request == 0x4205),
        // Debuggers for x86-64 have used these since before there were sets: PTRACE_PEEKUSER,
        // PTRACE_POKEUSER, PTRACE_GETREGS, PTRACE_SETREGS, PTRACE_GETFPREGS, PTRACE_SETFPREGS
        3 | 6 | 12..=15 if is_x86(tid)? => match request {
            3 => to()?.write(&peek_user(tid, address)?),
            6 => poke_user(tid, address, data),
            12 | 13 => copy_registers(tid, GENERAL, to()?, GENERAL_SIZE_X86, request == 13),
            _ => copy_registers(tid, FLOATING_POINT, to()?, FLOATS_SIZE_X86, request == 15),
        },
        _ => with_stopped(tid, |_, _| Err(Error(EIO))),
    }
    .map(|()| 0)
}

fn are_options(data: u64) -> bool {
    data & !(TRACE_OPTIONS as u64) == 0
}

fn signal_of(data: u64) -> Result<i32> {
    if data <= signals::COUNT as u64 { Ok(data as i32) } else { Err(Error(EIO)) }
}

fn is_x86(tid: i32) -> Result<bool> {
    with_stopped(tid, |_, thread| Ok(thread.process().is_x86()))
}

// --- Memory ----------------------------------------------------------------------------------

const WORD: usize = 8;

fn memory_of(tid: i32) -> Result<Contents> {
    with_stopped(tid, |_, thread| Ok(Contents::of(thread.process())))
}

/// A word of the program's memory. It counts for nothing what the program itself may do there.
fn peek(tid: i32, address: u64) -> Result<[u8; WORD]> {
    let bytes = memory_of(tid)?.read(address, WORD)?;
    bytes.try_into().map_err(|_| Error(EIO))
}

fn poke(tid: i32, address: u64, word: u64) -> Result<()> {
    let word = word.to_le_bytes();
    let written = memory_of(tid)?.write(address, &mut Input::from_kernel(&word), true)?;
    if written == WORD { Ok(()) } else { Err(Error(EIO)) }
}

// --- Registers ---------------------------------------------------------------------------------

// The sets of registers have the numbers that they have in a core file (`NT_*`).
const GENERAL: u32 = 1;
const FLOATING_POINT: u32 = 2;
const STATE_X86: u32 = 0x202;
const THREAD_POINTER: u32 = 0x401;
const BREAKPOINTS: u32 = 0x402;
const WATCHPOINTS: u32 = 0x403;
const SYSTEM_CALL: u32 = 0x404;

const GENERAL_SIZE_X86: usize = 27 * 8;
const FLOATS_SIZE_X86: usize = 512;

/// How large a set is, and how large its smallest part.
fn size_of_set(is_x86: bool, set: u32) -> Result<(usize, usize)> {
    Ok(match (set, is_x86) {
        (GENERAL, true) => (GENERAL_SIZE_X86, 8),
        (FLOATING_POINT, true) => (FLOATS_SIZE_X86, 8),
        // The processor has no instruction to save it.
        (STATE_X86, true) => return Err(Error(ENODEV)),
        // x0 to x30, sp, pc and pstate
        (GENERAL, false) => (34 * 8, 8),
        // v0 to v31, fpsr, fpcr, and 8 bytes that nobody uses
        (FLOATING_POINT, false) => (33 * 16, 4),
        // tpidr_el0, and one that only newer processors have
        (THREAD_POINTER, false) => (2 * 8, 8),
        // What there is, and room for 16 of them
        (BREAKPOINTS | WATCHPOINTS, false) => (8 + 16 * 16, 4),
        (SYSTEM_CALL, false) => (4, 4),
        _ => return Err(Error(EINVAL)),
    })
}

/// Copies as much of a set as the `iovec` has room for, and writes there how much that was.
fn copy_set(tid: i32, set: u32, iovec: Address, is_new: bool) -> Result<()> {
    let is_x86 = is_x86(tid)?;
    let [start, len]: [u64; 2] = iovec.read()?;
    let (size, unit) = size_of_set(is_x86, set)?;
    if len % unit as u64 != 0 {
        return Err(Error(EINVAL));
    }
    let len = len.min(size as u64);
    copy_registers(tid, set, Address::of(start)?, len as usize, is_new)?;
    iovec.add(WORD as u32).write(&len)
}

/// Copies the first part of a set between the caller's memory and a stopped thread.
fn copy_registers(tid: i32, set: u32, own: Address, len: usize, is_new: bool) -> Result<()> {
    let mut bytes = [0; MOST_DATA];
    let bytes = &mut bytes[..len];
    if is_new {
        own.read_bytes(bytes)?;
    }
    match set {
        // The emulator has none, so it can stop nowhere by itself. Debuggers can do without.
        BREAKPOINTS | WATCHPOINTS if is_new => return Err(Error(ENOSPC)),
        BREAKPOINTS | WATCHPOINTS => {
            /// The version of the processor's debugging, in the second byte. The first one says how
            /// many there are.
            const VERSION: u32 = 6 << 8;
            bytes[..4].copy_from_slice(&VERSION.to_le_bytes());
        }
        _ if is_new => return process::set_registers(tid, set, bytes),
        _ => process::read_registers(tid, set, bytes)?,
    }
    if is_new { Ok(()) } else { own.write_bytes(bytes) }
}

// --- Calls ----------------------------------------------------------------------------------------

/// `struct ptrace_syscall_info`, as 64-bit numbers.
const CALL_INFO: usize = 10;

/// What `strace` wants to know about each call. As much as there is room for gets to `to`, and the
/// result is how much there would be.
fn tell_of_call(tid: i32, room: u64, to: Address) -> Result<i64> {
    /// The numbers of the two processors, as filters for calls know them.
    const ARM64: u64 = 0xC000_00B7;
    const X86: u64 = 0xC000_003E;
    let (at, is_x86, is_emulated) = with_stopped(tid, |_, thread| {
        let process = thread.process();
        Ok((thread.at_call(), process.is_x86(), process.is_emulated()))
    })?;
    let mut bytes = [0; 34 * WORD];
    let size = if is_x86 { GENERAL_SIZE_X86 } else { bytes.len() };
    if is_emulated {
        process::read_registers(tid, GENERAL, &mut bytes[..size])?;
    }
    let register = |index: usize| u64::from_le_bytes(*bytes[WORD * index..].first_chunk().unwrap());
    // Where to find pc, sp, the number, the arguments, and the result.
    let (pc, sp, number, arguments, result) = match is_x86 {
        true => (16, 19, 15, [14, 13, 12, 7, 9, 8], 10),
        false => (32, 31, 8, [0, 1, 2, 3, 4, 5], 0),
    };
    let processor = if is_x86 { X86 } else { ARM64 };
    let mut info = [0u64; CALL_INFO];
    let what = match at {
        None => 0,
        Some(AtCall::Before) => 1,
        Some(AtCall::After(_)) => 2,
    };
    info[..3].copy_from_slice(&[what | processor << 32, register(pc), register(sp)]);
    let size: u64 = match at {
        None => 24,
        Some(AtCall::Before) => {
            info[3] = register(number);
            for (to, from) in info[4..].iter_mut().zip(arguments) {
                *to = register(from);
            }
            80
        }
        Some(AtCall::After(error)) => {
            let result = error.map_or(register(result) as i64, |error| -(error as i64));
            info[3] = result as u64;
            info[4] = (-4095..0).contains(&result) as u64;
            33
        }
    };
    let mut bytes = [0; CALL_INFO * WORD];
    for (to, word) in bytes.chunks_exact_mut(WORD).zip(info) {
        to.copy_from_slice(&word.to_le_bytes());
    }
    to.write_bytes(&bytes[..room.min(size) as usize])?;
    Ok(size as i64)
}

// `struct user` of x86-64. It begins with the general registers.
const USER_SIZE: u64 = 928;
/// Debuggers set these to 0 when they begin. Nothing else is possible.
const DEBUG_REGISTERS: core::ops::Range<u64> = 848..912;

/// Finds a word in `struct user`. The result is `None` if it is not one of the registers.
fn index_of(address: u64) -> Result<Option<usize>> {
    if address % WORD as u64 != 0 || address >= USER_SIZE {
        return Err(Error(EIO));
    }
    Ok(Some(address as usize).filter(|&address| address < GENERAL_SIZE_X86))
}

fn peek_user(tid: i32, address: u64) -> Result<[u8; WORD]> {
    let mut word = [0; WORD];
    if let Some(index) = index_of(address)? {
        let mut registers = [0; GENERAL_SIZE_X86];
        process::read_registers(tid, GENERAL, &mut registers)?;
        word.copy_from_slice(&registers[index..index + WORD]);
    }
    Ok(word)
}

fn poke_user(tid: i32, address: u64, word: u64) -> Result<()> {
    let Some(index) = index_of(address)? else {
        let is_nothing = word == 0 && DEBUG_REGISTERS.contains(&address);
        return if is_nothing { Ok(()) } else { Err(Error(EIO)) };
    };
    let mut registers = [0; GENERAL_SIZE_X86];
    process::read_registers(tid, GENERAL, &mut registers)?;
    registers[index..index + WORD].copy_from_slice(&word.to_le_bytes());
    process::set_registers(tid, GENERAL, &registers)
}
