//! Changes a compiled wasm program so that a kernel can take control of it.
//!
//! - **Check-ins:** the program looks at a flag now and then. When the kernel has
//!   set it, the program calls the kernel, which can run a signal handler or hold
//!   the program.
//! - **Saving the stack:** the program can write its own call stack to memory and
//!   build it up again later, in the same place or in another instance.
//!
//! The program needs no special build.

mod emit;
mod module;
mod options;
mod plan;
mod renumber;
mod rewrite;
mod scan;

#[cfg(target_arch = "wasm32")]
mod ffi;

pub use options::{EntryChecks, FlagPlace, FlagRead, LoopChecks, Names, Options, Saver};
pub use rewrite::{Output, load};
