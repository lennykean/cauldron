//! Programs that end, and that a real CPU can run too. The same number always gives the same
//! program, so it is enough to know what the real CPU had at the end.
//!
//! Every function has a frame on the stack, which always looks the same. So a program can jump
//! into another function, or into the middle of a loop, and still find its way back.
//!
//! | Register | Contents |
//! |---|---|
//! | `sp` | 64 bytes for anything, and above them what the function has to give back |
//! | `x19` to `x22` | how often a loop still runs. The first one is for the outermost loop |
//! | `x23` | how often the program may still go back, or call a function before this one |

use super::{DATA_SIZE, Distance, Kind, Program, SP, Writer};
use crate::random::Random;
use alloc::vec::Vec;
use arm64::Cpu;
use core::mem::take;
use core::ops::Range;
use guest::{Exit, memory};

/// Where the program and its data are.
const CODE: u32 = 0x40_0000;
pub const DATA: u32 = 0x80_0000;
pub const SHARED_DATA: u32 = 0xC020_0000;

/// The stack is below the rest of the data, and grows down from here.
const STACK: u64 = 0x2800;

pub(super) const COUNTERS: Range<u32> = 19..23;
const BUDGET: u32 = 23;

/// What a function keeps in its frame: the first of two registers, and the place.
const SAVED: [(u32, u32); 3] = [(29, 64), (19, 80), (21, 96)];

/// Translated code does not set these two flags of FPSR in every case: a tiny result was
/// inexact, and an operand was invalid. See `arm64/src/translate/vector.rs`.
const MISSING_FLAGS: u32 = 1 << 3 | 1 << 0;

const RETURN: u32 = 0xD65F_03C0;
const BREAK: u32 = 0xD420_0000;

pub struct EndingProgram {
    program: Program,
    number: u64,
    pub is_shared: bool,
    pub changes_code: bool,
}

/// What the writer has to remember.
#[derive(Default)]
pub(super) struct Plan {
    /// Where the functions begin, and how many there will be.
    functions: Vec<usize>,
    count: usize,
    /// Does this function call nobody?
    is_leaf: bool,
    links: Vec<Link>,
    /// Where parts of functions begin, and the context.
    places: Vec<(usize, u32)>,
    /// What is on the stack: 0 is the frame of a function, and nothing else.
    context: u32,
    contexts: u32,
    changes_code: bool,
    /// Instructions that can be replaced by others.
    plain: Vec<usize>,
    /// Room for code that the program writes: [`ROOMS`] functions with 16 instructions.
    rooms: usize,
}

const ROOMS: u64 = 2;

/// An instruction that needs the distance to something else.
struct Link {
    at: usize,
    distance: Distance,
    goal: Goal,
}

#[derive(Clone, Copy)]
enum Goal {
    Function(usize),
    /// Any place with the same context. If it `is_later`, the program cannot get there twice.
    Place {
        context: u32,
        is_later: bool,
    },
    Plain,
    Room(usize),
}

impl EndingProgram {
    pub fn new(number: u64) -> EndingProgram {
        let mut random = Random::new(number);
        let limit = [30, 100, 300, 1000][random.below(4) as usize];
        let is_shared = random.one_in(4);
        let shared = if is_shared { SHARED_DATA } else { 0 };
        let mut writer = Writer::new(Kind::Ending, random, CODE, limit, DATA, shared);
        writer.ending_program();
        let mut cpu = writer.registers();
        cpu.x[SP as usize] = DATA as u64 + STACK;
        for counter in COUNTERS {
            cpu.x[counter as usize] = writer.random.below(4);
        }
        cpu.x[BUDGET as usize] = writer.random.below(40);
        // The first function returns to the breakpoint behind the last one.
        cpu.x[30] = CODE as u64 + 4 * writer.plan.functions[writer.plan.count] as u64;
        let changes_code = writer.plan.changes_code;
        let program = Program { code: writer.code, cpu };
        EndingProgram { program, number, is_shared, changes_code }
    }

    /// Puts the program and its data into memory. Returns the registers for the beginning.
    pub fn load(&self) -> Cpu {
        let cpu = self.program.cpu;
        for (at, instruction) in (CODE as u64..).step_by(4).zip(&self.program.code) {
            memory::write(&cpu.control, at, *instruction);
        }
        let mut random = Random::new(!self.number);
        for start in self.data() {
            for at in (start..start + DATA_SIZE).step_by(16) {
                let value = match random.one_in(4) {
                    true => random.vector(),
                    false => (random.next() as u128) << 64 | random.next() as u128,
                };
                memory::write(&cpu.control, at, value);
            }
        }
        cpu
    }

    /// The addresses of all its instructions.
    pub fn code(&self) -> Range<u64> {
        CODE as u64..CODE as u64 + 4 * self.program.code.len() as u64
    }

    /// The addresses of its data, with [`DATA_SIZE`] bytes each.
    pub fn data(&self) -> impl Iterator<Item = u64> + use<> {
        [Some(DATA), self.is_shared.then_some(SHARED_DATA)].into_iter().flatten().map(u64::from)
    }
}

#[derive(Default)]
struct Hash(u64);

impl Hash {
    fn add(&mut self, word: u64) {
        self.0 = (self.0.rotate_left(5) ^ word).wrapping_mul(0x517C_C1B7_2722_0A95);
    }

    fn add_registers(&mut self, cpu: &Cpu, exit: Exit) {
        // Translated code does not look at the upper half of an address that it jumps to.
        self.add((cpu.control.pc as u32 as u64) << 32 | exit as u64);
        cpu.x.iter().for_each(|x| self.add(*x));
        for v in cpu.v {
            self.add(v as u64);
            self.add((v >> 64) as u64);
        }
        self.add((cpu.nzcv as u64) << 32 | cpu.fpcr as u64);
        self.add((cpu.fpsr & !MISSING_FLAGS) as u64);
        self.add(cpu.tpidr);
    }

    /// It is never 0.
    fn end(self) -> u32 {
        ((self.0 ^ self.0 >> 32) as u32).max(1)
    }
}

/// A number for everything that a program has left behind. `exit` is 0 if the program has
/// jumped away, for example to an address that it had overwritten.
pub fn digest(program: &EndingProgram, cpu: &Cpu, exit: Exit) -> u32 {
    let mut hash = Hash::default();
    hash.add_registers(cpu, exit);
    let ranges = program.data().map(|start| start..start + DATA_SIZE);
    for range in core::iter::once(program.code()).chain(ranges) {
        for at in range.step_by(8) {
            hash.add(memory::read(&cpu.control, at));
        }
    }
    hash.end()
}

/// A number for the registers alone.
pub fn digest_registers(cpu: &Cpu) -> u32 {
    let mut hash = Hash::default();
    hash.add_registers(cpu, Exit::Lookup);
    hash.end()
}

/// Changes when the same numbers give other programs than before, or other data.
pub fn fingerprint() -> u32 {
    (0..50).fold(0, |hash, number| {
        let program = EndingProgram::new(number);
        let cpu = program.load();
        hash.rotate_left(5) ^ digest(&program, &cpu, Exit::Lookup)
    })
}

impl Writer {
    fn ending_program(&mut self) {
        self.plan.count = 1 + self.below(6) as usize;
        self.plan.changes_code = self.one_in(3);
        for number in 0..self.plan.count {
            self.plan.functions.push(self.code.len());
            self.plan.is_leaf = number > 0 && self.one_in(3);
            if self.plan.is_leaf { self.leaf() } else { self.function() }
        }
        self.plan.functions.push(self.code.len());
        self.write(BREAK);
        while !self.code.len().is_multiple_of(16) {
            self.write(BREAK);
        }
        self.plan.rooms = self.code.len();
        (0..16 * ROOMS).for_each(|_| self.write(RETURN));

        for Link { at, distance, goal } in take(&mut self.plan.links) {
            let to = match goal {
                Goal::Function(number) => self.plan.functions[number],
                Goal::Room(number) => self.plan.rooms + 16 * number,
                Goal::Plain => {
                    let index = self.random.below(self.plan.plain.len().max(1) as u64) as usize;
                    self.plan.plain.get(index).copied().unwrap_or(self.plan.rooms)
                }
                Goal::Place { context, is_later } => self.find_place(at, context, is_later),
            };
            self.connect(at, distance, to);
        }
    }

    /// Any place that has the right context.
    fn find_place(&mut self, from: usize, context: u32, is_later: bool) -> usize {
        let (mut found, mut count) = (from + 1, 0);
        for i in 0..self.plan.places.len() {
            let (place, other) = self.plan.places[i];
            if other == context && (!is_later || place > from) {
                count += 1;
                if self.one_in(count) {
                    found = place;
                }
            }
        }
        found
    }

    fn link(&mut self, distance: Distance, goal: Goal) {
        self.plan.links.push(Link { at: self.code.len(), distance, goal });
    }

    // --- Functions -----------------------------------------------------------------------------

    /// `stp` or `ldp` for a register and the next one, with their place on the stack.
    fn save(&mut self, is_load: bool, first: u32, offset: u32) {
        let fields = offset / 8 << 15 | (first + 1) << 10 | SP << 5 | first;
        self.write(0xA900_0000 | (is_load as u32) << 22 | fields);
    }

    /// There are two ways to make and to remove the same frame.
    fn function(&mut self) {
        self.plan.context = 0;
        if self.one_in(2) {
            // stp x29, x30, [sp, #-64]! ... sub sp, sp, #64
            self.write(0xA9BC_7BFD);
            self.save(false, 19, 16);
            self.save(false, 21, 32);
            self.write(0xD101_03FF);
        } else {
            // sub sp, sp, #128
            self.write(0xD102_03FF);
            for (first, offset) in SAVED {
                self.save(false, first, offset);
            }
        }
        let items = 2 + self.random.below(10);
        self.sequence(items, 0);
        self.mark();
        if self.one_in(2) {
            // add sp, sp, #64 ... ldp x29, x30, [sp], #64
            self.write(0x9101_03FF);
            self.save(true, 19, 16);
            self.save(true, 21, 32);
            self.write(0xA8C4_7BFD);
        } else {
            for (first, offset) in SAVED {
                self.save(true, first, offset);
            }
            // add sp, sp, #128
            self.write(0x9102_03FF);
        }
        self.go_home();
    }

    /// A function that needs no frame, because it calls nobody and has no loops.
    fn leaf(&mut self) {
        self.new_context();
        let items = 1 + self.random.below(6);
        self.sequence(items, 4);
        self.write(RETURN);
    }

    fn go_home(&mut self) {
        let (next, count) = (self.plan.functions.len(), self.plan.count);
        let last = match self.below(8) {
            // mov x17, x30; ret x17
            0 => {
                self.write(0xAA1E_03F1);
                0xD65F_0220
            }
            // br x30
            1 => 0xD61F_03C0,
            // Another function returns in place of this one.
            2 | 3 if next < count => {
                let function = next + self.random.below((count - next) as u64) as usize;
                self.link(Distance::Far, Goal::Function(function));
                0x1400_0000
            }
            _ => RETURN,
        };
        self.write(last);
    }

    fn new_context(&mut self) {
        self.plan.contexts += 1;
        self.plan.context = self.plan.contexts;
    }

    /// Jumps can go to here.
    fn mark(&mut self) {
        self.plan.places.push((self.code.len(), self.plan.context));
    }

    // --- Parts of functions --------------------------------------------------------------------

    pub(super) fn ending_item(&mut self, depth: u32) {
        self.mark();
        let (is_leaf, changes_code) = (self.plan.is_leaf, self.plan.changes_code);
        match self.below(36) {
            0 | 1 if depth < 4 => self.repeat_some_times(depth),
            2..=4 if depth < 5 => self.choose(depth),
            5 if depth < 5 => self.push_and_pop(depth),
            6 | 7 => self.skip(),
            8 | 9 => self.go_anywhere(),
            10 if !is_leaf && self.has_faults => self.load_around(Writer::call_function),
            10..=12 if !is_leaf => self.call_function(),
            13 if depth < 5 => self.switch(depth),
            14 | 15 if changes_code => self.change_code(),
            16 if changes_code && !is_leaf => self.new_code(),
            17 if self.one_in(20) => {
                // An instruction that does not exist, or brk #7
                let word = if self.one_in(2) { 0 } else { BREAK | 7 << 5 };
                self.write(word);
            }
            _ => self.some_instructions(),
        }
    }

    /// A loop. It also ends if somebody jumps into it, when the counter has any small number.
    fn repeat_some_times(&mut self, depth: u32) {
        let counter = COUNTERS.start + depth;
        let itself = counter << 5 | counter;
        let count = 1 + self.below([40, 8, 4, 3][depth as usize]);
        let kind = self.below(5);
        // mov counter, #count
        self.write(0xD280_0000 | if kind == 1 { 0 } else { count } << 5 | counter);
        let walker = self.begin_walk();
        let start = self.code.len();
        let items = 1 + self.random.below(3);
        if kind == 0 {
            // `while`: sub counter, counter, #1; tbnz counter, #63, end
            self.write(0xD100_0400 | itself);
            self.write(0xB7F8_0000 | counter);
            self.look_at(walker);
            self.sequence(items, depth + 1);
            self.move_on(walker);
            self.write(0x1400_0000);
            self.connect(self.code.len() - 1, Distance::Far, start);
            return self.connect(start + 1, Distance::Near, self.code.len());
        }
        self.look_at(walker);
        self.sequence(items, depth + 1);
        self.move_on(walker);
        let (words, distance) = match kind {
            // add counter, counter, #1; cmp counter, #count; b.lt start
            1 => {
                self.write(0x9100_0400 | itself);
                ([0xF100_001F | count << 10 | counter << 5, 0x5400_000B], Distance::Middle)
            }
            // subs counter, counter, #1; b.gt start. With 64 and with 32 bits.
            2 => ([0xF100_0400 | itself, 0x5400_000C], Distance::Middle),
            3 => ([0x7100_0400 | itself, 0x5400_000C], Distance::Middle),
            // sub counter, counter, #1; tbz counter, #63, start
            _ => ([0xD100_0400 | itself, 0xB6F8_0000 | counter], Distance::Near),
        };
        words.into_iter().for_each(|word| self.write(word));
        self.connect(self.code.len() - 1, distance, start);
    }

    /// Something that has one or two registers on the stack.
    fn push_and_pop(&mut self, depth: u32) {
        let outside = self.plan.context;
        self.new_context();
        let is_pair = self.one_in(2);
        let (a, b) = (self.source(), self.source());
        // stp a, b, [sp, #-16]! or str a, [sp, #-16]!
        self.write(if is_pair { 0xA9BF_03E0 | b << 10 | a } else { 0xF81F_0FE0 | a });
        let items = 1 + self.random.below(2);
        self.sequence(items, depth + 1);
        let (a, b) = self.two_targets();
        // ldp a, b, [sp], #16 or ldr a, [sp], #16
        self.write(if is_pair { 0xA8C1_03E0 | b << 10 | a } else { 0xF841_07E0 | a });
        self.plan.context = outside;
    }

    pub(super) fn two_targets(&mut self) -> (u32, u32) {
        let first = self.target();
        loop {
            let second = self.target();
            if first != second {
                return (first, second);
            }
        }
    }

    /// Jumps to a later place, usually only if something is true.
    fn skip(&mut self) {
        let goal = Goal::Place { context: self.plan.context, is_later: true };
        let at = self.code.len();
        let distance = self.jump_or_branch();
        self.plan.links.push(Link { at, distance, goal });
    }

    fn jump_or_branch(&mut self) -> Distance {
        if self.one_in(6) {
            self.write(0x1400_0000);
            return Distance::Far;
        }
        self.condition()
    }

    /// Jumps to any place, but not forever.
    fn go_anywhere(&mut self) {
        let guard = self.guard();
        let goal = Goal::Place { context: self.plan.context, is_later: false };
        let at = self.code.len();
        let distance = self.jump_or_branch();
        self.plan.links.push(Link { at, distance, goal });
        self.connect(guard, Distance::Middle, self.code.len());
    }

    /// What comes next may only run if the budget is not empty. Returns the branch that has to
    /// go behind it: cbz x23, end; sub x23, x23, #1
    fn guard(&mut self) -> usize {
        self.write(0xB400_0000 | BUDGET);
        self.write(0xD100_0400 | BUDGET << 5 | BUDGET);
        self.code.len() - 2
    }

    /// Calls a later function, or any one if there is a budget for that.
    fn call_function(&mut self) {
        let (next, count) = (self.plan.functions.len(), self.plan.count);
        let is_later = next < count && !self.one_in(4);
        let first = if is_later { next } else { 0 };
        let function = first + self.random.below((count - first) as u64) as usize;
        let guard = (!is_later).then(|| self.guard());
        if self.one_in(4) {
            // adr x16, function; blr x16
            let register = 16 + self.bits(1);
            self.link(Distance::Address, Goal::Function(function));
            self.write(0x1000_0000 | register);
            if self.one_in(2) {
                self.instruction();
            }
            self.write(0xD63F_0000 | register << 5);
        } else {
            self.link(Distance::Far, Goal::Function(function));
            self.write(0x9400_0000);
        }
        if let Some(guard) = guard {
            self.connect(guard, Distance::Middle, self.code.len());
        }
    }

    /// `switch` with a table in the code, as compilers write it.
    fn switch(&mut self, depth: u32) {
        let value = self.source();
        let start = self.code.len();
        for word in [
            0x1200_0411 | value << 5, // and w17, value, #3
            0x1000_0010,              // adr x16, table
            0xB871_5A11,              // ldr w17, [x16, w17, uxtw #2]
            0x8B31_C210,              // add x16, x16, w17, sxtw
            0xD61F_0200,              // br x16
        ] {
            self.write(word);
        }
        let table = self.code.len();
        self.connect(start + 1, Distance::Address, table);
        (0..4).for_each(|_| self.write(0));
        let ends: [usize; 4] = core::array::from_fn(|case| {
            self.code[table + case] = 4 * (self.code.len() - table) as u32;
            self.sequence(1, depth + 1);
            self.write(0x1400_0000);
            self.code.len() - 1
        });
        for end in ends {
            self.connect(end, Distance::Far, self.code.len());
        }
    }

    // --- Code that changes ---------------------------------------------------------------------

    /// Replaces an instruction somewhere in the program by another one.
    fn change_code(&mut self) {
        let new = self.plain();
        self.constant(16, new);
        self.link(Distance::Address, Goal::Plain);
        // adr x17, ...; str w16, [x17]
        self.write(0x1000_0011);
        self.write(0xB900_0230);
        self.show_code();
    }

    /// Writes a function, and calls it.
    fn new_code(&mut self) {
        let room = self.random.below(ROOMS) as usize;
        self.link(Distance::Address, Goal::Room(room));
        // adr x17, room
        self.write(0x1000_0011);
        let count = 1 + self.below(4);
        for i in 0..=count {
            let word = if i == count { RETURN } else { self.plain() };
            self.constant(16, word);
            // str w16, [x17, #4 * i]
            self.write(0xB900_0230 | i << 10);
        }
        self.show_code();
        // blr x17
        self.write(0xD63F_0220);
    }

    /// Lets the CPU see the new code at `x17`: dc cvau, x17; dsb ish; ic ivau, x17; dsb ish; isb
    fn show_code(&mut self) {
        for word in [0xD50B_7B31, 0xD503_3B9F, 0xD50B_7531, 0xD503_3B9F, 0xD503_3FDF] {
            self.write(word);
        }
    }

    /// movz register, #...; movk register, #..., lsl #16
    pub(super) fn constant(&mut self, register: u32, value: u32) {
        self.write(0x5280_0000 | (value & 0xFFFF) << 5 | register);
        self.write(0x72A0_0000 | (value >> 16) << 5 | register);
    }

    /// One instruction that only calculates.
    fn plain(&mut self) -> u32 {
        let at = self.code.len();
        loop {
            self.instruction();
            let word = self.code[at];
            let is_alone = self.code.len() == at + 1;
            self.code.truncate(at);
            if is_alone && is_plain(word) {
                return word;
            }
        }
    }

    pub(super) fn note_plain(&mut self, at: usize) {
        if self.code.len() == at + 1 && is_plain(self.code[at]) {
            self.plan.plain.push(at);
        }
    }
}

/// Does an instruction only calculate with general registers?
fn is_plain(i: u32) -> bool {
    i >> 26 & 7 == 0b100 || i >> 25 & 7 == 0b101
}
