//! What belongs to the process as a whole. See also `memory.rs` for its mappings.

use crate::heap::Heap;
use core::alloc::{GlobalAlloc, Layout};
use core::sync::atomic::{AtomicU32, Ordering::Relaxed};

/// The emulator's own memory.
pub static HEAP: Heap = Heap::new();

/// `HEAP`, as the `emulator` crate has to name it to make it Rust's allocator.
pub struct Allocator;

unsafe impl GlobalAlloc for Allocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { HEAP.alloc(layout) }
    }
    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        unsafe { HEAP.dealloc(block, layout) }
    }
    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        unsafe { HEAP.realloc(block, layout, size) }
    }
}

/// `e_machine` of the program, so that every thread runs the right CPU.
static MACHINE: AtomicU32 = AtomicU32::new(0);

pub fn set_machine(machine: u16) {
    MACHINE.store(machine as u32, Relaxed);
}

pub fn machine() -> u16 {
    MACHINE.load(Relaxed) as u16
}
