//! A simple allocator for tests: blocks of a power of two, with a list of free ones for each
//! size. The memory comes from the end of the static data on.

use core::alloc::{GlobalAlloc, Layout};
use core::cell::UnsafeCell;
use core::ops::Range;
use core::ptr::null_mut;

struct Heap(UnsafeCell<State>);

struct State {
    next: usize,
    free: [*mut u8; 32],
}

// There is only one thread.
unsafe impl Sync for Heap {}

#[global_allocator]
static HEAP: Heap = Heap(UnsafeCell::new(State { next: 0, free: [null_mut(); 32] }));

/// Here are the bytes that say what each page is for.
fn hole() -> Range<usize> {
    guest::pages() as usize..guest::pages() as usize + (1 << 20)
}
/// The size of the memory at the beginning. Nothing in the tests makes it larger.
const END: usize = 0x1000_0000;

unsafe extern "C" {
    static __heap_base: u8;
}

fn class(layout: Layout) -> usize {
    layout.size().max(layout.align()).max(16).next_power_of_two().trailing_zeros() as usize
}

unsafe impl GlobalAlloc for Heap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let (state, class) = (unsafe { &mut *self.0.get() }, class(layout));
        let first = state.free[class];
        if !first.is_null() {
            state.free[class] = unsafe { *first.cast::<*mut u8>() };
            return first;
        }
        if state.next == 0 {
            state.next = &raw const __heap_base as usize;
        }
        let mut start = state.next.next_multiple_of(1 << class);
        if start < hole().end && start + (1 << class) > hole().start {
            start = hole().end.next_multiple_of(1 << class);
        }
        if start + (1 << class) > END {
            return null_mut();
        }
        state.next = start + (1 << class);
        start as *mut u8
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        let (state, class) = (unsafe { &mut *self.0.get() }, class(layout));
        unsafe { *block.cast::<*mut u8>() = state.free[class] };
        state.free[class] = block;
    }
}
