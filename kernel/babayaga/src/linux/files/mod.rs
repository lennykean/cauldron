//! Files, directories, and everything that is done with an open file.
//!
//! These functions read Linux's arguments and write its structures. What the calls
//! really do is in `files` and `names`, next to the calls of wosix.

mod control;
mod copying;
mod extended;
mod names;
mod opening;
mod status;
mod transfer;

pub use control::set_owner;
pub use transfer::flags_for_call;

use super::{Args, ENOSYS};
use crate::abi::*;
use crate::files::{O_DIRECT, O_LARGEFILE};
use crate::program::Address;
use crate::thread::Thread;
use crate::{Error, Result};
use core::mem::MaybeUninit;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        5..=7 => extended::set(thread, number - 5, args),
        8..=10 => extended::get(thread, number - 8, args),
        11..=13 => extended::list(thread, number - 11, args),
        14..=16 => extended::remove(thread, number - 14, args),
        17 => names::getcwd(thread, args),
        23 => opening::dup(thread, args),
        24 => opening::dup3(thread, args),
        25 => control::fcntl(thread, args),
        32 => control::flock(thread, args),
        33 => names::mknodat(thread, args),
        34 => names::mkdirat(thread, args),
        35 => names::unlinkat(thread, args),
        36 => names::symlinkat(thread, args),
        37 => names::linkat(thread, args),
        38 => names::renameat(thread, args),
        43 => status::statfs(thread, args),
        44 => status::fstatfs(thread, args),
        45 => names::truncate(thread, args),
        46 => names::ftruncate(thread, args),
        47 => transfer::fallocate(thread, args),
        48 => names::faccessat(thread, args),
        49 => names::chdir(thread, args),
        50 => names::fchdir(thread, args),
        51 => names::chroot(thread, args),
        52 => names::fchmod(thread, args),
        53 => names::fchmodat(thread, args),
        54 => names::fchownat(thread, args),
        55 => names::fchown(thread, args),
        56 => opening::openat(thread, args),
        57 => opening::close(thread, args),
        59 => opening::pipe2(thread, args),
        61 => status::getdents64(thread, args),
        62 => transfer::lseek(thread, args),
        63 => transfer::read(thread, args),
        64 => transfer::write(thread, args),
        65 => transfer::readv(thread, args),
        66 => transfer::writev(thread, args),
        67 => transfer::pread64(thread, args),
        68 => transfer::pwrite64(thread, args),
        69 => transfer::preadv(thread, args),
        70 => transfer::pwritev(thread, args),
        71 => copying::sendfile(thread, args),
        75 => copying::vmsplice(thread, args),
        76 => copying::splice(thread, args),
        77 => copying::tee(thread, args),
        78 => names::readlinkat(thread, args),
        79 => status::newfstatat(thread, args),
        80 => status::fstat(thread, args),
        81 => transfer::sync(thread),
        82 | 83 => transfer::fsync(thread, args),
        84 => transfer::sync_file_range(thread, args),
        88 => names::utimensat(thread, args),
        166 => names::umask(thread, args),
        213 => transfer::readahead(thread, args),
        223 => transfer::fadvise64(thread, args),
        267 => transfer::syncfs(thread, args),
        276 => names::renameat2(thread, args),
        279 => opening::memfd_create(thread, args),
        285 => copying::copy_file_range(thread, args),
        286 => transfer::preadv2(thread, args),
        287 => transfer::pwritev2(thread, args),
        291 => status::statx(thread, args),
        436 => opening::close_range(thread, args),
        437 => opening::openat2(thread, args),
        439 => names::faccessat2(thread, args),
        452 => names::fchmodat2(thread, args),
        // umount2, mount, pivot_root, vhangup, quotactl, and the newer calls for mounts.
        // Docker only allows them with more rights than a container usually has.
        39..=41 | 58 | 60 | 428..=433 | 442 => Err(Error(EPERM)),
        _ => Err(Error(ENOSYS)),
    }
}

/// Four flags of `open` have other values on arm64. The kernel uses those of x86-64,
/// and this turns one into the other, in both directions.
fn swap_flags(thread: &Thread, flags: u32) -> u32 {
    const PAIRS: u32 = O_DIRECT | O_LARGEFILE | O_DIRECTORY | O_NOFOLLOW;
    if thread.process().is_x86() {
        return flags;
    }
    let swapped = (flags & (O_DIRECT | O_LARGEFILE)) << 2 | (flags & (O_DIRECTORY | O_NOFOLLOW)) >> 2;
    flags & !PAIRS | swapped
}

/// Room for a path from the program's memory.
pub struct Text(MaybeUninit<[u8; PATH_MAX as usize]>);

impl Text {
    pub const fn new() -> Self {
        Self(MaybeUninit::uninit())
    }

    /// Reads a path that may be empty if the flags of the call say so.
    pub fn read_for(&mut self, from: Address, flags: u32) -> Result<&[u8]> {
        if flags & AT_EMPTY_PATH != 0 { self.read_any(from) } else { self.read(Ok(from)) }
    }

    /// Reads a path, which ends with a zero byte.
    pub fn read(&mut self, from: Result<Address>) -> Result<&[u8]> {
        match self.read_any(from?)? {
            [] => Err(Error(ENOENT)),
            path => Ok(path),
        }
    }

    /// The first bytes of what was read.
    fn first(&self, len: usize) -> &[u8] {
        unsafe { core::slice::from_raw_parts(self.0.as_ptr().cast(), len) }
    }

    /// Reads a path that may be empty.
    fn read_any(&mut self, from: Address) -> Result<&[u8]> {
        const STEP: usize = 128;
        let to = self.0.as_mut_ptr().cast::<u8>();
        let mut len = 0;
        while len < PATH_MAX as usize {
            let address = from.add(len as u32);
            // The end of the program's memory may come right after the path. It is
            // always at a multiple of the step.
            let count = (STEP - address.0 as usize % STEP).min(PATH_MAX as usize - len);
            unsafe { address.read_to(to.add(len), count as u32)? };
            let part = unsafe { core::slice::from_raw_parts(to.add(len), count) };
            if let Some(end) = part.iter().position(|&byte| byte == 0) {
                return Ok(unsafe { core::slice::from_raw_parts(to, len + end) });
            }
            len += count;
        }
        Err(Error(ENAMETOOLONG))
    }
}

fn check_flags(flags: u32, known: u32) -> Result<()> {
    if flags & !known != 0 { Err(Error(EINVAL)) } else { Ok(()) }
}

/// The result of a call that returns nothing.
const DONE: Result<i64> = Ok(0);
