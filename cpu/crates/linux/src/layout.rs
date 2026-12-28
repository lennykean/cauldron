//! Where things are in a process's memory. See docs/machine.md.
//!
//! What belongs to the emulator, and what is around it, moves with [`guest::base`]. The linker
//! turns each of these functions into a number.

use core::ops::Range;
use guest::{USUAL_BASE, base};

/// Nothing is ever mapped below this address, so that a null pointer stays wrong.
pub const LOWEST: u32 = guest::LOWEST;

/// Here is the address where the emulator of this process begins, for JavaScript.
pub const PLACE: u32 = 16;

/// Here is the address of the bits that say which pages may hold something else than zeros, see
/// `used.rs`. The kernel thread counts with them how much memory a process uses.
pub const USED_PLACE: u32 = 24;

/// The same for pages that were cleared. A browser keeps RAM for them, even if they are empty.
pub const CLEARED_PLACE: u32 = 28;

/// Where a position-independent program begins.
pub const PROGRAM: u32 = 0x0040_0000;

/// Shared libraries. The place of each one depends on its file, so that programs
/// can use each other's translations. The heap can grow into this area, and it ends where the first
/// library is. So in a process with little memory, the area is smaller.
pub fn libraries() -> Range<u32> {
    let length = if base() < USUAL_BASE { 0x0200_0000 } else { 0x0800_0000 };
    base() - length..vdso()
}

/// A page with the code that ends signal handlers.
pub fn vdso() -> u32 {
    base() - 0x1_0000
}

/// The emulator. Its static data is first.
pub fn emulator() -> Range<u32> {
    base()..base() + 0x0180_0000
}

/// The first thread's part of the emulator: its stack, then the thread itself.
pub fn first_thread_stack() -> u32 {
    base() + 0x0040_0000
}
pub fn first_thread() -> u32 {
    first_thread_stack() + THREAD_STACK_SIZE
}

/// The emulator's stack for one thread.
pub const THREAD_STACK_SIZE: u32 = 0x4_0000;

/// The table of mappings. Linux allows a process 65,530 of them.
pub fn mapping_table() -> u32 {
    base() + 0x0048_0000
}
pub const MAPPING_COUNT: usize = 65_530;

/// The table of further mappings of shared memory, see `views.rs`. It begins behind the other one.
pub fn view_table() -> u32 {
    base() + 0x0068_0000
}
pub const VIEW_COUNT: usize = 0x8_0000 / size_of::<crate::views::View>();

/// The table of files that mappings came from.
pub fn file_table() -> u32 {
    base() + 0x0070_0000
}

/// One byte for each page of the process's own memory: what the program may do there. Only a
/// process that has something behind the shared window needs the end of it.
pub fn pages() -> Range<u32> {
    guest::pages()..heap().start
}

/// The emulator's heap. When this is full, it takes more memory from where `mmap` looks.
pub fn heap() -> Range<u32> {
    base() + 0x00A0_0000..emulator().end
}

/// The stack of the main thread, with Linux's usual limit of 8 MB. See `memory::stack` for
/// other limits.
pub fn usual_stack() -> Range<u32> {
    emulator().end..base() + 0x0200_0000
}

/// The largest stack of a main thread, also without a limit.
pub const MOST_STACK: u32 = 256 << 20;

/// Where `mmap` looks for room, from the bottom.
pub fn area() -> Range<u32> {
    let start = usual_stack().end;
    // For a program that reaches far up, the emulator is at the end.
    start..reserve().start.max(start)
}

/// This is only for the emulator, when a program has taken everything else. Without memory of its
/// own, the emulator could not even tell the program that there is none.
pub fn reserve() -> Range<u32> {
    END - (24 << 20)..END
}

/// The heap can grow this far before a mapping can be in its way.
const FOR_HEAP: u32 = 0x0800_0000;

/// The part of the area behind a heap that ends in it, which leaves room for that to grow. A large
/// program that can be anywhere is in the area itself.
pub fn area_behind_heap(end: u32) -> Range<u32> {
    let area = area();
    let start = if area.contains(&end) { end.saturating_add(FOR_HEAP) } else { area.start };
    start.min(area.end)..area.end
}

/// Where `mmap` looks first if the emulator is further up than usual. A large program with
/// its heap ends at `end`, and leaves the rest up to the libraries.
pub fn room_below(end: u32) -> Range<u32> {
    let limit = if base() > USUAL_BASE { libraries().start } else { 0 };
    end.saturating_add(FOR_HEAP).min(limit)..limit
}

/// The end of the process's own memory, except for what few have behind the shared window. See `beyond.rs`.
pub const END: u32 = guest::SHARED;

/// The end of the places behind the shared window. The rest never exists: that is where wrong far addresses
/// lead.
pub const BEHIND_END: u32 = guest::NOWHERE;
