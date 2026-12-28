//! See `README.md`.

use std::io::Write;
use std::path::PathBuf;
use x64::instruction::Operation;
use x64_check::case::{Case, State, WINDOW, WINDOW_SIZE};
use x64_check::class::{self, CLASSES, Class};
use x64_check::fex;
use x64_check::ours::Ours;
use x64_check::record::{Record, run_all};

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod native;

const HELP: &str = "\
x64-check check [CLASS...]         runs our CPU, and compares it with the records
x64-check explain [CLASS NUMBER]...  compares every run of these instructions. Reads the
                                   states of the other CPU from the standard input
x64-check fex [NAME]               runs the tests of FEX-Emu, or those with NAME in their name
Only as a program for x86-64 and Linux:
x64-check record DIRECTORY [CLASS...]   writes records
x64-check states [CLASS NUMBER]...      writes the states for `explain`";

fn main() {
    // A container whose program aborts in QEMU does not end.
    std::panic::set_hook(Box::new(|info| {
        eprintln!("{info}");
        std::process::exit(101);
    }));
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(|text| text.as_str()).collect();
    match arguments[..] {
        ["check", ref names @ ..] => check(names),
        ["explain", ref pairs @ ..] => explain_all(pairs),
        ["fex"] => run_fex(""),
        ["fex", part] => run_fex(part),
        ["record", directory, ref names @ ..] => record(directory, names),
        ["states", ref pairs @ ..] => states(pairs),
        _ => {
            eprintln!("{HELP}");
            std::process::exit(2);
        }
    }
}

fn find(name: &str) -> &'static Class {
    class::find(name).unwrap_or_else(|| panic!("There is no class {name}."))
}

fn chosen(names: &[&str]) -> Vec<&'static Class> {
    if names.is_empty() {
        CLASSES.iter().collect()
    } else {
        names.iter().map(|n| find(n)).collect()
    }
}

fn directory() -> PathBuf {
    let here = std::env::var("X64_RECORDS").ok().map(PathBuf::from);
    here.unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("records"))
}

fn load(class: &Class) -> Record {
    let path = directory().join(class.name);
    let bytes = std::fs::read(&path).unwrap_or_else(|error| panic!("{path:?}: {error}"));
    Record::from_bytes(&bytes)
}

fn check(names: &[&str]) {
    x64_check::memory::reserve();
    let mut wrong_classes = 0;
    for class in chosen(names) {
        let record = load(class);
        let start = std::time::Instant::now();
        let wrong = record.check(class, false);
        let count = record.entries.len();
        let runs = count * record.runs;
        let time = start.elapsed();
        println!(
            "{:16} {runs} runs of {count} instructions, {} wrong, {time:.1?}",
            class.name,
            wrong.len()
        );
        // The same mistake makes many of them wrong.
        let mut seen = Vec::new();
        for number in &wrong {
            let case = Case::new(class, &record.entries[*number].code, *number);
            let opcode = if case.i.operation() == Operation::X87 { case.i.imm >> 3 } else { 0 };
            let kind = (case.i.operation(), opcode, case.i.size(), case.i.is_memory());
            if seen.contains(&kind) {
                continue;
            }
            seen.push(kind);
            println!("    {number}: {:02x?} {:?}", &case.bytes[..case.length], case.i);
        }
        wrong_classes += !wrong.is_empty() as i32;
    }
    std::process::exit(wrong_classes.min(1));
}

/// The state and the window after each run.
const ENTRY: usize = size_of::<State>() + WINDOW_SIZE;

/// Class and number of some instructions.
fn cases<'a>(pairs: &'a [&str]) -> impl Iterator<Item = (&'static Class, usize)> + 'a {
    pairs.chunks_exact(2).map(|pair| (find(pair[0]), pair[1].parse().unwrap()))
}

fn explain_all(pairs: &[&str]) {
    x64_check::memory::reserve();
    for (class, number) in cases(pairs) {
        explain(class, number);
    }
}

fn explain(class: &Class, number: usize) {
    let record = load(class);
    let case = Case::new(class, &record.entries[number].code, number);
    println!("{} {number}: {:02x?} {:?}", class.name, &case.bytes[..case.length], case.i);
    let mut states = vec![0; ENTRY * record.runs];
    std::io::Read::read_exact(&mut std::io::stdin(), &mut states).unwrap();
    let mut ours = Ours::new();
    ours.load(&case);
    let mut wrong = 0;
    run_all(class, &case, record.seed, record.runs, &mut ours, |run, before, after, old, new| {
        let expected = &states[run * ENTRY..][..ENTRY];
        let theirs: State = unsafe { expected.as_ptr().cast::<State>().read_unaligned() };
        let window = &expected[size_of::<State>()..];
        if theirs == *after && window == new {
            return;
        }
        wrong += 1;
        if wrong > 5 {
            return;
        }
        println!("run {run}:");
        show_operands(&case, before);
        println!("  theirs, and ours:");
        show(&theirs, after);
        for at in (0..WINDOW_SIZE).step_by(8) {
            let part = |bytes: &[u8]| u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap());
            let address = WINDOW + at as u64;
            if part(window) != part(new) {
                println!(
                    "    {address:#x}: {:016x} instead of {:016x}, before {:016x}",
                    part(new),
                    part(window),
                    part(old)
                );
            } else if part(old) != part(new) {
                println!("    {address:#x}: {:016x}, before {:016x}", part(new), part(old));
            }
        }
    });
    println!("{wrong} of {} runs are wrong", record.runs);
}

/// Runs the tests of FEX-Emu that have `part` in their name.
fn run_fex(part: &str) {
    x64_check::memory::reserve();
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fex/tests.txt");
    let text = std::fs::read_to_string(path).unwrap();
    let (mut count, mut wrong) = (0, 0);
    for test in fex::parse(&text).iter().filter(|test| test.name.contains(part)) {
        let mistakes = test.run();
        count += 1;
        wrong += !mistakes.is_empty() as u32;
        for mistake in mistakes {
            println!("{}: {mistake}", test.name);
        }
    }
    println!("{count} tests, {wrong} wrong");
    std::process::exit(wrong.min(1) as i32);
}

const NAMES: [&str; 16] = [
    "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi", "r8", "r9", "r10", "r11", "r12", "r13",
    "r14", "r15",
];

fn flags(state: &State) -> String {
    let names = [(1, "c"), (4, "p"), (16, "a"), (64, "z"), (128, "s"), (1024, "d"), (2048, "o")];
    names.map(|(bit, name)| if state.flags & bit != 0 { name } else { "-" }).concat()
}

/// Prints the registers that an instruction uses, and some more.
fn show_operands(case: &Case, state: &State) {
    let i = &case.i;
    for n in [0, 1, 2, i.base as usize, i.index as usize, i.reg as usize & 15] {
        if n < 16 {
            println!("    {:7} {:016x}", NAMES[n], state.regs[n]);
        }
    }
    for n in [0, i.base as usize, i.reg as usize & 15] {
        if n < 16 {
            println!("    xmm{n:<4} {:032x}", state.xmm(n));
        }
    }
    println!("    flags   {}, fpu {:x}, mxcsr {:x}", flags(state), state.floats[0], state.mxcsr());
    for n in [0, 1, i.base as usize & 7] {
        println!("    st{n:<5} {:020x}", state.floats[2 + n]);
    }
}

/// Prints what is different.
fn show(theirs: &State, ours: &State) {
    let print = |name: String, theirs: String, ours: String| {
        if theirs != ours {
            println!("    {name:7} {theirs}\n            {ours}");
        }
    };
    for n in 0..16 {
        let text = |state: &State| format!("{:016x}", state.regs[n]);
        print(NAMES[n].into(), text(theirs), text(ours));
    }
    print("flags".into(), flags(theirs), flags(ours));
    let outcome = |state: &State| format!("{:x}", state.outcome);
    print("outcome".into(), outcome(theirs), outcome(ours));
    for n in 0..26 {
        let name = match n {
            0 => "fpu".into(),
            1 => "mxcsr".into(),
            2..10 => format!("st{}", n - 2),
            _ => format!("xmm{}", n - 10),
        };
        let text = |state: &State| format!("{:032x}", state.floats[n]);
        print(name, text(theirs), text(ours));
    }
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn record(directory: &str, names: &[&str]) {
    use x64_check::random::Random;
    use x64_check::record::{Entry, Runner, short};
    let mut cpu = native::Native::new();
    for class in chosen(names) {
        // Each class has its own numbers, whatever is recorded with it.
        let start = std::time::Instant::now();
        let seed = class.name.bytes().fold(1, |seed: u64, byte| seed * 31 + byte as u64);
        let mut random = Random::new(seed);
        let mut entries = Vec::new();
        for number in 0..class.cases {
            let case = Case::random(class, number, &mut random);
            cpu.load(&case);
            let mut hash = |runs| run_all(class, &case, seed, runs, &mut cpu, |_, _, _, _, _| {});
            let hashes = [hash(short(class.runs)), hash(class.runs)];
            entries.push(Entry { code: case.bytes[..case.length].to_vec(), hashes });
        }
        let record = Record { seed, runs: class.runs, entries };
        std::fs::write(PathBuf::from(directory).join(class.name), record.to_bytes()).unwrap();
        println!("{:16} {:.1?}", class.name, start.elapsed());
    }
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn states(pairs: &[&str]) {
    let mut runner = native::Native::new();
    for (class, number) in cases(pairs) {
        let bytes = x64_check::record::states(class, &load(class), number, &mut runner);
        std::io::stdout().write_all(&bytes).unwrap();
    }
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
fn record(_: &str, _: &[&str]) {
    panic!("Only a program for x86-64 and Linux can do this.");
}

#[cfg(not(all(target_os = "linux", target_arch = "x86_64")))]
fn states(_: &[&str]) {
    let _ = std::io::stdout().flush();
    panic!("Only a program for x86-64 and Linux can do this.");
}
