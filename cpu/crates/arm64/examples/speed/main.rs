//! How many million instructions the interpreter runs in a second.
//!
//! ```text
//! cargo run --release -p arm64 --example speed      on this PC
//! node cpu/crates/arm64/examples/speed/wasm.mjs     in wasm, which is what counts
//! ```

use arm64::{Arm64, Cpu};
use guest::{Architecture, Exit, memory};
use std::time::Instant;

/// What programs.c compiles to. It begins with `start(to, from, n, program)`.
static PROGRAMS: &[u8] = include_bytes!("programs.bin");
/// The programs in programs.c, and how much each of them has to do.
const WORK: [(&str, u64); 7] = [
    ("integers", 200_000),
    ("memory", 200_000),
    ("sort", 10),
    ("calls", 20),
    ("text", 5_000),
    ("doubles", 100_000),
    ("lanes", 100_000),
];

const SIZE: usize = 1 << 20;
#[repr(align(65536))]
struct Guest(#[allow(dead_code)] [u8; SIZE]);
static mut GUEST: Guest = Guest([0; SIZE]);

/// The guest address of the memory above. In wasm, that is the address itself.
#[cfg(target_family = "wasm")]
fn guest() -> u64 {
    static ALLOWED: std::sync::Once = std::sync::Once::new();
    ALLOWED.call_once(memory::allow_everything);
    &raw mut GUEST as usize as u64
}
#[cfg(not(target_family = "wasm"))]
fn guest() -> u64 {
    // Nothing can be below this address.
    let start = guest::LOWEST as usize;
    memory::set_base((&raw mut GUEST).cast::<u8>().wrapping_sub(start));
    start as u64
}

/// Puts a program into guest memory, ready to run.
fn prepare(program: usize, work: u64) -> Cpu {
    let mut cpu = Cpu::default();
    let start = guest();
    let code = start + 0x1000;
    memory::write_bytes(&cpu.control, code, PROGRAMS);
    // `svc #0`, where the program returns to.
    memory::write(&cpu.control, start, 0xD400_0001u32);
    let (to, from) = (start + 0x1_0000, start + 0x2_0000);
    let mut number = 1u32;
    for i in 0..1024 {
        number ^= number << 13;
        number ^= number >> 17;
        number ^= number << 5;
        memory::write(&cpu.control, from + 4 * i, number);
        memory::write(&cpu.control, to + 4 * i, 0u32);
    }
    cpu.x[..4].copy_from_slice(&[to, from, work, program as u64]);
    cpu.x[30] = start;
    cpu.x[31] = start + SIZE as u64;
    cpu.control.pc = code;
    cpu
}

/// Runs a program to its end. Returns its result.
#[unsafe(no_mangle)]
extern "C" fn run(program: usize, work: u64) -> u64 {
    let mut cpu = prepare(program, work);
    loop {
        match Arm64::interpret(&mut cpu) {
            Exit::Lookup => {}
            Exit::Call => return cpu.x[0],
            exit => panic!("{exit:?} at {:x}", cpu.control.pc),
        }
    }
}

/// How many instructions that takes.
#[unsafe(no_mangle)]
extern "C" fn count(program: usize, work: u64) -> u64 {
    let mut cpu = prepare(program, work);
    let mut count = 1;
    while Arm64::step(&mut cpu) == Exit::Lookup {
        count += 1;
    }
    count
}

fn main() {
    for (program, (name, work)) in WORK.into_iter().enumerate() {
        let instructions = count(program, work);
        // Many short runs, and the best one counts, because other programs use the PC too.
        let begin = Instant::now();
        let mut best = f64::MAX;
        while begin.elapsed().as_secs() < 2 {
            let start = Instant::now();
            std::hint::black_box(run(program, work));
            best = best.min(start.elapsed().as_secs_f64());
        }
        println!(
            "{name:>10}: {:6.0} million instructions per second",
            instructions as f64 / best / 1e6
        );
    }
}
