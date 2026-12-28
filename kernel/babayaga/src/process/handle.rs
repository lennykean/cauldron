//! Which process somebody means who may use it later. By then, another process can have its
//! place in the table, and even its number.

use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Handle {
    /// Index + 1 in the table.
    number: u32,
    pub pid: i32,
    started: Time,
}

impl Process {
    pub fn handle(&self) -> Handle {
        Handle { number: self.number(), pid: self.pid.get(), started: self.started.get() }
    }
}

impl Handle {
    /// Stands for a process that is gone already.
    pub const GONE: Self = Self { number: 1, pid: 0, started: 0 };

    /// The process, until its parent has waited for it. Without the lock of the table, this
    /// is what was the case a moment ago.
    pub fn process(&self) -> Option<&'static Process> {
        let process = at(self.number);
        (process.state.get() != State::Free && process.handle() == *self).then_some(process)
    }

    /// Has it ended, whether or not its parent knows?
    pub fn has_ended(&self) -> bool {
        self.process().is_none_or(|process| process.state.get() == State::Ended)
    }

    /// Those who wait for the end of the process.
    pub fn watchers(&self) -> &'static Watchers {
        &at(self.number).watchers
    }
}
