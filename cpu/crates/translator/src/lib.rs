//! The translator as a module of its own, without a program. The machine gives it code that it has
//! read from a file, and gets a wasm module that the programs of all containers can use. See
//! "Reusing translated code" in docs/machine.md, and machine/src/translator.ts.
//!
//! It must not panic, whatever the code and the addresses are: they come from programs.
#![cfg(target_family = "wasm")]

use arm64::Arm64;
use std::cell::RefCell;
use translate::{Flow, Options, Seen, Source, Translate, Translator};

/// The processors, as in ELF files.
const AARCH64: u32 = 183;

/// A module with more instructions than this gets no further regions.
const MAX_INSTRUCTIONS: usize = 1 << 20;

/// What JavaScript fills in before it calls [`translate`].
#[derive(Default)]
struct Input {
    code: Vec<u8>,
    targets: Vec<u32>,
    /// Where programs have been. Everything else stays out of the regions, which makes them a
    /// lot smaller.
    seen: Vec<u32>,
}

/// Where the results are: the module and the addresses of its regions, both with their lengths.
type Output = [usize; 4];

thread_local! {
    static INPUT: RefCell<Input> = RefCell::default();
    static ARM64: RefCell<Translator<Arm64>> = RefCell::default();
    static OUTPUT: RefCell<Output> = RefCell::default();
}

/// Returns where the code has to go.
#[unsafe(no_mangle)]
extern "C" fn reserve_code(length: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|input| resize(&mut input.code, length))
}

/// Returns where the addresses have to go.
#[unsafe(no_mangle)]
extern "C" fn reserve_targets(count: usize) -> *mut u32 {
    INPUT.with_borrow_mut(|input| resize(&mut input.targets, count))
}

/// Returns where the addresses have to go that programs have reached.
#[unsafe(no_mangle)]
extern "C" fn reserve_seen(count: usize) -> *mut u32 {
    INPUT.with_borrow_mut(|input| resize(&mut input.seen, count))
}

fn resize<T: Clone + Default>(buffer: &mut Vec<T>, count: usize) -> *mut T {
    buffer.clear();
    buffer.resize(count, T::default());
    buffer.as_mut_ptr()
}

/// Translates the code, which programs have at the address `start`. The first `always` targets get
/// a region of their own. Returns an [`Output`], or null for a processor that it does not know.
#[unsafe(no_mangle)]
extern "C" fn translate(
    machine: u32,
    start: u32,
    always: usize,
    memory_mode: u32,
) -> *const Output {
    match machine {
        AARCH64 => ARM64.with_borrow_mut(|translator| run(translator, start, always, memory_mode)),
        _ => std::ptr::null(),
    }
}

fn run<A: Translate>(
    translator: &mut Translator<A>,
    start: u32,
    always: usize,
    memory_mode: u32,
) -> *const Output {
    INPUT.with_borrow_mut(|Input { code, targets, seen: addresses }| {
        let source = Source::bytes(start, code);
        let mut seen = Seen::new();
        addresses.iter().for_each(|pc| seen.insert(*pc));
        // What begins with an instruction for the interpreter is not worth it. Such code often has
        // more of them, or is not code at all.
        let is_good = |pc: &u32| source.contains(*pc) && A::decode(&source, *pc).flow != Flow::Step;
        let always = targets[..always.min(targets.len())].iter().filter(|pc| is_good(pc)).count();
        targets.retain(is_good);
        let (seen, most) = (Some(&seen), Some(MAX_INSTRUCTIONS));
        let options = Options { memory_mode, always, seen, most, ..Options::default() };
        let module = translator.translate(&source, targets, &options);
        let (module, length) = (module.as_ptr() as usize, module.len());
        let entries = translator.entries();
        OUTPUT.set([module, length, entries.as_ptr() as usize, entries.len()]);
    });
    OUTPUT.with_borrow(|output| output as *const Output)
}
