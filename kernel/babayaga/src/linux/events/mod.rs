//! Waiting for many things at once: epoll, eventfd, timerfd, signalfd, pidfd, inotify,
//! poll and select.

mod epoll;
mod eventfd;
mod inotify;
pub mod pidfd;
mod poll;
mod signalfd;
mod timerfd;

pub use eventfd::Counter;

use super::{Args, ENOSYS};
use crate::abi::{EINVAL, O_CLOEXEC, O_NONBLOCK, O_RDWR};
use crate::files::{OpenFile, Special};
use crate::program::Address;
use crate::thread::Thread;
use crate::{Error, Result, heap};
use core::hint::black_box;
use core::ptr;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        // eventfd2
        19 => eventfd::create(thread, args.uint(0), args.uint(1)),
        // epoll_create1, epoll_ctl, epoll_pwait, epoll_pwait2
        20..=22 | 441 => epoll::call(thread, number, args),
        // inotify_init1, inotify_add_watch, inotify_rm_watch
        26..=28 => inotify::call(thread, number, args),
        // pselect6, ppoll
        72 | 73 => poll::call(thread, number, args),
        // signalfd4
        74 => signalfd::call(thread, args),
        // timerfd_create, timerfd_settime, timerfd_gettime
        85..=87 => timerfd::call(thread, number, args),
        // pidfd_open
        434 => pidfd::call(thread, args),
        _ => Err(Error(ENOSYS)),
    }
}

/// Gives the process a new file for reading and writing, see `open_for`.
fn open<T: Special + 'static>(thread: &Thread, file: T, flags: u32) -> Result<i64> {
    open_for(O_RDWR, thread, file, flags)
}

/// Gives the process a new file. If that fails, nothing is left of it. Of `flags`,
/// only O_NONBLOCK and O_CLOEXEC count, which have other names in some calls.
fn open_for<T: Special + 'static>(access: u32, thread: &Thread, file: T, flags: u32) -> Result<i64> {
    let place = heap::allocate(size_of::<T>())?.cast::<T>();
    unsafe { place.write(file) };
    let special: &'static T = unsafe { &*place };
    let file =
        OpenFile::for_special(special, access | flags & O_NONBLOCK).inspect_err(|_| special.close())?;
    add(thread, file, flags)
}

fn add(thread: &Thread, file: &'static OpenFile, flags: u32) -> Result<i64> {
    let added = thread.process().files.add(file, flags & O_CLOEXEC != 0, 0);
    added.map(i64::from).inspect_err(|_| file.release())
}

/// Releases what `open` got. For `Special::close`.
///
/// Rust relies on it that nobody writes to something behind a `&T`, unless there is a lock, an
/// atomic or a `Field` in it. So it leaves such writes out, and one of them puts the block on
/// the list of free ones. `black_box` hides from it where the address comes from.
fn release<T>(file: &'static T) {
    let file = black_box(ptr::from_ref(file).cast_mut());
    unsafe { file.drop_in_place() };
    heap::release(file.cast(), size_of::<T>());
}

fn check_flags(flags: u32) -> Result<()> {
    if flags & !(O_NONBLOCK | O_CLOEXEC) != 0 { Err(Error(EINVAL)) } else { Ok(()) }
}

/// The signals that a call blocks while it waits, if it does.
pub fn read_mask(mask: Address, size: i64) -> Result<Option<u64>> {
    if mask == Address::NULL {
        return Ok(None);
    }
    if size != size_of::<u64>() as i64 {
        return Err(Error(EINVAL));
    }
    mask.read().map(Some)
}
