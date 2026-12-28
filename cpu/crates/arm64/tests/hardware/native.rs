//! Runs instructions on the CPU of this PC, with all registers taken from a [`Cpu`].

use arm64::Cpu;
use std::cell::Cell;
use std::io::Write;
use std::mem::offset_of;
use std::ptr;
use std::sync::{Once, OnceLock};

/// Everything one thread needs to run instructions here and in the interpreter.
///
/// Both sides see the same addresses, so that results such as that of `adr` can be
/// compared. The PC uses the addresses as they are. The interpreter uses the lower 32
/// bits, in a block of 4 GB where all of its guest memory is.
pub struct Bench {
    /// Where the code is. Slots follow the code that loads and saves the registers.
    code: usize,
    /// Memory for loads and stores: [`WINDOW`] bytes, with nothing around them.
    pub window: usize,
    slots: usize,
    enter: [usize; 32],
    leave: [usize; 32],
    context: Box<Context>,
}

const CODE: usize = 64 * 1024;
pub const WINDOW: usize = 16 * 1024;
/// The addresses that one bench takes. The code is in the middle, and most of the rest is
/// empty, so that a jump to a random address nearby ends there.
const SPACE: usize = 4 << 20;
/// From the code to the window. A load relative to `pc` reaches 1 MB.
const TO_WINDOW: usize = 512 * 1024;

/// How many tests can wait in the code at once, and the instructions in each.
pub const SLOTS: usize = 256;
pub const SLOT: usize = 8;
/// The slot for a test that has to be alone, with nothing around it.
pub const ALONE: usize = SLOTS / 2;

/// The registers that can hold the address of the context.
pub const BASES: [u32; 18] =
    [9, 10, 11, 12, 13, 14, 15, 16, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28];

/// `x18` belongs to the system on macOS. The interpreter has it, but nobody can compare it. It
/// is always 0 here, also on Linux.
pub const RESERVED: u32 = 18;

#[repr(C, align(64))]
struct Context {
    cpu: Cpu,
    /// The registers that a function has to preserve, and the stack.
    host: [u64; 13],
    host_vectors: [u128; 8],
    slot: usize,
    leave: usize,
    signal: i32,
    signal_pc: usize,
    signal_address: u64,
}

const HOST: usize = offset_of!(Context, host);
const HOST_VECTORS: usize = offset_of!(Context, host_vectors);
const SLOT_ADDRESS: usize = offset_of!(Context, slot);

/// What the PC has done.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    /// It ran to the end of the slot.
    Done,
    /// It jumped to this address, outside of all slots.
    Jumped(u64),
    /// The instruction at this address is undefined.
    Undefined(u64),
    /// The instruction at this address is a breakpoint.
    Break(u64),
    /// The instruction at this address got this signal, because it could not access the
    /// second address.
    Fault(u64, i32, u64),
}

thread_local! {
    static CURRENT: Cell<*mut Context> = const { Cell::new(ptr::null_mut()) };
    /// What the interpreter is doing, for the message if it accesses a bad address.
    static INTERPRETED: Cell<u32> = const { Cell::new(0) };
}

/// Remembers what the interpreter does next.
pub fn interpreting(instruction: u32) {
    INTERPRETED.set(instruction);
}

/// The memory of the interpreter: 4 GB, where only the parts in use can be accessed.
fn guest_base() -> usize {
    static BASE: OnceLock<usize> = OnceLock::new();
    *BASE.get_or_init(|| {
        let base = map(None, 4 << 30, libc::PROT_NONE, libc::MAP_NORESERVE);
        guest::memory::set_base(base as *mut u8);
        base
    })
}

/// Where the interpreter sees an address of the PC.
pub fn guest_place(address: usize) -> *mut u8 {
    (guest_base() + (address & 0xFFFF_FFFF)) as *mut u8
}

fn map(at: Option<usize>, length: usize, protection: i32, flags: i32) -> usize {
    let fixed = if at.is_some() { libc::MAP_FIXED } else { 0 };
    let flags = flags | fixed | libc::MAP_PRIVATE | libc::MAP_ANON;
    let at = at.unwrap_or(0) as *mut _;
    let address = unsafe { libc::mmap(at, length, protection, flags, -1, 0) };
    assert!(address != libc::MAP_FAILED, "mmap: {}", std::io::Error::last_os_error());
    address as usize
}

fn allow(address: *mut u8, length: usize) {
    let result =
        unsafe { libc::mprotect(address.cast(), length, libc::PROT_READ | libc::PROT_WRITE) };
    assert_eq!(result, 0, "mprotect: {}", std::io::Error::last_os_error());
}

impl Bench {
    pub fn new() -> Self {
        catch_signals();
        let everything = libc::PROT_READ | libc::PROT_WRITE | libc::PROT_EXEC;
        #[cfg(target_os = "macos")]
        let space = map(None, SPACE, everything, libc::MAP_JIT);
        #[cfg(target_os = "linux")]
        let space = map(None, SPACE, everything, 0);
        let code = space + SPACE / 2;
        let window = code + TO_WINDOW;
        let half = TO_WINDOW / 2;
        map(Some(window - half), 2 * half, libc::PROT_NONE, libc::MAP_NORESERVE);
        map(Some(window), WINDOW, libc::PROT_READ | libc::PROT_WRITE, 0);
        allow(guest_place(code), CODE);
        allow(guest_place(window), WINDOW);

        let mut bench = Bench {
            code,
            window,
            slots: 0,
            enter: [0; 32],
            leave: [0; 32],
            context: Box::new(Context {
                cpu: Cpu::default(),
                host: [0; 13],
                host_vectors: [0; 8],
                slot: 0,
                leave: 0,
                signal: 0,
                signal_pc: 0,
                signal_address: 0,
            }),
        };
        bench.write_doors();
        bench
    }

    /// One register has to hold the address of the context while the instruction runs. It
    /// is one that the instruction does not name. So there is a way in and out for each.
    fn write_doors(&mut self) {
        let mut code = Vec::new();
        for base in BASES {
            self.enter[base as usize] = self.code + 4 * code.len();
            enter(&mut code, base);
            self.leave[base as usize] = self.code + 4 * code.len();
            leave(&mut code, base);
        }
        self.slots = (self.code + 4 * code.len()).next_multiple_of(64);
        assert!(self.slots + SLOTS * SLOT * 4 <= self.code + CODE);
        self.write(self.code, &code);
    }

    /// Writes code for both sides.
    fn write(&self, address: usize, code: &[u32]) {
        unsafe {
            #[cfg(target_os = "macos")]
            libc::pthread_jit_write_protect_np(0);
            ptr::copy_nonoverlapping(code.as_ptr(), address as *mut u32, code.len());
            #[cfg(target_os = "macos")]
            libc::pthread_jit_write_protect_np(1);
            ptr::copy_nonoverlapping(code.as_ptr(), guest_place(address).cast(), code.len());
        }
        forget_instructions(address, 4 * code.len());
    }

    /// The address of the first instruction in a slot.
    pub fn slot(&self, number: usize) -> u64 {
        // Before it is the one that loads the last register.
        (self.slots + number * SLOT * 4 + 4) as u64
    }

    /// An address where nothing is, for a jump.
    pub fn nowhere(&self, random: u64) -> u64 {
        (self.code - CODE) as u64 - (random % (1 << 20) & !3)
    }

    /// Is there nothing at an address, so that a jump ends there? Only for a test that is
    /// alone.
    pub fn is_empty(&self, address: u64) -> bool {
        let address = address as usize;
        let space = self.code - SPACE / 2..self.code + SPACE / 2;
        let slot = self.slots + ALONE * SLOT * 4;
        let is_used = (self.code..self.slots).contains(&address)
            || (slot..slot + 4 * SLOT).contains(&address)
            || (self.window..self.window + WINDOW).contains(&address);
        space.contains(&address) && !is_used
    }

    /// The address of code that is always the same, to load something from.
    pub fn doors(&self, random: u64) -> u64 {
        self.code as u64 + (random % (self.slots - self.code - 16) as u64 & !3)
    }

    /// Puts tests into the slots, beginning with this one. All others become empty. `bases`
    /// are registers that the instructions do not use.
    pub fn load(&self, first: usize, tests: &[Vec<u32>], bases: &[u32]) {
        let mut code = vec![0; first * SLOT];
        for (number, (instructions, base)) in (first..).zip(tests.iter().zip(bases)) {
            code.push(ldr(17, *base, offset_of!(Cpu, x) + 17 * 8));
            code.extend(instructions);
            let from = self.slots + 4 * code.len();
            code.push(branch(from, self.leave[*base as usize]));
            assert!(code.len() <= (number + 1) * SLOT);
            code.resize((number + 1) * SLOT, 0);
        }
        code.resize(SLOTS * SLOT, 0);
        self.write(self.slots, &code);
    }

    /// Where a test goes after its last instruction.
    pub fn end(&self, base: u32) -> u64 {
        self.leave[base as usize] as u64
    }

    /// Runs the test in a slot. `cpu` is changed as the instructions change it, except `pc`.
    pub fn run(&mut self, slot: usize, base: u32, cpu: &mut Cpu) -> Outcome {
        let context = &mut *self.context;
        context.cpu = *cpu;
        context.slot = self.slots + slot * SLOT * 4;
        context.leave = self.leave[base as usize];
        context.signal = 0;
        CURRENT.set(context);
        let enter: extern "C" fn(*mut Context) =
            unsafe { std::mem::transmute(self.enter[base as usize]) };
        enter(context);
        CURRENT.set(ptr::null_mut());
        let context = unsafe { &*ptr::from_ref(context) };
        *cpu = context.cpu;
        cpu.x[RESERVED as usize] = 0;

        let pc = context.signal_pc as u64;
        let is_here = (context.slot..context.slot + 4 * SLOT).contains(&context.signal_pc);
        match context.signal {
            0 => Outcome::Done,
            _ if !is_here => Outcome::Jumped(pc),
            libc::SIGILL => Outcome::Undefined(pc),
            libc::SIGTRAP => Outcome::Break(pc),
            signal => Outcome::Fault(pc, signal, context.signal_address),
        }
    }
}

// --- Machine code -------------------------------------------------------------------

fn field(value: usize, unit: usize) -> u32 {
    assert!(value.is_multiple_of(unit));
    (value / unit) as u32
}
fn ldr(to: u32, base: u32, offset: usize) -> u32 {
    0xF940_0000 | field(offset, 8) << 10 | base << 5 | to
}
fn str(from: u32, base: u32, offset: usize) -> u32 {
    0xF900_0000 | field(offset, 8) << 10 | base << 5 | from
}
fn ldr_32(to: u32, base: u32, offset: usize) -> u32 {
    0xB940_0000 | field(offset, 4) << 10 | base << 5 | to
}
fn str_32(from: u32, base: u32, offset: usize) -> u32 {
    0xB900_0000 | field(offset, 4) << 10 | base << 5 | from
}
fn ldr_vector(to: u32, base: u32, offset: usize) -> u32 {
    0x3DC0_0000 | field(offset, 16) << 10 | base << 5 | to
}
fn str_vector(from: u32, base: u32, offset: usize) -> u32 {
    0x3D80_0000 | field(offset, 16) << 10 | base << 5 | from
}
fn mov(to: u32, from: u32) -> u32 {
    0xAA00_03E0 | from << 16 | to
}
/// `add to, from, #0`, where 31 means the stack pointer.
fn mov_sp(to: u32, from: u32) -> u32 {
    0x9100_0000 | from << 5 | to
}
fn branch(from: usize, to: usize) -> u32 {
    0x1400_0000 | (to.wrapping_sub(from) >> 2) as u32 & 0x03FF_FFFF
}
const MSR_NZCV: u32 = 0xD51B_4200;
const MSR_FPCR: u32 = 0xD51B_4400;
const MSR_FPSR: u32 = 0xD51B_4420;
const MRS_NZCV: u32 = 0xD53B_4200;
const MRS_FPCR: u32 = 0xD53B_4400;
const MRS_FPSR: u32 = 0xD53B_4420;
const CLREX: u32 = 0xD503_3F5F;
const RET: u32 = 0xD65F_03C0;
const BR_X17: u32 = 0xD61F_0220;
/// `mov x18, xzr`
const CLEAR_RESERVED: u32 = 0xAA1F_03E0 | RESERVED;

/// All registers that a test sees in the right place, apart from `base`.
fn general(base: u32) -> impl Iterator<Item = u32> {
    (0..31).filter(move |r| *r != base && *r != RESERVED)
}

/// `extern "C" fn(*mut Context)`: saves the registers of the caller, loads those of the
/// test, and jumps to the slot.
fn enter(code: &mut Vec<u32>, base: u32) {
    code.extend((0..12).map(|i| str(19 + i, 0, HOST + 8 * i as usize)));
    code.extend([mov_sp(1, 31), str(1, 0, HOST + 96)]);
    code.extend((0..8).map(|i| str_vector(8 + i, 0, HOST_VECTORS + 16 * i as usize)));
    code.push(mov(base, 0));
    code.extend([ldr_32(1, base, offset_of!(Cpu, nzcv)), MSR_NZCV | 1]);
    code.extend([ldr_32(1, base, offset_of!(Cpu, fpcr)), MSR_FPCR | 1]);
    code.extend([ldr_32(1, base, offset_of!(Cpu, fpsr)), MSR_FPSR | 1]);
    code.extend((0..32).map(|v| ldr_vector(v, base, offset_of!(Cpu, v) + 16 * v as usize)));
    code.extend([ldr(1, base, offset_of!(Cpu, x) + 31 * 8), mov_sp(31, 1)]);
    code.push(ldr(17, base, SLOT_ADDRESS));
    let others = general(base).filter(|r| *r != 17);
    code.extend(others.map(|r| ldr(r, base, offset_of!(Cpu, x) + 8 * r as usize)));
    // Without an exclusive load, an exclusive store has to fail.
    code.extend([CLEAR_RESERVED, CLREX, BR_X17]);
}

/// Saves the registers of the test, and returns to the caller of `enter`.
fn leave(code: &mut Vec<u32>, base: u32) {
    code.extend(general(base).map(|r| str(r, base, offset_of!(Cpu, x) + 8 * r as usize)));
    code.extend([mov_sp(1, 31), str(1, base, offset_of!(Cpu, x) + 31 * 8)]);
    code.extend([MRS_NZCV | 1, str_32(1, base, offset_of!(Cpu, nzcv))]);
    code.extend([MRS_FPCR | 1, str_32(1, base, offset_of!(Cpu, fpcr))]);
    code.extend([MRS_FPSR | 1, str_32(1, base, offset_of!(Cpu, fpsr))]);
    code.extend((0..32).map(|v| str_vector(v, base, offset_of!(Cpu, v) + 16 * v as usize)));
    code.extend([mov(0, base), MSR_FPCR | 31]);
    code.extend([ldr(1, 0, HOST + 96), mov_sp(31, 1)]);
    code.extend((0..12).map(|i| ldr(19 + i, 0, HOST + 8 * i as usize)));
    code.extend((0..8).map(|i| ldr_vector(8 + i, 0, HOST_VECTORS + 16 * i as usize)));
    code.push(RET);
}

#[cfg(target_os = "macos")]
fn forget_instructions(address: usize, length: usize) {
    unsafe extern "C" {
        fn sys_icache_invalidate(start: *mut libc::c_void, length: usize);
    }
    unsafe { sys_icache_invalidate(address as *mut _, length) }
}

#[cfg(target_os = "linux")]
fn forget_instructions(address: usize, length: usize) {
    use std::arch::asm;
    let lines = || (address..address + length).step_by(16);
    unsafe {
        lines().for_each(|line| asm!("dc cvau, {}", in(reg) line));
        asm!("dsb ish");
        lines().for_each(|line| asm!("ic ivau, {}", in(reg) line));
        asm!("dsb ish", "isb");
    }
}

// --- Signals ------------------------------------------------------------------------

fn catch_signals() {
    // The stack pointer may point anywhere when a signal arrives.
    const STACK: usize = 128 * 1024;
    thread_local!(static HAS_STACK: Cell<bool> = const { Cell::new(false) });
    if !HAS_STACK.replace(true) {
        let stack = libc::stack_t {
            ss_sp: Box::leak(vec![0u8; STACK].into_boxed_slice()).as_mut_ptr().cast(),
            ss_flags: 0,
            ss_size: STACK,
        };
        assert_eq!(unsafe { libc::sigaltstack(&stack, ptr::null_mut()) }, 0);
    }
    static ONCE: Once = Once::new();
    ONCE.call_once(|| unsafe {
        for signal in [libc::SIGILL, libc::SIGTRAP, libc::SIGSEGV, libc::SIGBUS] {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = on_signal as *const () as usize;
            action.sa_flags = libc::SA_SIGINFO | libc::SA_ONSTACK;
            assert_eq!(libc::sigaction(signal, &action, ptr::null_mut()), 0);
        }
    });
}

/// Notes what happened, and goes on at the end of the test.
extern "C" fn on_signal(signal: i32, info: *mut libc::siginfo_t, state: *mut libc::c_void) {
    unsafe {
        let state = state.cast::<libc::ucontext_t>();
        #[cfg(target_os = "macos")]
        let pc = &mut (*(*state).uc_mcontext).__ss.__pc;
        #[cfg(target_os = "linux")]
        let pc = &mut (*state).uc_mcontext.pc;

        let context = CURRENT.get();
        if context.is_null() {
            // Not from a test: the interpreter, or the test program itself. The library for
            // tests would keep what `eprintln` writes.
            let instruction = INTERPRETED.get();
            let mut text = [0; 200];
            let mut rest = &mut text[..];
            let _ = writeln!(rest, "Signal {signal} at {pc:#x}, interpreting {instruction:08x}.");
            let length = 200 - rest.len();
            libc::write(2, text.as_ptr().cast(), length);
            libc::_exit(101);
        }
        (*context).signal = signal;
        (*context).signal_pc = *pc as usize;
        (*context).signal_address = (*info).si_addr() as u64;
        // Linux removes the top byte, and we do the same.
        #[cfg(target_os = "macos")]
        ((*context).signal_address = guest::memory::without_tag((*context).signal_address));
        *pc = (*context).leave as u64;
    }
}
