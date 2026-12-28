//! The record of a class: its instructions, and for each of them one number that depends on
//! all results.
//!
//! ```text
//! seed u64, runs u32, count u32, then for each instruction:
//! length u8, its bytes, hash of the first runs u64, hash of all runs u64
//! ```

use crate::case::{Case, State, WINDOW, WINDOW_SIZE, outcome, random_state, x87_memory};
use crate::class::Class;
use crate::ours::Ours;
use crate::random::Random;
use x64::flags::{ALL, ZF};
use x64::instruction::{Instruction, Operation};

/// The parts of a state that count, after a run. What is undefined becomes 0.
pub fn normalize(class: &Class, case: &Case, before: &State, after: &mut State) {
    let flags = ALL | x64::flags::DF;
    after.flags &= flags as u64 & !(case.undefined_flags(before) as u64);
    if case.is_undefined(before) {
        // The registers and memory that hold the result, and the flags.
        after.regs = [0; 16];
        after.flags = 0;
    }
    let i = &case.i;
    let is_scan = matches!(i.operation(), Operation::Bsf | Operation::Bsr);
    if is_scan && i.size() == 2 && after.flags & ZF as u64 != 0 {
        // There was no bit to find. Then QEMU clears the upper half of the register, and ours
        // does not touch it.
        after.regs[i.reg as usize & 15] &= u32::MAX as u64;
    }
    after.reserved = [0; 6];
    let mxcsr = after.mxcsr() & class.mxcsr;
    after.set_mxcsr(mxcsr);
    // `fxsave` leaves out the opcode and the addresses here, because only old programs that
    // handle errors of the FPU look at them.
    let status = after.floats[0] >> 16 & 0xFFFF;
    let used = after.floats[0] >> 32 & 0xFF;
    after.floats[0] &= 0xFF_FFFF_FFFF;
    let top = status as usize >> 11 & 7;
    for n in 0..8 {
        let register = &mut after.floats[2 + n];
        // What is in an empty register does not count.
        let is_used = used >> ((top + n) & 7) & 1 != 0;
        *register = if is_used { *register & u128::MAX >> 48 } else { 0 };
    }
    if !class.x87 {
        after.floats[0] = 0;
        after.floats[2..10].fill(0);
    }
    if class.x87 && !is_fxam(i) {
        // QEMU 10.0 never sets C1, which says how the result was rounded, and never notes that
        // a number was denormal.
        const C1: u128 = 1 << 25;
        const DENORMAL: u128 = 1 << 17;
        after.floats[0] &= !(C1 | DENORMAL);
    }
    after.floats[0] &= !((ignored_status(i) as u128) << 16);
    if class.mmx {
        // Every write to an MMX register sets the sign and the exponent to ones, says the
        // manual. QEMU leaves them alone.
        after.floats[2..10].iter_mut().for_each(|register| *register &= u64::MAX as u128);
    }
    if i.operation() == Operation::Cvtpi2pd && i.is_memory() {
        // Here, the manual says that the registers do not become MMX registers. QEMU does it.
        after.floats[0] = 0;
        after.floats[2..10].fill(0);
    }
    use Operation::*;
    match i.operation() {
        // With MXCSR.DAZ, small numbers count as 0. QEMU compares them like that, but then it
        // returns the number itself.
        Mulps | Mulss | Divps | Divss if flushes(before) => {
            forgive_flush::<4>(after, i, |bits| matches!(bits & 0x7FFF_FFFF, 0 | 0x0080_0000));
        }
        Mulpd | Mulsd | Divpd | Divsd if flushes(before) => {
            forgive_flush::<8>(after, i, |bits| matches!(bits << 1, 0 | 0x0020_0000_0000_0000));
        }
        Minps | Minss | Maxps | Maxss if has_daz(before) => {
            change_lanes::<4>(after, i, |bits| if bits >> 23 & 0xFF == 0 { 0 } else { bits });
        }
        Minpd | Minsd | Maxpd | Maxsd if has_daz(before) => {
            change_lanes::<8>(after, i, |bits| if bits >> 52 & 0x7FF == 0 { 0 } else { bits });
        }
        // See `Case::avoid_two_nans`. Here, NaNs also come from the parts of the sum.
        Haddps | Hsubps | Addsubps | Dpps => {
            change_lanes::<4>(after, i, |bits| {
                if bits << 33 > 0xFF << 56 { u32::MAX as u64 } else { bits }
            });
        }
        Haddpd | Hsubpd | Addsubpd | Dppd => {
            change_lanes::<8>(after, i, |bits| if bits << 1 > 0x7FF << 53 { !0 } else { bits });
        }
        _ => {}
    }
    if i.operation() == Operation::Emms {
        // The manual sets the top of the stack to 0, and QEMU does not.
        const TOP: u128 = 7 << 27;
        after.floats[0] &= !TOP;
    }
    after.floats[26..].fill(0);
    if after.outcome > outcome::JUMPED {
        // It has not run.
        after.flags = before.flags & flags as u64;
    }
}

/// The hash of many states and windows.
pub struct Hash(u64);

impl Hash {
    pub fn new() -> Self {
        Hash(0x243F_6A88_85A3_08D3)
    }

    fn add(&mut self, value: u64) {
        let product = (self.0 ^ value) as u128 * 0x9E37_79B9_7F4A_7C15_u128;
        self.0 = (product as u64 ^ (product >> 64) as u64).rotate_left(23).wrapping_add(value);
    }

    pub fn add_all(&mut self, class: &Class, state: &State, window: &[u8; WINDOW_SIZE]) {
        for value in state.regs {
            self.add(value);
        }
        self.add(state.flags | state.outcome << 32);
        let mut vector = |value: u128| {
            self.add(value as u64);
            self.add((value >> 64) as u64);
        };
        vector(state.floats[1]);
        state.floats[10..26].iter().for_each(|value| vector(*value));
        if class.x87 {
            state.floats[..10].iter().for_each(|value| vector(*value));
        }
        for part in window.as_chunks::<16>().0 {
            vector(u128::from_le_bytes(*part));
        }
    }

    pub fn finish(self) -> u64 {
        self.0
    }
}

impl Default for Hash {
    fn default() -> Self {
        Hash::new()
    }
}

/// The random numbers for the states of one case.
pub fn case_random(seed: u64, slot: usize) -> Random {
    Random::new(seed ^ (slot as u64 + 1).wrapping_mul(0xD6E8_FEB8_6659_FD93))
}

/// What runs a case: the CPU below this program, or ours.
pub trait Runner {
    /// Gets the code of a case ready.
    fn load(&mut self, case: &Case);

    /// Runs the case with this state and window, and puts the result there.
    fn run(&mut self, case: &Case, state: &mut State, window: &mut [u8; WINDOW_SIZE]);
}

impl Runner for Ours {
    fn load(&mut self, case: &Case) {
        Ours::load(self, case);
    }

    fn run(&mut self, case: &Case, state: &mut State, window: &mut [u8; WINDOW_SIZE]) {
        self.write_window(window);
        Ours::run(self, case, state);
        self.read_window(window);
    }
}

/// How many of the runs make a short test.
pub fn short(runs: usize) -> usize {
    runs / 16
}

/// Runs a case with all of its states, and calls `each` with the number, the state before and
/// the state after. Returns the hash.
pub fn run_all(
    class: &Class,
    case: &Case,
    seed: u64,
    runs: usize,
    runner: &mut impl Runner,
    mut each: impl FnMut(usize, &State, &State, &[u8; WINDOW_SIZE], &[u8; WINDOW_SIZE]),
) -> u64 {
    let mut random = case_random(seed, case.slot);
    let start = random_state(class, &mut random);
    let mut first_window = [0; WINDOW_SIZE];
    for part in first_window.as_chunks_mut::<16>().0 {
        *part = class.vector(&mut random).to_le_bytes();
    }
    let mut hash = Hash::new();
    for number in 0..runs {
        let mut before = start;
        let mut window_before = first_window;
        case.prepare(class, &mut random, &mut before, &mut window_before);
        let mut after = before;
        let mut window = window_before;
        runner.run(case, &mut after, &mut window);
        normalize(class, case, &before, &mut after);
        normalize_window(case, &before, &mut window);
        hash.add_all(class, &after, &window);
        each(number, &before, &after, &window_before, &window);
    }
    hash.finish()
}

/// The bits in the status word of the x87 unit that do not count after an instruction.
fn ignored_status(i: &Instruction) -> u16 {
    const C0: u16 = 1 << 8;
    const C2: u16 = 1 << 10;
    const C3: u16 = 1 << 14;
    /// ES and B: an exception is waiting that the program wants to know about.
    const SUMMARY: u16 = 0x8080;
    if i.operation() != Operation::X87 {
        return 0;
    }
    match (x87_memory(i), i.imm) {
        // `fldcw`, `fldenv` and `frstor` change which exceptions the program wants. QEMU does
        // not look whether one of them is waiting.
        (Some((1, 4 | 5) | (5, 4)), _) => SUMMARY,
        // `fxtract`, `fdecstp`, `fincstp` and `fsqrt`: the manual does not say what these are.
        (None, 0x1F4 | 0x1F6 | 0x1F7 | 0x1FA) => C0 | C2 | C3,
        // `fprem1`: these are the quotient. QEMU has it only after `fprem`.
        (None, 0x1F5) => C0 | C3,
        _ => 0,
    }
}

fn is_fxam(i: &Instruction) -> bool {
    i.operation() == Operation::X87 && !i.is_memory() && i.imm == 0x1E5
}

fn has_daz(state: &State) -> bool {
    state.mxcsr() & 1 << 6 != 0
}

/// Do results that are too small for a normal number become 0?
fn flushes(state: &State) -> bool {
    state.mxcsr() & 1 << 15 != 0
}

/// A result can be too small only before it is rounded. The manual says that it counts as it
/// is after that, but QEMU 10.0 makes it 0 and reports an underflow.
fn forgive_flush<const SIZE: usize>(
    state: &mut State,
    i: &Instruction,
    is_at_limit: fn(u64) -> bool,
) {
    const UNDERFLOW: u32 = 1 << 4;
    let before = state.xmm(i.reg as usize & 15);
    let bytes = before.to_le_bytes();
    let is_affected = |lane: &[u8]| {
        let mut bits = [0; 8];
        bits[..SIZE].copy_from_slice(lane);
        is_at_limit(u64::from_le_bytes(bits))
    };
    if !bytes.chunks(SIZE).any(is_affected) {
        return;
    }
    state.set_mxcsr(state.mxcsr() & !UNDERFLOW);
    let kept = bytes.chunks(SIZE).map(|lane| if is_affected(lane) { &[0; SIZE] } else { lane });
    let bytes: Vec<u8> = kept.flatten().copied().collect();
    state.set_xmm(i.reg as usize & 15, u128::from_le_bytes(bytes.try_into().unwrap()));
}

/// Changes the parts of the vector that is the result of an instruction.
fn change_lanes<const SIZE: usize>(state: &mut State, i: &Instruction, change: fn(u64) -> u64) {
    let number = i.reg as usize & 15;
    let mut bytes = state.xmm(number).to_le_bytes();
    for lane in bytes.chunks_mut(SIZE) {
        let mut bits = [0; 8];
        bits[..SIZE].copy_from_slice(lane);
        lane.copy_from_slice(&change(u64::from_le_bytes(bits)).to_le_bytes()[..SIZE]);
    }
    state.set_xmm(number, u128::from_le_bytes(bytes));
}

/// The same for the memory.
fn normalize_window(case: &Case, before: &State, window: &mut [u8; WINDOW_SIZE]) {
    let i = &case.i;
    let is_fxsave = i.operation() == Operation::Fxsave;
    let is_fnsave = matches!(x87_memory(i), Some((1 | 5, 6))) && i.size() != 1;
    if !is_fxsave && !is_fnsave {
        return;
    }
    let to = &mut window[(case.address(before) - WINDOW) as usize..];
    if is_fxsave {
        // QEMU writes neither the last opcode nor what is behind each register.
        to[6..8].fill(0);
        (0..8).for_each(|n| to[32 + 16 * n + 10..][..6].fill(0));
    } else {
        // `fnstenv` and `fnsave`: the three words have 2 bytes each, and nobody uses the next
        // 2. CPUs write ones there, QEMU writes zeros.
        [2, 6, 10].into_iter().for_each(|at| to[at..at + 2].fill(0));
    }
}

pub struct Record {
    pub seed: u64,
    pub runs: usize,
    pub entries: Vec<Entry>,
}

pub struct Entry {
    /// The bytes of the instruction.
    pub code: Vec<u8>,
    /// The hash of what the first runs do, and that of all runs.
    pub hashes: [u64; 2],
}

impl Record {
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::new();
        bytes.extend(self.seed.to_le_bytes());
        bytes.extend((self.runs as u32).to_le_bytes());
        bytes.extend((self.entries.len() as u32).to_le_bytes());
        for Entry { code, hashes } in &self.entries {
            bytes.push(code.len() as u8);
            bytes.extend(code);
            bytes.extend(hashes.iter().flat_map(|hash| hash.to_le_bytes()));
        }
        bytes
    }

    pub fn from_bytes(mut bytes: &[u8]) -> Record {
        let mut take = |length: usize| {
            let (first, rest) = bytes.split_at(length);
            bytes = rest;
            first
        };
        let seed = u64::from_le_bytes(take(8).try_into().unwrap());
        let runs = u32::from_le_bytes(take(4).try_into().unwrap()) as usize;
        let count = u32::from_le_bytes(take(4).try_into().unwrap());
        let entries = (0..count)
            .map(|_| {
                let length = take(1)[0] as usize;
                let code = take(length).to_vec();
                let hashes = [(); 2].map(|_| u64::from_le_bytes(take(8).try_into().unwrap()));
                Entry { code, hashes }
            })
            .collect();
        Record { seed, runs, entries }
    }

    /// Runs everything on our CPU. Returns the numbers of the instructions that are wrong.
    pub fn check(&self, class: &Class, is_short: bool) -> Vec<usize> {
        let mut ours = Ours::new();
        let mut wrong = Vec::new();
        for (number, entry) in self.entries.iter().enumerate() {
            let case = Case::new(class, &entry.code, number);
            ours.load(&case);
            let (runs, expected) = if is_short {
                (short(self.runs), entry.hashes[0])
            } else {
                (self.runs, entry.hashes[1])
            };
            if run_all(class, &case, self.seed, runs, &mut ours, |_, _, _, _, _| {}) != expected {
                wrong.push(number);
            }
        }
        wrong
    }
}

/// The state and the window after each run of one instruction, for `explain` in `main.rs`.
pub fn states(class: &Class, record: &Record, number: usize, runner: &mut impl Runner) -> Vec<u8> {
    let case = Case::new(class, &record.entries[number].code, number);
    runner.load(&case);
    let mut bytes = Vec::new();
    run_all(class, &case, record.seed, record.runs, runner, |_, _, after, _, window| {
        let state = (after as *const State).cast::<u8>();
        bytes.extend(unsafe { std::slice::from_raw_parts(state, size_of::<State>()) });
        bytes.extend(window);
    });
    bytes
}
