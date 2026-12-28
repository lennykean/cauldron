//! Shared mappings. The emulator keeps the map of a process's memory, and only comes here for
//! what has to be in the shared memory. See docs/machine.md.

use super::{Args, ENOSYS};
use crate::abi::*;
use crate::devices::Device;
use crate::files::{reads, writers, writes};
use crate::memory_files::seal;
use crate::mounts::{NO_PROGRAMS, Type};
use crate::program::Address;
use crate::shared_memory::{PAGE, pages_at};
use crate::thread::{Thread, enter, leave};
use crate::{Error, Result};

// Bits of the protection, as in `mmap`.
const WRITE: u32 = 2;
const EXECUTE: u32 = 4;

/// For addresses in the shared memory.
pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        216 => mremap(thread, args),
        227 => msync(thread, args),
        _ => Err(Error(ENOSYS)),
    }
}

/// Maps shared memory for `mmap`.
#[unsafe(export_name = "linux_1.shared_map")]
extern "C" fn shared_map(fd: i32, offset: i64, length: u32, flags: u32) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, fd: i32, offset: i64, length: u32, flags: u32) -> i32 {
        let result = map(thread, fd, offset, length, flags);
        crate::reply(result.map(|address| address.0 as i32))
    }
    let thread = enter();
    leave(thread, act(thread, fd, offset, length, flags))
}

/// Ends the use of shared memory for `munmap`.
#[unsafe(export_name = "linux_1.shared_unmap")]
extern "C" fn shared_unmap(address: Address, length: u32) -> i32 {
    #[inline(never)]
    fn act(thread: &'static Thread, address: Address, length: u32) -> i32 {
        let process = thread.process();
        let result = process.container().shared.unmap_range(thread, process.memory(), address, length);
        crate::reply(result.map(|()| 0))
    }
    let thread = enter();
    leave(thread, act(thread, address, length))
}

/// In the flags of `shared_map`: the emulator has no room for a copy of its own.
const NO_ROOM_FOR_COPY: u32 = 8;

fn map(thread: &Thread, fd: i32, offset: i64, length: u32, flags: u32) -> Result<Address> {
    let protection = flags & !NO_ROOM_FOR_COPY;
    let can_copy = flags & NO_ROOM_FOR_COPY == 0;
    let process = thread.process();
    let shared = &process.container().shared;
    if length == 0 {
        return Err(Error(EINVAL));
    }
    if fd == -1 {
        return shared.map_nameless(process.memory(), length);
    }
    let file = process.files.get(fd)?;
    let page = PAGE as i64;
    if offset < 0 || offset % page != 0 {
        return Err(Error(EINVAL));
    }
    offset.checked_add(length as i64).ok_or(Error(EOVERFLOW))?;
    let stores = protection & WRITE != 0;
    if stores && !writes(file.flags()) || !reads(file.flags()) {
        return Err(Error(EACCES));
    }
    let place = &file.file;
    if protection & EXECUTE != 0 && place.mount.flags() & NO_PROGRAMS != 0 {
        return Err(Error(EPERM));
    }
    if file.device() == Some(Device::Zero) {
        return shared.map_nameless(process.memory(), length);
    }
    let kind = place.mount.instance.kind;
    if !file.is_file() || [Type::PROCESSES, Type::SYSTEM, Type::CONTROL_GROUPS].contains(&kind) {
        return Err(Error(ENODEV));
    }
    let seals = place.memory_files().map_or(0, |files| files.seals(place.node));
    let is_sealed = seals & (seal::WRITE | seal::FUTURE_WRITE) != 0;
    if stores && is_sealed {
        return Err(Error(EPERM));
    }
    if can_copy && !stores && writers::is_untouched(place) {
        return Err(Error(EOPNOTSUPP));
    }
    // The program could still allow itself to write there, with `mprotect`.
    let can_store = writes(file.flags()) && !is_sealed;
    let count = length.div_ceil(PAGE);
    match shared.map_file(process.memory(), place, (offset / page) as u64, count, can_store) {
        // As long as nobody changes the file, a copy is just as good. This is for large files
        // that are only read.
        Err(Error(ENOMEM)) if can_copy && !can_store && writers::count(place) == 0 => {
            Err(Error(EOPNOTSUPP))
        }
        result => result,
    }
}

/// The emulator has checked the arguments, and that all of the range is mapped.
fn msync(thread: &Thread, args: &Args) -> Result<i64> {
    const SYNC: u32 = 4;
    let length = u32::try_from(args.long(1)).map_err(|_| Error(ENOMEM))?;
    if length > 0 {
        let pages = pages_at(args.address(0)?, length)?;
        // Without this flag, Linux does nothing. Here it is a chance to show the changes to
        // other containers.
        thread.process().container().shared.write_back(&pages, args.uint(2) & SYNC != 0)?;
    }
    Ok(0)
}

/// Makes the mapping of a file longer, in place. For everything else, `ENOMEM`.
fn mremap(thread: &Thread, args: &Args) -> Result<i64> {
    let size = |index: usize| u32::try_from(args.long(index)).map_err(|_| Error(ENOMEM));
    let process = thread.process();
    let address = args.address(0)?;
    process.container().shared.extend(process.memory(), address, size(1)?, size(2)?)?;
    Ok(address.0 as i64)
}
