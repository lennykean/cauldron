//! Runs a program on this CPU, with all registers taken from a [`Cpu`].
//!
//! A breakpoint in here starts it: the handler for the signal keeps the registers of this
//! process, and puts those of the program in their place. The kernel loads them all at once.
//! Any signal that ends the program does the opposite.

use crate::program::{DATA, DATA_SIZE, EndingProgram, SHARED_DATA};
use arm64::Cpu;
use guest::Exit;
use std::arch::asm;
use std::mem::{MaybeUninit, offset_of, zeroed};
use std::ops::Range;
use std::ptr::{addr_of_mut, null_mut};

pub enum Outcome {
    /// It is at the end, or has jumped to where no code is. Then the exit is `Lookup`.
    End(Cpu, Exit),
    /// It could not access this address.
    Fault(Cpu, u64),
    /// It has run for seconds.
    Endless(Cpu),
}

struct Run {
    is_running: bool,
    cpu: MaybeUninit<Cpu>,
    /// What this process has in its registers while the program runs.
    host: MaybeUninit<libc::mcontext_t>,
    thread_pointer: u64,
    /// Seconds.
    time: u32,
    signal: i32,
    address: u64,
}

static mut RUN: Run = Run {
    is_running: false,
    cpu: MaybeUninit::uninit(),
    host: MaybeUninit::uninit(),
    thread_pointer: 0,
    time: 0,
    signal: 0,
    address: 0,
};

/// Reserves the program's memory, and catches signals.
pub fn prepare() {
    const STACK: usize = 128 * 1024;
    let data = libc::PROT_READ | libc::PROT_WRITE;
    // The generator needs the data, so that comes first.
    map(DATA as u64, data);
    map(SHARED_DATA as u64, data);
    map(EndingProgram::new(0).code().start, data | libc::PROT_EXEC);
    unsafe {
        // The stack pointer of a program can be anything.
        let ss_sp = Box::leak(vec![0u8; STACK].into_boxed_slice()).as_mut_ptr().cast();
        let stack = libc::stack_t { ss_sp, ss_flags: 0, ss_size: STACK };
        assert_eq!(libc::sigaltstack(&stack, null_mut()), 0);
        let mut action: libc::sigaction = zeroed();
        action.sa_sigaction = on_signal as *const () as usize;
        action.sa_flags = libc::SA_SIGINFO | libc::SA_ONSTACK;
        libc::sigfillset(&mut action.sa_mask);
        for signal in [libc::SIGTRAP, libc::SIGILL, libc::SIGSEGV, libc::SIGBUS, libc::SIGALRM] {
            assert_eq!(libc::sigaction(signal, &action, null_mut()), 0);
        }
        let second = libc::timeval { tv_sec: 1, tv_usec: 0 };
        let timer = libc::itimerval { it_interval: second, it_value: second };
        assert_eq!(libc::setitimer(libc::ITIMER_REAL, &timer, null_mut()), 0);
    }
}

fn map(start: u64, access: i32) {
    let start = start as usize as *mut _;
    let flags = libc::MAP_PRIVATE | libc::MAP_ANON | libc::MAP_FIXED_NOREPLACE;
    let address = unsafe { libc::mmap(start, DATA_SIZE as usize, access, flags, -1, 0) };
    assert!(address == start, "mmap: {}", std::io::Error::last_os_error());
}

/// Runs the program that is in memory.
pub fn run(cpu: Cpu, code: Range<u64>) -> Outcome {
    let run = addr_of_mut!(RUN);
    show_code(&code);
    unsafe {
        (*run).cpu.write(cpu);
        (*run).time = 0;
        // This comes back when the program ends.
        asm!("brk #1");
        let cpu = (*run).cpu.assume_init_read();
        let is_inside = code.contains(&cpu.control.pc) && cpu.control.pc.is_multiple_of(4);
        match (*run).signal {
            libc::SIGALRM => Outcome::Endless(cpu),
            _ if !is_inside => Outcome::End(cpu, Exit::Lookup),
            libc::SIGTRAP => Outcome::End(cpu, Exit::Break),
            libc::SIGILL => Outcome::End(cpu, Exit::Undefined),
            _ => Outcome::Fault(cpu, (*run).address),
        }
    }
}

/// Tells the CPU that there is new code.
fn show_code(code: &Range<u64>) {
    let lines = || code.clone().step_by(64);
    unsafe {
        lines().for_each(|line| asm!("dc cvau, {}", in(reg) line));
        asm!("dsb ish");
        lines().for_each(|line| asm!("ic ivau, {}", in(reg) line));
        asm!("dsb ish", "isb");
    }
}

fn thread_pointer() -> u64 {
    let value;
    unsafe { asm!("mrs {}, tpidr_el0", out(reg) value) };
    value
}
fn set_thread_pointer(value: u64) {
    unsafe { asm!("msr tpidr_el0, {}", in(reg) value) };
}

/// The kernel does not touch the thread pointer, so a program that has changed it still has its
/// own one here. Nothing may use a variable of the thread before this is repaired.
extern "C" fn on_signal(signal: i32, info: *mut libc::siginfo_t, context: *mut libc::c_void) {
    let before = thread_pointer();
    let run = unsafe { &mut *addr_of_mut!(RUN) };
    let state = unsafe { &mut (*context.cast::<libc::ucontext_t>()).uc_mcontext };
    if !run.is_running {
        match signal {
            libc::SIGALRM => return,
            libc::SIGTRAP => {}
            _ => {
                eprintln!("Signal {signal} at {:x}, not from a program.", state.pc);
                unsafe { libc::_exit(2) };
            }
        }
        run.is_running = true;
        run.host.write(*state);
        run.thread_pointer = before;
        let cpu = unsafe { run.cpu.assume_init_ref() };
        put(cpu, state);
        return set_thread_pointer(cpu.tpidr);
    }
    if signal == libc::SIGALRM && run.time < 3 {
        run.time += 1;
        return;
    }
    set_thread_pointer(run.thread_pointer);
    run.is_running = false;
    run.signal = signal;
    run.address = unsafe { (*info).si_addr() } as u64;
    let cpu = unsafe { run.cpu.assume_init_mut() };
    take(cpu, state);
    cpu.tpidr = before;
    *state = unsafe { run.host.assume_init_read() };
    // Behind the breakpoint in `run`.
    state.pc += 4;
}

/// The part of the context with the vector registers, from asm/sigcontext.h.
#[repr(C)]
struct Vectors {
    magic: u32,
    size: u32,
    fpsr: u32,
    fpcr: u32,
    v: [u128; 32],
}
const VECTORS: u32 = 0x4650_8001;

fn vectors(state: &mut libc::mcontext_t) -> &mut Vectors {
    // Linux always writes it first, behind the other registers.
    const PLACE: usize = (offset_of!(libc::mcontext_t, pstate) + 8).next_multiple_of(16);
    let vectors = unsafe { &mut *(&raw mut *state).cast::<u8>().add(PLACE).cast::<Vectors>() };
    assert_eq!(vectors.magic, VECTORS);
    vectors
}

const FLAGS: u64 = 0xF000_0000;

fn put(cpu: &Cpu, state: &mut libc::mcontext_t) {
    state.regs.copy_from_slice(&cpu.x[..31]);
    (state.sp, state.pc) = (cpu.x[31], cpu.control.pc);
    state.pstate = state.pstate & !FLAGS | cpu.nzcv as u64;
    let vectors = vectors(state);
    (vectors.v, vectors.fpcr, vectors.fpsr) = (cpu.v, cpu.fpcr, cpu.fpsr);
}

fn take(cpu: &mut Cpu, state: &mut libc::mcontext_t) {
    cpu.x[..31].copy_from_slice(&state.regs);
    (cpu.x[31], cpu.control.pc) = (state.sp, state.pc);
    cpu.nzcv = (state.pstate & FLAGS) as u32;
    let vectors = vectors(state);
    (cpu.v, cpu.fpcr, cpu.fpsr) = (vectors.v, vectors.fpcr, vectors.fpsr);
}
