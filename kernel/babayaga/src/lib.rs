//! Baba Yaga: the kernel that carries out wosix calls.
//!
//! There is no kernel process. Every worker that runs a program has its own
//! instance of this module, and all instances of a container share one memory.
//! A call runs right here, on the thread of the program that made it, next to
//! calls from other programs on other threads. So this is written like a kernel
//! for a machine with many CPUs: shared state sits behind locks.
//!
//! All state is in this memory. The only things outside it are three wasm
//! globals per instance (see `thread::current`), which are set again for every
//! new worker. That makes it possible to save a container by copying its memory.
#![no_std]
#![feature(asm_experimental_arch, stdarch_wasm_atomic_wait)]

extern crate alloc;

mod abi;
mod aio;
mod alarms;
mod attention;
mod calls;
#[cfg(feature = "checks")]
mod checks;
mod clock;
pub mod container;
mod devices;
mod discipline;
mod entry;
mod epoll;
mod file_service;
pub mod file_system;
mod files;
mod followers;
mod futex;
mod generated;
mod gossamer;
mod heap;
mod host;
mod inotify;
mod linux;
mod list;
mod locks;
mod machine_limits;
mod memory_files;
mod mounts;
mod names;
mod overview;
mod parking;
mod paths;
mod pipe;
mod proc;
mod process;
pub mod program;
mod pts;
mod queues;
mod runs;
mod settings;
mod shared_memory;
mod signals;
mod sockets;
mod storage;
mod sync;
mod sys;
mod system_v;
mod terminal;
mod thread;
mod timers;
mod users;
mod waiting;
pub mod watchers;

/// An error is one of the numbers in abi.rs, as a positive number.
pub use wci_file_system::{Error, Result};

/// Turns a result into what the program gets: the value, or minus the error.
pub fn reply(result: Result<i32>) -> i32 {
    match result {
        Ok(value) => value,
        Err(error) => -error.0,
    }
}
