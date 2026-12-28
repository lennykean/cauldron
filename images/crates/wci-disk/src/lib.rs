//! What is between a file system and the disk: pages in memory, and a queue of requests.
//!
//! Only one thread can open files, the disk's thread. In a browser, that is the worker with the
//! files of OPFS. All others work with pages in memory, which are shared. A thread that needs a page
//! that is not there asks for it, and sleeps until the disk's thread has read it.
//!
//! # Order
//!
//! A write changes pages in memory, and returns. Later, the pages move to a queue, which the disk's
//! thread works off from front to back. This is what keeps files intact if the page closes or the PC
//! loses power at any moment:
//!
//! - The two stores of a file system, for its data and its index, are **partners**. They share a
//!   queue.
//! - Writes to an index go straight into the queue. [`Cache::hand_over`] puts all changed pages of a
//!   store there. A file system calls it before it writes the record that mentions them.
//! - A flush is an entry in the queue as well. So whatever was written before it is safe before
//!   anything behind it reaches the disk, and nobody has to wait for that.
//! - **What is in the queue does not change any more.** If somebody writes to a page that is in it,
//!   the page moves to other memory first.
//!
//! Reads overtake the queue. That is safe, because every page that is in it is also in memory.
//!
//! # The disk's thread
//!
//! It calls [`Cache::work`] again and again, and sleeps with [`Cache::sleep`] when there is nothing
//! to do. It can use file systems itself. Instead of waiting for a request, it then carries it out.

#![no_std]

extern crate alloc;
#[cfg(feature = "std")]
extern crate std;

mod cache;
mod frames;
mod pages;
mod queue;
mod readers;
mod state;
mod store;
#[cfg(feature = "std")]
pub mod threads;
mod work;

pub use cache::Cache;
pub use frames::PAGE;
pub use store::{CachedStore, CloseStore};

use core::sync::atomic::AtomicU32;
use wci_file_system::Result;

/// The largest piece that is read or written at once, in pages.
const MOST_PAGES: u32 = 256;

/// What the cache needs from its surroundings: the kernel, or a test.
pub trait System: Send + Sync {
    type Lock<T: Send>: wci_files::Lock<T> + Send + Sync;

    /// Whether this is the disk's thread.
    fn is_disk_thread(&self) -> bool;

    // Only the disk's thread calls the next five.

    /// Fills the buffer. Returns fewer bytes only at the end of the store.
    fn read(&self, store: u32, position: u64, to: &mut [u8]) -> Result<usize>;
    fn write(&self, store: u32, position: u64, from: &[u8]) -> Result<()>;
    /// If the store becomes larger, the new part contains zeros.
    fn resize(&self, store: u32, size: u64) -> Result<()>;
    /// Returns when everything written to the store is safe, also if the PC loses power.
    fn flush(&self, store: u32) -> Result<()>;
    /// Nobody uses the store any more.
    fn close(&self, store: u32);

    /// Sleeps while the word has this value, but not longer than this. Can also return for no reason.
    fn sleep_while(&self, word: &AtomicU32, value: u32, milliseconds: Option<u32>);
    /// Wakes everybody who sleeps on the word.
    fn wake(&self, word: &AtomicU32);

    /// Copies to an address in another memory. See `Place::Elsewhere`.
    ///
    /// # Safety
    /// `from` points to this many bytes. Others may change them at the same time.
    unsafe fn copy_out(&self, to: u32, from: *const u8, len: usize) -> Result<()>;
    /// Copies from an address in another memory.
    ///
    /// # Safety
    /// `to` points to room for this many bytes. Others may read them at the same time.
    unsafe fn copy_in(&self, to: *mut u8, from: u32, len: usize) -> Result<()>;
}

/// How a store is kept.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    /// Pages stay in memory, and changes are written later. If a page is missing, this many are
    /// loaded at once, and more if somebody seems to read from front to back.
    Cached { ahead: u32 },
    /// Nothing stays in memory. This is for an index, which is read once and then only written. Only
    /// the disk's thread can read it.
    Direct,
    /// There is no file. What is in memory is all there is.
    Memory,
    /// There is no file, and nothing stays in memory either. This is for the index of a file system
    /// that is only in memory.
    Nowhere,
}

impl Kind {
    fn has_file(self) -> bool {
        matches!(self, Kind::Cached { .. } | Kind::Direct)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// How many bytes to keep in memory, not counting stores without a file.
    pub size: usize,
    /// When more than this many bytes wait to be written, those who write have to wait as well. What
    /// they have begun already can go on until it is twice as much.
    pub unwritten: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { size: 256 << 20, unwritten: 64 << 20 }
    }
}

/// What the cache has done, for tests and for people who want to know.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
#[repr(C)]
pub struct Counts {
    /// Calls to the disk, and how many bytes that was.
    pub reads: u64,
    pub read: u64,
    pub writes: u64,
    pub written: u64,
    pub flushes: u64,
    /// Pages that a reader found in memory, and that it had to wait for.
    pub hits: u64,
    pub misses: u64,
    /// Bytes of memory with pages in them, and with changes that are not written yet.
    pub in_use: u64,
    pub unwritten: u64,
    /// How often somebody had to wait for the disk's thread, other than for a page: for more room, until
    /// it has caught up, or until something is safe.
    pub waits: u64,
}
