//! Runs the program, and decides what to translate.

use crate::builder::is_possible;
use crate::heat::Heat;
use crate::{Doubts, Jumps, Options, Seen, Set, Source, Translate, Translator, slot};
use crate::{INTERPRET, MISSING, NO_REGION, UNUSUAL, UNWIND};
use alloc::vec::Vec;
use guest::code::{self, CodeKind};
use guest::{Control, Exit, changes, is_far, memory, memory_mode, named_place};
use wasm::Type;

/// An address that was reached this often is worth a translation. To translate an instruction
/// and compile the result takes as long as to interpret it about 500 times. With 300 to 2000,
/// Python starts equally fast. With 32, it is slower than without any translation.
const HOT: u16 = 300;
/// JavaScript may have a translation from another thread or program. Many addresses are only
/// reached once, so this asks a little later.
const ASK: u16 = 2;
/// The address waits for its translation, or cannot have one.
const WAITING: u16 = HOT + 1;
/// The address is in the middle of a region, and usually reached through that one. If it
/// is still reached often enough without, it gets a region of its own.
const COVERED: u16 = HOT + 2;
const HOT_AFTER_ALL: u16 = COVERED + 100;
/// The thread has a region for the address. If it is reached without one after all, for example
/// because the code has changed, it counts from the beginning.
const HAS_REGION: u16 = u16::MAX;

/// How many addresses can wait, and how often they can be reached while they do. One module
/// for many regions is cheaper, but waiting is slow, too.
const MAX_WAITING: usize = 32;
const MAX_WAITS: u32 = 400;

/// How often [`Dispatcher::go`] goes around before it returns.
const ROUNDS: u32 = 10_000;

/// How much of the browser's stack translated code can use for functions that call each
/// other. A worker in Chrome has about 500 KB.
const ROOM: i32 = 256 << 10;

/// What a thread has done so far. JavaScript reads this for `--stats`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct Stats {
    /// How often the interpreter has run code up to the next jump.
    pub interpreted: u64,
    /// The regions that this thread has translated.
    pub regions: u64,
    /// How often translated code came back to go on somewhere else.
    pub lookups: u64,
    /// How often it was wrong about an address, see `doubts.rs`.
    pub doubts: u64,
}

/// Runs the code of one thread. See docs/machine.md.
#[repr(C)]
pub struct Dispatcher<A: Translate> {
    /// The first field, so that somebody who does not know `A` can find it.
    pub stats: Stats,
    heat: Heat,
    seen: Seen,
    jumps: Jumps,
    doubts: Doubts,
    /// Hot addresses without a translation.
    waiting: Vec<u32>,
    /// How often they were reached since the last translation.
    waits: u32,
    /// JavaScript does not want any translated code.
    is_off: bool,
    translator: Translator<A>,
}

impl<A: Translate> Dispatcher<A> {
    pub fn new() -> Dispatcher<A> {
        Dispatcher {
            heat: Heat::new(),
            seen: Seen::new(),
            jumps: Jumps::new(),
            doubts: Doubts::new(),
            waiting: Vec::new(),
            waits: 0,
            is_off: false,
            translator: Translator::new(),
            stats: Stats::default(),
        }
    }

    /// Runs code until there is something to do that is not about running code. Never returns
    /// `Lookup` or `CodeChanged`. The CPU state is complete, also its flags.
    #[inline(never)]
    pub fn run(&mut self, cpu: &mut A::Cpu) -> Exit {
        loop {
            let exit = self.go(cpu);
            if exit != Exit::Lookup {
                A::settle_flags(cpu);
                return exit;
            }
        }
    }

    /// Runs code for a while. This returns now and then, because the browser only changes to
    /// the optimized version of a function when somebody calls it. What does not return stays
    /// slow for ever. For the same reason, it must not become a part of its caller, and
    /// cpu/build.mjs says that to wasm-opt too.
    #[inline(never)]
    fn go(&mut self, cpu: &mut A::Cpu) -> Exit {
        for _ in 0..ROUNDS {
            let control = A::control_mut(cpu);
            if memory::flag(control) {
                return Exit::Interrupt;
            }
            let pc = control.pc as u32;
            if control.pc != pc as u64 {
                // There is no code above 4 GB.
                A::settle_flags(cpu);
                return Exit::Undefined;
            }
            control.pc |= Control::IN_REGION;
            let returned = table::enter(slot(pc), cpu, pc, ROOM);
            self.stats.lookups += 1;
            let (exit, pc) = ((returned >> 32) as u32, returned as u32);
            let control = A::control_mut(cpu);
            control.pc = pc as u64;
            match exit {
                0 | UNWIND => {}
                MISSING | UNUSUAL | INTERPRET => {
                    if exit == UNUSUAL {
                        A::is_unusual(cpu);
                    } else if exit == MISSING && self.look_for(control, pc) {
                        continue;
                    }
                    A::settle_flags(cpu);
                    self.stats.interpreted += 1;
                    let region = match exit {
                        INTERPRET => A::control(cpu).exit_info as u32,
                        _ => NO_REGION,
                    };
                    let registers =
                        if region == NO_REGION { 0 } else { registers_without_address::<A>(cpu) };
                    let exit = Self::interpret(cpu);
                    if region != NO_REGION && exit != Exit::Fault {
                        self.doubt(A::control(cpu), region, pc, registers);
                    }
                    match exit {
                        Exit::Lookup => self.note_jump(A::control(cpu)),
                        Exit::CodeChanged => {
                            changes::changed(A::control(cpu).exit_info & !63, 64);
                        }
                        exit => return exit,
                    }
                }
                other => return exit_from(other),
            }
        }
        Exit::Lookup
    }

    /// Runs code up to the next jump without any translation. The flags have to be settled.
    #[inline(never)]
    pub fn interpret(cpu: &mut A::Cpu) -> Exit {
        A::interpret(cpu)
    }

    /// Counts that an address was reached that has no translation. Returns true if it has
    /// one now.
    fn look_for(&mut self, control: &Control, pc: u32) -> bool {
        if self.is_off {
            return false;
        }
        self.seen.insert(pc);
        self.note_jump(control);
        let count = match self.heat.get(pc) {
            HAS_REGION => 1,
            count => count + 1,
        };
        match count {
            ASK if table::find(pc) => {
                self.heat.set(pc, HAS_REGION);
                return true;
            }
            HOT | HOT_AFTER_ALL => {
                if table::find(pc) {
                    self.heat.set(pc, HAS_REGION);
                    return true;
                }
                self.heat.set(pc, WAITING);
                self.waiting.push(pc);
            }
            // It was waiting before.
            COVERED => self.waits += 1,
            _ => self.heat.set(pc, count),
        }
        if self.waiting.len() < MAX_WAITING && self.waits < MAX_WAITS {
            return false;
        }
        self.translate(control, None);
        self.heat.get(pc) == HAS_REGION
    }

    /// A region has left at `pc` because of the address in one of these registers, and then the
    /// interpreter had no trouble with it. If that happens often, the region gets a new
    /// translation.
    #[inline(never)]
    fn doubt(&mut self, control: &Control, region: u32, pc: u32, registers: Set) {
        self.stats.doubts += 1;
        let in_switch = self.jumps.open_region(region);
        let size = 1 + in_switch.unwrap_or(0) / 4;
        if self.doubts.insert(pc, registers, size) && !self.is_off {
            if in_switch.is_some() {
                self.jumps.make_due(region);
            }
            self.translate(control, Some(region));
        }
    }

    /// Writes down where an indirect jump went, if the program is here because of one.
    fn note_jump(&mut self, control: &Control) {
        let [jump, target] = control.jump;
        if target == control.pc as u32 {
            self.jumps.insert(jump, target);
        }
    }

    /// Translates what is waiting, as far as it is in the same kind of code as the hottest
    /// address. The rest waits for the next module. `again` has a translation already, but needs a
    /// new one.
    #[inline(never)]
    fn translate(&mut self, control: &Control, again: Option<u32>) {
        self.waits = 0;
        let Some(first) = again.or(self.waiting.first().copied()) else { return };
        let range = code::find(first as u64);
        let (mut targets, rest): (Vec<u32>, Vec<u32>) = (self.waiting.iter())
            .filter(|target| Some(**target) != again)
            .partition(|target| (range.start..range.end).contains(&(**target as u64)));
        self.waiting = rest;
        if range.kind == CodeKind::None {
            return;
        }
        // The beginning of a function comes before its loops, and has them in its region.
        targets.sort_unstable();
        targets.splice(0..0, again);
        let has_region = |pc| self.heat.get(pc) == HAS_REGION;
        let options = Options {
            memory_mode: control.memory_mode,
            can_change: range.key == 0,
            seen: Some(&self.seen),
            jumps: Some(&self.jumps),
            doubts: Some(&self.doubts),
            has_region: Some(&has_region),
            always: again.is_some() as usize,
            ..Options::default()
        };
        let source = Source::memory(control, range.start, range.end);
        let module = self.translator.translate(&source, &targets, &options);
        if module.is_empty() {
            return;
        }
        match table::install(module) {
            Installed::Yes => {}
            Installed::No => return,
            Installed::Never => {
                self.is_off = true;
                return;
            }
        }
        self.stats.regions += self.translator.count() as u64;
        for target in targets {
            let count = if self.translator.entries().contains(&target) {
                self.jumps.has_region(target, self.translator.open_region(target));
                HAS_REGION
            } else if self.translator.covers(target) {
                COVERED
            } else {
                // The module was full.
                self.waiting.push(target);
                WAITING
            };
            self.heat.set(target, count);
        }
    }
}

impl<A: Translate> Default for Dispatcher<A> {
    fn default() -> Self {
        Dispatcher::new()
    }
}

/// The registers that do not hold an address that a program can have.
fn registers_without_address<A: Translate>(cpu: &A::Cpu) -> Set {
    let has = |mode: u32| A::control(cpu).memory_mode & mode != 0;
    let (has_names, has_far) = (has(memory_mode::NAMES), has(memory_mode::FAR));
    let is_address = |value| {
        is_possible(value) || has_names && named_place(value).is_some() || has_far && is_far(value)
    };
    let state = (cpu as *const A::Cpu).cast::<u8>();
    let mut set = 0;
    for (number, register) in A::REGISTERS.iter().enumerate() {
        // The offset is that of a field in the CPU state.
        let value = || unsafe { state.add(register.offset as usize).cast::<u64>().read() };
        if register.ty == Type::I64 && !is_address(value()) {
            set |= 1 << number;
        }
    }
    set
}

fn exit_from(number: u32) -> Exit {
    const ALL: [Exit; 7] = [
        Exit::Lookup,
        Exit::Call,
        Exit::Interrupt,
        Exit::Break,
        Exit::Undefined,
        Exit::CodeChanged,
        Exit::Fault,
    ];
    ALL[number as usize]
}

/// What has become of a module.
#[allow(dead_code)]
enum Installed {
    Yes,
    /// This one does not work.
    No,
    /// No module is wanted at all.
    Never,
}

/// The function table of this thread.
#[cfg(target_family = "wasm")]
mod table {
    use super::Installed;

    #[link(wasm_import_module = "jit")]
    unsafe extern "C" {
        #[link_name = "install"]
        fn install_module(address: *const u8, length: usize) -> i32;
        #[link_name = "find"]
        fn find_region(address: u32) -> i32;
    }

    /// Calls the function in a slot. There is always one.
    #[inline(always)]
    pub fn enter<Cpu>(slot: u32, cpu: &mut Cpu, pc: u32, room: i32) -> i64 {
        type Region<Cpu> = unsafe extern "C" fn(*mut Cpu, u32, i32) -> i64;
        unsafe { core::mem::transmute::<usize, Region<Cpu>>(slot as usize)(cpu, pc, room) }
    }

    pub fn install(module: &[u8]) -> Installed {
        match unsafe { install_module(module.as_ptr(), module.len()) } {
            0 => Installed::Yes,
            2 => Installed::Never,
            _ => Installed::No,
        }
    }

    /// Puts a translation in its slot that somebody else has made.
    pub fn find(pc: u32) -> bool {
        unsafe { find_region(pc) != 0 }
    }
}

/// There is none on the PC, so everything is interpreted.
#[cfg(not(target_family = "wasm"))]
mod table {
    pub fn enter<Cpu>(_: u32, _: &mut Cpu, pc: u32, _: i32) -> i64 {
        crate::result(crate::MISSING, pc)
    }

    pub fn install(_: &[u8]) -> super::Installed {
        super::Installed::Never
    }

    pub fn find(_: u32) -> bool {
        false
    }
}
