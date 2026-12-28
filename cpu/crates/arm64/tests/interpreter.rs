//! What cannot be compared with the CPU of a PC: exits, the check-in flag, registers that
//! only exist here, and that nothing changes when an access fails.
#![cfg(unix)]

use arm64::{Arm64, Cpu, state::NO_EXCLUSIVE};
use guest::{Architecture, Exit, memory};
use std::sync::OnceLock;

/// Code is here, and memory for the tests behind it. Each test has 64 KB of its own.
fn place() -> u64 {
    places(1)
}

/// The same, but this many times 64 KB.
fn places(count: u64) -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static BASE: OnceLock<()> = OnceLock::new();
    static NEXT: AtomicU64 = AtomicU64::new(0x1_0000);
    BASE.get_or_init(|| {
        let flags = libc::MAP_PRIVATE | libc::MAP_ANON | libc::MAP_NORESERVE;
        let access = libc::PROT_READ | libc::PROT_WRITE;
        let base = unsafe { libc::mmap(std::ptr::null_mut(), 4 << 30, access, flags, -1, 0) };
        assert!(base != libc::MAP_FAILED);
        memory::set_base(base.cast());
    });
    NEXT.fetch_add(count * 0x1_0000, Ordering::Relaxed)
}

#[test]
fn code_begins_at_multiples_of_4() {
    for run in [Arm64::step, Arm64::interpret] {
        let mut cpu = cpu(&[NOP, NOP, NOP]);
        cpu.control.pc += 2;
        let start = cpu.control.pc;
        assert_eq!(run(&mut cpu), Exit::Undefined);
        assert_eq!(cpu.control.pc, start);
    }
}

/// A CPU that is about to run these instructions.
fn cpu(instructions: &[u32]) -> Cpu {
    let mut cpu = Cpu::default();
    cpu.control.pc = place();
    for (i, instruction) in instructions.iter().enumerate() {
        memory::write(&cpu.control, cpu.control.pc + 4 * i as u64, *instruction);
    }
    cpu
}

const NOP: u32 = 0xD503_201F;
const SVC_7: u32 = 0xD400_00E1;
const BRK_7: u32 = 0xD420_00E0;
const UDF: u32 = 0;

#[test]
fn a_call_ends_behind_the_instruction() {
    for run in [Arm64::step, Arm64::interpret] {
        let mut cpu = cpu(&[SVC_7]);
        let start = cpu.control.pc;
        assert_eq!(run(&mut cpu), Exit::Call);
        assert_eq!((cpu.control.pc, cpu.control.exit_info), (start + 4, 7));
        assert_eq!(cpu.control.pc - Arm64::CALL_LENGTH, start);
    }
}

#[test]
fn breakpoints_and_undefined_instructions_end_at_the_instruction() {
    for run in [Arm64::step, Arm64::interpret] {
        let mut cpu = cpu(&[BRK_7]);
        let start = cpu.control.pc;
        assert_eq!(run(&mut cpu), Exit::Break);
        assert_eq!((cpu.control.pc, cpu.control.exit_info), (start, 7));
    }
    let mut cpu = cpu(&[NOP, NOP, UDF]);
    let start = cpu.control.pc;
    assert_eq!(Arm64::interpret(&mut cpu), Exit::Undefined);
    assert_eq!(cpu.control.pc, start + 8);
}

#[test]
fn a_program_says_when_it_has_changed_code() {
    // dc cvau, x0; dsb ish; ic ivau, x0; dsb ish; isb
    let mut cpu = cpu(&[0xD50B_7B20, 0xD503_3B9F, 0xD50B_7520, 0xD503_3B9F, 0xD503_3FDF, SVC_7]);
    let start = cpu.control.pc;
    cpu.x[0] = 0x1234;
    assert_eq!(Arm64::interpret(&mut cpu), Exit::CodeChanged);
    assert_eq!((cpu.control.pc, cpu.control.exit_info), (start + 12, 0x1234));
    assert_eq!(Arm64::interpret(&mut cpu), Exit::Call);
}

#[test]
fn it_stops_after_each_jump() {
    let jumps = [
        0x1400_0002, // b +8
        0x9400_0002, // bl +8
        0x5400_0041, // b.ne +8
        0xB500_0040, // cbnz x0, +8
        0x3700_0040, // tbnz w0, #0, +8
        0xD61F_0020, // br x1
        0xD63F_0020, // blr x1
        0xD65F_0020, // ret x1
    ];
    for jump in jumps {
        let mut cpu = cpu(&[NOP, jump, NOP, NOP]);
        let start = cpu.control.pc;
        cpu.x[0] = 1;
        cpu.x[1] = start + 12;
        assert_eq!(Arm64::interpret(&mut cpu), Exit::Lookup, "{jump:08x}");
        assert_eq!(cpu.control.pc, start + 12, "{jump:08x}");
    }
    // b.eq +8, which does not jump.
    let mut cpu = cpu(&[0x5400_0040, SVC_7]);
    assert_eq!(Arm64::interpret(&mut cpu), Exit::Call);
}

#[test]
fn jumps_can_be_far() {
    // The longest jumps in both directions: 128 MB with `b`, 1 MB with `cbz`.
    for (jump, distance) in [
        (0x15FF_FFFFu32, (1 << 27) - 4),
        (0x1600_0000, -(1i64 << 27)),
        (0xB47F_FFFF, (1 << 20) - 4),
        (0xB480_001F, -(1i64 << 20)),
    ] {
        let mut cpu = Cpu::default();
        let start = 0x4000_0000 + place();
        cpu.control.pc = start;
        memory::write(&cpu.control, start, jump);
        assert_eq!(Arm64::interpret(&mut cpu), Exit::Lookup);
        assert_eq!(cpu.control.pc as i64 - start as i64, distance);
    }
}

/// The fast loop leaves everything to `step` that is not simply in the process's own memory.
/// Here the shared window is ordinary memory, so only the result can be wrong.
#[test]
fn code_and_data_can_be_in_the_shared_window() {
    // ldr x0, [x1], #8; ldp x2, x3, [x1]; stp x3, x2, [x1, #16]!; str x0, [x1, x4]; b +8
    let code = [0xF840_8420u32, 0xA940_0C22, 0xA981_0823, 0xF824_6820, 0x1400_0002];
    for (code_at, data_at) in [(0, 0), (0, SHARED), (SHARED, 0), (SHARED, SHARED), (END, SHARED)] {
        let mut cpu = Cpu::default();
        let (start, data) = (code_at + place(), data_at + place());
        // One case begins in the process's own memory, and ends in the window.
        let start = if code_at == END { SHARED - 8 } else { start };
        for (i, instruction) in code.iter().enumerate() {
            memory::write(&cpu.control, start + 4 * i as u64, *instruction);
        }
        (0..3).for_each(|i| memory::write(&cpu.control, data + 8 * i, 100 + i));
        cpu.control.pc = start;
        cpu.x[1] = data;
        cpu.x[4] = 16;
        assert_eq!(Arm64::interpret(&mut cpu), Exit::Lookup);
        assert_eq!(cpu.control.pc, start + 24);
        assert_eq!(cpu.x[..4], [100, data + 24, 101, 102]);
        let after: Vec<u64> = (3..6).map(|i| memory::read(&cpu.control, data + 8 * i)).collect();
        assert_eq!(after, [102, 101, 100]);
    }
}
const SHARED: u64 = guest::SHARED as u64;
/// Stands for the end of the process's own memory.
const END: u64 = 1;

/// Linux's own names for what the CPU can do.
#[test]
#[cfg(target_os = "linux")]
fn feature_bits() {
    use arm64::interpret::system::hwcap;
    let pairs = [
        (hwcap::FP, libc::HWCAP_FP),
        (hwcap::ASIMD, libc::HWCAP_ASIMD),
        (hwcap::CRC32, libc::HWCAP_CRC32),
        (hwcap::ATOMICS, libc::HWCAP_ATOMICS),
        (hwcap::CPUID, libc::HWCAP_CPUID),
        (hwcap::ASIMDRDM, libc::HWCAP_ASIMDRDM),
        (hwcap::ASIMDDP, libc::HWCAP_ASIMDDP),
        (hwcap::LRCPC, libc::HWCAP_LRCPC),
        (hwcap::FLAGM, libc::HWCAP_FLAGM),
    ];
    pairs.iter().for_each(|(ours, theirs)| assert_eq!(ours, theirs));
}

#[test]
fn a_thread_notices_its_flag_when_it_jumps_back() {
    for (jump, target, exit) in [
        (0x1400_0000u32, 4, Exit::Interrupt), // b .
        (0x17FF_FFFF, 0, Exit::Interrupt),    // b -4
        (0xD61F_0020, 0, Exit::Interrupt),    // br x1
        (0x1400_0002, 12, Exit::Lookup),      // b +8
    ] {
        let mut cpu = cpu(&[NOP, jump]);
        let start = cpu.control.pc;
        cpu.x[1] = start;
        let flag = start + 0x1000;
        cpu.control.flag = flag as u32;
        assert_eq!(Arm64::interpret(&mut cpu), Exit::Lookup, "{jump:08x}");
        cpu.control.pc = start;
        memory::write(&cpu.control, flag, 1u32);
        assert_eq!(Arm64::interpret(&mut cpu), exit, "{jump:08x}");
        // It has jumped, and can simply go on there.
        assert_eq!(cpu.control.pc, start + target, "{jump:08x}");
    }
}

#[test]
fn system_registers() {
    // mrs x0, NAME
    let read = |cpu: &mut Cpu, op1: u32, n: u32, m: u32, op2: u32| {
        let instruction = 0xD538_0000 | op1 << 16 | n << 12 | m << 8 | op2 << 5;
        memory::write(&cpu.control, cpu.control.pc, instruction);
        let exit = Arm64::step(cpu);
        cpu.control.pc -= if exit == Exit::Lookup { 4 } else { 0 };
        (exit == Exit::Lookup).then_some(cpu.x[0])
    };
    let mut cpu = cpu(&[]);
    let cpu = &mut cpu;
    cpu.tpidr = 0x1234_5678_9ABC;
    assert_eq!(read(cpu, 3, 13, 0, 2), Some(0x1234_5678_9ABC));
    assert_eq!(read(cpu, 3, 13, 0, 3), Some(0), "TPIDRRO_EL0");
    // Lines of 2^4 words, and a block of 2^4 words for `dc zva`.
    let cache_type = read(cpu, 3, 0, 0, 1).unwrap();
    assert_eq!((cache_type & 15, cache_type >> 16 & 15), (4, 4));
    assert_eq!((cache_type >> 28 & 1, cache_type >> 29 & 1), (1, 0), "Only `ic` is necessary.");
    assert_eq!(read(cpu, 3, 0, 0, 7), Some(4));
    assert_eq!(read(cpu, 3, 14, 0, 0), Some(1_000_000_000));
    // The physical counter is not for programs, and neither is the exception level.
    assert_eq!(read(cpu, 3, 14, 0, 1), None);
    assert_eq!(read(cpu, 0, 4, 2, 2), None);
    // Linux answers for the registers that describe the CPU.
    for m in 0..16 {
        for op2 in 0..8 {
            let expected = match (m, op2) {
                (0, 0) => Some(arm64::interpret::system::MIDR),
                (0, 5) => Some(1 << 31),
                (0, 6) => Some(0),
                (0 | 1 | 8.., _) => None,
                // CRC32, atomic instructions, FlagM.
                (6, 0) => Some(1 << 16 | 2 << 20 | 1 << 28 | 1 << 44 | 1 << 52),
                // LDAPR
                (6, 1) => Some(1 << 20),
                // Only 64 bits.
                (4, 0) => Some(0x11),
                _ => Some(0),
            };
            assert_eq!(read(cpu, 0, 0, m, op2), expected, "ID register {m} {op2}");
        }
    }

    // msr tpidr_el0, x0
    cpu.x[0] = 77;
    memory::write(&cpu.control, cpu.control.pc, 0xD51B_D040u32);
    assert_eq!(Arm64::step(cpu), Exit::Lookup);
    assert_eq!(cpu.tpidr, 77);
}

#[test]
fn the_counter_is_the_clock() {
    let mut cpu = cpu(&[0xD53B_E040]); // mrs x0, cntvct_el0
    arm64::set_clock(|| 123_456_789);
    assert_eq!(Arm64::step(&mut cpu), Exit::Lookup);
    assert_eq!(cpu.x[0], 123_456_789);
}

#[test]
fn an_exclusive_store_notices_a_change() {
    // ldxr x0, [x1]; add x2, x0, #1; stxr w3, x2, [x1]; stxr w4, x2, [x1]
    let code = [0xC85F_7C20, 0x9100_0402, 0xC803_7C22, 0xC804_7C22];
    for is_changed in [false, true] {
        let mut cpu = cpu(&code);
        let counter = cpu.control.pc + 0x1000;
        cpu.x[1] = counter;
        memory::write(&cpu.control, counter, 41u64);
        Arm64::step(&mut cpu);
        assert_eq!((cpu.x[0], cpu.exclusive_address, cpu.exclusive_value), (41, counter, 41));
        if is_changed {
            memory::write(&cpu.control, counter, 50u64);
        }
        for _ in 0..3 {
            assert_eq!(Arm64::step(&mut cpu), Exit::Lookup);
        }
        let value: u64 = memory::read(&cpu.control, counter);
        assert_eq!((cpu.x[3], value), if is_changed { (1, 50) } else { (0, 42) });
        assert_eq!((cpu.x[4], cpu.exclusive_address), (1, NO_EXCLUSIVE), "Only one store.");
    }
}

/// Threads that count with each kind of atomic instruction. Not one may get lost.
#[test]
fn atomic_instructions_are_atomic() {
    let loops: [(&str, &[u32]); 5] = [
        // 1: ldxr x0, [x1]; add x0, x0, #1; stxr w3, x0, [x1]; cbnz w3, 1b
        ("ldxr", &[0xC85F_7C20, 0x9100_0400, 0xC803_7C20, 0x35FF_FFA3]),
        // 1: ldxp x0, x4, [x1]; add x0, x0, #1; add x4, x4, #1; stxp w3, x0, x4, [x1]; cbnz w3, 1b
        ("ldxp", &[0xC87F_1020, 0x9100_0400, 0x9100_0484, 0xC823_1020, 0x35FF_FF83]),
        // ldadd x5, x0, [x1]
        ("ldadd", &[0xF825_0020]),
        // 1: ldr x0, [x1]; mov x6, x0; add x7, x0, #1; cas x0, x7, [x1]; cmp x0, x6; b.ne 1b
        ("cas", &[0xF940_0020, 0xAA00_03E6, 0x9100_0407, 0xC8A0_7C27, 0xEB06_001F, 0x54FF_FF61]),
        // 1: ldp x6, x7, [x1]; mov x8, x6; mov x9, x7; add x10, x6, #1; add x11, x7, #1;
        //    casp x6, x7, x10, x11, [x1]; cmp x6, x8; ccmp x7, x9, #0, eq; b.ne 1b
        (
            "casp",
            &[
                0xA940_1C26,
                0xAA06_03E8,
                0xAA07_03E9,
                0x9100_04CA,
                0x9100_04EB,
                0x4826_7C2A,
                0xEB08_00DF,
                0xFA49_00E0,
                0x54FF_FF01,
            ],
        ),
    ];
    const THREADS: u64 = 4;
    const TIMES: u64 = 20_000;
    for (name, body) in loops {
        // subs x2, x2, #1; b.ne start; svc
        let distance = -(body.len() as i32 + 1) as u32 & 0x7_FFFF;
        let code = [body, &[0xF100_0442, 0x5400_0001 | distance << 5, SVC_7]].concat();
        let cpu = cpu(&code);
        let counter = cpu.control.pc + 0x1000;
        std::thread::scope(|threads| {
            for _ in 0..THREADS {
                threads.spawn(|| {
                    let mut cpu = cpu;
                    cpu.x[1] = counter;
                    cpu.x[2] = TIMES;
                    cpu.x[5] = 1;
                    while Arm64::interpret(&mut cpu) != Exit::Call {}
                });
            }
        });
        let value: u64 = memory::read(&cpu.control, counter);
        assert_eq!(value, THREADS * TIMES, "{name}");
        let is_pair = matches!(name, "ldxp" | "casp");
        let second: u64 = memory::read(&cpu.control, counter + 8);
        assert_eq!(second, if is_pair { THREADS * TIMES } else { 0 }, "{name}");
    }
}

/// All forms of loads and stores, as in the manual: `x` is any bit, and `n` the base register.
/// The registers that are loaded or stored are fixed, so that they are not the base.
const ACCESSES: [&str; 14] = [
    "xx 111 0 01 xx xxxxxxxxxxxx nnnnn 00011", // ldr x3, [n, #8]
    "xx 111 0 00 xx 0 xxxxxxxxx xx nnnnn 00011", // ldr x3, [n], #8 and others
    "xx 111 0 00 xx 1 00100 xxx x 10 nnnnn 00011", // ldr x3, [n, x4, lsl #3]
    "x0 111 0 00 xx 1 00100 xxx x 10 nnnnn 00011", // the same, more often as existing ones
    "xx 111 0 00 xx 1 00101 x xxx 00 nnnnn 00011", // ldadd x5, x3, [n]
    "xx 101 0 0 xx x xxxxxxx 00110 nnnnn 00011", // ldp x3, x6, [n, #16]
    "xx 011 0 00 0000000001000000000 00011",   // ldr x3, pc + 2048
    "xx 001000 x x x 00100 x xxxxx nnnnn 00110", // ldxr, ldar, cas, casp
    "xx 111 1 01 xx xxxxxxxxxxxx nnnnn 00011", // ldr q3, [n, #16]
    "xx 111 1 00 xx 0 xxxxxxxxx xx nnnnn 00011", // ldr q3, [n], #16 and others
    "xx 111 1 00 xx 1 00100 xxx x 10 nnnnn 00011", // ldr q3, [n, x4]
    "xx 101 1 0 xx x xxxxxxx 00110 nnnnn 00011", // ldp q3, q6, [n, #32]
    "xx 011 1 00 0000000001000000000 00011",   // ldr q3, pc + 2048
    "0x 001100 x x 0 00000 xxxxxx nnnnn 00011", // ld1 to ld4
];

/// Also with one lane, and `dc zva`.
const OTHER_ACCESSES: [&str; 3] = [
    "0x 001101 0 x x 00000 xxxxxx nnnnn 00011", // ld1 {v3.s}[1], [n]
    "0x 001101 1 x x 11111 xxxxxx nnnnn 00011", // ld1 {v3.s}[1], [n], #4
    "11010101000 01 011 0111 0100 001 nnnnn",   // dc zva, n
];

/// `data_range` has to name exactly the bytes that an instruction uses. So the bytes around
/// them must not make any difference, and each byte in the range has to make one.
#[test]
fn it_knows_which_memory_a_failed_access_was_about() {
    /// How much around the range to look at.
    const AROUND: u64 = 256;
    let mut state = 1u64;
    let mut random = move || {
        state = state.wrapping_mul(0x5851_F42D_4C95_7F2D).wrapping_add(0x1405_7B7E_F767_814F);
        (state >> 32) as u32
    };
    let mut start = Cpu::default();
    start.x.iter_mut().for_each(|x| *x = (random() as u64) << 32 | random() as u64);
    start.v.iter_mut().for_each(|v| *v = (0..4).fold(0, |v, _| v << 32 | random() as u128));
    // The largest offset is 64 KB.
    start.control.pc = places(4);
    let middle = start.control.pc + 0x2_0000;
    // The base is one of these, and the index is x4.
    (start.x[1], start.x[31], start.x[4]) = (middle, middle, 0x310);

    for pattern in ACCESSES.iter().chain(&OTHER_ACCESSES) {
        let pattern: Vec<char> = pattern.chars().filter(|c| *c != ' ').collect();
        assert_eq!(pattern.len(), 32);
        let mut found = 0;
        for _ in 0..1500 {
            let mut base = [0b00001, 0b11111][random() as usize & 1];
            let i = pattern.iter().fold(0, |i, bit| {
                let bit = match bit {
                    'n' => {
                        base <<= 1;
                        base >> 5 & 1
                    }
                    'x' => random() & 1,
                    fixed => fixed.to_digit(2).unwrap(),
                };
                i << 1 | bit
            });
            // A hint for the cache does not count.
            let Some((address, length)) = arm64::access(&start, i) else { continue };
            let range = address..address + length;
            // This is about address 0.
            if i == 0xD50B_743F {
                assert_eq!(range, 0..64);
                continue;
            }
            let low = range.start - AROUND;
            let size = (range.end + AROUND - low) as usize;
            let inside = AROUND as usize..size - AROUND as usize;
            // Runs it with this memory. Returns everything that is different afterwards.
            let run = |memory: &[u8]| {
                let mut cpu = start;
                memory::write_bytes(&cpu.control, low, memory);
                memory::write(&cpu.control, cpu.control.pc, i);
                let exit = Arm64::step(&mut cpu);
                let mut after = vec![0; size];
                memory::read_bytes(&cpu.control, low, &mut after);
                (exit == Exit::Lookup).then(|| (format!("{cpu:?}"), after))
            };

            let before: Vec<u8> = (0..size).map(|_| random() as u8).collect();
            let Some((normal, after)) = run(&before) else { continue };
            found += 1;
            let mut around = before.clone();
            around[..inside.start].iter_mut().for_each(|byte| *byte ^= 0xFF);
            around[inside.end..].iter_mut().for_each(|byte| *byte ^= 0xFF);
            let (same, after_around) = run(&around).unwrap();
            assert_eq!(normal, same, "{i:08x} reads more than {range:x?}");
            assert_eq!(after_around[..inside.start], around[..inside.start], "{i:08x}");
            assert_eq!(after_around[inside.end..], around[inside.end..], "{i:08x}");

            // A hint for the cache does nothing, and neither does an exclusive store without a
            // load before it.
            let is_hint = i >> 24 == 0xD8 || (i >> 25 == 0xF8 >> 1 && i >> 22 & 3 == 2);
            let is_exclusive_store =
                i >> 22 & 0xFF == 0b0010_0000 && i >> 21 & (i >> 31 ^ 1) & 1 == 0;
            if is_hint || is_exclusive_store {
                continue;
            }
            for at in inside {
                let mut other = before.clone();
                other[at] ^= 0xFF;
                let (changed, after_other) = run(&other).unwrap();
                let is_used = changed != normal || after_other[at] == after[at];
                assert!(is_used, "{i:08x} does not use byte {at} of {low:x} in {range:x?}");
            }
        }
        assert!(found >= 50, "Only {found} instructions exist for {pattern:?}");
    }
}
