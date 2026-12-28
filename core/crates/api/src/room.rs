//! How much a file from a stranger can expand to.

use std::cell::Cell;

/// Compose files and Dockerfiles can repeat what is written once: with variables, aliases, or steps
/// that all have the same environment. So a small file can describe more than fits into memory, and
/// an engine without memory loses all of its containers. That is why everything that repeats
/// something takes room for it, in bytes. This also limits the time.
#[derive(Clone, Debug)]
pub struct Room {
    left: Cell<usize>,
    /// What is wrong if nothing is left.
    message: &'static str,
}

impl Room {
    pub const fn new(bytes: usize, message: &'static str) -> Room {
        Room { left: Cell::new(bytes), message }
    }

    pub fn take(&self, bytes: usize) -> Result<(), &'static str> {
        self.left.set(self.left.get().saturating_sub(bytes));
        self.check()
    }

    /// Fails if somebody has wanted more than there is.
    pub fn check(&self) -> Result<(), &'static str> {
        if self.left.get() == 0 { Err(self.message) } else { Ok(()) }
    }

    /// The value of a variable for one more place. It is empty if there is no room for it, so this
    /// needs a [`check`](Room::check) at the end.
    pub fn value(&self, value: Option<&(impl AsRef<str> + ?Sized)>) -> Option<String> {
        let value = value?.as_ref();
        let has_room = self.take(value.len()).is_ok();
        Some(if has_room { value.into() } else { String::new() })
    }
}
