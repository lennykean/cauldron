//! Counts lines, words and bytes, of its input or of what another program writes:
//! `rust-count` or `rust-count /bin/echo some words`.
//!
//! Tests the Rust bindings, without the standard library.
#![no_std]
#![no_main]

use core::fmt::{self, Write};
use wosix::{SpawnAction, SpawnOptions};

struct Output;

impl Write for Output {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        let mut left = text.as_bytes();
        while !left.is_empty() {
            let count = unsafe { wosix::write(1, left.as_ptr(), left.len() as u32) };
            if count < 0 {
                return Err(fmt::Error);
            }
            left = &left[count as usize..];
        }
        Ok(())
    }
}

fn string(bytes: &[u8]) -> wosix::String {
    wosix::String { ptr: bytes.as_ptr(), len: bytes.len() as u32 }
}

/// Starts a program, and returns the reading end of a pipe with its output.
fn start(args: &[wosix::String]) -> Result<i32, i32> {
    let mut ends = [0; 2];
    unsafe { wosix::pipe2(&mut ends, wosix::O_CLOEXEC) };
    let action = SpawnAction { kind: wosix::SPAWN_DUP, fd: 1, source: ends[1], ..Default::default() };
    let options = SpawnOptions {
        path: args[0],
        args: args.as_ptr(),
        args_count: args.len() as u32,
        actions: &action,
        actions_count: 1,
        ..Default::default()
    };
    let child = unsafe { wosix::spawn(&options, size_of::<SpawnOptions>() as u32) };
    unsafe { wosix::close(ends[1]) };
    if child < 0 { Err(child) } else { Ok(ends[0]) }
}

#[unsafe(export_name = "_start")]
extern "C" fn main() {
    let mut block = [0u8; 4096];
    let size = unsafe { wosix::getargs(block.as_mut_ptr(), block.len() as u32) } as usize;
    let count = u32::from_le_bytes([block[0], block[1], block[2], block[3]]) as usize;
    let mut args = [string(b""); 16];
    for (to, arg) in args.iter_mut().zip(block[8..size].split(|&byte| byte == 0).take(count)) {
        *to = string(arg);
    }

    let input = if count > 1 { start(&args[1..count.min(16)]) } else { Ok(0) };
    let Ok(input) = input else { unsafe { wosix::exit(1) } };
    let (mut lines, mut words, mut total, mut in_word) = (0, 0, 0, false);
    let mut buffer = [0u8; 4096];
    loop {
        let count = unsafe { wosix::read(input, buffer.as_mut_ptr(), buffer.len() as u32) };
        if count <= 0 {
            break;
        }
        total += count;
        for byte in &buffer[..count as usize] {
            lines += (*byte == b'\n') as i32;
            words += (!byte.is_ascii_whitespace() && !in_word) as i32;
            in_word = !byte.is_ascii_whitespace();
        }
    }
    let _ = writeln!(Output, "{lines} lines, {words} words, {total} bytes");
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}
