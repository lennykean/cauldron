//! Repeats what the CPU of a PC did, in the interpreter and as translated code.
//!
//! The tests in `cpu/crates/arm64/tests/hardware` write the records, and `record.rs` there
//! describes them. `cpu/test/translate/replay.mjs` brings them here.
//!
//! Everything has other addresses here. So the code and the data of a test move, and an address
//! in a register may differ from the one on the PC by exactly this distance.

use crate::{enter, random::Random, trial};
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;
use arm64::{Arm64, Cpu};
use core::mem::{MaybeUninit, take};
use core::ptr::{self, addr_of_mut};
use guest::{Architecture, Control, Exit, SHARED, SLOTS, memory, memory_mode};
use translate::{Options, SLOT_BASE, Source, Translate, Translator};

/// The CPU state without the unused bytes at its end, as it is in a record.
type Blocks = [u128; 55];
/// The memory around the address that a test uses.
type Surroundings = [u128; 16];

/// `brk #0`. It is everywhere around the code of a test, so that a test stops when it is done.
const END: u32 = 0xD420_0000;

const LOOKUP: u32 = Exit::Lookup as u32;
const BREAK: u32 = Exit::Break as u32;
/// What else a region can return, from docs/machine.md. The program goes on after all of them.
const MISSING: u32 = 7;
const UNUSUAL: u32 = 8;
const UNWIND: u32 = 9;
const INTERPRET: u32 = 10;

/// Flags in FPSR. Regions with floating point only run if the first one is set already.
const INEXACT: u32 = 1 << 4;
/// Translated code does not set these: the first one after comparisons, the second one never.
/// See `arm64/src/translate/vector.rs`.
const INVALID: u32 = 1 << 0;
const UNDERFLOW: u32 = 1 << 3;

/// One test. The addresses are those that it has here.
struct Test {
    class: usize,
    code: Vec<u32>,
    start: u32,
    /// Where the PC went on, if it did.
    goal: Option<u32>,
    /// How far the code and the data are away from where they were on the PC.
    moved: [u64; 2],
    /// Where the memory is that it uses, and what is there before and after.
    memory: Option<(u64, [Surroundings; 2])>,
    before: Cpu,
    after: Cpu,
    exit: u32,
}

/// The ways to run a test.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Engine {
    /// The interpreter, one instruction at a time.
    Step,
    /// The interpreter's fast loop.
    Interpreter,
    /// Translated code.
    Translation,
}
use Engine::*;

/// The tests with one name, and what became of them.
struct Class {
    name: String,
    runs: u32,
    /// How many of them had an instruction that does not exist. There is never a rule for it.
    undefined: u32,
    /// How often the interpreter had to help translated code, because there was no rule for
    /// an instruction. And the last test where that happened.
    helped: u32,
    without_rule: Vec<u32>,
    /// For each [`Engine`].
    mistakes: [u32; 3],
}

/// Each class has its own addresses on the PC, and several classes run at the same time. So
/// there are several areas here.
#[derive(Clone, Copy, Default)]
struct Area {
    /// Where the memory for loads and stores was on the PC. The code was 512 KB before it.
    window: u64,
    /// Tests with the same address on the PC are in different pages here, so that they can wait
    /// together. This is the page for the next one.
    page: u32,
}

const AREAS: usize = 8;
const AREAS_START: u32 = 0x100_0000;
/// Jumps go up to 2 MB away.
const AREA_SIZE: u32 = 0x80_0000;
const AREAS_END: u32 = AREAS_START + AREAS as u32 * AREA_SIZE;
/// What `adrp` counts in.
const PAGE: u32 = 4096;
/// Together, they use every slot of the function table once.
const PAGES: u32 = 4 * SLOTS / PAGE;

/// Where the window is here. The last part keeps the code of different areas out of the same
/// slots.
fn window_here(area: usize) -> u32 {
    AREAS_START + area as u32 * AREA_SIZE + AREA_SIZE / 2 + area as u32 * 4 * PAGE
}

/// The same in the memory that all processes share.
fn shared_window(area: usize) -> u32 {
    SHARED + 0x20_0000 + area as u32 * 0x1_0000
}

/// The code of all tests that wait.
#[derive(Default)]
struct Code {
    words: BTreeMap<u32, u32>,
    /// Where the tests start, by the slot in the function table.
    starts: BTreeMap<u32, u32>,
}

impl Code {
    /// Adds the code of a test, unless another one needs the same place for something else.
    fn add(&mut self, start: u32, words: &[(u32, u32)]) -> bool {
        let slot = slot(start);
        let is_free = words.iter().all(|(at, word)| self.words.get(at).is_none_or(|w| w == word))
            && self.starts.get(&slot).is_none_or(|other| *other == start);
        if is_free {
            self.words.extend(words.iter().copied());
            self.starts.insert(slot, start);
        }
        is_free
    }
}

fn slot(pc: u32) -> u32 {
    SLOT_BASE + (pc >> 2 & (SLOTS - 1))
}

struct Replay {
    input: Vec<u128>,
    /// A record only says what differs from the one before.
    state: Blocks,
    memory: Surroundings,
    areas: [Area; AREAS],
    next_area: usize,
    /// Tests that wait. Compiling a module takes much longer than running it, so it has the
    /// code of many tests.
    tests: Vec<Test>,
    code: Code,
    is_shared: bool,
    random: Random,
    translator: Translator<Arm64>,
    /// How many regions had code that can change. Each leaves something behind.
    changing: usize,
    classes: Vec<Class>,
    report: String,
    /// What runs right now, for the message if it traps.
    running: (*const Test, Engine),
}

/// So many tests wait at most. They fit into 4 MB, and the heap only has 22.
const MAX_TESTS: usize = 1500;
const _: () = assert!(MAX_TESTS * size_of::<Test>() <= 4 << 20);
/// The translator keeps about 10 KB for each region of a module.
const MAX_REGIONS: usize = 400;
const MAX_CHANGING: usize = 50_000;
/// How many mistakes the report describes, for each class and way to run it, and how many
/// characters it gets.
const MAX_MISTAKES: u32 = 3;
const MAX_REPORT: usize = 40_000;

static mut REPLAY: Option<Replay> = None;

fn replay() -> &'static mut Replay {
    // There is only one thread.
    unsafe { &mut *addr_of_mut!(REPLAY) }.get_or_insert_with(Replay::new)
}

impl Replay {
    fn new() -> Replay {
        for at in (AREAS_START..AREAS_END).step_by(4) {
            memory::write(control(), at as u64, END);
        }
        Replay {
            input: Vec::new(),
            state: [0; 55],
            memory: [0; 16],
            areas: [Area::default(); AREAS],
            next_area: 0,
            tests: Vec::with_capacity(MAX_TESTS),
            code: Code::default(),
            is_shared: false,
            random: Random::new(1),
            translator: Translator::new(),
            changing: 0,
            classes: Vec::new(),
            report: String::with_capacity(2 * MAX_REPORT),
            running: (ptr::null(), Step),
        }
    }
}

// --- For JavaScript --------------------------------------------------------------------------------

/// Room for this many bytes of records.
#[unsafe(no_mangle)]
extern "C" fn replay_input(size: usize) -> *mut u128 {
    let replay = replay();
    replay.input = alloc::vec![0; size.div_ceil(16)];
    replay.input.as_mut_ptr()
}

/// Reads all complete records in the input. Returns how many bytes that were.
#[unsafe(no_mangle)]
extern "C" fn replay_records(size: usize) -> usize {
    let replay = replay();
    let input = take(&mut replay.input);
    let mut at = 0;
    while at + 32 <= size {
        let length = input[at / 16] as u32 as usize;
        if at + length > size {
            break;
        }
        replay.record(&input[at / 16..(at + length) / 16]);
        at += length;
    }
    replay.input = input;
    at
}

/// Runs what still waits. Returns the address and the length of a text: a line of JSON about
/// all classes, and after it a description of the mistakes.
#[unsafe(no_mangle)]
extern "C" fn replay_end() -> *const [usize; 2] {
    let replay = replay();
    replay.run();
    let classes: Vec<String> = replay.classes.iter().map(Class::to_json).collect();
    give(format!("[{}]\n{}", classes.join(","), replay.report))
}

/// What was running when WebAssembly has trapped, as a text.
#[unsafe(no_mangle)]
extern "C" fn replay_trapped() -> *const [usize; 2] {
    let replay = replay();
    let (test, engine) = replay.running;
    let text = match unsafe { test.as_ref() } {
        Some(test) => test.describe(&replay.classes[test.class].name, engine),
        None => "No test was running.".into(),
    };
    give(text)
}

fn give(text: String) -> *const [usize; 2] {
    static mut RESULT: [usize; 2] = [0; 2];
    let text = text.leak();
    unsafe {
        RESULT = [text.as_ptr() as usize, text.len()];
        &raw const RESULT
    }
}

impl Class {
    fn to_json(&self) -> String {
        let Class { name, runs, undefined, helped, without_rule, mistakes } = self;
        format!(
            r#"{{"name":"{name}","runs":{runs},"undefined":{undefined},"helped":{helped},"withoutRule":{without_rule:?},"mistakes":{mistakes:?}}}"#
        )
    }
}

// --- Reading records ---------------------------------------------------------------------------

/// Reads the next blocks that the mask names.
fn update(state: &mut [u128], mask: u64, blocks: &mut &[u128]) {
    for (i, block) in state.iter_mut().enumerate() {
        if mask >> i & 1 != 0 {
            *block = blocks[0];
            *blocks = &blocks[1..];
        }
    }
}

fn cpu(blocks: &Blocks) -> Cpu {
    let mut cpu = MaybeUninit::<Cpu>::zeroed();
    unsafe {
        cpu.as_mut_ptr().cast::<Blocks>().write(*blocks);
        cpu.assume_init()
    }
}

impl Replay {
    fn record(&mut self, record: &[u128]) {
        let [.., kind, count, exit, address_kind] = record[0].to_le_bytes()[..8] else { return };
        let number = |at: usize| (record[0] >> (8 * at)) as u32 as usize;
        if kind == 0 {
            let name: Vec<u8> = record[2..].iter().flat_map(|part| part.to_le_bytes()).collect();
            let name = String::from_utf8_lossy(&name).trim_end_matches('\0').into();
            self.classes.push(Class {
                name,
                runs: 0,
                undefined: 0,
                helped: 0,
                without_rule: Vec::new(),
                mistakes: [0; 3],
            });
            return;
        }
        let masks = [record[4], record[4] >> 64, record[5], record[5] >> 64].map(|m| m as u64);
        let mut blocks = &record[6..];
        update(&mut self.state, masks[0], &mut blocks);
        let mut after = self.state;
        update(&mut after, masks[1], &mut blocks);
        update(&mut self.memory, masks[2], &mut blocks);
        let mut memory_after = self.memory;
        update(&mut memory_after, masks[3], &mut blocks);

        let code: Vec<u32> =
            (0..count as usize).map(|i| (record[2 + i / 4] >> (32 * (i % 4))) as u32).collect();
        let (window, address) = (record[1] as u64, (record[1] >> 64) as u64);
        let (mut before, after) = (cpu(&self.state), cpu(&after));
        let goes_on = exit as u32 == LOOKUP;
        let goal = goes_on.then_some(after.control.pc);
        let (area, moved, start) = self.place(window, before.control.pc, goal, &code);

        // The address can be in a register, and then the data can be anywhere.
        let (has_register, is_data) = (matches!(address_kind, 1 | 3), address_kind == 1);
        let moved_data = match self.is_shared && is_data {
            true => window.wrapping_sub(shared_window(area) as u64),
            false => moved,
        };
        if has_register {
            let register = &mut before.x[number(12)];
            *register = register.wrapping_sub(moved_data);
        }
        let place = (address.wrapping_sub(moved_data) & !63).wrapping_sub(64);
        self.tests.push(Test {
            class: number(8),
            code,
            start,
            goal: goal.map(|goal| goal.wrapping_sub(moved) as u32),
            moved: [moved, moved_data],
            memory: matches!(address_kind, 1 | 2).then_some((place, [self.memory, memory_after])),
            before,
            after,
            exit: exit as u32,
        });
        if self.tests.len() == MAX_TESTS {
            self.run();
        }
    }

    /// Finds a place for the code of a test. Returns the number of the area, how far it is
    /// away from where it was on the PC, and where it starts.
    fn place(
        &mut self,
        window: u64,
        pc: u64,
        goal: Option<u64>,
        code: &[u32],
    ) -> (usize, u64, u32) {
        let area = self.area(window);
        loop {
            let page = self.areas[area].page;
            if page == PAGES {
                self.run();
                continue;
            }
            let moved = window.wrapping_sub((window_here(area) + page * PAGE) as u64);
            let start = pc.wrapping_sub(moved) as u32;
            let end = pc + 4 * code.len() as u64;
            let mut words: Vec<(u32, u32)> =
                (0..).zip(code).map(|(i, word)| (start + 4 * i, *word)).collect();
            for end in [Some(end), goal].into_iter().flatten() {
                let end = end.wrapping_sub(moved);
                // `br xzr` goes to 0, wherever it is.
                if (AREAS_START as u64..AREAS_END as u64).contains(&end) {
                    words.push((end as u32, END));
                }
            }
            if self.code.add(start, &words) {
                return (area, moved, start);
            }
            self.areas[area].page += 1;
        }
    }

    fn area(&mut self, window: u64) -> usize {
        self.areas.iter().position(|area| area.window == window).unwrap_or_else(|| {
            self.next_area = (self.next_area + 1) % AREAS;
            self.areas[self.next_area] = Area { window, page: 0 };
            self.next_area
        })
    }
}

// --- Running them ------------------------------------------------------------------------------

#[link(wasm_import_module = "jit")]
unsafe extern "C" {
    fn install(module: *const u8, length: usize) -> i32;
    /// Takes all regions out of the function table.
    fn clear();
}

fn control() -> &'static Control {
    &trial().cpu.control
}

impl Replay {
    /// Runs all tests that wait, and compares the results.
    fn run(&mut self) {
        let code = take(&mut self.code);
        for (at, word) in &code.words {
            memory::write(control(), *at as u64, *word);
        }
        self.translate(&code);
        let mut tests = take(&mut self.tests);
        for test in &tests {
            let class = &mut self.classes[test.class];
            class.runs += 1;
            class.undefined += (test.exit == Exit::Undefined as u32) as u32;
            for engine in [Step, Interpreter, Translation] {
                self.compare(test, engine);
            }
        }
        tests.clear();
        self.tests = tests;
        for at in code.words.keys() {
            memory::write(control(), *at as u64, END);
        }
        self.areas.iter_mut().for_each(|area| area.page = 0);
        self.is_shared = self.random.one_in(3);
    }

    /// Puts regions for all tests into the function table.
    fn translate(&mut self, code: &Code) {
        let (Some((first, _)), Some((last, _))) =
            (code.words.first_key_value(), code.words.last_key_value())
        else {
            return;
        };
        let source = Source::memory(control(), *first as u64, *last as u64 + 4);
        let can_change = self.changing < MAX_CHANGING && self.random.one_in(4);
        let memory_mode = self.memory_mode();
        let options = Options { memory_mode, can_change, ..Options::default() };
        unsafe { clear() };
        let mut targets: Vec<u32> = code.starts.values().copied().collect();
        while !targets.is_empty() {
            let next = &targets[..targets.len().min(MAX_REGIONS)];
            let module = self.translator.translate(&source, next, &options);
            if module.is_empty() || unsafe { install(module.as_ptr(), module.len()) } != 0 {
                panic!("There is no module for the code at {:x?}", next);
            }
            // Not all of them, because a module has a limited size.
            let mut entries = self.translator.entries().iter().peekable();
            targets.retain(|target| entries.next_if(|entry| *entry == target).is_none());
            if can_change {
                self.changing += self.translator.entries().len();
            }
        }
    }

    fn memory_mode(&self) -> u32 {
        if self.is_shared { memory_mode::SHARED } else { 0 }
    }

    fn compare(&mut self, test: &Test, engine: Engine) {
        self.running = (test, engine);
        let Control { flag, tid, .. } = *control();
        let memory_mode = self.memory_mode();
        trial().cpu = test.before;
        if engine == Translation && test.hides_flags() {
            trial().cpu.fpsr |= INEXACT;
        }
        trial().cpu.control =
            Control { pc: test.start as u64, flag, tid, memory_mode, ..Control::default() };
        if let Some((place, [before, _])) = &test.memory {
            for (at, block) in (*place..).step_by(16).zip(before) {
                memory::write(control(), at, *block);
            }
        }
        let (exit, steps) = test.run(engine);
        let class = &mut self.classes[test.class];
        if steps > 0 && test.exit != Exit::Undefined as u32 {
            class.helped += 1;
            class.without_rule.clone_from(&test.code);
        }
        let wrong = test.differences(&trial().cpu, exit, engine);
        self.running.0 = ptr::null();
        if wrong.is_empty() {
            return;
        }
        let mistakes = &mut class.mistakes[engine as usize];
        *mistakes += 1;
        if *mistakes <= MAX_MISTAKES && self.report.len() < MAX_REPORT {
            self.report += &test.describe(&class.name, engine);
            wrong.iter().for_each(|line| self.report += &format!("    {line}\n"));
        }
    }
}

/// Does an instruction compare floating point numbers?
fn compares_numbers(i: u32) -> bool {
    // FCMP and FCMPE, FCCMP and FCCMPE
    i & 0xFF20_FC00 == 0x1E20_2000 || i & 0xFF20_0C00 == 0x1E20_0400
        // FCMEQ, FCMGE, FCMGT, FACGE and FACGT, with a register and with 0
        || i & 0x8F20_F400 == 0x0E20_E400 || i & 0x8FBF_CC00 == 0x0EA0_C800
}

fn goes_on(exit: u32) -> bool {
    matches!(exit, LOOKUP | MISSING | UNUSUAL | UNWIND | INTERPRET)
}

impl Test {
    /// Runs the test with the state in `trial()`. Returns why it stopped, and how many
    /// instructions had no rule and needed the interpreter.
    fn run(&self, engine: Engine) -> (u32, u64) {
        let (mut exit, mut steps, mut needs_help) = (LOOKUP, 0, false);
        if engine == Translation {
            let result = enter(slot(self.start) as usize, self.start, 200_000);
            let cpu = &mut trial().cpu;
            Arm64::settle_flags(cpu);
            exit = (result >> 32) as u32;
            cpu.control.pc = result as u32 as u64;
            // There is a rule if it only does not like how numbers are rounded.
            needs_help = exit != UNUSUAL;
            steps = trial().count;
        }
        let code = self.start as u64..self.start as u64 + 4 * self.code.len() as u64;
        // A region may leave the rest to the interpreter.
        while goes_on(exit) && code.contains(&control().pc) && steps < 1000 {
            let cpu = &mut trial().cpu;
            exit = match engine {
                Interpreter => Arm64::interpret(cpu),
                _ => Arm64::step(cpu),
            } as u32;
            steps += 1;
        }
        let is_at_goal = self.goal.is_some_and(|goal| goal as u64 == control().pc);
        let goes_on = goes_on(exit) || exit == BREAK && is_at_goal;
        (if goes_on { LOOKUP } else { exit }, if needs_help { steps } else { 0 })
    }

    /// Does it calculate with numbers or vectors, and only the comparison at the end sees the
    /// flags in FPSR?
    fn hides_flags(&self) -> bool {
        let calculates = |i: &u32| i >> 25 & 7 == 7;
        // MRS and MSR
        let is_system = |i: &u32| i >> 22 == 0b11_0101_0100;
        self.code.iter().any(calculates) && !self.code.iter().any(is_system)
    }

    /// Can this be the same value, if it is an address?
    fn is_same(&self, ours: u64, theirs: u64) -> bool {
        ours == theirs || self.moved.iter().any(|moved| ours.wrapping_add(*moved) == theirs)
    }

    fn differences(&self, cpu: &Cpu, exit: u32, engine: Engine) -> Vec<String> {
        let (mut wrong, after) = (Vec::new(), &self.after);
        let (mut fpsr, mut right) = (cpu.fpsr, after.fpsr);
        if engine == Translation && self.hides_flags() {
            (fpsr, right) = (fpsr | INEXACT, right | INEXACT);
            // What translated code does not set must not be there for no reason either.
            let compares = self.code.iter().any(|i| compares_numbers(*i));
            fpsr |= right & if compares { INVALID | UNDERFLOW } else { UNDERFLOW };
        }
        let (ours, theirs) = (cpu.control.pc, after.control.pc);
        if exit != self.exit || !self.is_same(ours, theirs) {
            let theirs = theirs.wrapping_sub(self.moved[0]);
            wrong.push(format!("it ends with {} at {theirs:x}, not {exit} at {ours:x}", self.exit));
        }
        for i in 0..32 {
            if !self.is_same(cpu.x[i], after.x[i]) {
                wrong.push(format!("x{i}: {:016x}, not {:016x}", after.x[i], cpu.x[i]));
            }
            if cpu.v[i] != after.v[i] {
                wrong.push(format!("v{i}: {:032x}, not {:032x}", after.v[i], cpu.v[i]));
            }
        }
        for (name, ours, theirs) in
            [("nzcv", cpu.nzcv, after.nzcv), ("fpcr", cpu.fpcr, after.fpcr), ("fpsr", fpsr, right)]
        {
            if ours != theirs {
                wrong.push(format!("{name}: {theirs:08x}, not {ours:08x}"));
            }
        }
        if let Some((place, [_, after])) = &self.memory {
            for (at, theirs) in (*place..).step_by(16).zip(after) {
                let ours: u128 = memory::read(control(), at);
                if ours != *theirs {
                    wrong.push(format!("memory at {at:x}: {theirs:032x}, not {ours:032x}"));
                }
            }
        }
        wrong
    }

    /// The test, and what is in the registers that the instructions can use.
    fn describe(&self, name: &str, engine: Engine) -> String {
        let code: Vec<String> = self.code.iter().map(|i| format!("{i:08x}")).collect();
        let mut text = format!("{name}, {engine:?}: {} at {:x}\n", code.join(" "), self.start);
        let mut named: Vec<usize> = (self.code.iter())
            .flat_map(|i| [0, 5, 10, 16].map(|bit| (i >> bit & 31) as usize))
            .collect();
        named.sort_unstable();
        named.dedup();
        let before = &self.before;
        for n in named {
            text += &format!("        x{n} was {:016x}, v{n} {:032x}\n", before.x[n], before.v[n]);
        }
        let Cpu { fpcr, fpsr, nzcv, .. } = before;
        text + &format!("        nzcv was {nzcv:08x}, fpcr {fpcr:08x}, fpsr {fpsr:08x}\n")
    }
}
