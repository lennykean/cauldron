//! The memory of the program that made the call, and the shared memory of its
//! container.
//!
//! Those are a second and a third wasm memory, and Rust can only address the
//! first one. The functions that reach them are written by hand in
//! program-memory.wat and merged into the kernel after compilation.

use crate::thread::{HOST, Thread, current};
use crate::{Error, Result, abi::EFAULT, abi::EINVAL, file_system, host};
use core::mem::MaybeUninit;
use core::slice::{from_raw_parts, from_raw_parts_mut};

/// An address in the program's memory. It means nothing in the kernel's own.
/// From `SHARED_WINDOW` on, it means a place in the shared memory.
#[repr(transparent)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Address(pub u32);

/// Programs see the shared memory of their container from this address on. See
/// docs/machine.md.
pub const SHARED_WINDOW: u32 = 0xC000_0000;

/// The first page of the shared memory holds the check-in flags. No program has a
/// reason to pass an address in it.
pub const FLAGS_SIZE: u32 = 65536;

/// Null pointers, also with a small offset. No compiler puts anything here.
const NULLS: u32 = 1024;

/// What `may_share` asks for, as in `mmap`. Whoever may do one of these may also read.
const ANY: u32 = 7;
const WRITE: u32 = 2;

/// Emulated programs have nothing below this address, see docs/machine.md.
const LOWEST_EMULATED: u64 = 0x1_0000;

/// "Far addresses" in docs/machine.md: the only distance that leads behind the shared window.
const DISTANCE_BEHIND: u32 = 0x1000_0000;

/// "The same memory twice" in docs/machine.md: a place in the shared window has more names, which
/// differ in these bits. The first one is not in use.
const NAME_BITS: u64 = 0xFFF << 35;
const FIRST_NAME: u64 = 2 << 35;

/// Where the own memory of the current program goes on behind the shared window, or 0: a few emulated processes
/// need more than 3 GB, see "Memory behind the shared window" in docs/machine.md. This is asked
/// for each pointer, so it must not look at the size of the memory: only `memory.grow(0)` is certain to
/// know it, and with that the browser interrupts all threads of the process.
fn places_behind_window() -> u32 {
    if current().process().is_emulated() { unsafe { places_behind() } } else { 0 }
}

/// Is this the process's own memory again? While a process gets that, its memory is
/// already larger, but nothing is there yet.
fn is_behind_window(place: u32) -> bool {
    place >= shared_window_end()
}

/// The first place that is behind the shared memory which the current program can see.
pub fn shared_window_end() -> u32 {
    match places_behind_window() {
        0 => u32::MAX,
        places => places,
    }
}

#[link(wasm_import_module = "program-memory")]
unsafe extern "C" {
    // The copies return 0, or 1 if the program may not use part of the range. In
    // that case they copy nothing.
    fn copy_in(to: *mut u8, from: Address, len: u32) -> u32;
    fn copy_out(to: Address, from: *const u8, len: u32) -> u32;
    /// Where the own memory of a process goes on behind the shared window, or 0.
    fn places_behind() -> u32;
    /// "Far addresses" in docs/machine.md: the entry for 64 MB of addresses in the table of the process, or
    /// 0 if they lead nowhere.
    fn far_entry(slot: u32) -> u32;
    /// Only for addresses in the shared window.
    fn is_forbidden(address: Address, len: u32, right: u32) -> u32;
    fn copy_shared_in(to: *mut u8, from: u32, len: u32) -> u32;
    fn copy_shared_out(to: u32, from: *const u8, len: u32) -> u32;
    fn copy_shared_to_program(to: Address, from: u32, len: u32) -> u32;
    fn move_shared(to: u32, from: u32, len: u32) -> u32;
    fn clear_shared(to: u32, len: u32) -> u32;
    // These return the old value, or -1 if the address is wrong.
    fn load(address: Address) -> i64;
    fn load_shared(address: u32) -> i64;
    fn exchange(address: Address, expected: u32, new: u32) -> i64;
    fn exchange_shared(address: u32, expected: u32, new: u32) -> i64;
    fn set_flag(address: u32, value: u32);
    fn flag(address: u32) -> u32;
    fn shared_pages() -> u32;
    fn grow_shared(pages: u32) -> u32;
    #[link_name = "check_stack"]
    #[allow(improper_ctypes)] // Only the address matters.
    fn check_stack_of(thread: *const Thread);
    #[link_name = "check_pages"]
    fn set_page_checks(is_on: u32) -> u32;
    #[link_name = "set_page_table"]
    fn use_page_table(address: u32);
    fn is_usable(address: Address, right: u32) -> u32;
}

/// What a program needs to do with a page, as `is_usable` wants it. Whoever may write or
/// run something may also read it.
const TO_READ: u32 = 7;
const TO_WRITE: u32 = 2;

/// Traps if the native stack is almost full. See program-memory.wat.
#[inline(always)]
pub fn check_stack(thread: &Thread) {
    unsafe { check_stack_of(thread) };
}

/// Says whether addresses come from an emulated program from here on. It may only use the
/// pages that its emulator has mapped, and only in the way that `mprotect` allows. Every
/// call begins without this, because emulators also call the kernel for themselves.
#[inline(always)]
pub fn check_pages(is_on: bool) {
    unsafe { set_page_checks(is_on as u32) };
}

/// Where the bytes about the pages are in the memory of this process.
pub fn set_page_table(address: u32) {
    unsafe { use_page_table(address) };
}

/// The same for as long as `act` runs, for addresses that do not come from the call.
pub fn with_page_checks<T>(is_on: bool, act: impl FnOnce() -> T) -> T {
    let was_on = unsafe { set_page_checks(is_on as u32) };
    let result = act();
    unsafe { set_page_checks(was_on) };
    result
}

/// The shared memory of the caller's container, by its own addresses. Programs add
/// `SHARED_WINDOW`. The kernel thread belongs to no container and cannot use this.
#[allow(dead_code)] // For whoever builds shared memory.
pub mod shared {
    use super::*;

    /// How many pages of 64 KB it has.
    pub fn pages() -> u32 {
        unsafe { shared_pages() }
    }

    /// Makes it larger. Returns how many pages it had before.
    pub fn grow(pages: u32) -> Result<u32> {
        match unsafe { grow_shared(pages) } {
            u32::MAX => Err(Error(crate::abi::ENOMEM)),
            before => Ok(before),
        }
    }

    pub fn read(from: u32, to: &mut [u8]) -> Result<()> {
        check(unsafe { copy_shared_in(to.as_mut_ptr(), from, to.len() as u32) }, to.len() as u32)
    }

    pub fn write(to: u32, from: &[u8]) -> Result<()> {
        check(unsafe { copy_shared_out(to, from.as_ptr(), from.len() as u32) }, from.len() as u32)
    }

    pub fn clear(to: u32, len: u32) -> Result<()> {
        check(unsafe { clear_shared(to, len) }, len)
    }
}

/// The check-in flag of a thread's slot, in page 0 of the shared memory of its
/// container. A thread that sees it set makes a call soon.
///
/// The caller is in the same container, or it is the kernel thread. That one has no
/// shared memory of its own, so JavaScript does it.
pub fn set_check_in_flag(container: u32, slot: usize, is_set: bool) {
    if core::ptr::eq(current(), HOST) {
        host::set_flag(container, slot, is_set);
    } else {
        unsafe { set_flag(slot as u32 * 64, is_set as u32) };
    }
}

/// Only for a thread of the caller's container.
pub fn check_in_flag(slot: usize) -> bool {
    unsafe { flag(slot as u32 * 64) != 0 }
}

/// As on Linux, a copy of nothing works with any address.
#[inline(always)]
fn check(failed: u32, len: u32) -> Result<()> {
    if failed == 0 || len == 0 { Ok(()) } else { Err(Error(EFAULT)) }
}

fn check_value(value: i64) -> Result<u32> {
    u32::try_from(value).map_err(|_| Error(EFAULT))
}

/// How far the place of a far address is from its lower half, if an emulated program has such
/// addresses. See docs/machine.md.
fn distance_of_far(address: u64) -> Option<u32> {
    const SLOT_SIZE: u32 = 1 << 26;
    if address >> 47 != 0 {
        return None;
    }
    let entry = unsafe { far_entry((address / SLOT_SIZE as u64) as u32) };
    let first = address as u32 / SLOT_SIZE * SLOT_SIZE;
    (entry != 0).then_some(entry.wrapping_sub(SLOT_SIZE).wrapping_sub(first))
}

impl Address {
    pub const NULL: Address = Address(0);

    /// Using this always fails, but it is not `NULL`, which often means that there is
    /// nothing to use.
    const NOWHERE: Address = Address(SHARED_WINDOW);

    /// A pointer of an emulated program. Programs only have memory below 4 GB, except for those
    /// with far addresses, and for shared memory that is mapped twice. Linux ignores the top byte
    /// of a pointer on arm64.
    pub fn of(pointer: u64) -> Result<Address> {
        match pointer & 0x00ff_ffff_ffff_ffff {
            1..LOWEST_EMULATED if current().process().is_emulated() => Ok(Address::NOWHERE),
            address if address >> 32 == 0 => Ok(Address(address as u32)),
            _ if !current().process().is_emulated() => Err(Error(EFAULT)),
            address => match u32::try_from(address & !NAME_BITS) {
                // The addresses of names have a distance of 0, if the process has a table.
                _ if let Some(distance) = distance_of_far(address)
                    && (distance != 0 || (address as u32) < SHARED_WINDOW) =>
                {
                    Address::in_own((address as u32).wrapping_add(distance), distance)
                }
                Ok(SHARED_WINDOW..) if address >= FIRST_NAME => Ok(Address(address as u32)),
                _ => Err(Error(EFAULT)),
            },
        }
    }

    /// Far addresses that the program does not have lead to the shared window.
    fn in_own(place: u32, distance: u32) -> Result<Address> {
        let is_behind = distance == DISTANCE_BEHIND && is_behind_window(place);
        if place < SHARED_WINDOW || is_behind { Ok(Address(place)) } else { Err(Error(EFAULT)) }
    }

    pub fn add(self, offset: u32) -> Address {
        Address(self.0.wrapping_add(offset))
    }

    /// The address in the shared memory. `None` means that this is in the program's
    /// own memory. Whoever uses the address checks that it is not beyond the end.
    #[inline(always)]
    pub fn in_shared(self) -> Result<Option<u32>> {
        match self.0.checked_sub(SHARED_WINDOW) {
            None if self.0 < NULLS => Err(Error(EFAULT)),
            None => Ok(None),
            Some(_) if is_behind_window(self.0) => Ok(None),
            Some(0..FLAGS_SIZE) => Err(Error(EFAULT)),
            place => Ok(place),
        }
    }

    /// Has the program mapped these bytes of the shared memory itself, with this right? What is
    /// there otherwise can belong to other processes of the container.
    fn may_share(self, len: u32, right: u32) -> bool {
        unsafe { is_forbidden(self, len, right) == 0 }
    }

    /// Copies from the program to the kernel.
    #[inline(always)]
    pub unsafe fn read_to(self, to: *mut u8, len: u32) -> Result<()> {
        let failed = match self.in_shared() {
            Ok(None) => unsafe { copy_in(to, self, len) },
            Ok(Some(from)) if self.may_share(len, ANY) => unsafe { copy_shared_in(to, from, len) },
            _ => 1,
        };
        check(failed, len)
    }

    /// Copies from the kernel to the program.
    #[inline(always)]
    pub unsafe fn write_from(self, from: *const u8, len: u32) -> Result<()> {
        let failed = match self.in_shared() {
            Ok(None) => unsafe { copy_out(self, from, len) },
            Ok(Some(to)) if self.may_share(len, WRITE) => unsafe { copy_shared_out(to, from, len) },
            _ => 1,
        };
        check(failed, len)
    }

    /// Copies from the shared memory to the program, which can be another place there.
    fn copy_from_shared(self, from: u32, len: u32) -> Result<()> {
        let failed = match self.in_shared()? {
            None => unsafe { copy_shared_to_program(self, from, len) },
            Some(to) if self.may_share(len, WRITE) => unsafe { move_shared(to, from, len) },
            Some(_) => 1,
        };
        check(failed, len)
    }

    /// Reads a number that other threads may change at the same time.
    pub fn load(self) -> Result<u32> {
        self.check_alignment()?;
        check_value(match self.in_shared()? {
            None => unsafe { load(self) },
            Some(address) if self.may_share(4, ANY) => unsafe { load_shared(address) },
            Some(_) => -1,
        })
    }

    /// Stores `new` if the number is `expected`, in one step. Returns the number
    /// from before.
    pub fn exchange(self, expected: u32, new: u32) -> Result<u32> {
        self.check_alignment()?;
        check_value(match self.in_shared()? {
            None => unsafe { exchange(self, expected, new) },
            Some(address) if self.may_share(4, WRITE) => unsafe { exchange_shared(address, expected, new) },
            Some(_) => -1,
        })
    }

    /// Has an emulated program one of these rights for the page that this is in? They are the
    /// same numbers as for `mmap`. This is for its own memory, not for the shared one.
    pub fn allows(self, rights: u32) -> bool {
        with_page_checks(true, || unsafe { is_usable(self, rights) != 0 })
    }

    fn check_alignment(self) -> Result<()> {
        if self.0.is_multiple_of(4) { Ok(()) } else { Err(Error(EINVAL)) }
    }

    /// How many of the next `len` bytes come before the first page that the program may not
    /// use.
    fn usable(self, len: u32, right: u32) -> u32 {
        const PAGE: u32 = 4096;
        let mut done = 0;
        while done < len {
            let here = self.add(done);
            let is_usable = match here.in_shared() {
                Ok(None) => unsafe { is_usable(here, right) != 0 },
                Ok(Some(place)) => place >> 16 < shared::pages() && here.may_share(1, right),
                Err(_) => false,
            };
            if !is_usable {
                break;
            }
            done += (PAGE - here.0 % PAGE).min(len - done);
        }
        done
    }

    pub fn read_bytes(self, to: &mut [u8]) -> Result<()> {
        unsafe { self.read_to(to.as_mut_ptr(), to.len() as u32) }
    }

    pub fn write_bytes(self, from: &[u8]) -> Result<()> {
        unsafe { self.write_from(from.as_ptr(), from.len() as u32) }
    }

    /// Reads a structure. `T` must be valid for any contents, which is true for
    /// everything in abi.rs.
    pub fn read<T: Copy>(self) -> Result<T> {
        let mut value = MaybeUninit::<T>::uninit();
        unsafe {
            self.read_to(value.as_mut_ptr().cast(), size_of::<T>() as u32)?;
            Ok(value.assume_init())
        }
    }

    pub fn write<T: Copy>(self, value: &T) -> Result<()> {
        unsafe { self.write_from((value as *const T).cast(), size_of::<T>() as u32) }
    }

    /// Like `read`, but a null pointer means that there is nothing to read.
    pub fn read_optional<T: Copy>(self) -> Result<Option<T>> {
        if self == Address::NULL { Ok(None) } else { self.read().map(Some) }
    }

    /// Like `write`, but does nothing for a null pointer.
    pub fn write_optional<T: Copy>(self, value: &T) -> Result<()> {
        if self == Address::NULL { Ok(()) } else { self.write(value) }
    }
}

/// Which memory a buffer is in.
#[derive(Clone, Copy)]
enum Place {
    Program(Address),
    Kernel(*mut u8),
}

/// A part of a buffer that is in several places in the program's memory, as for
/// `readv` and `sendmsg`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Piece {
    pub address: Address,
    pub len: u32,
}

/// A buffer in one or more pieces, and how far it was used. Reading and writing
/// share this.
#[derive(Clone, Copy)]
struct Pieces<'a> {
    /// What is left of the current piece.
    place: Place,
    left: u32,
    /// The pieces after that, and their length together.
    rest: &'a [Piece],
    rest_len: u32,
    done: u32,
}

impl<'a> Pieces<'a> {
    fn new(place: Place, len: u32) -> Self {
        Self { place, left: len, rest: &[], rest_len: 0, done: 0 }
    }

    /// Together, the pieces must be shorter than 2 GB.
    fn of(pieces: &'a [Piece]) -> Self {
        let rest_len = pieces.iter().map(|piece| piece.len).sum();
        let mut this = Self { rest: pieces, rest_len, ..Self::new(Place::Program(Address::NULL), 0) };
        this.next_piece();
        this
    }

    #[inline(always)]
    fn len(&self) -> usize {
        (self.left + self.rest_len) as usize
    }

    #[inline(always)]
    fn next_piece(&mut self) {
        if self.left == 0 && self.rest_len > 0 {
            self.find_next_piece();
        }
    }

    #[inline(never)]
    fn find_next_piece(&mut self) {
        while let (0, [piece, rest @ ..]) = (self.left, self.rest) {
            self.place = Place::Program(piece.address);
            // It is less than the whole piece after a `limit`.
            self.left = piece.len.min(self.rest_len);
            self.rest = rest;
            self.rest_len -= self.left;
        }
    }

    /// Goes on behind the next `len` bytes, which are all in the current piece.
    #[inline(always)]
    fn advance(&mut self, len: u32) {
        debug_assert!(len <= self.left);
        self.place = match self.place {
            Place::Program(address) => Place::Program(address.add(len)),
            Place::Kernel(at) => Place::Kernel(at.wrapping_add(len as usize)),
        };
        self.left -= len;
        self.done += len;
        self.next_piece();
    }

    /// The same for any number of bytes.
    fn skip(&mut self, mut len: usize) {
        while len > 0 && self.len() > 0 {
            let count = len.min(self.left as usize);
            self.advance(count as u32);
            len -= count;
        }
    }

    /// Leaves out everything after the next `len` bytes.
    fn limit(&mut self, len: usize) {
        if len < self.len() {
            self.left = self.left.min(len as u32);
            self.rest_len = len as u32 - self.left;
        }
    }

    /// Leaves out everything from the first page on that the program may not use. Returns
    /// whether anything is left.
    fn limit_to_usable(&mut self, right: u32) -> bool {
        let rest = self.rest.iter().map(|piece| (Place::Program(piece.address), piece.len));
        let mut usable = 0;
        for (place, len) in core::iter::once((self.place, self.left)).chain(rest) {
            let Place::Program(address) = place else { return true };
            let here = address.usable(len, right);
            usable += here as usize;
            if here < len {
                break;
            }
        }
        self.limit(usable);
        usable > 0
    }

    /// Calls `copy` for the places of the next `len` bytes, with the offset of each
    /// in these bytes. If it fails halfway, what was copied before that counts.
    #[inline(always)]
    fn each(&mut self, len: usize, mut copy: impl FnMut(Place, usize, usize) -> Result<()>) -> Result<()> {
        debug_assert!(len <= self.len());
        let mut at = 0;
        while at < len {
            let count = (len - at).min(self.left as usize);
            copy(self.place, at, count)?;
            self.advance(count as u32);
            at += count;
        }
        Ok(())
    }
}

/// Where a file system puts the data that it reads. Usually that is the
/// program's memory, and the data gets there without a copy in between.
pub struct Output<'a>(Pieces<'a>);

impl<'a> Output<'a> {
    pub fn to_program(address: Address, len: u32) -> Self {
        Self(Pieces::new(Place::Program(address), len))
    }

    /// For a buffer in several pieces, which have to be shorter than 2 GB together.
    pub fn to_pieces(pieces: &'a [Piece]) -> Self {
        Self(Pieces::of(pieces))
    }

    pub fn to_kernel(bytes: &'a mut [u8]) -> Self {
        Self(Pieces::new(Place::Kernel(bytes.as_mut_ptr()), bytes.len() as u32))
    }

    /// How many bytes still fit.
    #[inline(always)]
    pub fn room(&self) -> usize {
        self.0.len()
    }

    #[inline(always)]
    pub fn written(&self) -> u32 {
        self.0.done
    }

    /// Makes the buffer end after this many more bytes, if it is longer than that.
    pub fn limit(&mut self, len: usize) {
        self.0.limit(len);
    }

    /// Makes the buffer end before the first page that the program may not use. Returns
    /// whether anything fits there.
    pub fn limit_to_usable(&mut self) -> bool {
        self.0.limit_to_usable(TO_WRITE)
    }

    /// Adds bytes. The caller makes sure that there is room.
    #[inline(always)]
    pub fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.0.each(bytes.len(), |place, at, len| {
            let from = unsafe { bytes.as_ptr().add(at) };
            match place {
                Place::Program(to) => unsafe { to.write_from(from, len as u32) },
                Place::Kernel(to) => {
                    unsafe { to.copy_from_nonoverlapping(from, len) };
                    Ok(())
                }
            }
        })
    }

    /// The same for bytes from this place in the shared memory.
    pub fn write_shared(&mut self, from: u32, len: usize) -> Result<()> {
        self.0.each(len, |place, at, len| {
            let (from, len) = (from + at as u32, len as u32);
            match place {
                Place::Program(to) => to.copy_from_shared(from, len),
                Place::Kernel(to) => check(unsafe { copy_shared_in(to, from, len) }, len),
            }
        })
    }

    /// The next `len` bytes as a buffer of their own. The caller has to `skip` what it writes
    /// to that.
    pub fn part(&mut self, len: usize) -> Output<'a> {
        let mut part = Output(Pieces { done: 0, ..self.0 });
        part.limit(len);
        part
    }

    pub fn skip(&mut self, len: usize) {
        self.0.skip(len);
    }

    pub fn write_zeros(&mut self, mut len: usize) -> Result<()> {
        static ZEROS: [u8; 4096] = [0; 4096];
        while len > 0 {
            let count = len.min(ZEROS.len());
            self.write(&ZEROS[..count])?;
            len -= count;
        }
        Ok(())
    }
}

/// How file systems see it.
impl file_system::Output for Output<'_> {
    fn room(&self) -> usize {
        self.room()
    }

    fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.write(bytes)
    }

    fn write_zeros(&mut self, len: usize) -> Result<()> {
        self.write_zeros(len)
    }

    fn place(&mut self) -> file_system::Place<&mut [u8]> {
        let len = self.0.left as usize;
        match self.0.place {
            Place::Program(address) => file_system::Place::Elsewhere { address: address.0, len },
            Place::Kernel(to) => file_system::Place::Here(unsafe { from_raw_parts_mut(to, len) }),
        }
    }

    fn advance(&mut self, len: usize) {
        self.0.advance(len as u32);
    }
}

/// Where a file system gets the data that it writes.
#[derive(Clone)]
pub struct Input<'a>(Pieces<'a>);

impl<'a> Input<'a> {
    pub fn from_program(address: Address, len: u32) -> Self {
        Self(Pieces::new(Place::Program(address), len))
    }

    /// For data in several pieces, which have to be shorter than 2 GB together.
    pub fn from_pieces(pieces: &'a [Piece]) -> Self {
        Self(Pieces::of(pieces))
    }

    pub fn from_kernel(bytes: &'a [u8]) -> Self {
        Self(Pieces::new(Place::Kernel(bytes.as_ptr().cast_mut()), bytes.len() as u32))
    }

    /// How many bytes are left.
    #[inline(always)]
    pub fn left(&self) -> usize {
        self.0.len()
    }

    #[inline(always)]
    pub fn taken(&self) -> u32 {
        self.0.done
    }

    /// Makes the data end after this many more bytes, if there are more.
    pub fn limit(&mut self, len: usize) {
        self.0.limit(len);
    }

    /// Makes the data end before the first page that the program may not use. Returns
    /// whether there is anything before it.
    pub fn limit_to_usable(&mut self) -> bool {
        self.0.limit_to_usable(TO_READ)
    }

    /// Counts bytes as taken that an earlier attempt of the same call has taken. See
    /// `Thread::progress`.
    pub fn skip(&mut self, len: usize) {
        self.0.skip(len);
    }

    /// Copies the next bytes without taking them. There have to be enough.
    pub fn peek(&self, to: &mut [u8]) -> Result<()> {
        Input(self.0).read(to)
    }

    /// Takes bytes. The caller makes sure that there are enough.
    #[inline(always)]
    pub fn read(&mut self, to: &mut [u8]) -> Result<()> {
        self.0.each(to.len(), |place, at, len| {
            let to = unsafe { to.as_mut_ptr().add(at) };
            match place {
                Place::Program(from) => unsafe { from.read_to(to, len as u32) },
                Place::Kernel(from) => {
                    unsafe { to.copy_from_nonoverlapping(from, len) };
                    Ok(())
                }
            }
        })
    }
}

impl file_system::Input for Input<'_> {
    fn left(&self) -> usize {
        self.left()
    }

    fn read(&mut self, to: &mut [u8]) -> Result<()> {
        self.read(to)
    }

    fn place(&self) -> file_system::Place<&[u8]> {
        let len = self.0.left as usize;
        match self.0.place {
            Place::Program(address) => file_system::Place::Elsewhere { address: address.0, len },
            Place::Kernel(from) => file_system::Place::Here(unsafe { from_raw_parts(from, len) }),
        }
    }

    fn advance(&mut self, len: usize) {
        self.0.advance(len as u32);
    }
}
