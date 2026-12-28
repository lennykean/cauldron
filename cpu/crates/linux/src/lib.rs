//! What a Linux program needs around the CPU: a loader, its memory, signals and threads.
//!
//! Everything is generic over the architecture. `architecture.rs` has the few things that
//! Linux does differently on each one.
//!
//! The rules from docs/saving.md shape this crate. A thread can be held in two calls into
//! the kernel, `check_in` and `take_signal`, and never comes back from there if it is
//! saved. So at these places, it has no locks, and everything about it is in memory.
#![cfg_attr(not(test), no_std)]
#![cfg_attr(target_family = "wasm", feature(stdarch_wasm_atomic_wait, asm_experimental_arch))]

extern crate alloc;

pub mod architecture;
mod arm64;
pub mod beyond;
pub mod calls;
pub mod far;
pub mod files;
pub mod heap;
pub mod kernel;
pub mod layout;
pub mod loader;
pub mod lock;
pub mod mappings;
pub mod memory;
mod proc_files;
pub mod process;
pub mod reservations;
pub mod run;
pub mod signals;
pub mod threads;
mod tracing;
pub mod used;
pub mod views;
mod x64;
