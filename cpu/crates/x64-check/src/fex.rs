//! Runs the assembly tests of FEX-Emu, which `fex.ts` has collected in `fex/tests.txt`.
//!
//! What they expect was compared with real CPUs, so they do not depend on QEMU. Each one is a
//! small program that ends with `hlt`.

use guest::{Architecture, Exit, memory};
use std::iter;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use x64::interpret::{release, signal, system};
use x64::{Cpu, X64};

/// Where FEX puts the code.
const CODE: u64 = 0x1_0000;
/// Every test can use this memory.
const REGIONS: [(u64, usize); 2] = [(0xE000_0000, 0xA000), (0xE7FF_F000, 0x2000)];
/// The longest test needs far less.
const MOST_BLOCKS: u32 = 50_000_000;

#[derive(Default)]
pub struct Test<'a> {
    pub name: &'a str,
    code: Vec<u8>,
    regions: Vec<(u64, usize)>,
    data: Vec<(u64, Vec<u8>)>,
    /// The name of a register, and its value in parts of 64 bits.
    expected: Vec<(&'a str, Vec<u64>)>,
}

/// Reads all tests from the text that `fex.ts` writes.
pub fn parse(text: &str) -> Vec<Test<'_>> {
    text.split("\n\n").map(parse_test).collect()
}

fn parse_test(text: &str) -> Test<'_> {
    let mut test = Test::default();
    for line in text.lines() {
        let (key, rest) = line.split_once(' ').unwrap();
        let mut words = rest.split(' ');
        match key {
            "test" => test.name = rest,
            "code" => test.code = words.flat_map(bytes).collect(),
            "region" => test.regions.push((number(words.next()), number(words.next()) as usize)),
            "memory" => test.data.push((number(words.next()), bytes(words.next().unwrap()))),
            "expect" => {
                let register = words.next().unwrap();
                test.expected.push((register, words.map(|word| number(Some(word))).collect()));
            }
            _ => panic!("Unknown line: {line}"),
        }
    }
    test
}

fn number(word: Option<&str>) -> u64 {
    u64::from_str_radix(word.unwrap(), 16).unwrap()
}

fn bytes(word: &str) -> Vec<u8> {
    if let Some(count) = word.strip_prefix('+') {
        return vec![0; count.parse().unwrap()];
    }
    word.as_bytes()
        .chunks(2)
        .map(|digits| u8::from_str_radix(str::from_utf8(digits).unwrap(), 16).unwrap())
        .collect()
}

impl Test<'_> {
    /// Does it need memory that no process has here? A few tests use the first page above 4 GB.
    /// On a PC it exists.
    pub fn needs_more_memory(&self) -> bool {
        self.regions.iter().any(|(start, _)| *start > u32::MAX as u64)
    }

    /// Runs the test, and says what is wrong.
    pub fn run(&self) -> Vec<String> {
        let mut cpu = Box::new(Cpu::default());
        let code = [(CODE, self.code.len() + 1)];
        let regions = || REGIONS.iter().chain(&self.regions).chain(&code);
        for (start, size) in regions() {
            memory::fill(&cpu.control, *start, 0, *size);
        }
        memory::write_bytes(&cpu.control, CODE, &self.code);
        for (start, bytes) in &self.data {
            memory::write_bytes(&cpu.control, *start, bytes);
        }
        cpu.control.pc = CODE;
        system::set_clock(clock);

        let blocks = iter::repeat_with(|| X64::interpret(&mut cpu)).take(MOST_BLOCKS as usize);
        let exit = blocks.skip_while(|exit| *exit == Exit::Lookup).next();
        let has_ended = exit == Some(Exit::Fault)
            && cpu.control.exit_info == signal::PROTECTION
            && memory::read::<u8>(&cpu.control, cpu.control.pc) == 0xF4;
        let mut wrong = Vec::new();
        if !has_ended {
            wrong.push(format!("{exit:?} at {:x}", cpu.control.pc));
        }
        for (register, expected) in &self.expected {
            let value = register_value(&cpu, register);
            // Some tests also name the upper halves of the registers of AVX.
            let length = expected.len().min(value.len());
            if value[..length] != expected[..length] {
                wrong.push(format!("{register} is {value:x?}, not {expected:x?}"));
            }
        }
        release(&mut cpu);
        wrong
    }
}

/// Some tests want to see that time goes on.
fn clock() -> u64 {
    static TIME: AtomicU64 = AtomicU64::new(1);
    TIME.fetch_add(1000, Relaxed)
}

fn register_value(cpu: &Cpu, name: &str) -> [u64; 2] {
    const NAMES: [&str; 8] = ["RAX", "RCX", "RDX", "RBX", "RSP", "RBP", "RSI", "RDI"];
    let index = |prefix: &str| name.strip_prefix(prefix).and_then(|n| n.parse::<usize>().ok());
    if let Some(n) = index("XMM") {
        let value = cpu.xmm[n];
        [value as u64, (value >> 64) as u64]
    } else if let Some(n) = index("MM") {
        // The registers at their fixed places, not from the top of the stack.
        let value = cpu.x87.regs[n];
        [value.significand, value.exponent as u64]
    } else {
        let n = index("R").or_else(|| NAMES.iter().position(|other| *other == name));
        [cpu.regs[n.unwrap()], 0]
    }
}
