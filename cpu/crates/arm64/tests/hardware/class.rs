//! Classes of instructions, and the comparison itself.

use crate::native::{
    ALONE, BASES, Bench, Outcome, RESERVED, SLOT, SLOTS, WINDOW, guest_place, interpreting,
};
use crate::random::Random;
use crate::record::{Address, Test, flush, record};
use arm64::decode::signed_bits;
use arm64::{Arm64, Cpu, access};
use guest::{Architecture, Exit};
use std::collections::HashMap;

/// Makes a test for each line: a name, a pattern, and options.
///
/// A pattern has 32 characters, spaces not counted. `0` and `1` are fixed. Everything else
/// is random. Five equal letters in a row name a register:
///
/// | Letters | Meaning |
/// |---|---|
/// | `d` `n` `m` `a` `t` `u` `s` | general registers `Rd` `Rn` `Rm` `Ra` `Rt` `Rt2` `Rs` |
/// | `D` `N` `M` `A` `T` `U` | vector registers |
///
/// All registers that a pattern names get new, interesting values for each run. The options
/// are the methods of [`Class`].
///
/// Several patterns with `/` between them are a sequence. If a letter other than `x` occurs
/// in more than one of them, its bits are the same.
macro_rules! classes {
    ($($(#[$attribute:meta])*
       $name:ident: $pattern:literal $(, $option:ident $(($($argument:expr),*))?)*;)*) => {
        $(
            #[test]
            $(#[$attribute])*
            fn $name() {
                let class = $crate::class::Class::new(stringify!($name), $pattern)
                    $(.$option($($($argument),*)?))*;
                class.compare();
            }
        )*
    };
}

pub struct Class {
    name: &'static str,
    patterns: Vec<Pattern>,
    runs: u64,
    memory: bool,
    aligned: bool,
    literal: bool,
    faults: bool,
    only_exists: bool,
    jumps: bool,
    values: u64,
    fpcr: u32,
    fpsr: u32,
    any_nan: Option<u32>,
    except: Vec<fn(u32) -> bool>,
    absent: Vec<fn(u32) -> bool>,
}

struct Pattern {
    fixed: u32,
    /// The bits that are random.
    random: u32,
    general: Vec<(char, u32)>,
    vector: Vec<u32>,
    /// Bits that are the same as in the instruction before: from there, to here, how many.
    copied: Vec<(u32, u32, u32)>,
}

/// One test: instructions, and what is in the registers and in memory before.
struct Case {
    slot: usize,
    instructions: Vec<u32>,
    /// The register that has the address of the context when the PC runs it.
    base: u32,
    cpu: Cpu,
    /// Where the first instruction accesses memory.
    target: usize,
    memory: Area,
}

/// The memory around the target, which is compared after each run.
type Area = [u128; 16];

impl Pattern {
    fn new(name: &str, text: &str, before: &str) -> Self {
        let letters = |text: &str| text.chars().filter(|c| !c.is_whitespace()).collect::<Vec<_>>();
        let (letters, before) = (letters(text), letters(before));
        assert_eq!(letters.len(), 32, "{name}: a pattern has 32 bits.");
        let mut pattern = Pattern {
            fixed: 0,
            random: 0,
            general: Vec::new(),
            vector: Vec::new(),
            copied: Vec::new(),
        };
        let mut i = 0;
        while i < 32 {
            let letter = letters[i];
            let length = letters[i..].iter().take_while(|l| **l == letter).count();
            let lowest = (32 - i - length) as u32;
            let mask = (u32::MAX >> (32 - length)) << lowest;
            match letter {
                '0' => {}
                '1' => pattern.fixed |= mask,
                _ => pattern.random |= mask,
            }
            if length == 5 {
                match letter {
                    'd' | 'n' | 'm' | 'a' | 't' | 'u' | 's' => {
                        pattern.general.push((letter, lowest))
                    }
                    'D' | 'N' | 'M' | 'A' | 'T' | 'U' => pattern.vector.push(lowest),
                    _ => {}
                }
            }
            if letter.is_alphabetic() && letter != 'x' {
                if let Some(first) = before.iter().position(|l| *l == letter) {
                    pattern.copied.push(((32 - first - length) as u32, lowest, length as u32));
                }
            }
            i += length;
        }
        pattern
    }

    fn register(&self, letter: char, instruction: u32) -> Option<usize> {
        let (_, bit) = self.general.iter().find(|(l, _)| *l == letter)?;
        Some((instruction >> bit & 31) as usize)
    }
}

impl Class {
    pub fn new(name: &'static str, pattern: &'static str) -> Self {
        let texts: Vec<_> = pattern.split('/').collect();
        let before = |i: usize| if i == 0 { "" } else { texts[i - 1] };
        let patterns: Vec<_> =
            (0..texts.len()).map(|i| Pattern::new(name, texts[i], before(i))).collect();
        assert!(patterns.len() <= SLOT - 2);
        let has_vectors = patterns.iter().any(|p| !p.vector.is_empty());
        Class {
            name,
            patterns,
            runs: 100_000,
            memory: false,
            aligned: false,
            literal: false,
            faults: false,
            only_exists: false,
            jumps: false,
            values: u64::MAX,
            fpcr: if has_vectors { ROUNDING | FLUSH_TO_ZERO | DEFAULT_NAN } else { 0 },
            fpsr: u32::MAX,
            any_nan: None,
            except: Vec::new(),
            absent: Vec::new(),
        }
    }

    /// How often it runs. The default is 100,000.
    pub fn runs(mut self, runs: u64) -> Self {
        self.runs = runs;
        self
    }

    /// `n` is an address, and `m` is an index if the instruction has one.
    pub fn memory(mut self) -> Self {
        self.memory = true;
        self
    }

    /// Like `memory`, but the address is a multiple of the size of the access.
    pub fn aligned(mut self) -> Self {
        self.aligned = true;
        self.memory()
    }

    /// Bits 23 to 5 are the distance from `pc` to an address.
    pub fn literal(mut self) -> Self {
        self.literal = true;
        self
    }

    /// Nothing is at the address, or only at a part of it. The interpreter does not run, but
    /// it has to know the address that the PC reports. Each run takes a signal.
    pub fn faults(mut self) -> Self {
        self.faults = true;
        self.runs = 20_000;
        self
    }

    /// Only compares whether the instruction exists, and not what it does.
    #[allow(dead_code)]
    pub fn only_exists(mut self) -> Self {
        self.only_exists = true;
        self
    }

    /// It jumps, to a place where nothing is. If it has a register `n`, that is the address.
    pub fn jumps(mut self) -> Self {
        self.jumps = true;
        self
    }

    /// General registers only get values with these bits.
    pub fn values(mut self, mask: u64) -> Self {
        self.values = mask;
        self
    }

    /// Which bits of FPCR are random. By default the rounding mode, FZ and DN for classes
    /// with vector registers, and none for all others. They are 0 in half of all runs.
    pub fn fpcr(mut self, mask: u32) -> Self {
        self.fpcr = mask;
        self
    }

    /// Which bits of FPSR have to be the same. By default all.
    pub fn fpsr(mut self, mask: u32) -> Self {
        self.fpsr = mask;
        self
    }

    /// Two NaNs in a lane of this size are equal. Only for instructions where the manual
    /// leaves the choice to the CPU.
    #[allow(dead_code)]
    pub fn any_nan(mut self, lane: u32) -> Self {
        self.any_nan = Some(lane);
        self
    }

    /// Instructions that cannot be compared, because the manual does not say what they do,
    /// or because running them here is not safe.
    pub fn except(mut self, is_excepted: fn(u32) -> bool) -> Self {
        self.except.push(is_excepted);
        self
    }

    /// Instructions that this PC has, but not our CPU. They have to be undefined.
    pub fn absent(mut self, is_absent: fn(u32) -> bool) -> Self {
        self.absent.push(is_absent);
        self
    }

    /// Random instructions of this class that can be compared.
    fn instructions(&self, random: &mut Random) -> Vec<u32> {
        let mut result = Vec::with_capacity(self.patterns.len());
        for pattern in &self.patterns {
            let before = result.last().copied().unwrap_or(0);
            let found = (0..100_000).find_map(|_| {
                let mut instruction = pattern.fixed | random.next() as u32 & pattern.random;
                for (from, to, length) in &pattern.copied {
                    let mask = u32::MAX >> (32 - length);
                    instruction &= !(mask << to);
                    instruction |= (before >> from & mask) << to;
                }
                self.can_compare(pattern, instruction, &result).then_some(instruction)
            });
            result.push(
                found.unwrap_or_else(|| {
                    panic!("{}: nearly every instruction is excepted.", self.name)
                }),
            );
        }
        result
    }

    /// Random instructions that work in this slot.
    fn test(&self, bench: &Bench, slot: usize, random: &mut Random) -> Vec<u32> {
        loop {
            let mut instructions = self.instructions(random);
            if self.faults && self.literal {
                aim(bench.slot(slot), &mut instructions[0], bad_address(bench, random));
            } else if self.literal {
                let target = match random.below(4) {
                    0 => bench.doors(random.next()),
                    _ => bench.window as u64 + random.below(WINDOW as u64 - 16),
                };
                aim(bench.slot(slot), &mut instructions[0], target);
            }
            // It must not jump into other code.
            let ends = |(at, i): (u64, &u32)| {
                jump_target(*i, at).is_none_or(|target| bench.is_empty(target))
            };
            let mut places = (bench.slot(slot)..).step_by(4).zip(&instructions);
            if (!self.jumps || places.all(ends)) && free_register(&instructions).is_some() {
                return instructions;
            }
        }
    }

    fn can_compare(&self, pattern: &Pattern, instruction: u32, before: &[u32]) -> bool {
        let is_reserved =
            pattern.general.iter().any(|(_, bit)| instruction >> bit & 31 == RESERVED);
        let register = |letter| pattern.register(letter, instruction);
        // In a sequence, the address must still be there for the next instruction.
        let loses_address = self.memory
            && before.len() + 1 < self.patterns.len()
            && ['t', 'u', 's', 'd']
                .iter()
                .any(|l| register(*l).is_some_and(|r| Some(r) == register('n')));
        !is_reserved
            && !loses_address
            && !(self.memory && is_unpredictable(instruction))
            && !self.except.iter().any(|is_excepted| is_excepted(instruction))
    }

    pub fn compare(&self) {
        let number = |name| std::env::var(name).ok().and_then(|v| v.parse::<f64>().ok());
        let seed = number("SEED").unwrap_or(1.0) as u64;
        let runs = (self.runs as f64 * number("RUNS").unwrap_or(1.0)) as u64;
        let name_hash =
            self.name.bytes().fold(seed, |h, b| h.wrapping_mul(0x0100_0000_01B3) ^ b as u64);
        let mut random = Random::new(name_hash);
        let mut bench = Bench::new();
        let mut cpu = Cpu::default();
        let mut mistakes = Vec::new();
        let (mut done, mut undefined) = (0, 0);
        // How often each instruction was undefined. Each time takes a signal, which is a
        // hundred times slower than everything else, and does not depend on any values.
        let mut known = HashMap::new();

        while done < runs {
            // Everything new for each batch. In between only what an instruction names.
            (0..32).for_each(|i| cpu.x[i] = random.value());
            (0..32).for_each(|i| cpu.v[i] = random.vector());
            cpu.x[RESERVED as usize] = 0;
            if self.memory || self.literal {
                self.fill_window(&bench, &mut random);
            }
            // A jump over a few instructions must not end in another test.
            let slots = if self.jumps { ALONE..ALONE + 1 } else { 0..SLOTS };
            let tests: Vec<_> =
                slots.clone().map(|slot| self.test(&bench, slot, &mut random)).collect();
            let bases: Vec<_> = tests.iter().filter_map(|test| free_register(test)).collect();
            bench.load(slots.start, &tests, &bases);

            for (slot, (instructions, base)) in slots.zip(tests.into_iter().zip(bases)) {
                let word = instructions[0];
                let case = self.case(&bench, slot, base, instructions, &cpu, &mut random);
                done += 1;
                if known.get(&word) == Some(&2) {
                    undefined += 1;
                    if let Err(mistake) = expect_undefined(&case) {
                        mistakes.push((case.instructions, mistake));
                    }
                    continue;
                }
                // An exclusive store may fail for no reason, for example because of an
                // interrupt. So only what happens every time is a mistake.
                let result = self.compare_one(&mut bench, &case, &mut random);
                let result = result.or_else(|_| self.compare_one(&mut bench, &case, &mut random));
                match result.or_else(|_| self.compare_one(&mut bench, &case, &mut random)) {
                    Ok(is_undefined) => {
                        undefined += is_undefined as u64;
                        if is_undefined && case.instructions.len() == 1 {
                            *known.entry(word).or_insert(0) += 1;
                        }
                    }
                    Err(mistake) => mistakes.push((case.instructions, mistake)),
                }
            }
            if mistakes.len() >= 5000 {
                break;
            }
        }
        if !mistakes.is_empty() {
            self.report(&mistakes, done);
        }
        flush();
        println!("{}: {done} runs, {undefined} of them undefined", self.name);
    }

    fn fill_window(&self, bench: &Bench, random: &mut Random) {
        for offset in (0..WINDOW).step_by(16) {
            let value = random.vector();
            let ours = guest_place(bench.window + offset).cast::<u128>();
            unsafe {
                ((bench.window + offset) as *mut u128).write(value);
                ours.write(value);
            }
        }
    }

    /// Chooses the values of the registers that the instructions name.
    fn case(
        &self,
        bench: &Bench,
        slot: usize,
        base: u32,
        instructions: Vec<u32>,
        cpu: &Cpu,
        random: &mut Random,
    ) -> Case {
        let mut cpu = *cpu;
        for (pattern, instruction) in self.patterns.iter().zip(&instructions) {
            for (_, bit) in &pattern.general {
                let register = (instruction >> bit & 31) as usize;
                cpu.x[register] = random.value() & self.values;
                // Some instructions use pairs.
                if register < 30 && register + 1 != RESERVED as usize {
                    cpu.x[register + 1] = random.value();
                }
            }
            for bit in &pattern.vector {
                cpu.v[(instruction >> bit & 31) as usize] = random.vector();
            }
        }
        cpu.nzcv = (random.next() as u32) << 28;
        if self.fpcr != 0 && random.one_in(2) {
            cpu.fpcr = random.next() as u32 & self.fpcr;
        }
        if self.patterns.iter().any(|pattern| !pattern.vector.is_empty()) {
            // The flags stay set, and some code only works if a certain one is set.
            cpu.fpsr = match random.below(4) {
                0 => 0,
                1 => INEXACT,
                _ => random.next() as u32 & FPSR,
            };
        }
        cpu.control.pc = bench.slot(slot);

        let (pattern, instruction) = (&self.patterns[0], instructions[0]);
        let mut target = 0;
        if self.memory {
            target = bench.window + WINDOW / 2 + random.below(256) as usize;
            if self.faults {
                target = bad_address(bench, random) as usize;
            }
            if self.aligned {
                target = (target & !15) + access_size(instruction) * random.below(4) as usize;
            } else if random.one_in(2) {
                target &= !15;
            }
            target = set_address(&mut cpu, pattern, instruction, target, random);
            if !self.faults && random.one_in(2) {
                expect_memory(&mut cpu, pattern, instruction, target);
            }
        }
        if let Some(n) = pattern.register('n', instruction).filter(|_| self.jumps) {
            cpu.x[n] = bench.nowhere(random.next());
        }
        cpu.x[base as usize] = 0;
        let has_memory = self.memory && !self.faults;
        let memory = if has_memory { unsafe { *area(target) } } else { [0; 16] };
        Case { slot, instructions, base, cpu, target, memory }
    }

    /// Runs a test on both sides. Returns whether an instruction is undefined on both.
    fn compare_one(
        &self,
        bench: &mut Bench,
        case: &Case,
        random: &mut Random,
    ) -> Result<bool, String> {
        let start = case.cpu.control.pc;
        let case_end = start + 4 * case.instructions.len() as u64;
        interpreting(case.instructions[0]);

        if self.absent.iter().any(|a| case.instructions.iter().any(|i| a(*i))) {
            expect_undefined(case)?;
            self.record(bench, case, &case.cpu, Exit::Undefined);
            return Ok(true);
        }
        if self.faults {
            return self.compare_fault(bench, case);
        }
        if self.only_exists {
            let outcome = bench.run(case.slot, case.base, &mut { case.cpu });
            let exit = Arm64::step(&mut { case.cpu });
            let is_undefined = exit == Exit::Undefined;
            return match is_undefined == matches!(outcome, Outcome::Undefined(_)) {
                true => Ok(is_undefined),
                false => Err(format!("The PC: {outcome:x?}. The interpreter: {exit:?}")),
            };
        }
        let mut ours = case.cpu;
        if self.memory {
            unsafe {
                *area(case.target) = case.memory;
                *guest_place(area(case.target) as usize).cast() = case.memory;
            }
        }
        let mut theirs = case.cpu;
        let outcome = bench.run(case.slot, case.base, &mut theirs);
        // The address of the context is not a result.
        theirs.x[case.base as usize] = 0;

        // There are two ways to run code. The one until the next jump ends with the jump that
        // also ends the test on the other side.
        let (mut exit, mut end) = (Exit::Lookup, case_end);
        if random.one_in(2) {
            exit = Arm64::interpret(&mut ours);
            end = bench.end(case.base);
        } else {
            for at in (start..case_end).step_by(4) {
                if exit == Exit::Lookup && ours.control.pc == at {
                    exit = Arm64::step(&mut ours);
                }
            }
        }
        let pc = ours.control.pc;
        let same_end = match outcome {
            Outcome::Done => exit == Exit::Lookup && pc == end,
            Outcome::Jumped(to) => exit == Exit::Lookup && pc == to,
            Outcome::Undefined(at) => exit == Exit::Undefined && pc == at,
            Outcome::Break(at) => exit == Exit::Break && pc == at,
            Outcome::Fault(..) => false,
        };
        let mut wrong = Vec::new();
        if !same_end {
            wrong.push(format!(
                "The PC: {outcome:x?}. The interpreter: {exit:?}, pc {pc:x}, from {start:x}"
            ));
        }
        for i in 0..32 {
            if theirs.x[i] != ours.x[i] {
                let name = if i == 31 { "sp".into() } else { format!("x{i}") };
                wrong.push(format!("{name}: {:016x}, not {:016x}", theirs.x[i], ours.x[i]));
            }
            if !self.same_vector(theirs.v[i], ours.v[i]) {
                wrong.push(format!("v{i}: {:032x}, not {:032x}", theirs.v[i], ours.v[i]));
            }
        }
        if theirs.nzcv != ours.nzcv {
            wrong.push(format!("nzcv: {:x}, not {:08x}", theirs.nzcv >> 28, ours.nzcv));
        }
        if theirs.fpcr != ours.fpcr {
            wrong.push(format!("fpcr: {:08x}, not {:08x}", theirs.fpcr, ours.fpcr));
        }
        if (theirs.fpsr ^ ours.fpsr) & self.fpsr != 0 {
            wrong.push(format!("fpsr: {:08x}, not {:08x}", theirs.fpsr, ours.fpsr));
        }
        if self.memory {
            compare_memory(case.target, &mut wrong);
        }
        if wrong.is_empty() {
            theirs.control.pc = if outcome == Outcome::Done { case_end } else { pc };
            theirs.fpsr = theirs.fpsr & self.fpsr | ours.fpsr & !self.fpsr;
            self.record(bench, case, &theirs, exit);
            return Ok(exit == Exit::Undefined);
        }
        self.describe(case, &mut wrong);
        Err(wrong.join("\n    "))
    }

    /// For the tests of the interpreter and the translator as wasm.
    fn record(&self, bench: &Bench, case: &Case, after: &Cpu, result: Exit) {
        if self.faults {
            // There is no memory to write down, and nothing has happened.
            return;
        }
        let mut test = Test {
            class: self.name,
            instructions: &case.instructions,
            before: &case.cpu,
            after,
            result,
            window: bench.window,
            address: Address::None,
            memory: [[0; 16]; 2],
        };
        if self.memory {
            if self.can_store_address(case) {
                return;
            }
            let n = self.patterns[0].register('n', case.instructions[0]);
            test.address = Address::Register(n.unwrap(), case.target);
            test.memory = [case.memory, unsafe { area(case.target).read() }];
        } else if self.literal {
            let distance = signed_bits(case.instructions[0], 23, 5) as i64 * 4;
            let target = (case.cpu.control.pc as i64 + distance) as usize;
            if !(bench.window..bench.window + WINDOW).contains(&target) {
                // It loads some of the code, which is different in every process.
                return;
            }
            // There is no memory around the window.
            let target = target.clamp(bench.window + 64, bench.window + WINDOW - 192);
            test.address = Address::Literal(target);
            test.memory = [unsafe { area(target).read() }; 2];
        } else if self.jumps {
            let n = self.patterns[0].register('n', case.instructions[0]);
            test.address = n.map_or(Address::None, Address::Jump);
        }
        record(test);
    }

    /// Can the address itself get into memory, as with `str x0, [x0]`? It is a different one
    /// in another process. It can also be the second register of a pair.
    fn can_store_address(&self, case: &Case) -> bool {
        self.patterns.iter().zip(&case.instructions).any(|(pattern, instruction)| {
            let n = pattern.register('n', *instruction);
            pattern.general.iter().filter(|(letter, _)| *letter != 'n').any(|(_, bit)| {
                let register = (instruction >> bit & 31) as usize;
                Some(register) == n || Some(register | 1) == n
            })
        })
    }

    /// Compares only which address the instruction could not access.
    fn compare_fault(&self, bench: &mut Bench, case: &Case) -> Result<bool, String> {
        let (start, end) = (bench.window as u64, (bench.window + WINDOW) as u64);
        let ours =
            access(&case.cpu, case.instructions[0]).and_then(|(address, length)| {
                match (start..end).contains(&address) {
                    true => (address + length > end).then_some(end),
                    false => Some(address),
                }
            });
        let mut after = case.cpu;
        let outcome = bench.run(case.slot, case.base, &mut after);
        let theirs = match outcome {
            Outcome::Fault(pc, _, address) if pc == case.cpu.control.pc => Some(address),
            Outcome::Undefined(_) => return Ok(true),
            _ => None,
        };
        let mut wrong = Vec::new();
        if ours != theirs {
            wrong.push(format!("The PC: {outcome:x?}. The interpreter: {ours:x?}"));
        }
        // A program sees its general registers as they were, so that it can repeat the
        // instruction. With several vector registers, the first ones can be loaded already.
        after.x[case.base as usize] = 0;
        if theirs.is_some() && after.x != case.cpu.x {
            wrong.push("The PC has changed registers.".into());
        }
        if wrong.is_empty() {
            return Ok(false);
        }
        self.describe(case, &mut wrong);
        Err(wrong.join("\n    "))
    }

    /// Adds the values that went in.
    fn describe(&self, case: &Case, wrong: &mut Vec<String>) {
        for (pattern, instruction) in self.patterns.iter().zip(&case.instructions) {
            for (letter, bit) in &pattern.general {
                let register = (instruction >> bit & 31) as usize;
                let value = case.cpu.x[register];
                wrong.push(format!("    {letter} = x{register} was {value:016x}"));
            }
            for bit in &pattern.vector {
                let register = (instruction >> bit & 31) as usize;
                wrong.push(format!("    v{register} was {:032x}", case.cpu.v[register]));
            }
        }
        let Cpu { nzcv, fpcr, fpsr, .. } = case.cpu;
        wrong.push(format!("    nzcv was {:x}, fpcr {fpcr:08x}, fpsr {fpsr:08x}", nzcv >> 28));
        if self.memory {
            wrong.push(format!("    the address was {:x}", case.target));
        }
    }

    fn same_vector(&self, a: u128, b: u128) -> bool {
        let Some(lane) = self.any_nan.filter(|_| a != b) else { return a == b };
        let (sign, infinity) = match lane {
            16 => (1 << 15, 0x7C00),
            32 => (1 << 31, 0x7F80_0000),
            _ => (1u128 << 63, 0x7FF0_0000_0000_0000),
        };
        let mask = u128::MAX >> (128 - lane);
        (0..128 / lane).all(|i| {
            let (a, b) = (a >> (i * lane) & mask, b >> (i * lane) & mask);
            a == b || (a & !sign > infinity && b & !sign > infinity)
        })
    }

    fn report(&self, mistakes: &[(Vec<u32>, String)], done: u64) -> ! {
        let mut text = format!("{}: {} mistakes in {done} runs.\n", self.name, mistakes.len());
        for (instructions, mistake) in mistakes.iter().take(5) {
            for i in instructions {
                text += &format!("\n{i:08x}  {}", disassemble(*i));
            }
            text += &format!("\n    {mistake}\n");
        }
        panic!("{text}");
    }
}

/// Only the interpreter runs it, and must say that the instruction does not exist.
fn expect_undefined(case: &Case) -> Result<(), String> {
    interpreting(case.instructions[0]);
    match Arm64::step(&mut { case.cpu }) {
        Exit::Undefined => Ok(()),
        exit => Err(format!("It should be undefined, but the result was {exit:?}.")),
    }
}

/// The memory around an address of the PC. The instruction writes near its middle.
fn area(target: usize) -> *mut Area {
    ((target & !63) - 64) as *mut Area
}

fn compare_memory(target: usize, wrong: &mut Vec<String>) {
    let (theirs, ours) =
        unsafe { (&*area(target), &*guest_place(area(target) as usize).cast::<Area>()) };
    if theirs == ours {
        return;
    }
    for (i, (theirs, ours)) in theirs.iter().zip(ours).enumerate() {
        if theirs != ours {
            let place = (area(target) as usize + 16 * i) as isize - target as isize;
            wrong.push(format!("memory at {place:+}: {theirs:032x}, not {ours:032x}"));
        }
    }
}

/// Sets the registers so that an instruction accesses this address, or one a little lower.
/// Returns it.
fn set_address(
    cpu: &mut Cpu,
    pattern: &Pattern,
    instruction: u32,
    target: usize,
    random: &mut Random,
) -> usize {
    let index = pattern.register('m', instruction);
    if let Some(m) = index.filter(|m| *m != 31) {
        // Small, but the upper half must not matter if the instruction extends 32 bits.
        let small = random.below(512) as i64 - 256;
        let is_word = is_register_offset(instruction) && instruction >> 13 & 3 == 2;
        let garbage = random.next() << 32;
        cpu.x[m] = if is_word { small as u32 as u64 | garbage } else { small as u64 };
    }
    let n = pattern.register('n', instruction).expect("The pattern needs a register n.");
    let index = index.map_or(0, |m| if m == 31 { 0 } else { cpu.x[m] });
    let offset = offset(instruction, index) as usize;
    let mut address = target.wrapping_sub(offset);
    if n == 31 {
        // The PC checks that the stack pointer is a multiple of 16.
        address &= !15;
    }
    // The top byte of an address does not matter.
    let top = if random.one_in(4) { random.next() << 56 } else { 0 };
    cpu.x[n] = address as u64 | top;
    address.wrapping_add(offset)
}

/// Puts what is in memory into `s` and the register behind it, so that a compare-and-swap
/// finds what it expects.
fn expect_memory(cpu: &mut Cpu, pattern: &Pattern, instruction: u32, target: usize) {
    let Some(s) = pattern.register('s', instruction) else { return };
    let size = access_size(instruction).clamp(4, 8);
    for (i, register) in [s, s + 1].into_iter().enumerate() {
        if register < 31
            && register != RESERVED as usize
            && Some(register) != pattern.register('n', instruction)
        {
            let place = (target + i * size) as *const u64;
            cpu.x[register] = unsafe { place.read_unaligned() };
        }
    }
}

/// Makes an instruction such as `ldr x0, label` load from here.
fn aim(pc: u64, instruction: &mut u32, target: u64) {
    let distance = (target.wrapping_sub(pc) >> 2) as u32 & 0x7_FFFF;
    *instruction = *instruction & !(0x7_FFFF << 5) | distance << 5;
}

/// An address where nothing is, or an access begins or ends outside of the window.
fn bad_address(bench: &Bench, random: &mut Random) -> u64 {
    let (start, end) = (bench.window as u64, (bench.window + WINDOW) as u64);
    match random.below(4) {
        0 => start - random.below(64),
        1 => end - random.below(64),
        2 => start - 4096 - random.below(4096),
        _ => end + 4096 + random.below(4096),
    }
}

/// The rounding mode in FPCR.
pub const ROUNDING: u32 = 3 << 22;
pub const FLUSH_TO_ZERO: u32 = 1 << 24;
pub const DEFAULT_NAN: u32 = 1 << 25;
pub const ALTERNATIVE_HALF: u32 = 1 << 26;

/// The flags in FPSR.
const FPSR: u32 = 0x0800_009F;
const INEXACT: u32 = 1 << 4;

/// A register that no part of the instructions names, not even as a pair.
fn free_register(instructions: &[u32]) -> Option<u32> {
    let named = |r: &u32| {
        let fields = instructions.iter().flat_map(|i| [0, 5, 10, 16].map(|bit| i >> bit & 31));
        fields.into_iter().any(|n| n == *r || n + 1 == *r)
    };
    BASES.into_iter().find(|r| !named(r))
}

/// `ldr x0, [x1, x2, lsl #3]` and the like.
fn is_register_offset(instruction: u32) -> bool {
    instruction & 0x3B20_0C00 == 0x3820_0800
}

/// How many bytes an instruction accesses, so that they have to be aligned.
fn access_size(instruction: u32) -> usize {
    let is_exclusive = instruction >> 24 & 0x3F == 0b001000;
    // `ldxp` and `casp`, where the size is in one bit.
    if is_exclusive && instruction >> 23 & 1 == 0 && instruction >> 21 & 1 == 1 {
        return 8 << (instruction >> 30 & 1);
    }
    1 << (instruction >> 30)
}

/// How far from the base register an instruction accesses memory.
fn offset(instruction: u32, index: u64) -> i64 {
    let field = |low: u32, length: u32| instruction >> low & ((1 << length) - 1);
    let signed = |low: u32, length: u32| {
        (field(low, length) << (32 - length)) as i32 as i64 >> (32 - length)
    };
    let is_vector = field(26, 1) == 1;
    match field(27, 3) {
        // One register.
        0b111 => {
            let scale = if is_vector && field(23, 1) == 1 { 4 } else { field(30, 2) };
            match (field(24, 1), field(21, 1), field(10, 2)) {
                (1, _, _) => (field(10, 12) as i64) << scale,
                (0, 0, 0b01) => 0,
                (0, 0, _) => signed(12, 9),
                (_, _, 0b10) => {
                    let index = match field(13, 3) {
                        0b010 => index as u32 as i64,
                        0b110 => index as i32 as i64,
                        _ => index as i64,
                    };
                    index << if field(12, 1) == 1 { scale } else { 0 }
                }
                _ => 0,
            }
        }
        // A pair. Bits 24 and 23 are 01 if the base changes after the access.
        0b101 if field(23, 2) != 0b01 => {
            let scale = if is_vector { 2 + field(30, 2) } else { 2 + field(31, 1) };
            signed(15, 7) << scale
        }
        _ => 0,
    }
}

/// Loads and stores that use a register twice, where the manual allows different results.
fn is_unpredictable(instruction: u32) -> bool {
    let field = |low: u32, length: u32| instruction >> low & ((1 << length) - 1);
    let (t, n, u, s) = (field(0, 5), field(5, 5), field(10, 5), field(16, 5));
    let (is_vector, is_load) = (field(26, 1) == 1, field(22, 1) == 1);
    let changes_base = |registers: &[u32]| n != 31 && !is_vector && registers.contains(&n);
    match field(27, 3) {
        // One register. The index is added to the base, so they cannot be the same.
        0b111 if is_register_offset(instruction) => s == n,
        0b111 if field(24, 1) == 0 && field(21, 1) == 0 && field(10, 1) == 1 => changes_base(&[t]),
        0b101 => (is_load && t == u) || (field(23, 1) == 1 && changes_base(&[t, u])),
        // `ldxr` and the like, up to `stxp`.
        0b001 if !is_vector && field(23, 3) == 0 => {
            let is_pair = field(21, 1) == 1;
            let is_two = is_pair && field(31, 1) == 1;
            if is_load {
                is_two && t == u
            } else {
                (field(31, 1) == 1 || !is_pair)
                    && (s == t || (is_two && s == u) || (s == n && n != 31))
            }
        }
        _ => false,
    }
}

/// Where a jump to a fixed distance goes.
fn jump_target(instruction: u32, pc: u64) -> Option<u64> {
    let signed = |low: u32, length: u32| {
        let field = instruction >> low & ((1 << length) - 1);
        ((field << (32 - length)) as i32 >> (32 - length)) as i64 as u64
    };
    let distance = match instruction >> 24 & 0x7F {
        0x14..=0x17 => signed(0, 26),
        0x34 | 0x35 | 0x54 => signed(5, 19),
        0x36 | 0x37 => signed(5, 14),
        _ => return None,
    };
    Some(pc.wrapping_add(distance << 2))
}

/// The text of an instruction, if LLVM is there.
fn disassemble(instruction: u32) -> String {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let run = || {
        let mut child = Command::new("llvm-mc")
            .args(["--disassemble", "--triple=aarch64", "--mattr=+all"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let bytes = instruction.to_le_bytes().map(|b| format!("0x{b:02x}")).join(" ");
        child.stdin.take()?.write_all(bytes.as_bytes()).ok()?;
        String::from_utf8(child.wait_with_output().ok()?.stdout).ok()
    };
    let text = run().unwrap_or_default();
    text.lines().last().unwrap_or("?").trim().replace('\t', " ")
}
