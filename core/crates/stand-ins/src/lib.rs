//! Stand-ins for the parts that other tracks build. With them, the engine can be tested before the
//! real ones are ready.
//!
//! - [`StandInRuntime`] runs no real programs. It imitates a small shell and the few commands that
//!   the tests use, with files in memory.
//! - [`StandInImages`] knows a handful of images, and pretends to download them.
//! - [`MemoryStorage`] keeps everything in memory.
//! - [`StandInVault`] pretends to encrypt logins, and to know Git servers.
//! - [`Simulation`] puts them together for tests, with a clock that jumps ahead whenever everybody
//!   waits. A test of a 10-second timeout then takes no time.

#![forbid(unsafe_code)]

mod files;
mod git;
mod images;
mod pipe;
mod programs;
mod runtime;
mod shell;
mod simulation;
mod storage;
mod vault;

pub use files::Shelf;
pub use images::StandInImages;
pub use runtime::{StandInProcess, StandInRuntime};
pub use simulation::{Simulation, SimulationHost, VirtualClock};
pub use storage::{Change, MemoryStorage, MemoryStore};
pub use vault::StandInVault;
