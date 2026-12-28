//! A wasm module for the tests in cpu/test/translate. It has the interpreter and the
//! translator, but no Linux: JavaScript loads code into its memory and says what to run.
//!
//! JavaScript makes two instances, each with a memory of its own. One runs a program as
//! translated code. The other one runs the same number of instructions in the interpreter.
//! Whenever the translated code comes back, both have to look the same.
#![cfg_attr(target_family = "wasm", no_std)]
#![cfg(target_family = "wasm")]

extern crate alloc;

mod heap;
mod program;
mod random;
mod replay;

use alloc::boxed::Box;
use alloc::collections::BTreeSet;
use alloc::vec::Vec;
use arm64::{Arm64, Cpu};
use core::mem::offset_of;
use core::ptr::{addr_of, addr_of_mut};
use guest::code::{CodeKind, CodeRange};
use guest::{Architecture, Exit, memory_mode};
use program::{DATA, EndingProgram, SHARED_DATA};
use translate::{
    Decoded, Dispatcher, Doubts, FlagUse, Flow, Jumps, Options, Seen, Source, Translate, Translator,
};

/// What JavaScript sees of a thread.
#[repr(C)]
struct Trial {
    cpu: Cpu,
    /// 896: How many instructions translated code has run, and how many are enough.
    count: u64,
    limit: u64,
}

const _: () = assert!(offset_of!(Trial, count) == 896);

static mut TRIAL: Option<Trial> = None;

fn trial() -> &'static mut Trial {
    // There is only one thread.
    let trial = unsafe { &mut *addr_of_mut!(TRIAL) };
    trial.get_or_insert_with(|| {
        guest::memory::allow_everything();
        Trial { cpu: Cpu::default(), count: 0, limit: 10_000 }
    })
}

/// The address of the CPU state.
#[unsafe(no_mangle)]
extern "C" fn state() -> *const Trial {
    trial()
}

/// Memory for JavaScript. It is never freed.
#[unsafe(no_mangle)]
extern "C" fn reserve(size: usize) -> *mut u8 {
    Box::leak(alloc::vec![0u128; size.div_ceil(16)].into_boxed_slice()).as_mut_ptr().cast()
}

/// Runs a number of instructions in the interpreter, or fewer if something else happens.
/// Returns why it stopped.
#[unsafe(no_mangle)]
extern "C" fn interpret(count: u64) -> u32 {
    let cpu = &mut trial().cpu;
    Arm64::settle_flags(cpu);
    for _ in 0..count {
        let exit = Arm64::step(cpu);
        // Translated code does not look at the upper half of an address that it jumps to. On a
        // real CPU, such a jump breaks if there is anything.
        cpu.control.pc &= u32::MAX as u64;
        match exit {
            Exit::Lookup => {}
            // The dispatcher does this too, and nobody else has to know.
            Exit::CodeChanged => {
                guest::changes::changed(cpu.control.exit_info & !63, 64);
            }
            exit => return exit as u32,
        }
    }
    Exit::Lookup as u32
}

/// Runs the program until it ends, as the emulator does.
#[unsafe(no_mangle)]
extern "C" fn run() -> u32 {
    static mut DISPATCHER: Option<Dispatcher<Arm64>> = None;
    let dispatcher = unsafe { &mut *addr_of_mut!(DISPATCHER) }.get_or_insert_with(Dispatcher::new);
    dispatcher.run(&mut trial().cpu) as u32
}

/// Runs the program with the interpreter alone, until it ends.
#[unsafe(no_mangle)]
extern "C" fn run_slowly() -> u32 {
    loop {
        let exit = Arm64::interpret(&mut trial().cpu);
        if exit != Exit::Lookup {
            return exit as u32;
        }
    }
}

/// Says that there is code from a file between two addresses, and nowhere else. Until then, all
/// code counts as code that can change.
#[unsafe(no_mangle)]
extern "C" fn set_code(start: u32, end: u32) {
    static mut CODE: [u32; 2] = [0; 2];
    unsafe { CODE = [start, end] };
    guest::code::set_finder(|address| {
        let [start, end] = unsafe { CODE }.map(|address| address as u64);
        let is_code = (start..end).contains(&address);
        let kind = if is_code { CodeKind::Fixed } else { CodeKind::None };
        CodeRange { start, end, kind, key: is_code as u64 }
    });
}

/// Runs the region in a slot of the function table, and returns its result.
#[unsafe(no_mangle)]
extern "C" fn enter(slot: usize, pc: u32, room: i32) -> i64 {
    type Region = extern "C" fn(*mut Cpu, u32, i32) -> i64;
    trial().count = 0;
    unsafe { core::mem::transmute::<usize, Region>(slot)(&mut trial().cpu, pc, room) }
}

/// The condition flags in bits 31 to 28, no matter how the CPU state has them.
#[unsafe(no_mangle)]
extern "C" fn flags() -> u32 {
    let mut cpu = trial().cpu;
    Arm64::settle_flags(&mut cpu);
    cpu.nzcv
}

/// Can the condition flags be wrong in the CPU state, because no way from this address reads them
/// before they are overwritten?
#[unsafe(no_mangle)]
extern "C" fn are_flags_dead(pc: u32, start: u32, end: u32) -> bool {
    let source = Source::memory(&trial().cpu.control, start as u64, end as u64);
    let (mut open, mut seen) = (Vec::from([pc]), BTreeSet::new());
    while let Some(pc) = open.pop() {
        if !seen.insert(pc) {
            continue;
        }
        if !source.contains(pc) {
            return false;
        }
        let Decoded { instruction, flow, .. } = Arm64::decode(&source, pc);
        match Arm64::flag_use(&instruction) {
            FlagUse::Overwrites => continue,
            FlagUse::Reads => return false,
            FlagUse::None => {}
        }
        match flow {
            Flow::Next | Flow::Step => open.push(pc + 4),
            Flow::Jump(to) | Flow::Call(to) => open.push(to),
            Flow::Branch(to) => open.extend([to, pc + 4]),
            _ => return false,
        }
    }
    true
}

static mut SEEN: Option<Seen> = None;

/// Forgets what the program has jumped to.
#[unsafe(no_mangle)]
extern "C" fn forget_seen() {
    unsafe { SEEN = Some(Seen::new()) };
}

static mut JUMPS: Option<Jumps> = None;

/// Forgets where indirect jumps have gone.
#[unsafe(no_mangle)]
extern "C" fn forget_jumps() {
    unsafe { JUMPS = Some(Jumps::new()) };
}

/// An indirect jump has gone to this address.
#[unsafe(no_mangle)]
extern "C" fn note_jump(jump: u32, target: u32) {
    unsafe { &mut *addr_of_mut!(JUMPS) }.get_or_insert_with(Jumps::new).insert(jump, target);
}

static mut DOUBTS: Option<Doubts> = None;

/// Forgets which registers were no addresses.
#[unsafe(no_mangle)]
extern "C" fn forget_doubts() {
    unsafe { DOUBTS = Some(Doubts::new()) };
}

/// One of the first 32 registers, with a bit for each, was no address here.
#[unsafe(no_mangle)]
extern "C" fn doubt(pc: u32, registers: u32) {
    let doubts = unsafe { &mut *addr_of_mut!(DOUBTS) }.get_or_insert_with(Doubts::new);
    doubts.insert(pc, registers as u128, 1);
}

/// The program has jumped to this address.
#[unsafe(no_mangle)]
extern "C" fn see(pc: u32) {
    unsafe { &mut *addr_of_mut!(SEEN) }.get_or_insert_with(Seen::new).insert(pc);
}

/// The code between two addresses has changed.
#[unsafe(no_mangle)]
extern "C" fn change(start: u32, length: u32) {
    guest::changes::changed(start as u64, length as u64);
}

/// Runs one instruction for translated code, and counts it. Translated code imports this in
/// place of `arm64_step`.
#[unsafe(no_mangle)]
extern "C" fn counted_step(cpu: &mut Cpu, pc: u32) -> i64 {
    trial().count += 1;
    translate::step::<Arm64>(cpu, pc)
}

/// The last module: its address and length, and how many regions it has.
static mut MODULE: [usize; 3] = [0; 3];

/// Translates the code between two addresses that starts at the given targets. `options` has
/// 1 for shared mode, 2 for code that can change, 4 to count instructions, 8 to leave out what
/// `see` has not seen, 16 if every target gets a region of its own, 32 to use what `note_jump`
/// knows, 64 to use what `doubt` knows, 128 for memory behind the shared window, 256 for other
/// names of shared memory, and 512 for far addresses. Returns the address of `MODULE`.
#[unsafe(no_mangle)]
extern "C" fn translate(
    targets: *const u32,
    count: usize,
    start: u32,
    end: u32,
    options: u32,
    fuel: i32,
) -> *const [usize; 3] {
    static mut TRANSLATOR: Option<Translator<Arm64>> = None;
    let translator = unsafe { &mut *addr_of_mut!(TRANSLATOR) }.get_or_insert_with(Translator::new);
    let leaves_out = options & 8 != 0;
    let seen = unsafe { &*addr_of!(SEEN) }.as_ref();
    let jumps = unsafe { &*addr_of!(JUMPS) }.as_ref();
    let doubts = unsafe { &*addr_of!(DOUBTS) }.as_ref();
    let options = Options {
        seen: seen.filter(|_| leaves_out),
        jumps: jumps.filter(|_| options & 32 != 0),
        doubts: doubts.filter(|_| options & 64 != 0),
        memory_mode: if options & 1 != 0 { memory_mode::SHARED } else { 0 }
            | if options & 128 != 0 { memory_mode::BEHIND } else { 0 }
            | if options & 256 != 0 { memory_mode::NAMES } else { 0 }
            | if options & 512 != 0 { memory_mode::FAR } else { 0 },
        can_change: options & 2 != 0,
        count_at: (options & 4 != 0).then_some(offset_of!(Trial, count) as u32),
        fuel: (fuel > 0).then_some(fuel),
        always: if options & 16 != 0 { count } else { 0 },
        most: None,
        has_region: None,
    };
    let source = Source::memory(&trial().cpu.control, start as u64, end as u64);
    let targets = unsafe { core::slice::from_raw_parts(targets, count) };
    let module = translator.translate(&source, targets, &options);
    let (address, length) = (module.as_ptr() as usize, module.len());
    unsafe {
        MODULE = [address, length, translator.count()];
        addr_of!(MODULE)
    }
}

static mut PROGRAM: Option<EndingProgram> = None;
static mut INFO: [u32; 5] = [0; 5];

/// Loads the program with this number, which a real CPU has run too. See `program/ending.rs`.
/// Returns the address of five numbers: where the code is, its length, whether it changes its
/// own code, and where its data and its shared data are, or 0.
#[unsafe(no_mangle)]
extern "C" fn load_program(number: u64) -> *const [u32; 5] {
    let program = EndingProgram::new(number);
    trial().cpu = program.load();
    let code = program.code();
    unsafe {
        INFO = [
            code.start as u32,
            (code.end - code.start) as u32,
            program.changes_code as u32,
            DATA,
            if program.is_shared { SHARED_DATA } else { 0 },
        ];
        PROGRAM = Some(program);
        addr_of!(INFO)
    }
}

/// A number for what the program has left behind, after this exit.
#[unsafe(no_mangle)]
extern "C" fn digest(exit: u32) -> u32 {
    let exits = [Exit::Lookup, Exit::Break, Exit::Undefined];
    let exit = exits.into_iter().find(|e| *e as u32 == exit).expect("a program ends like this");
    let program = unsafe { &*addr_of!(PROGRAM) }.as_ref().expect("there is a program");
    Arm64::settle_flags(&mut trial().cpu);
    program::digest(program, &trial().cpu, exit)
}

/// A number for the registers alone.
#[unsafe(no_mangle)]
extern "C" fn digest_registers() -> u32 {
    program::digest_registers(&trial().cpu)
}

/// Changes when the same numbers give other programs than before.
#[unsafe(no_mangle)]
extern "C" fn fingerprint() -> u32 {
    program::fingerprint()
}

/// Lets all programs have memory of their own behind the shared window from now on.
#[unsafe(no_mangle)]
extern "C" fn begin_behind() {
    trial();
    guest::memory::grow(guest::NOWHERE, 1, |size, _| {
        let missing = size as usize - core::arch::wasm32::memory_size::<0>();
        core::arch::wasm32::memory_grow::<0>(missing) != usize::MAX
    });
    guest::memory::allow(guest::FIRST_BEHIND..guest::NOWHERE, u8::MAX);
    guest::memory::begin_behind(guest::FIRST_BEHIND);
}

/// Lets all programs use far addresses for the data from now on. Each slot of [`program::far_slot`] has
/// another distance to it. The slots next to that have the same one, as in `linux::far`, and half of
/// the time, some of the data is there. Returns the address of the table.
#[unsafe(no_mangle)]
extern "C" fn begin_far(data: u32) -> u32 {
    // Far from the program, its data, and the heap here.
    let table = 0x0400_0000;
    guest::memory::begin_far(table);
    for number in 0..program::FAR_SLOTS {
        let first = program::far_slot(number);
        let inside = (number as u32 * 0x1357 & 0x3F0) << 16;
        // Addresses and places are always equally aligned.
        let across = (0x3000 + number as u32 / 2 % 5 * 0x1000).wrapping_neg();
        let start = (first * guest::SLOT_SIZE) as u32;
        let lower = start.wrapping_add(if number & 1 != 0 { across } else { inside });
        let distance = if guest::memory::has_places_behind() {
            guest::DISTANCE_BEHIND
        } else {
            data.wrapping_sub(lower)
        };
        for slot in first - 1..first + 2 {
            guest::memory::set_distance(slot * guest::SLOT_SIZE, distance);
        }
    }
    // The names of all shared data that a program can have here.
    for name in guest::NAMES.filter(|_| guest::memory::has_names()) {
        guest::memory::set_distance(name as u64 * guest::NAME + guest::SHARED as u64, 0);
    }
    table
}

/// The place of a far address, or 0.
#[unsafe(no_mangle)]
extern "C" fn place_of_far(address: u64) -> u32 {
    guest::memory::place_of_far(address).unwrap_or(0)
}

/// Lets all programs use other names for the shared data from now on.
#[unsafe(no_mangle)]
extern "C" fn begin_names() {
    guest::memory::begin_names();
}

/// Writes a random program to an address, and sets the registers and the data. See
/// `program/wild.rs`. Returns the number of instructions.
#[unsafe(no_mangle)]
extern "C" fn generate(seed: u64, code: u32, limit: u32, data: u32, shared: u32) -> u32 {
    let has_names = guest::memory::has_names();
    let program = program::generate(seed, code, limit as usize, data, shared, has_names);
    let cpu = &mut trial().cpu;
    *cpu = program.cpu;
    for (i, instruction) in program.code.iter().enumerate() {
        guest::memory::write(&cpu.control, code as u64 + 4 * i as u64, *instruction);
    }
    let mut random = random::Random::new(seed);
    for start in [data, shared].into_iter().filter(|start| *start != 0) {
        for offset in (0..program::DATA_SIZE).step_by(16) {
            let value = random.vector();
            if guest::memory::is_shared(start as u64) {
                guest::memory::write(&cpu.control, start as u64 + offset, value);
            } else {
                guest::memory::write_own(start as u64 + offset, value);
            }
        }
    }
    program.code.len() as u32
}

#[link(wasm_import_module = "host")]
unsafe extern "C" {
    fn log(text: *const u8, length: usize);
}

#[panic_handler]
fn panic(info: &core::panic::PanicInfo) -> ! {
    let text = alloc::format!("{info}");
    unsafe { log(text.as_ptr(), text.len()) };
    core::arch::wasm32::unreachable()
}
