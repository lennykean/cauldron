//! Random arm64 programs. They make no sense, but look like real ones: loops that count,
//! conditions, and functions that call each other.
//!
//! A program only accesses its own data. For that, some registers have a purpose:
//!
//! | Register | Contents |
//! |---|---|
//! | `x26` `x27` `x28` | an address in the middle of the data |
//! | `x25` | an address that is a multiple of 16 |
//! | `x24` | a small index. In a program that ends, sometimes with anything in the upper half |
//! | `x16` `x17` | the address of an instruction |
//!
//! There are two kinds, in `wild.rs` and `ending.rs`. `instructions.rs` and `vectors.rs` are for
//! both.

mod ending;
mod instructions;
mod vectors;
mod wild;

pub use ending::{DATA, EndingProgram, SHARED_DATA, digest, digest_registers, fingerprint};

use crate::random::Random;
use alloc::vec::Vec;
use arm64::Cpu;
use guest::{DISTANCE_BEHIND, FIRST_BEHIND, NAME, NAMES, memory, memory_mode};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// Jumps to anywhere, also into the middle of something, and usually never ends. Nobody
    /// but the interpreter says what it has to do.
    Wild,
    /// Ends, and does the same on a real CPU.
    Ending,
}

pub struct Program {
    pub code: Vec<u32>,
    pub cpu: Cpu,
}

/// Instructions write to these registers. Those with a purpose are not in here.
const TARGETS: [u32; 21] =
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 18, 19, 20, 21, 29];
const SP: u32 = 31;
const INDEX: u32 = 24;
const ALIGNED: u32 = 25;

/// Addresses stay between these two offsets, so that every distance that an instruction can
/// have ends inside of the data.
pub const DATA_SIZE: u64 = 0x1_0000;
const LOWEST: u64 = 0x3000;
const HIGHEST: u64 = 0x7000;

struct Writer {
    kind: Kind,
    random: Random,
    code: Vec<u32>,
    limit: usize,
    /// The address of the first instruction.
    start: u32,
    data: u32,
    shared: u32,
    has_names: bool,
    has_far: bool,
    /// How many of 40 instructions use vector registers.
    vectors: u32,
    has_atomics: bool,
    /// Are there addresses that no program can have, or with a tag?
    has_faults: bool,
    /// Branches of a wild program to anywhere.
    open: Vec<(usize, Distance)>,
    plan: ending::Plan,
}

/// Where the distance of a branch is in the instruction.
#[derive(Clone, Copy)]
enum Distance {
    /// Bits 25 to 0.
    Far,
    /// Bits 23 to 5.
    Middle,
    /// Bits 18 to 5.
    Near,
    /// For `adr`.
    Address,
}

/// How many slots of far addresses the programs use, and which. They are everywhere up to the last addresses.
pub const FAR_SLOTS: u64 = 32_766;
pub fn far_slot(number: u64) -> u64 {
    // Only one distance leads behind the shared window, so the data has only one lower half there.
    let first = if memory::has_places_behind() { SLOT_BEHIND } else { 1 };
    64 * (number + 1) + first
}

/// Where the first places behind the window are within 4 GB of far addresses, in slots.
const SLOT_BEHIND: u64 = (FIRST_BEHIND - DISTANCE_BEHIND) as u64 / guest::SLOT_SIZE;

/// The far address of a place in the data near one of these slots. See `begin_far`: the data can begin in front of it.
fn far_address(number: u64, place: u32) -> u64 {
    let start = far_slot(number) * guest::SLOT_SIZE;
    let lower = place.wrapping_sub(memory::distance(start).unwrap_or(0));
    start.wrapping_add_signed(lower.wrapping_sub(start as u32) as i32 as i64)
}

/// A program that usually never ends. `shared` is the address of more data in the shared
/// memory, or 0. `has_names` says
/// whether it uses other names for `shared`.
pub fn generate(
    seed: u64,
    start: u32,
    limit: usize,
    data: u32,
    shared: u32,
    has_names: bool,
) -> Program {
    let mut writer = Writer::new(Kind::Wild, Random::new(seed), start, limit, data, shared);
    writer.has_names = has_names && shared != 0;
    writer.has_far = memory::has_far();
    writer.wild_program();
    let cpu = writer.registers();
    Program { code: writer.code, cpu }
}

impl Writer {
    fn new(
        kind: Kind,
        mut random: Random,
        start: u32,
        limit: usize,
        data: u32,
        shared: u32,
    ) -> Self {
        Writer {
            kind,
            code: Vec::new(),
            limit,
            start,
            data,
            shared,
            has_names: false,
            has_far: false,
            vectors: [0, 0, 2, 20][random.below(4) as usize],
            has_atomics: random.one_in(2),
            has_faults: random.one_in(3),
            open: Vec::new(),
            plan: Default::default(),
            random,
        }
    }

    fn below(&mut self, n: u64) -> u32 {
        self.random.below(n) as u32
    }

    fn one_in(&mut self, n: u64) -> bool {
        self.random.one_in(n)
    }

    fn bits(&mut self, count: u32) -> u32 {
        self.random.next() as u32 & (u32::MAX >> (32 - count))
    }

    fn write(&mut self, instruction: u32) {
        self.code.push(instruction);
    }

    fn is_full(&self) -> bool {
        self.code.len() >= self.limit
    }

    fn target(&mut self) -> u32 {
        loop {
            let register = TARGETS[self.random.below(TARGETS.len() as u64) as usize];
            if self.is_target(register) {
                return register;
            }
        }
    }

    /// May any instruction write to this register?
    fn is_target(&self, register: u32) -> bool {
        let is_counter = self.kind == Kind::Ending && ending::COUNTERS.contains(&register);
        TARGETS.contains(&register) && !is_counter
    }

    /// Like `target`, and sometimes the zero register.
    fn target_or_zero(&mut self) -> u32 {
        if self.one_in(16) { 31 } else { self.target() }
    }

    /// Any register, but mostly those that instructions write to.
    fn source(&mut self) -> u32 {
        if self.one_in(8) { self.bits(5) } else { self.target() }
    }

    /// What is in the registers at the beginning.
    fn registers(&mut self) -> Cpu {
        let mut cpu = Cpu::default();
        (0..31).for_each(|i| cpu.x[i] = self.random.value());
        (0..32).for_each(|i| cpu.v[i] = self.random.vector());
        for i in [26, 27, 28, 31] {
            cpu.x[i] = self.address();
        }
        cpu.x[ALIGNED as usize] = self.address() & !15;
        cpu.x[INDEX as usize] = 0;
        cpu.x[wild::HALF_INDEX as usize] = 0;
        cpu.x[wild::COUNTER as usize] = 1 + self.random.below(20);
        for i in [16, 17, 30] {
            cpu.x[i] = self.start as u64 + 4 * self.random.below(self.code.len() as u64);
        }
        cpu.nzcv = self.bits(4) << 28;
        // Usually, something was inexact before. Only then do regions with floating point run.
        cpu.fpsr = if self.one_in(4) { 0 } else { 1 << 4 };
        cpu.control.pc = self.start as u64;
        cpu.control.memory_mode = if self.shared != 0 { memory_mode::SHARED } else { 0 }
            | if memory::has_places_behind() { memory_mode::BEHIND } else { 0 }
            | if self.has_names { memory_mode::NAMES } else { 0 }
            | if self.has_far { memory_mode::FAR } else { 0 };
        cpu
    }

    /// Where the data is for the program. Behind the shared window, it only has far addresses.
    fn data_address(&self) -> u64 {
        if self.data >= FIRST_BEHIND { far_address(0, self.data) } else { self.data as u64 }
    }

    /// An address in the data, or in the shared data.
    fn address(&mut self) -> u64 {
        let base = if self.shared != 0 && self.one_in(2) { self.shared } else { self.data };
        let offset = LOWEST + self.random.below(HIGHEST - LOWEST);
        let address = base + offset as u32 & if self.one_in(3) { !0 } else { !15 };
        if self.has_names && base == self.shared && self.one_in(2) {
            let name = NAMES.start as u64 + self.random.below(NAMES.len() as u64);
            return address as u64 + name * NAME;
        }
        // Behind the shared window, places have no other address.
        let is_far = base >= FIRST_BEHIND || self.has_far && base == self.data && self.one_in(2);
        if is_far {
            return far_address(self.random.below(FAR_SLOTS), address);
        }
        address as u64
    }

    // --- For both kinds ----------------------------------------------------------------------

    /// A few parts one after the other. `depth` says inside how many others they are.
    fn sequence(&mut self, items: u64, depth: u32) {
        for _ in 0..items {
            if self.is_full() {
                return;
            }
            match self.kind {
                Kind::Wild => self.wild_item(depth),
                Kind::Ending => self.ending_item(depth),
            }
        }
    }

    /// `if`, sometimes with `else`.
    fn choose(&mut self, depth: u32) {
        if self.one_in(2) {
            self.set_flags();
        }
        let branch = self.code.len();
        let distance = self.condition();
        let items = 1 + self.random.below(2);
        self.sequence(items, depth + 1);
        if self.one_in(2) {
            let jump = self.code.len();
            self.write(0x1400_0000);
            self.connect(branch, distance, self.code.len());
            self.sequence(items, depth + 1);
            self.connect(jump, Distance::Far, self.code.len());
        } else {
            self.connect(branch, distance, self.code.len());
        }
    }

    /// Any branch with a condition, without its distance.
    fn condition(&mut self) -> Distance {
        match self.below(4) {
            0 => {
                let (wide, not, t) = (self.bits(1), self.bits(1), self.source());
                self.write(0x3400_0000 | wide << 31 | not << 24 | t);
                Distance::Middle
            }
            1 => {
                let (wide, not, t) = (self.bits(1), self.bits(1), self.source());
                let bit = if self.one_in(3) { 31 } else { self.bits(5) };
                self.write(0x3600_0000 | wide << 31 | not << 24 | bit << 19 | t);
                Distance::Near
            }
            _ => {
                let condition = self.bits(4);
                self.write(0x5400_0000 | condition);
                Distance::Middle
            }
        }
    }

    /// Writes the distance from one instruction to another into the first one.
    fn connect(&mut self, at: usize, distance: Distance, to: usize) {
        let words = (to as i32 - at as i32) as u32;
        self.code[at] |= match distance {
            Distance::Far => words & 0x3FF_FFFF,
            Distance::Middle => (words & 0x7_FFFF) << 5,
            Distance::Near => (words & 0x3FFF) << 5,
            // The distance is in bytes, and its lowest two bits are 0.
            Distance::Address => (words & 0x7_FFFF) << 5,
        };
    }
}
