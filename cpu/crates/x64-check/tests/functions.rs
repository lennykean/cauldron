//! Instructions whose results are only approximate. CPUs differ in the last bits, so these
//! compare with exact results, and allow the error that Intel's manual allows.

use guest::{Architecture, memory};
use x64::interpret::release;
use x64::x87::Extended;
use x64::{Cpu, X64};

/// Runs one instruction. Each test has its own place for it.
fn run(cpu: &mut Cpu, place: u64, code: &[u8]) {
    memory::write_bytes(&cpu.control, place, code);
    cpu.control.code_epoch += 1;
    cpu.control.pc = place;
    X64::step(cpu);
    assert_eq!(cpu.control.pc, place + code.len() as u64);
}

/// Sine, tangent, logarithm and so on: less than one unit in the last place, see volume 1,
/// "Transcendental Instruction Accuracy".
#[test]
fn functions_of_the_x87_unit() {
    x64_check::memory::reserve();
    let mut cpu = Cpu::default();
    let mut worst = Vec::<(&str, f64)>::new();
    for line in include_str!("../functions.txt").lines() {
        let parts: Vec<&str> = line.split(' ').collect();
        let [name, x, ref y @ .., sign, exponent, significand] = parts[..] else {
            panic!("{line}")
        };
        let second_byte = match name {
            "f2xm1" => 0xF0,
            "fyl2x" => 0xF1,
            "fptan" => 0xF2,
            "fpatan" => 0xF3,
            "fyl2xp1" => 0xF9,
            "fsin" => 0xFE,
            "fcos" => 0xFF,
            _ => panic!("{line}"),
        };
        cpu.x87.top = 0;
        cpu.x87.used = 1;
        cpu.x87.regs[0] = parse(x);
        if let [y] = y {
            cpu.x87.used = 3;
            cpu.x87.regs[1] = parse(y);
        }
        run(&mut cpu, 0x1_0000, &[0xD9, second_byte]);
        let result = cpu.x87.regs[y.len()];

        let exponent = exponent.parse::<i32>().unwrap();
        let significand = u128::from_str_radix(significand, 16).unwrap() as i128;
        assert_eq!(result.exponent >> 15 != 0, sign == "-", "{line}: {result:x?}");
        // In 1 / 2^32 units of the last place.
        let distance = (result.exponent & 0x7FFF) as i32 - 16383 - exponent;
        assert!(distance.abs() <= 1, "{line}: {result:x?}");
        let ours = (result.significand as i128) << (32 + distance + 1) >> 1;
        let error = (ours - significand).unsigned_abs() as f64 / (1u64 << 32) as f64;
        assert!(error < 1.0, "{line}: {result:x?} is wrong by {error}");
        match worst.iter_mut().find(|entry| entry.0 == name) {
            Some(entry) => entry.1 = entry.1.max(error),
            None => worst.push((name, error)),
        }
    }
    println!("The largest errors, in units of the last place: {worst:.3?}");
    assert_eq!(worst.len(), 7);
    release(&mut cpu);
}

fn parse(digits: &str) -> Extended {
    let bits = u128::from_str_radix(digits, 16).unwrap();
    Extended { significand: bits as u64, exponent: (bits >> 64) as u16 }
}

/// `rcpps` and `rsqrtps`: a relative error of 1.5 / 2^12.
#[test]
fn estimates() {
    x64_check::memory::reserve();
    let mut cpu = Cpu::default();
    let mut bits = 0x9E37_79B9u32;
    for _ in 0..20_000 {
        // All sizes, but no results that are too small to be ordinary numbers.
        bits = bits.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let lanes = [0, 1, 2, 3].map(|n| {
            let bits = bits.rotate_left(8 * n) & 0x7FFF_FFFF;
            f32::from_bits(bits.clamp(0x0080_0000, 0x7E00_0000))
        });
        for (code, is_root) in [(0x53, false), (0x52, true)] {
            let operand =
                lanes.iter().rev().fold(0, |all, lane| all << 32 | lane.to_bits() as u128);
            cpu.xmm[1] = operand;
            run(&mut cpu, 0x2_0000, &[0x0F, code, 0xC1]);
            for (n, lane) in lanes.iter().enumerate() {
                let result = f32::from_bits((cpu.xmm[0] >> (32 * n)) as u32) as f64;
                let exact = if is_root { 1.0 / (*lane as f64).sqrt() } else { 1.0 / *lane as f64 };
                let error = ((result - exact) / exact).abs();
                assert!(error <= 1.5 / 4096.0, "{code:x} of {lane}: {result}, not {exact}");
            }
        }
    }
    release(&mut cpu);
}
