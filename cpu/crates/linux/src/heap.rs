//! The allocator for the emulator's own use, above all for the translator.
//!
//! Small blocks come in fixed sizes, four for each power of two, with a list of free
//! blocks for each size. Large ones are runs of pages. Memory is never given back to
//! the program, because the translator will need it again.

use crate::layout::heap;
use crate::lock::Lock;
use crate::mappings::PAGE;
use core::alloc::{GlobalAlloc, Layout};
use core::ops::Range;
use core::ptr::null_mut;

/// Everything above this is a run of pages.
const LARGEST_SMALL: usize = 16384;
const CLASSES: usize = 4 + 4 * 8 + 1;
/// How much to take at once for small blocks.
const CHUNK: u32 = 0x1_0000;

pub struct Heap(Lock<State>);

struct State {
    /// The first free block of each size. It begins with the address of the next.
    small: [u32; CLASSES],
    /// The free runs of pages, by address. Each begins with a `Run`.
    large: u32,
    /// What is left of the area that new memory comes from. Both are 0 at the beginning.
    next: u32,
    end: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Run {
    next: u32,
    length: u32,
}

unsafe fn read<T: Copy>(address: u32) -> T {
    unsafe { (address as usize as *const T).read() }
}

unsafe fn write<T: Copy>(address: u32, value: T) {
    unsafe { (address as usize as *mut T).write(value) }
}

/// The index of the smallest block size that fits: 16, 32, 48, 64, 80, 96, 112, 128,
/// 160, 192, 224, 256, 320 and so on.
fn class_of(size: usize) -> usize {
    if size <= 64 {
        return size.max(1).div_ceil(16) - 1;
    }
    let power = usize::BITS - 1 - (size - 1).leading_zeros(); // 64..=127 is 6.
    let step = 1usize << (power - 2);
    4 + (power as usize - 6) * 4 + ((size - 1) - (1 << power)) / step
}

fn size_of_class(class: usize) -> usize {
    if class < 4 {
        return (class + 1) * 16;
    }
    let power = 6 + (class - 4) / 4;
    (1 << power) + ((class - 4) % 4 + 1) * (1 << (power - 2))
}

impl Heap {
    pub const fn new() -> Self {
        Self(Lock::new(State { small: [0; CLASSES], large: 0, next: 0, end: 0 }))
    }

    /// For `fork`. See `Lock::take`.
    pub fn take(&self) {
        self.0.take();
    }

    /// # Safety
    /// See `Lock::give_back`.
    pub unsafe fn give_back(&self) {
        unsafe { self.0.give_back() };
    }

    /// Pages, not cleared. Returns 0 if there is no memory left.
    pub fn allocate_pages(&self, length: u32) -> u32 {
        self.0.lock().take_run(length.next_multiple_of(PAGE))
    }

    /// # Safety
    /// The address and length of an earlier `allocate_pages`, and nobody uses it.
    pub unsafe fn free_pages(&self, address: u32, length: u32) {
        unsafe { self.0.lock().free_run(address, length.next_multiple_of(PAGE)) };
    }
}

impl State {
    /// Takes the first free run that is large enough, or new memory.
    fn take_run(&mut self, length: u32) -> u32 {
        let mut before = 0;
        let mut at = self.large;
        while at != 0 {
            let run: Run = unsafe { read(at) };
            if run.length >= length {
                let rest = run.length - length;
                let next = if rest == 0 {
                    run.next
                } else {
                    unsafe { write(at + length, Run { next: run.next, length: rest }) };
                    at + length
                };
                self.link(before, next);
                return at;
            }
            before = at;
            at = run.next;
        }
        self.take_new(length)
    }

    fn link(&mut self, before: u32, next: u32) {
        if before == 0 {
            self.large = next;
        } else {
            let run: Run = unsafe { read(before) };
            unsafe { write(before, Run { next, ..run }) };
        }
    }

    fn take_new(&mut self, length: u32) -> u32 {
        if self.end == 0 {
            Range { start: self.next, end: self.end } = heap();
        }
        if self.end - self.next < length {
            // The rest stays unused if the new part is somewhere else.
            let size = length.next_multiple_of(8 << 20);
            let Some(start) = crate::memory::more_for_heap(size) else { return 0 };
            if start != self.end {
                self.next = start;
            }
            self.end = start + size;
        }
        let address = self.next;
        self.next += length;
        crate::memory::USED.mark(address..self.next);
        address
    }

    /// Puts a run back in its place, and joins it with its neighbours.
    unsafe fn free_run(&mut self, address: u32, length: u32) {
        unsafe {
            let (mut before, mut next) = (0, self.large);
            while next != 0 && next < address {
                before = next;
                next = read::<Run>(next).next;
            }
            let mut run = Run { next, length };
            if next != 0 && address + length == next {
                let other: Run = read(next);
                run = Run { next: other.next, length: length + other.length };
            }
            if before != 0 {
                let other: Run = read(before);
                if before + other.length == address {
                    write(before, Run { next: run.next, length: other.length + run.length });
                    return;
                }
            }
            write(address, run);
            self.link(before, address);
        }
    }

    fn take_small(&mut self, class: usize) -> u32 {
        if self.small[class] == 0 {
            let chunk = self.take_run(CHUNK);
            if chunk == 0 {
                return 0;
            }
            let size = size_of_class(class) as u32;
            for index in (0..CHUNK / size).rev() {
                let block = chunk + index * size;
                unsafe { write(block, self.small[class]) };
                self.small[class] = block;
            }
        }
        let block = self.small[class];
        self.small[class] = unsafe { read(block) };
        block
    }
}

/// A size class only guarantees 16 bytes of alignment. For more, take a run of pages.
fn is_small(layout: &Layout) -> bool {
    layout.size() <= LARGEST_SMALL && layout.align() <= 16
}

unsafe impl GlobalAlloc for Heap {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let address = if is_small(&layout) {
            self.0.lock().take_small(class_of(layout.size()))
        } else if layout.align() <= PAGE as usize {
            self.allocate_pages(layout.size() as u32)
        } else {
            0
        };
        // Another thread may have added this memory a moment ago.
        guest::memory::notice_growth();
        if address == 0 { null_mut() } else { address as usize as *mut u8 }
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        let address = block as usize as u32;
        if is_small(&layout) {
            let class = class_of(layout.size());
            let mut state = self.0.lock();
            unsafe { write(address, state.small[class]) };
            state.small[class] = address;
        } else {
            unsafe { self.free_pages(address, layout.size() as u32) };
        }
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let new = Layout::from_size_align(size, layout.align()).unwrap();
        let has_same_room = if is_small(&layout) && is_small(&new) {
            class_of(layout.size()) == class_of(size)
        } else {
            !is_small(&layout)
                && !is_small(&new)
                && layout.size().div_ceil(PAGE as usize) == size.div_ceil(PAGE as usize)
        };
        if has_same_room {
            return block;
        }
        unsafe {
            let moved = self.alloc(new);
            if !moved.is_null() {
                moved.copy_from_nonoverlapping(block, layout.size().min(size));
                self.dealloc(block, layout);
            }
            moved
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_size_fits_its_class() {
        for size in 1..=LARGEST_SMALL {
            let class = class_of(size);
            assert!(class < CLASSES);
            assert!(size_of_class(class) >= size, "{size} is in class {class}");
            assert!(class == 0 || size_of_class(class - 1) < size, "{size} is in class {class}");
        }
    }
}
