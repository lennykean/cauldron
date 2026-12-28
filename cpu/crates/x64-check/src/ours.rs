//! Runs a case on our CPU.

use crate::case::{Case, GS_BASE, JUMP, State, WINDOW, WINDOW_SIZE, outcome};
use guest::{Architecture, Exit, memory};
use x64::interpret::{release, system};
use x64::state::GS;
use x64::{Cpu, X64};

pub struct Ours {
    cpu: Box<Cpu>,
}

/// `ud2`, which stops a block that goes on behind the jump.
const STOP: [u8; 2] = [0x0F, 0x0B];

impl Ours {
    pub fn new() -> Self {
        let mut cpu = Box::new(Cpu::default());
        cpu.regs[GS as usize] = GS_BASE;
        Ours { cpu }
    }

    /// Puts the code into guest memory.
    pub fn load(&mut self, case: &Case) {
        let control = &self.cpu.control;
        memory::write_bytes(control, case.pc(), &case.bytes[..case.length]);
        memory::write_bytes(control, case.pc() + case.length as u64, &STOP);
        // The code has changed.
        self.cpu.control.code_epoch += 1;
    }

    pub fn write_window(&self, bytes: &[u8; WINDOW_SIZE]) {
        memory::write_bytes(&self.cpu.control, WINDOW, bytes);
    }

    pub fn read_window(&self, bytes: &mut [u8; WINDOW_SIZE]) {
        memory::read_bytes(&self.cpu.control, WINDOW, bytes);
    }

    pub fn run(&mut self, case: &Case, state: &mut State) {
        let cpu = &mut *self.cpu;
        cpu.regs[..16].copy_from_slice(&state.regs);
        cpu.set_rflags(state.flags);
        system::restore(cpu, state.floats[..26].try_into().unwrap());
        cpu.control.pc = case.pc();
        let has_jump = case.length > case.i.length as usize;
        let exit = if has_jump { X64::interpret(cpu) } else { X64::step(cpu) };
        state.regs.copy_from_slice(&cpu.regs[..16]);
        state.flags = cpu.rflags();
        state.floats[..26].copy_from_slice(&system::save(cpu));
        let pc = cpu.control.pc;
        let next = case.pc() + case.length as u64;
        let info = cpu.control.exit_info as u32 as u64;
        state.outcome = match exit {
            Exit::Lookup if pc == next => outcome::DONE,
            Exit::Lookup if pc == case.pc() + JUMP => outcome::JUMPED,
            Exit::Undefined if has_jump && pc == next => outcome::DONE,
            Exit::Undefined if pc == case.pc() => outcome::SIGNAL + 4,
            Exit::Fault if pc == if info == 5 { next } else { case.pc() } => outcome::SIGNAL + info,
            // Something that no CPU does.
            _ => 0x1000 + exit as u64 + (pc << 32),
        };
    }
}

impl Default for Ours {
    fn default() -> Self {
        Ours::new()
    }
}

impl Drop for Ours {
    fn drop(&mut self) {
        release(&mut self.cpu);
    }
}
