//! Finds hot code and turns it into wasm. See "How code runs" in docs/machine.md.
//!
//! - [`Dispatcher`] runs the program: translated code where there is some, and the
//!   interpreter everywhere else. It counts how often an address is reached.
//! - `region.rs` collects the instructions that belong together.
//! - `graph.rs` finds the loops, so that wasm's structured control flow can express them.
//! - [`Builder`] is what the rules for instructions are written with.
//! - `registers.rs` decides which guest registers are in locals, and where.
//! - `emit.rs` writes a wasm function for a region, and `batch.rs` a module for several.
//!
//! Everything about a particular CPU comes from the [`Translate`] trait.
#![cfg_attr(not(test), no_std)]

extern crate alloc;

mod batch;
mod builder;
mod dispatcher;
mod doubts;
mod emit;
mod exits;
mod graph;
mod heat;
mod jumps;
mod places;
mod region;
mod registers;
mod seen;

pub use batch::{Options, Translator};
pub use builder::{Access, Address, Builder, Helper, READ, Value, WRITE};
pub use dispatcher::{Dispatcher, Stats};
pub use doubts::Doubts;
pub use jumps::Jumps;
pub use seen::Seen;

use core::mem::offset_of;
use guest::{Architecture, Control, Exit, SLOTS, changes, memory};
use wasm::Type;

/// What the translator has to know about a CPU.
pub trait Translate: Architecture {
    /// The registers that translated code keeps in locals. The condition flags are not
    /// among them, see [`Builder::set_flags`].
    const REGISTERS: &'static [Register];

    /// The name under which the emulator exports [`step`] for this CPU.
    const STEP: &'static str;

    /// Other functions of the emulator that the rules need, see [`Builder::call`].
    const HELPERS: &'static [Helper];

    /// An instruction, in any form that [`Translate::translate`] likes.
    type Instruction: Copy;

    /// Reads the instruction at an address, and says what comes after it.
    fn decode(source: &Source, pc: u32) -> Decoded<Self::Instruction>;

    /// Says what an instruction does. If [`Translate::decode`] has returned [`Flow::Step`]
    /// for it, this is not called.
    fn translate(b: &mut Builder, instruction: &Self::Instruction, pc: u32);

    /// Works out the condition flags from `Control::flags` and the two fields behind it, puts
    /// them where the interpreter wants them, and sets `flags` to 0.
    fn settle_flags(cpu: &mut Self::Cpu);

    /// What [`Builder::expect_usual_mode`] is about.
    const MODE: Mode = Mode { offset: 0, mask: 0, usual: 0 };

    /// The program has reached a region that needs the usual mode, but the CPU is in another
    /// one. The interpreter runs this code now, up to the next jump.
    fn is_unusual(_: &mut Self::Cpu) {}

    /// The register that is always taken for an address that a program can have.
    const STACK_POINTER: usize;
    /// The addresses of instructions are multiples of this.
    const ALIGNMENT: u32;

    /// What an instruction does with the condition flags. This is also asked for instructions
    /// without a rule.
    fn flag_use(instruction: &Self::Instruction) -> FlagUse {
        let _ = instruction;
        FlagUse::Reads
    }

    /// The registers below 32 that an instruction can write to, as a set of bits. If it only adds
    /// a positive constant below 65536 to a register, that does not count. For calls, it does not
    /// matter.
    fn changes(instruction: &Self::Instruction) -> u128 {
        let _ = instruction;
        !0
    }
}

/// See [`Translate::flag_use`].
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FlagUse {
    None,
    /// It sets all of them, no matter what they were.
    Overwrites,
    /// It reads them, or sets only some.
    Reads,
}

/// The part of the CPU state that changes how instructions work, and hardly ever changes
/// itself: how numbers are rounded, for example. No rule has to look at it, because regions
/// only run in the usual mode if a rule depends on it.
#[derive(Clone, Copy, Debug)]
pub struct Mode {
    /// The place of a field with 64 bits.
    pub offset: u32,
    /// The bits that count.
    pub mask: u64,
    pub usual: u64,
}

impl Mode {
    /// The bits that count, in a CPU state.
    fn read<Cpu>(self, cpu: &Cpu) -> u64 {
        assert!(self.offset as usize + 8 <= size_of::<Cpu>());
        let field = unsafe { (&raw const *cpu).cast::<u8>().add(self.offset as usize) };
        unsafe { field.cast::<u64>().read_unaligned() & self.mask }
    }
}

/// A register of the CPU.
#[derive(Clone, Copy, Debug)]
pub struct Register {
    pub ty: Type,
    /// Its place in the CPU state.
    pub offset: u32,
}

#[derive(Clone, Copy, Debug)]
pub struct Decoded<I> {
    pub instruction: I,
    /// In bytes.
    pub length: u8,
    pub flow: Flow,
}

/// What comes after an instruction. For all of them except `Next`, `Jump` and `Step`, the
/// rule has to say more.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Flow {
    /// The next instruction.
    Next,
    /// Always goes to this address.
    Jump(u32),
    /// Goes to this address if [`Builder::branch_if`] says so.
    Branch(u32),
    /// Calls a function, and will probably come back.
    Call(u32),
    /// Calls the function at the address in [`Builder::jump_to`].
    CallIndirect,
    /// Goes to the address in [`Builder::jump_to`].
    JumpIndirect,
    /// The same, but certainly to another function, as in the code between a program and its
    /// libraries.
    TailCall,
    /// The same, at the end of a function.
    Return,
    /// Leaves translated code for the reason in [`Builder::leave`].
    Leave,
    /// There is no rule for this instruction. The interpreter runs it.
    Step,
}

/// Where instructions are read from: the memory of the running program, or any bytes. The
/// translator needs nothing else from a program.
pub struct Source<'a> {
    start: u64,
    end: u64,
    from: From<'a>,
}

enum From<'a> {
    Memory(&'a Control),
    Bytes(&'a [u8]),
}

impl<'a> Source<'a> {
    /// The addresses from `start` to `end` in guest memory. All of it has to be the same
    /// kind of code, with the same key.
    pub fn memory(control: &'a Control, start: u64, end: u64) -> Source<'a> {
        Source { start, end, from: From::Memory(control) }
    }

    /// Code that will be at the address `start`.
    pub fn bytes(start: u32, bytes: &'a [u8]) -> Source<'a> {
        let start = start as u64;
        Source { start, end: start + bytes.len() as u64, from: From::Bytes(bytes) }
    }

    /// Is there code at this address?
    pub fn contains(&self, pc: u32) -> bool {
        (self.start..self.end).contains(&(pc as u64))
    }

    /// Reads a part of an instruction. Everything outside of the code is 0.
    pub fn read<const N: usize>(&self, pc: u32) -> [u8; N] {
        match self.from {
            From::Memory(control) => {
                let mut to = [0; N];
                let length = (self.end.saturating_sub(pc as u64) as usize).min(N);
                memory::read_bytes(control, pc as u64, &mut to[..length]);
                to
            }
            From::Bytes(bytes) => core::array::from_fn(|i| {
                let at = (pc as u64 + i as u64).wrapping_sub(self.start) as usize;
                bytes.get(at).copied().unwrap_or(0)
            }),
        }
    }
}

/// Runs one instruction in the interpreter, for translated code. The emulator exports this
/// under the name [`Translate::STEP`]. Returns what a region returns.
#[inline(always)]
pub fn step<A: Translate>(cpu: &mut A::Cpu, pc: u32) -> i64 {
    A::settle_flags(cpu);
    A::control_mut(cpu).pc = pc as u64;
    let mode = A::MODE.read(cpu);
    let exit = A::step(cpu);
    let has_new_mode = A::MODE.read(cpu) != mode;
    let control = A::control_mut(cpu);
    let Control { pc, exit_info, .. } = *control;
    control.pc |= Control::IN_REGION;
    if exit == Exit::Lookup && has_new_mode {
        // Regions that need the other mode can be on the stack. So all of them have to end.
        return result(UNWIND, pc as u32);
    }
    if exit == Exit::CodeChanged {
        // This can be the code of the region that is running, or of one that has called it. They
        // only look at their marks at the beginning. So all of them leave now: nobody expects
        // this result, and each passes it on to its caller.
        let is_translated = changes::changed(exit_info & !63, 64);
        return result(if is_translated { UNWIND } else { Exit::Lookup as u32 }, pc as u32);
    }
    result(exit as u32, pc as u32)
}

// --- What all parts agree on --------------------------------------------------------------

/// Where the table has the regions. The emulator's own functions are below.
pub const SLOT_BASE: u32 = 8192;

/// The slot of an address in the table.
pub(crate) const fn slot(pc: u32) -> u32 {
    SLOT_BASE + (pc >> 2 & (SLOTS - 1))
}

/// What a region returns if it is not the one for the address, or outdated. Nothing has run.
pub(crate) const MISSING: u32 = 7;

/// What a region returns if the CPU is not in the usual mode, see [`Mode`]. Nothing has run.
pub(crate) const UNUSUAL: u32 = 8;

/// Like `Exit::Lookup`, but no region goes on when it gets this from another one.
pub(crate) const UNWIND: u32 = 9;

/// The interpreter has to run the instruction at this address, because something about it is rare:
/// it accesses memory at an address that no program can have, for example. If that is the reason,
/// `Control::exit_info` has the entry of the region that says so, and otherwise `NO_REGION`.
pub(crate) const INTERPRET: u32 = 10;
pub(crate) const NO_REGION: u32 = 1;

/// What a region returns: why, and where the program goes on.
#[inline(always)]
pub(crate) const fn result(exit: u32, pc: u32) -> i64 {
    (exit as i64) << 32 | pc as i64
}

/// A set of registers, one bit for each.
pub type Set = u128;
pub(crate) const MAX_REGISTERS: usize = 128;

/// The condition flags are three more registers: how they follow from two numbers, and the
/// numbers. See [`Control::flags`].
pub(crate) const FLAGS: usize = 125;
pub(crate) const FLAGS_A: usize = 126;
pub(crate) const FLAGS_B: usize = 127;
pub(crate) const ALL_FLAGS: Set = 7 << FLAGS;
/// In the set of registers of a way out: the interpreter goes on there, see `INTERPRET`.
pub(crate) const TO_INTERPRETER: usize = 124;
/// The same if the reason is an address, see `doubts.rs`.
pub(crate) const TO_INTERPRETER_FOR_ADDRESS: usize = 123;

/// A register of the CPU, or one of the three for flags.
pub(crate) fn register(registers: &[Register], number: usize) -> Register {
    let offset = match number {
        FLAGS => offset_of!(Control, flags),
        FLAGS_A => offset_of!(Control, flags_a),
        FLAGS_B => offset_of!(Control, flags_b),
        _ => return registers[number],
    };
    Register { ty: Type::I64, offset: offset as u32 }
}
