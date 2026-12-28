//! Writes down what the CPU of this PC did, for `cpu/test/translate/replay.mjs`. It repeats
//! the tests in wasm, with the interpreter and as translated code.
//!
//! `RECORD=file` turns it on. The file is a list of records, all numbers little-endian:
//!
//! ```text
//! 0 length of the record u32    4 kind u8 (0 name, 1 test)    5 number of instructions u8
//! 6 result u8 (`Exit`)          7 address u8 (see below)      8 number of the class u32
//! 12 register u32              16 window u64                 24 address in the window u64
//! ```
//!
//! Byte 7 says where the first instruction gets its address from: 0 if it has none, 1 from the
//! register in byte 12, 2 if the address is part of the instruction, and 3 if it jumps to the
//! address in the register.
//!
//! A name follows directly. A test goes on with 8 instructions of 32 bits, and four numbers
//! of 64 bits: which blocks of the CPU state differ from the last test, which ones the test
//! changes, and the same for the memory. Then come these blocks, with 16 bytes each.

use arm64::Cpu;
use guest::Exit;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::{Mutex, OnceLock};

/// The state without the unused bytes at its end.
type Blocks = [u128; 55];

/// Where the first instruction accesses memory.
#[derive(Clone, Copy)]
pub enum Address {
    None,
    /// The number of the register, and the address in it.
    Register(usize, usize),
    Literal(usize),
    /// The register that it jumps to.
    Jump(usize),
}

pub struct Test<'a> {
    pub class: &'static str,
    pub instructions: &'a [u32],
    pub before: &'a Cpu,
    pub after: &'a Cpu,
    pub result: Exit,
    pub window: usize,
    pub address: Address,
    /// What is around this address, before and after.
    pub memory: [[u128; 16]; 2],
}

struct Recorder {
    file: BufWriter<File>,
    classes: HashMap<&'static str, u32>,
    state: Blocks,
    memory: [u128; 16],
}

fn recorder() -> Option<&'static Mutex<Recorder>> {
    static RECORDER: OnceLock<Option<Mutex<Recorder>>> = OnceLock::new();
    RECORDER
        .get_or_init(|| {
            let path = std::env::var_os("RECORD")?;
            let file = File::options().write(true).create(true).open(path).unwrap();
            Some(Mutex::new(Recorder {
                file: BufWriter::with_capacity(1 << 20, file),
                classes: HashMap::new(),
                state: [0; 55],
                memory: [0; 16],
            }))
        })
        .as_ref()
}

pub fn record(test: Test) {
    let Some(recorder) = recorder() else { return };
    recorder.lock().unwrap().write(test);
}

/// The end of a class. Nothing is flushed when the process ends.
pub fn flush() {
    if let Some(recorder) = recorder() {
        recorder.lock().unwrap().file.flush().unwrap();
    }
}

fn blocks(cpu: &Cpu) -> Blocks {
    unsafe { (&raw const *cpu).cast::<Blocks>().read() }
}

/// Which blocks differ, one bit for each.
fn changed(before: &[u128], after: &[u128]) -> u64 {
    before.iter().zip(after).rev().fold(0, |mask, (a, b)| mask << 1 | (a != b) as u64)
}

impl Recorder {
    fn write(&mut self, test: Test) {
        let count = self.classes.len() as u32;
        let class = *self.classes.entry(test.class).or_insert(count);
        if class == count {
            let mut name = test.class.as_bytes().to_vec();
            name.resize(name.len().next_multiple_of(16), 0);
            self.header([0; 4], [class, 0], [0, 0], name.len());
            self.file.write_all(&name).unwrap();
        }
        let (before, after) = (blocks(test.before), blocks(test.after));
        let (kind_of_address, register, address) = match test.address {
            Address::None => (0, 0, 0),
            Address::Register(register, address) => (1, register, address),
            Address::Literal(address) => (2, 0, address),
            Address::Jump(register) => (3, register, 0),
        };
        let [old, new] = test.memory;
        let mut instructions = [0; 8];
        instructions[..test.instructions.len()].copy_from_slice(test.instructions);
        let parts: [(&[u128], &[u128]); 4] =
            [(&self.state, &before), (&before, &after), (&self.memory, &old), (&old, &new)];
        let masks = parts.map(|(from, to)| changed(from, to));
        let mut body: Vec<u128> = Vec::new();
        for ((_, to), mask) in parts.iter().zip(masks) {
            body.extend(to.iter().enumerate().filter(|(i, _)| mask >> i & 1 != 0).map(|(_, b)| b));
        }
        let length = 32 + 32 + 16 * body.len();
        let kinds = [1, test.instructions.len() as u8, test.result as u8, kind_of_address];
        self.header(kinds, [class, register as u32], [test.window, address], length);
        instructions.iter().for_each(|i| self.file.write_all(&i.to_le_bytes()).unwrap());
        masks.iter().for_each(|mask| self.file.write_all(&mask.to_le_bytes()).unwrap());
        body.iter().for_each(|block| self.file.write_all(&block.to_le_bytes()).unwrap());
        self.state = before;
        self.memory = old;
    }

    fn header(&mut self, kinds: [u8; 4], numbers: [u32; 2], places: [usize; 2], length: usize) {
        self.file.write_all(&(32 + length as u32).to_le_bytes()).unwrap();
        self.file.write_all(&kinds).unwrap();
        numbers.iter().for_each(|n| self.file.write_all(&n.to_le_bytes()).unwrap());
        places.iter().for_each(|p| self.file.write_all(&(*p as u64).to_le_bytes()).unwrap());
    }
}
