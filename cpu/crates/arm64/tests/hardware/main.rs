//! Compares the interpreter with the CPU of this PC: the same random instructions with
//! the same registers, flags and memory have to give the same result, bit by bit.
//!
//! Each line in `integer.rs` and `vector.rs` is a class of instructions. To run one:
//!
//! ```text
//! cargo test -p arm64 --test hardware add_immediate
//! RUNS=100 cargo test ...     100 times as many runs
//! SEED=7 cargo test ...       other random numbers
//! ```
//!
//! On a PC with another CPU, there is nothing to compare with, and nothing runs.
#![cfg(all(target_arch = "aarch64", any(target_os = "macos", target_os = "linux")))]

#[macro_use]
mod class;
mod native;
mod random;
mod record;

mod integer;
mod vector;
