//! What the CPU has to know about the memory that code is in.
//!
//! The memory map in the `linux` crate knows it, and tells it through [`set_finder`]. An
//! architecture asks when it decodes or translates code that it has not seen before, not
//! while the code runs.

use core::sync::atomic::{AtomicPtr, Ordering};

/// A range of addresses that all have the same answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CodeRange {
    /// The first address.
    pub start: u64,
    /// The first address behind it.
    pub end: u64,
    pub kind: CodeKind,
    /// The number that `jit.map` got for this code. Whoever has the same number has the same
    /// code at the same place. 0 means that it is not from a file, or no longer the same as
    /// in the file.
    pub key: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodeKind {
    /// Not executable, or not mapped. Running it is a [`Fault`](crate::Exit::Fault) with SIGSEGV.
    None,
    /// Executable and not writable. It stays the same until `code_epoch` changes.
    Fixed,
    /// Executable and writable. On x86-64, a program may change such code at any time, without
    /// saying so.
    Changeable,
}

static FINDER: AtomicPtr<()> = AtomicPtr::new(core::ptr::null_mut());

/// Sets the function that knows the memory map.
pub fn set_finder(finder: fn(u64) -> CodeRange) {
    FINDER.store(finder as *mut (), Ordering::Relaxed);
}

/// The range around an address. If nobody knows the memory map, all of it is changeable.
pub fn find(address: u64) -> CodeRange {
    let finder = FINDER.load(Ordering::Relaxed);
    if finder.is_null() {
        return CodeRange { start: 0, end: 1 << 32, kind: CodeKind::Changeable, key: 0 };
    }
    unsafe { core::mem::transmute::<*mut (), fn(u64) -> CodeRange>(finder)(address) }
}
