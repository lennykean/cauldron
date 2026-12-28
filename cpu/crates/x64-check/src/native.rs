//! Runs a case on the CPU below this program. In the project's virtual machine that is QEMU.
//!
//! Around every instruction is code that loads all registers from memory and stores them
//! again. It uses only absolute addresses, so that every register can have any value.

use core::ptr::null_mut;
use x64_check::case::{
    CODE, Case, GS_BASE, INSTRUCTION, JUMP, SLOT_SIZE, SLOTS, State, WINDOW, WINDOW_SIZE, outcome,
};
use x64_check::record::Runner;

const PAGE: usize = 4096;
/// Right behind the window.
const STATE: u64 = WINDOW + PAGE as u64;
/// Where the stack pointer of this program is while an instruction runs.
const OUR_STACK: u64 = STATE + 1024;
/// What code leaves behind: the usual rules of MXCSR.
const MXCSR: u64 = OUR_STACK + 8;
/// The code that all instructions have in common, behind all slots.
const COMMON: u64 = CODE + SLOTS as u64 * SLOT_SIZE;
const SIGNAL_STACK_SIZE: usize = 1 << 16;

const REGS: u32 = core::mem::offset_of!(State, regs) as u32;
const FLAGS: u32 = core::mem::offset_of!(State, flags) as u32;
const OUTCOME: u32 = core::mem::offset_of!(State, outcome) as u32;
const FLOATS: u32 = core::mem::offset_of!(State, floats) as u32;

/// Where a signal handler goes on.
static mut RETURN: u64 = 0;
/// The instruction that is running.
static mut PC: u64 = 0;
/// And where the next one is.
static mut NEXT: u64 = 0;

pub struct Native;

/// Writes machine code.
struct Writer {
    at: u64,
}

impl Writer {
    fn bytes(&mut self, bytes: &[u8]) {
        unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), self.at as *mut u8, bytes.len()) };
        self.at += bytes.len() as u64;
    }

    /// An instruction with an absolute address: `code`, then the 3 bits of the register.
    fn absolute(&mut self, code: &[u8], register: u8, address: u64) {
        self.bytes(code);
        self.bytes(&[4 | (register & 7) << 3, 0x25]);
        self.bytes(&(address as u32).to_le_bytes());
    }

    fn state(&mut self, code: &[u8], register: u8, offset: u32) {
        self.absolute(code, register, STATE + offset as u64);
    }

    fn jump(&mut self, to: u64) {
        let distance = to.wrapping_sub(self.at + 5) as u32;
        self.bytes(&[0xE9]);
        self.bytes(&distance.to_le_bytes());
    }

    /// Notes how the instruction ended, and saves everything.
    fn finish(&mut self, outcome: u64) {
        self.state(&[0xC7], 0, OUTCOME);
        self.bytes(&(outcome as u32).to_le_bytes());
        self.jump(COMMON);
    }
}

/// `mov` with 8 bytes between a register and memory.
fn mov(opcode: u8, register: u8) -> [u8; 2] {
    [0x48 | (register >> 3) << 2, opcode]
}

const SAVED: [&[u8]; 6] =
    [&[0x53], &[0x55], &[0x41, 0x54], &[0x41, 0x55], &[0x41, 0x56], &[0x41, 0x57]];
const RESTORED: [&[u8]; 6] =
    [&[0x41, 0x5F], &[0x41, 0x5E], &[0x41, 0x5D], &[0x41, 0x5C], &[0x5D], &[0x5B]];

impl Native {
    pub fn new() -> Self {
        let code_size = SLOTS * SLOT_SIZE as usize + PAGE;
        map(WINDOW, 2 * PAGE, libc::PROT_READ | libc::PROT_WRITE);
        map(CODE, code_size, libc::PROT_READ | libc::PROT_WRITE | libc::PROT_EXEC);
        unsafe {
            *(MXCSR as *mut u32) = 0x1F80;
            const ARCH_SET_GS: i32 = 0x1001;
            assert_eq!(libc::syscall(libc::SYS_arch_prctl, ARCH_SET_GS, GS_BASE), 0);
        }
        let mut code = Writer { at: COMMON };
        for register in 0..16 {
            code.state(&mov(0x89, register), register, REGS + 8 * register as u32);
        }
        code.absolute(&mov(0x8B, 4), 4, OUR_STACK);
        code.bytes(&[0x9C]); // pushfq
        code.state(&[0x8F], 0, FLAGS); // pop
        code.state(&[0x48, 0x0F, 0xAE], 0, FLOATS); // fxsave64
        unsafe { RETURN = code.at };
        code.absolute(&mov(0x8B, 4), 4, OUR_STACK);
        code.bytes(&[0xFC, 0xDB, 0xE3]); // cld, fninit
        code.absolute(&[0x0F, 0xAE], 2, MXCSR); // ldmxcsr
        RESTORED.iter().for_each(|pop| code.bytes(pop));
        code.bytes(&[0xC3]);
        handle_signals();
        Native
    }
}

impl Runner for Native {
    fn load(&mut self, case: &Case) {
        let mut code = Writer { at: case.pc() - INSTRUCTION };
        SAVED.iter().for_each(|push| code.bytes(push));
        code.absolute(&mov(0x89, 4), 4, OUR_STACK);
        code.state(&[0x48, 0x0F, 0xAE], 1, FLOATS); // fxrstor64
        code.state(&[0xFF], 6, FLAGS); // push
        code.bytes(&[0x9D]); // popfq
        for register in 0..16 {
            code.state(&mov(0x8B, register), register, REGS + 8 * register as u32);
        }
        assert!(code.at <= case.pc());
        code.jump(case.pc());
        let mut code = Writer { at: case.pc() };
        code.bytes(&case.bytes[..case.length]);
        code.finish(outcome::DONE);
        assert!(code.at <= case.pc() + JUMP);
        code.at = case.pc() + JUMP;
        code.finish(outcome::JUMPED);
    }

    fn run(&mut self, case: &Case, state: &mut State, window: &mut [u8; WINDOW_SIZE]) {
        unsafe {
            let shared = STATE as *mut State;
            let shared_window = WINDOW as *mut [u8; WINDOW_SIZE];
            shared_window.write(*window);
            shared.write(*state);
            PC = case.pc();
            NEXT = PC + case.length as u64;
            let start = (case.pc() - INSTRUCTION) as *const ();
            core::mem::transmute::<*const (), extern "C" fn()>(start)();
            *state = shared.read_volatile();
            *window = shared_window.read_volatile();
        }
    }
}

fn map(address: u64, size: usize, protection: i32) {
    let flags = libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_FIXED_NOREPLACE;
    let wanted = address as *mut libc::c_void;
    let got = unsafe { libc::mmap(wanted, size, protection, flags, -1, 0) };
    assert_eq!(got, wanted, "{address:#x} is not free");
}

fn handle_signals() {
    unsafe {
        let mut stack: libc::stack_t = core::mem::zeroed();
        stack.ss_sp =
            Box::leak(vec![0u8; SIGNAL_STACK_SIZE].into_boxed_slice()).as_mut_ptr().cast();
        stack.ss_size = SIGNAL_STACK_SIZE;
        assert_eq!(libc::sigaltstack(&stack, null_mut()), 0);
        let mut action: libc::sigaction = core::mem::zeroed();
        let handler: extern "C" fn(i32, *mut libc::siginfo_t, *mut libc::ucontext_t) = handler;
        action.sa_sigaction = handler as usize;
        action.sa_flags = libc::SA_SIGINFO | libc::SA_ONSTACK;
        for signal in [libc::SIGFPE, libc::SIGSEGV, libc::SIGILL, libc::SIGTRAP, libc::SIGBUS] {
            assert_eq!(libc::sigaction(signal, &action, null_mut()), 0);
        }
    }
}

/// Takes the state out of the signal frame, and goes on in this program.
extern "C" fn handler(number: i32, info: *mut libc::siginfo_t, context: *mut libc::ucontext_t) {
    use libc::*;
    const ORDER: [i32; 16] = [
        REG_RAX, REG_RCX, REG_RDX, REG_RBX, REG_RSP, REG_RBP, REG_RSI, REG_RDI, REG_R8, REG_R9,
        REG_R10, REG_R11, REG_R12, REG_R13, REG_R14, REG_R15,
    ];
    unsafe {
        let machine = &mut (*context).uc_mcontext;
        // The pointer to what `fxsave` writes is right behind the registers.
        let floats = (&raw const machine.gregs).add(1).cast::<*const [u128; 32]>().read();
        let regs = &mut machine.gregs;
        let pc = regs[REG_RIP as usize] as u64;
        // A breakpoint is over when its signal comes.
        let expected = if number == SIGTRAP { NEXT } else { PC };
        if pc != expected {
            let pc = pc.wrapping_sub(PC) as i64;
            // The program ends here, so it does not matter that this is a signal handler.
            let address = (*info).si_addr() as u64;
            eprintln!("Signal {number} for {address:#x}, {pc} bytes behind the instruction");
            let code = core::slice::from_raw_parts(PC as *const u8, 16);
            eprintln!("The instruction is one of {code:02x?}");
            _exit(1);
        }
        let state = &mut *(STATE as *mut State);
        for (number, name) in ORDER.iter().enumerate() {
            state.regs[number] = regs[*name as usize] as u64;
        }
        state.flags = regs[REG_EFL as usize] as u64;
        state.floats = floats.read();
        state.outcome = outcome::SIGNAL + number as u64;
        regs[REG_RIP as usize] = RETURN as i64;
    }
}
