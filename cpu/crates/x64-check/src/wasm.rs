//! What JavaScript needs to run the comparison as WebAssembly. See `wasm.mjs`.

use crate::class::CLASSES;
use crate::fex;
use crate::ours::Ours;
use crate::record::{self, Record};

/// Has to be called before everything else.
#[unsafe(no_mangle)]
extern "C" fn start() {
    guest::memory::allow_everything();
}

/// Room for a record.
#[unsafe(no_mangle)]
extern "C" fn reserve(length: usize) -> *mut u8 {
    Vec::leak(vec![0; length]).as_mut_ptr()
}

/// Returns how many instructions of a class are wrong.
#[unsafe(no_mangle)]
extern "C" fn check(class: usize, record: *const u8, length: usize, is_short: bool) -> usize {
    let bytes = unsafe { std::slice::from_raw_parts(record, length) };
    Record::from_bytes(bytes).check(&CLASSES[class], is_short).len()
}

/// Returns bytes to JavaScript, with their number in front.
fn give(content: &[u8]) -> *const u8 {
    let mut bytes = content.len().to_le_bytes().to_vec();
    bytes.extend(content);
    bytes.leak().as_ptr()
}

/// What `explain` in `main.rs` reads.
#[unsafe(no_mangle)]
extern "C" fn states(class: usize, record: *const u8, length: usize, number: usize) -> *const u8 {
    let bytes = unsafe { std::slice::from_raw_parts(record, length) };
    let record = Record::from_bytes(bytes);
    give(&record::states(&CLASSES[class], &record, number, &mut Ours::new()))
}

/// Runs the tests of FEX-Emu. Returns the mistakes as lines of text.
#[unsafe(no_mangle)]
extern "C" fn check_fex(text: *const u8, length: usize) -> *const u8 {
    let bytes = unsafe { std::slice::from_raw_parts(text, length) };
    let mut mistakes = String::new();
    let tests = fex::parse(std::str::from_utf8(bytes).unwrap());
    for test in tests.iter().filter(|test| !test.needs_more_memory()) {
        for mistake in test.run() {
            mistakes += &format!("{}: {mistake}\n", test.name);
        }
    }
    give(mistakes.as_bytes())
}

/// The name of a class, one byte after the other. 0 behind the end.
#[unsafe(no_mangle)]
extern "C" fn class_name(class: usize, at: usize) -> u8 {
    CLASSES.get(class).and_then(|class| class.name.as_bytes().get(at)).copied().unwrap_or(0)
}
