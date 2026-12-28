//! Adds check-ins to a compiled wasm module.
//!
//! A check-in is a flag test. When the kernel has set the flag, the program
//! calls the kernel, which can then run a signal handler, pause the program or
//! save its state. The program needs no special build.

mod analysis;
mod idea;
mod options;
mod rewrite;

#[cfg(target_arch = "wasm32")]
mod ffi;

pub use options::{EntryChecks, FlagPlace, FlagRead, LoopChecks, Names, Options};
pub use rewrite::{Output, instrument};
