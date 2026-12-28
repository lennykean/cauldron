//! Compares the x86-64 CPU with others: the same instructions with the same registers, flags
//! and memory have to give the same result, bit by bit.
//!
//! The PC where this is developed has an ARM CPU. In its virtual machine, x86-64 programs run
//! in QEMU. `main.rs` runs there, and records what QEMU does with random instructions.
//! Everywhere else, the tests run our CPU with the same random numbers and compare the result
//! with the record. A record only has one number for all runs of an instruction, so it stays
//! small.
//!
//! QEMU has mistakes too. Where it differs from Intel's manual, the manual decides. The module
//! [`fex`] has a second reference, which does not depend on QEMU.
//!
//! See `README.md` for how to run it, and for the differences.

pub mod case;
pub mod class;
pub mod fex;
pub mod ours;
pub mod random;
pub mod record;

#[cfg(unix)]
pub mod memory;
#[cfg(target_family = "wasm")]
mod wasm;
