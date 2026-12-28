//! Access to guest memory.
//!
//! An address below [`SHARED`](crate::SHARED) is an address in the process's own
//! wasm memory, which is also the emulator's. The rest is in the container's
//! shared memory, which Rust cannot reach by itself. Few processes also have
//! [far addresses](crate::SLOTS_OF_FAR).
//!
//! Linux lets arm64 programs keep data in the top byte of an address, so it is
//! ignored here. A null pointer and everything else that cannot be an address traps
//! like an access beyond the end of the memory. That costs nothing, because one
//! comparison finds all addresses that are not simply in the process's own memory.
//! The functions for many bytes at once only use the lower 32 bits of an address.
//!
//! On the PC, for tests, all of guest memory is one block of 4 GB.

use crate::{
    Control, LOWEST, NOWHERE, SHARED, SLOT_SIZE, TABLE_AT, is_far, named_place, pages, slot_of,
};
use core::ops::Range;
#[cfg(target_family = "wasm")]
use core::sync::atomic::Ordering::SeqCst;
use core::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};

/// A number that memory can hold.
pub trait Number: Copy + Default + 'static {}
impl Number for u8 {}
impl Number for u16 {}
impl Number for u32 {}
impl Number for u64 {}
impl Number for u128 {}

/// What an atomic operation does with the old value and the operand.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Change {
    Add = 0,
    Sub = 1,
    And = 2,
    Or = 3,
    Xor = 4,
    Swap = 5,
}

/// The last address of the shared window.
static LAST_SHARED: AtomicU32 = AtomicU32::new(u32::MAX);

/// Lets the process's own memory go on at `places`.
pub fn begin_behind(places: u32) {
    LAST_SHARED.store(places - 1, Relaxed);
    #[cfg(target_family = "wasm")]
    unsafe {
        own(crate::BEHIND_AT as u64).cast::<u32>().write_volatile(places)
    };
}

/// Does the process have memory of its own behind the shared window?
#[inline]
pub fn has_places_behind() -> bool {
    LAST_SHARED.load(Relaxed) != u32::MAX
}

static HAS_NAMES: AtomicBool = AtomicBool::new(false);

/// Lets places in the shared window have more than one name from now on, see [`named_place`].
pub fn begin_names() {
    HAS_NAMES.store(true, Relaxed);
}

/// Can places in the shared window have more than one name?
#[inline]
pub fn has_names() -> bool {
    HAS_NAMES.load(Relaxed)
}

static HAS_FAR: AtomicBool = AtomicBool::new(false);

/// Lets the process have far addresses from now on, see [`crate::SLOTS_OF_FAR`]. There are only zeros in
/// `table`.
pub fn begin_far(table: u32) {
    TABLE.store(table, Relaxed);
    for slot in 0..(1 << 32) / SLOT_SIZE {
        set_distance(slot * SLOT_SIZE, 0);
    }
    // The kernel does not look at the table before this.
    #[cfg(target_family = "wasm")]
    unsafe {
        own(TABLE_AT as u64).cast::<u32>().write_volatile(table)
    };
    HAS_FAR.store(true, Relaxed);
}

static TABLE: AtomicU32 = AtomicU32::new(0);

#[inline]
pub fn has_far() -> bool {
    HAS_FAR.load(Relaxed)
}

/// Where the entry for an address is.
pub fn entry_at(address: u64) -> u32 {
    TABLE.load(Relaxed) + slot_of(address)
}

fn entry_of(address: u64) -> *mut u32 {
    own(entry_at(address) as u64).cast()
}

/// How far the place of an address is from its lower half. `None` if it leads nowhere.
pub fn distance(address: u64) -> Option<u32> {
    let entry = unsafe { entry_of(address).read_volatile() };
    let first = address as u32 & NOWHERE;
    (entry != 0).then_some(entry.wrapping_add(NOWHERE).wrapping_sub(first))
}

/// Sets this for the 64 MB around an address.
pub fn set_distance(address: u64, distance: u32) {
    let first = address as u32 & NOWHERE;
    let entry = first.wrapping_add(distance).wrapping_sub(NOWHERE);
    unsafe { entry_of(address).write_volatile(entry) };
}

/// Lets the 64 MB around an address lead nowhere, so that translated code notices a wrong one.
pub fn forget_distance(address: u64) {
    unsafe { entry_of(address).write_volatile(0) };
}

/// The place in the process's own memory of a far address, if it has one.
pub fn place_of_far(address: u64) -> Option<u32> {
    if !has_far() || !is_far(address) {
        return None;
    }
    let distance = distance(address)?;
    let place = (address as u32).wrapping_add(distance);
    let is_own = place < SHARED || distance == crate::DISTANCE_BEHIND && !is_shared(place as u64);
    is_own.then_some(place)
}

/// The address below 4 GB for the same memory. Only for addresses that somebody has checked.
#[inline(always)]
fn near(address: u64) -> u64 {
    if address >> 32 == 0 { address } else { near_place_of(address) }
}

/// Where this address of the program is, for the kernel and for what knows only places. It does not have
/// to be allowed, or to exist.
pub fn place(address: u64) -> u32 {
    near(address) as u32
}

#[cold]
#[inline(never)]
fn near_place_of(address: u64) -> u64 {
    place_of_far(without_tag(address)).unwrap_or(address as u32) as u64
}

#[inline(always)]
pub fn is_shared(address: u64) -> bool {
    let address = address as u32;
    address >= SHARED && address <= LAST_SHARED.load(Relaxed)
}

/// The first address behind the part of the shared window that this process can see. The last page
/// below 4 GB is never mapped.
pub fn shared_end() -> u32 {
    if has_places_behind() { LAST_SHARED.load(Relaxed) + 1 } else { u32::MAX & !0xFFF }
}

#[cfg(target_family = "wasm")]
#[inline(always)]
fn own(address: u64) -> *mut u8 {
    address as u32 as usize as *mut u8
}

/// Does this range lie in the process's own memory, below the shared window? It may not exist, or
/// not be allowed.
#[inline(always)]
pub fn is_own(address: u64, length: u64) -> bool {
    address.wrapping_sub(LOWEST as u64) <= (SHARED - LOWEST) as u64 - length
}

/// What the program may do with the page of an address, as in `mmap`. For the shared window, this is
/// what any of the process's mappings of this place allows.
#[inline(always)]
pub fn allowed(address: u64) -> u8 {
    unsafe { *own(pages() as u64 + (address as u32 >> 12) as u64) }
}

/// Says what the program may do with pages. `range` begins and ends at one.
pub fn allow(range: Range<u32>, protection: u8) {
    let first = own((pages() + (range.start >> 12)) as u64);
    unsafe { first.write_bytes(protection, range.len() >> 12) };
}

/// Are there only zeros in these pages of the process's own memory?
pub fn is_zero(range: Range<u32>) -> bool {
    let words = range.len() / size_of::<u64>();
    let first = own(range.start as u64).cast::<u64>();
    (0..words).all(|index| unsafe { first.add(index).read_volatile() } == 0)
}

/// For tests without a memory map.
pub fn allow_everything() {
    allow(0..u32::MAX & !0xFFF, u8::MAX);
}

/// The tests on the PC access memory without Linux, so nothing is ever forbidden there.
const IS_CHECKED: bool = cfg!(target_family = "wasm");
/// The bits of a protection.
const WRITE: u8 = 2;
const EXECUTE: u8 = 4;

/// Can the program simply read these few bytes in the process's own memory? Everything else
/// takes a call. They can be in two pages, but not in more.
#[inline(always)]
pub fn may_read(address: u64, length: u64) -> bool {
    !IS_CHECKED || is_own(address, length) && ends_allow(address, length, false)
}

#[inline(always)]
pub fn may_write(address: u64, length: u64) -> bool {
    !IS_CHECKED || is_own(address, length) && ends_allow(address, length, true)
}

/// Do the pages of the first and of the last byte allow this? What can be written or run can also be read.
#[inline(always)]
fn ends_allow(place: u64, length: u64, needs_write: bool) -> bool {
    let (first, last) = (allowed(place), allowed(place + length - 1));
    if needs_write { first & last & WRITE != 0 } else { first != 0 && last != 0 }
}

/// May code run here? Traps never depend on this, so that `trapped` finds the reason.
#[inline(always)]
pub fn may_run(pc: u64) -> bool {
    !IS_CHECKED || is_shared(pc) || allowed(pc) & EXECUTE != 0
}

/// Where this is: the address without the top byte, or the place of a far one or of another
/// name. Traps if the program may not do this.
#[inline(always)]
fn checked(address: u64, length: u64, needs_write: bool) -> u64 {
    let is_simple = may_access_low(address, length, needs_write);
    if is_simple { address } else { checked_slowly(address, length, needs_write) }
}

#[cold]
#[inline(never)]
fn checked_slowly(address: u64, length: u64, needs_write: bool) -> u64 {
    let address = without_tag(address);
    if let Some(place) = far_access(address, length, needs_write) {
        return place as u64;
    }
    if may_access_shared(address, length, needs_write) {
        return address as u32 as u64;
    }
    if !may_access_low(address, length, needs_write) {
        // No process has this address: its memory ends at the shared window, or 64 KB before 4 GB.
        unsafe { own(0xFFFF_FFF0).read_volatile() };
    }
    address
}

/// Traps if the program may not change these bytes. Whoever takes a lock for an access asks this
/// before: a trap in the middle would leave the lock taken for ever.
#[inline]
pub fn check_writable(address: u64, length: u64) {
    checked(address, length, true);
}

#[inline(always)]
fn may_access_low(address: u64, length: u64, needs_write: bool) -> bool {
    if needs_write { may_write(address, length) } else { may_read(address, length) }
}

/// The place of these bytes, if the program may access them by a far address.
fn far_access(address: u64, length: u64, needs_write: bool) -> Option<u32> {
    let place = place_of_far(address)?;
    let may_access = if place < SHARED {
        may_access_low(place as u64, length, needs_write)
    } else {
        may_access_behind(place, length, needs_write)
    };
    may_access.then_some(place)
}

/// The same for a place behind the shared window. The last page there is never mapped.
fn may_access_behind(place: u32, length: u64, needs_write: bool) -> bool {
    let fits = place.checked_add(length as u32 - 1).is_some();
    fits && (!IS_CHECKED || ends_allow(place as u64, length, needs_write))
}

/// May the program access these bytes in the shared window, by their usual address or by another
/// name? Nobody else's memory may be found there, so this looks at all pages.
fn may_access_shared(address: u64, length: u64, needs_write: bool) -> bool {
    let right = if needs_write { WRITE } else { u8::MAX };
    let place = match address {
        0..=0xFFFF_FFFF => Some(address as u32),
        // With a table, this name has to be in use. Without one, nobody knows.
        _ if has_names() && (!has_far() || distance(address) == Some(0)) => named_place(address),
        _ => None,
    };
    let is_right = |place: u32| {
        let last = place as u64 + length.max(1) - 1;
        let mut pages = place as u64 >> 12..=last >> 12;
        last <= LAST_SHARED.load(Relaxed) as u64
            && pages.all(|page| allowed(page << 12) & right != 0)
    };
    place.is_some_and(|place| is_shared(place as u64) && (!IS_CHECKED || is_right(place)))
}

/// Like `may_read` or `may_write`, also for shared memory, far addresses and those with something
/// in the top byte.
pub fn may_access(address: u64, length: u64, needs_write: bool) -> bool {
    let address = without_tag(address);
    may_access_low(address, length, needs_write)
        || far_access(address, length, needs_write).is_some()
        || may_access_shared(address, length, needs_write)
}

/// The address without the top byte, as Linux reports it. The upper half of all addresses
/// belongs to the kernel. There it stays.
pub fn without_tag(address: u64) -> u64 {
    if address >> 55 & 1 == 0 { address << 8 >> 8 } else { address }
}

#[inline(always)]
pub fn read<T: Number>(control: &Control, address: u64) -> T {
    if !may_read(address, size_of::<T>() as u64) {
        return read_elsewhere(control, address);
    }
    read_own(address)
}

/// Reads from a place that is certainly in the process's own memory, and allowed.
#[inline(always)]
pub fn read_own<T: Number>(address: u64) -> T {
    debug_assert!(!is_shared(address) || !IS_CHECKED);
    unsafe { own(address).cast::<T>().read_unaligned() }
}

#[cold]
#[inline(never)]
fn read_elsewhere<T: Number>(control: &Control, address: u64) -> T {
    let address = checked_slowly(address, size_of::<T>() as u64, false);
    if !is_shared(address) {
        return read_own(address);
    }
    let mut value = T::default();
    unsafe { shared::copy_in(control, (&raw mut value).cast(), address, size_of::<T>()) };
    value
}

#[inline(always)]
pub fn write<T: Number>(control: &Control, address: u64, value: T) {
    if !may_write(address, size_of::<T>() as u64) {
        return write_elsewhere(control, address, value);
    }
    unsafe { own(address).cast::<T>().write_unaligned(value) }
}

/// Like `write`, for an address that is certainly in the process's own memory, and allowed.
#[inline(always)]
pub fn write_own<T: Number>(address: u64, value: T) {
    debug_assert!(may_write(address, size_of::<T>() as u64));
    unsafe { own(address).cast::<T>().write_unaligned(value) }
}

#[cold]
#[inline(never)]
fn write_elsewhere<T: Number>(control: &Control, address: u64, value: T) {
    let address = checked_slowly(address, size_of::<T>() as u64, true);
    if is_shared(address) {
        unsafe { shared::copy_out(control, address, (&raw const value).cast(), size_of::<T>()) };
    } else {
        unsafe { own(address).cast::<T>().write_unaligned(value) }
    }
}

pub fn read_bytes(control: &Control, address: u64, to: &mut [u8]) {
    let address = near(address);
    if cfg!(target_family = "wasm") && is_shared(address) {
        unsafe { shared::copy_in(control, to.as_mut_ptr(), address, to.len()) };
        return;
    }
    unsafe { own(address).copy_to(to.as_mut_ptr(), to.len()) }
}

pub fn write_bytes(control: &Control, address: u64, from: &[u8]) {
    let address = near(address);
    if cfg!(target_family = "wasm") && is_shared(address) {
        unsafe { shared::copy_out(control, address, from.as_ptr(), from.len()) };
        return;
    }
    unsafe { own(address).copy_from(from.as_ptr(), from.len()) }
}

/// Copies like `memmove`: the ranges may overlap.
pub fn copy(control: &Control, to: u64, from: u64, length: usize) {
    let (to, from) = (near(to), near(from));
    if cfg!(target_family = "wasm") && (is_shared(to) || is_shared(from)) {
        return copy_with_buffer(control, to, from, length);
    }
    unsafe { own(to).copy_from(own(from), length) }
}

/// Rust cannot copy from one wasm memory to another, so this takes a detour.
#[cold]
fn copy_with_buffer(control: &Control, to: u64, from: u64, length: usize) {
    let mut buffer = [0; 256];
    let is_backwards = to > from && to < from + length as u64;
    let mut done = 0;
    while done < length {
        let size = buffer.len().min(length - done);
        let at = (if is_backwards { length - done - size } else { done }) as u64;
        read_bytes(control, from + at, &mut buffer[..size]);
        write_bytes(control, to + at, &buffer[..size]);
        done += size;
    }
}

/// Sets all bytes to the same value.
pub fn fill(control: &Control, to: u64, value: u8, length: usize) {
    let to = near(to);
    if cfg!(target_family = "wasm") && is_shared(to) {
        let buffer = [value; 256];
        for at in (0..length).step_by(buffer.len()) {
            let size = buffer.len().min(length - at);
            write_bytes(control, to + at as u64, &buffer[..size]);
        }
        return;
    }
    unsafe { own(to).write_bytes(value, length) }
}

/// Sets memory of the process to zero. Not for the shared window.
pub fn clear(address: u64, length: usize) {
    debug_assert!(!is_shared(address));
    unsafe { own(address).write_bytes(0, length) }
}

/// Is the thread's check-in flag set?
#[inline(always)]
pub fn flag(control: &Control) -> bool {
    unsafe { shared::load32(control.flag) != 0 }
}

// --- What exists --------------------------------------------------------------------

/// How large the process's memory has to be, in units of 64 KB, for everything that is mapped.
#[cfg(target_family = "wasm")]
static SIZE: AtomicU32 = AtomicU32::new(0);

/// Makes the memory large enough for all addresses below `end`. Returns false if there is no
/// more. `step` is how much more to take at least at once, if possible, in units of 64 KB. Growing
/// is expensive: each thread of the process has to tell all modules with translated code, and there can
/// be ten thousand of them. But memory that nobody writes to costs nothing, so a large memory grows by
/// an eighth.
///
/// `enlarge` does it, because the host counts how large all memories are together. It gets the size that is needed and
/// the one that would be good, and returns false if there is not even the first one.
#[cfg(target_family = "wasm")]
pub fn grow(end: u32, step: u32, enlarge: impl Fn(u32, u32) -> bool) -> bool {
    use core::arch::wasm32::memory_size;
    const UNIT: u32 = 0x1_0000;
    let needed = end.div_ceil(UNIT);
    if needed > SIZE.load(SeqCst) {
        // This can be too small, but never too large. Most programs need no more than there is at the start.
        let known = memory_size::<0>() as u32;
        if needed <= known {
            SIZE.fetch_max(known, SeqCst);
            return true;
        }
        /// The last 64 KB never exist, so that there is an address that always traps.
        const MOST: u32 = 0xFFFF;
        let most = if needed > SHARED / UNIT { MOST } else { SHARED / UNIT };
        let generous = needed.saturating_add(needed / 8).next_multiple_of(step).min(most);
        if !enlarge(needed, generous) {
            return false;
        }
        // Another thread may have done it. See `notice_growth`.
        core::arch::wasm32::memory_grow::<0>(0);
        SIZE.fetch_max(memory_size::<0>() as u32, SeqCst);
    }
    true
}

/// Call this before anything but ordinary loads and stores in memory that another thread may
/// have just added. V8 lets a thread use the old size for a while, and until then atomic
/// instructions, `memory.fill` and `memory.copy` trap. Asking for no growth at all makes it
/// look again.
#[inline]
pub fn notice_growth() {
    #[cfg(target_family = "wasm")]
    if core::arch::wasm32::memory_size::<0>() < SIZE.load(SeqCst) as usize {
        core::arch::wasm32::memory_grow::<0>(0);
    }
}

/// After an access has trapped although it is allowed: makes sure that this thread knows how
/// large both memories are.
#[cfg(target_family = "wasm")]
pub fn look_again() {
    core::arch::wasm32::memory_grow::<0>(0);
    unsafe { shared::look_again() };
}

/// For a thread that goes on in another worker: makes sure that this one knows both sizes.
#[cfg(target_family = "wasm")]
pub fn learn_sizes() {
    notice_growth();
    unsafe { shared::learn_size() };
}

/// For the child after `fork`: its memory is a new one, and may be smaller.
#[cfg(target_family = "wasm")]
pub fn forget_size() {
    SIZE.store(core::arch::wasm32::memory_size::<0>() as u32, SeqCst);
}

/// Atomic access to 1, 2, 4 or 8 bytes. The address has to be a multiple of the
/// size, as on the real CPU. All of these are ordered with everything else.
pub mod atomic {
    use super::*;
    use core::sync::atomic::{AtomicU8, AtomicU16, AtomicU32, AtomicU64, Ordering::SeqCst};

    macro_rules! by_size {
        ($size:expr, $address:expr, $cell:ident => $body:expr) => {
            unsafe {
                match $size {
                    1 => {
                        let $cell = &*own($address).cast::<AtomicU8>();
                        $body
                    }
                    2 => {
                        let $cell = &*own($address).cast::<AtomicU16>();
                        $body
                    }
                    4 => {
                        let $cell = &*own($address).cast::<AtomicU32>();
                        $body
                    }
                    _ => {
                        let $cell = &*own($address).cast::<AtomicU64>();
                        $body
                    }
                }
            }
        };
    }

    #[inline]
    pub fn load(control: &Control, address: u64, size: u32) -> u64 {
        let address = checked(address, size as u64, false);
        if cfg!(target_family = "wasm") && is_shared(address) {
            return unsafe { shared::load(control, address, size) };
        }
        by_size!(size, address, cell => cell.load(SeqCst) as u64)
    }

    #[inline]
    pub fn store(control: &Control, address: u64, size: u32, value: u64) {
        let address = checked(address, size as u64, true);
        if cfg!(target_family = "wasm") && is_shared(address) {
            return unsafe { shared::store(control, address, size, value) };
        }
        by_size!(size, address, cell => cell.store(value as _, SeqCst))
    }

    /// Returns the old value. The new one is only stored if that was `expected`.
    #[inline]
    pub fn compare_exchange(
        control: &Control,
        address: u64,
        size: u32,
        expected: u64,
        new: u64,
    ) -> u64 {
        let address = checked(address, size as u64, true);
        if cfg!(target_family = "wasm") && is_shared(address) {
            return unsafe { shared::compare_exchange(control, address, size, expected, new) };
        }
        by_size!(size, address, cell => match cell.compare_exchange(expected as _, new as _, SeqCst, SeqCst) {
            Ok(old) | Err(old) => old as u64,
        })
    }

    /// Returns the old value.
    #[inline]
    pub fn change(control: &Control, address: u64, size: u32, change: Change, operand: u64) -> u64 {
        let address = checked(address, size as u64, true);
        if cfg!(target_family = "wasm") && is_shared(address) {
            return unsafe { shared::change(control, address, size, change, operand) };
        }
        by_size!(size, address, cell => match change {
            Change::Add => cell.fetch_add(operand as _, SeqCst) as u64,
            Change::Sub => cell.fetch_sub(operand as _, SeqCst) as u64,
            Change::And => cell.fetch_and(operand as _, SeqCst) as u64,
            Change::Or => cell.fetch_or(operand as _, SeqCst) as u64,
            Change::Xor => cell.fetch_xor(operand as _, SeqCst) as u64,
            Change::Swap => cell.swap(operand as _, SeqCst) as u64,
        })
    }
}

/// The shared memory of the container. These functions are written by hand in
/// shared-memory.wat and merged into the emulator after compilation. A place is an
/// address in that memory.
#[cfg(target_family = "wasm")]
mod shared {
    use super::{Change, Control, SHARED};

    #[link(wasm_import_module = "shared-memory")]
    unsafe extern "C" {
        #[link_name = "load32"]
        fn load32_at(address: u32) -> u32;
        #[link_name = "copy_in"]
        fn copy_in_from(to: *mut u8, place: u32, len: u32);
        #[link_name = "copy_out"]
        fn copy_out_to(place: u32, from: *const u8, len: u32);
        #[link_name = "load"]
        fn load_at(place: u32, size: u32) -> u64;
        #[link_name = "store"]
        fn store_at(place: u32, size: u32, value: u64);
        #[link_name = "compare_exchange"]
        fn compare_exchange_at(place: u32, size: u32, expected: u64, new: u64) -> u64;
        #[link_name = "change"]
        fn change_at(place: u32, size: u32, change: u32, operand: u64) -> u64;
        pub fn look_again();
        pub fn learn_size();
    }

    #[inline(always)]
    fn place(address: u64) -> u32 {
        address as u32 & !SHARED
    }

    pub unsafe fn load32(address: u32) -> u32 {
        unsafe { load32_at(address) }
    }
    pub unsafe fn copy_in(_: &Control, to: *mut u8, address: u64, len: usize) {
        unsafe { copy_in_from(to, place(address), len as u32) }
    }
    pub unsafe fn copy_out(_: &Control, address: u64, from: *const u8, len: usize) {
        unsafe { copy_out_to(place(address), from, len as u32) }
    }
    pub unsafe fn load(_: &Control, address: u64, size: u32) -> u64 {
        unsafe { load_at(place(address), size) }
    }
    pub unsafe fn store(_: &Control, address: u64, size: u32, value: u64) {
        unsafe { store_at(place(address), size, value) }
    }
    pub unsafe fn compare_exchange(
        _: &Control,
        address: u64,
        size: u32,
        expected: u64,
        new: u64,
    ) -> u64 {
        unsafe { compare_exchange_at(place(address), size, expected, new) }
    }
    pub unsafe fn change(
        _: &Control,
        address: u64,
        size: u32,
        change: Change,
        operand: u64,
    ) -> u64 {
        unsafe { change_at(place(address), size, change as u32, operand) }
    }
}

// --- On the PC, for tests -----------------------------------------------------------

#[cfg(not(target_family = "wasm"))]
static BASE: core::sync::atomic::AtomicUsize = core::sync::atomic::AtomicUsize::new(0);

/// Tells this module where the 4 GB of guest memory are. Tests reserve them.
#[cfg(not(target_family = "wasm"))]
pub fn set_base(base: *mut u8) {
    BASE.store(base as usize, core::sync::atomic::Ordering::Relaxed);
}

#[cfg(not(target_family = "wasm"))]
#[inline(always)]
fn own(address: u64) -> *mut u8 {
    (BASE.load(core::sync::atomic::Ordering::Relaxed) + address as u32 as usize) as *mut u8
}

/// The PC has no separate shared memory, so only the flag is needed: it is an
/// ordinary guest address there.
#[cfg(not(target_family = "wasm"))]
mod shared {
    use super::{Change, Control, own};

    pub unsafe fn load32(address: u32) -> u32 {
        if address == 0 { 0 } else { unsafe { own(address as u64).cast::<u32>().read_volatile() } }
    }
    pub unsafe fn copy_in(_: &Control, _: *mut u8, _: u64, _: usize) {}
    pub unsafe fn copy_out(_: &Control, _: u64, _: *const u8, _: usize) {}
    pub unsafe fn load(_: &Control, _: u64, _: u32) -> u64 {
        0
    }
    pub unsafe fn store(_: &Control, _: u64, _: u32, _: u64) {}
    pub unsafe fn compare_exchange(_: &Control, _: u64, _: u32, _: u64, _: u64) -> u64 {
        0
    }
    pub unsafe fn change(_: &Control, _: u64, _: u32, _: Change, _: u64) -> u64 {
        0
    }
}
