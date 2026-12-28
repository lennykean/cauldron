//! How large a project can become while it is read, and how long checking it may take.

use crate::docker::Client;
use std::cell::Cell;
use std::fmt;
use std::rc::Rc;
use std::time::Duration;
use wci_api::Time;
pub use wci_api::room::Room;

/// Real projects need a few megabytes. Tests that need too much take less time with less.
const ALL: usize = if cfg!(test) { 64 << 20 } else { 256 << 20 };

/// What a project check reports when it reaches its time limit.
pub const TOO_SLOW: &str = "checking the project took too long";

/// The room for one project.
pub fn room() -> Room {
    Room::new(ALL, "the project is too large")
}

/// Stops reading a project after a time limit, also while no I/O happens on the engine's thread.
#[derive(Clone)]
pub struct Deadline {
    now: Rc<dyn Fn() -> Time>,
    started: Time,
    limit: Duration,
    /// Avoids asking the clock on every single node.
    steps: Cell<u32>,
    expired: Cell<bool>,
}

impl fmt::Debug for Deadline {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Deadline")
            .field("limit", &self.limit)
            .field("expired", &self.expired.get())
            .finish()
    }
}

impl Deadline {
    pub fn new(limit: Duration, now: impl Fn() -> Time + 'static) -> Deadline {
        let started = now();
        Deadline {
            now: Rc::new(now),
            started,
            limit,
            steps: Cell::new(0),
            expired: Cell::new(false),
        }
    }

    pub fn for_docker(docker: &Client, limit: Duration) -> Deadline {
        let docker = docker.clone();
        Deadline::new(limit, move || docker.now())
    }

    /// Whether the time limit has been reached.
    pub fn is_over(&self) -> bool {
        if self.expired.get() {
            return true;
        }
        if (self.now)().since(self.started) >= self.limit {
            self.expired.set(true);
            return true;
        }
        false
    }

    /// Fails if the time limit has been reached.
    pub fn check(&self) -> Result<(), &'static str> {
        if self.is_over() { Err(TOO_SLOW) } else { Ok(()) }
    }

    /// Cheap check for tight loops: reads the clock every 128 calls.
    pub fn step(&self) -> Result<(), &'static str> {
        if self.expired.get() {
            return Err(TOO_SLOW);
        }
        let next = self.steps.get().wrapping_add(1);
        self.steps.set(next);
        if next.is_multiple_of(128) && self.is_over() {
            return Err(TOO_SLOW);
        }
        Ok(())
    }
}
