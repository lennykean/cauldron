//! How much all file systems together may take.

use core::sync::atomic::{AtomicU32, Ordering::Relaxed};

/// Blocks of 4 KB. The host sets the limit, and counts everything that is not in an open file system.
/// Nobody else changes that number, so a pull that goes on also counts there.
#[repr(C)]
pub struct Budget {
    limit: AtomicU32,
    others: AtomicU32,
    /// In the files of all file systems that are open.
    used: AtomicU32,
}

impl Budget {
    pub const fn new() -> Self {
        Budget {
            limit: AtomicU32::new(u32::MAX),
            others: AtomicU32::new(0),
            used: AtomicU32::new(0),
        }
    }

    pub fn set_limit(&self, blocks: u32) {
        self.limit.store(blocks, Relaxed);
    }

    pub fn set_others(&self, blocks: u32) {
        self.others.store(blocks, Relaxed);
    }

    /// A file system is open from now on, and counts by itself. Its data store has so many blocks.
    pub fn opened(&self, blocks: u32) {
        let _ =
            self.others.try_update(Relaxed, Relaxed, |others| Some(others.saturating_sub(blocks)));
    }

    pub fn closed(&self, blocks: u32) {
        let _ =
            self.others.try_update(Relaxed, Relaxed, |others| Some(others.saturating_add(blocks)));
    }

    pub fn limit(&self) -> u32 {
        self.limit.load(Relaxed)
    }

    /// Everything together.
    pub fn used(&self) -> u32 {
        self.others.load(Relaxed).saturating_add(self.used.load(Relaxed))
    }

    pub fn left(&self) -> u32 {
        self.limit().saturating_sub(self.used())
    }

    /// Counts up to `wanted` blocks as used, and returns how many. 0 means that the disk is full.
    pub(crate) fn take(&self, wanted: u32) -> u32 {
        let room = self.limit().saturating_sub(self.others.load(Relaxed));
        let granted = |used: u32| wanted.min(room.saturating_sub(used));
        let before = self.used.try_update(Relaxed, Relaxed, |used| Some(used + granted(used)));
        granted(before.unwrap_or(u32::MAX))
    }

    /// The same without the limit, for what was promised before.
    pub(crate) fn add(&self, blocks: u32) {
        self.used.fetch_add(blocks, Relaxed);
    }

    pub(crate) fn give_back(&self, blocks: u32) {
        self.used.fetch_sub(blocks, Relaxed);
    }
}

impl Default for Budget {
    fn default() -> Self {
        Self::new()
    }
}
