//! Opening files, and their numbers.

use super::*;
use crate::files::{self, O_NAMELESS, O_NOATIME, O_PATH, OpenFile, OpenHow};
use crate::memory_files::seal;
use crate::paths::rule;

/// Every flag that `open` knows. It ignores the others, but `openat2` does not.
const KNOWN: u32 = 0o37777703;
/// Those that say something for a file that is opened as a place only.
const FOR_PLACES: u32 = O_DIRECTORY | O_NOFOLLOW | O_PATH | O_CLOEXEC;
/// O_SYNC consists of this one and O_DSYNC.
const O_SYNC_ALONE: u32 = 0o4000000;

const FLAG_UNSHARE: u32 = 2;
const FLAG_CLOSE_ON_EXEC: u32 = 4;

const MEMORY_CLOSE_ON_EXEC: u32 = 1;
const MEMORY_ALLOWS_SEALS: u32 = 2;
/// The highest bits say how large the pages should be.
const MEMORY_HUGE_PAGES: u32 = 4;
const MEMORY_PAGE_SIZE: u32 = 0x3f << 26;
const MEMORY_CANNOT_RUN: u32 = 8;
const MEMORY_CAN_RUN: u32 = 0x10;
/// The longest name for a file in memory. With `memfd:`, it has 255 bytes.
const MEMORY_NAME_MAX: usize = 249;

pub fn openat(thread: &'static Thread, args: &Args) -> Result<i64> {
    let mut flags = swap_flags(thread, args.uint(2)) & KNOWN | O_LARGEFILE;
    if flags & O_PATH != 0 {
        flags &= FOR_PLACES;
    }
    let mode = if flags & (O_CREAT | O_NAMELESS) != 0 { args.uint(3) & 0o7777 } else { 0 };
    open(thread, args.int(0), args.address(1)?, OpenHow { flags, mode, rules: 0 })
}

/// What `openat2` gets.
#[repr(C)]
#[derive(Clone, Copy)]
struct How {
    flags: u64,
    mode: u64,
    rules: u64,
}

pub fn openat2(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (from, size) = (args.address(2)?, args.size(3));
    let known_size = size_of::<How>() as u32;
    if size < known_size {
        return Err(Error(EINVAL));
    }
    if size > 4096 {
        return Err(Error(E2BIG));
    }
    // A newer program may know more fields. That is fine if it does not use them.
    for at in (known_size..size).step_by(1) {
        if from.add(at).read::<u8>()? != 0 {
            return Err(Error(E2BIG));
        }
    }
    let how: How = from.read()?;
    let flags = u32::try_from(how.flags).map_err(|_| Error(EINVAL))?;
    let mut flags = swap_flags(thread, flags);
    if flags & O_PATH == 0 {
        flags |= O_LARGEFILE;
    }
    let creates = flags & (O_CREAT | O_NAMELESS) != 0;
    let is_wrong = flags & !KNOWN != 0
        || how.rules & !u64::from(rule::ALL) != 0
        || how.rules as u32 & (rule::BENEATH | rule::IN_ROOT) == rule::BENEATH | rule::IN_ROOT
        || how.mode & !(if creates { 0o7777 } else { 0 }) != 0
        || flags & O_PATH != 0 && flags & !FOR_PLACES != 0;
    if is_wrong {
        return Err(Error(EINVAL));
    }
    let rules = how.rules as u32;
    if rules & rule::CACHED != 0 && flags & (O_TRUNC | O_CREAT | O_NAMELESS) != 0 {
        return Err(Error(EAGAIN));
    }
    open(thread, args.int(0), args.address(1)?, OpenHow { flags, mode: how.mode as u32, rules })
}

fn open(thread: &'static Thread, dirfd: i32, path: Address, mut how: OpenHow) -> Result<i64> {
    let flags = how.flags;
    if flags & (O_DIRECTORY | O_CREAT) == O_DIRECTORY | O_CREAT {
        return Err(Error(EINVAL));
    }
    if flags & O_NAMELESS != 0 && (flags & O_DIRECTORY == 0 || flags & O_ACCMODE == O_RDONLY) {
        return Err(Error(EINVAL));
    }
    if flags & O_SYNC_ALONE != 0 {
        how.flags |= files::O_DSYNC;
    }
    let mut text = Text::new();
    let path = text.read(Ok(path))?;
    thread.process().open(dirfd, path, how).map(i64::from)
}

pub fn close(thread: &'static Thread, args: &Args) -> Result<i64> {
    thread.process().files.close(args.int(0))?;
    DONE
}

pub fn close_range(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (first, last, flags) = (args.uint(0), args.uint(1), args.uint(2));
    check_flags(flags, FLAG_UNSHARE | FLAG_CLOSE_ON_EXEC)?;
    if first > last {
        return Err(Error(EINVAL));
    }
    let files = &thread.process().files;
    if flags & FLAG_CLOSE_ON_EXEC == 0 {
        files.close_range(first, last);
        return DONE;
    }
    let mut from = first;
    while let Some(fd) = files.next(from).filter(|&fd| fd <= last) {
        // Another thread may have closed it by now.
        let _ = files.set_close_on_exec(fd as i32, true);
        from = fd + 1;
    }
    DONE
}

pub fn dup(thread: &'static Thread, args: &Args) -> Result<i64> {
    let files = &thread.process().files;
    let file = files.get_any(args.int(0))?;
    files.insert(file, false).map(i64::from)
}

pub fn dup3(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (fd, new_fd, flags) = (args.int(0), args.int(1), args.uint(2));
    check_flags(flags, O_CLOEXEC)?;
    if fd == new_fd {
        return Err(Error(EINVAL));
    }
    thread.process().files.duplicate(fd, new_fd, flags & O_CLOEXEC != 0)?;
    Ok(new_fd as i64)
}

pub fn pipe2(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = swap_flags(thread, args.uint(1));
    check_flags(flags, O_CLOEXEC | O_NONBLOCK | O_DIRECT)?;
    let files = &thread.process().files;
    let numbers = files.create_pipe(flags)?;
    let result = args.address(0).and_then(|to| to.write(&numbers));
    if result.is_err() {
        for fd in numbers {
            let _ = files.close(fd);
        }
    }
    result.map(|()| 0)
}

pub fn memfd_create(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(1);
    let known = MEMORY_CLOSE_ON_EXEC | MEMORY_ALLOWS_SEALS | MEMORY_CANNOT_RUN | MEMORY_CAN_RUN;
    let is_huge = flags & MEMORY_HUGE_PAGES != 0;
    check_flags(flags, known | if is_huge { MEMORY_HUGE_PAGES | MEMORY_PAGE_SIZE } else { 0 })?;
    if flags & MEMORY_CAN_RUN != 0 && flags & MEMORY_CANNOT_RUN != 0 {
        return Err(Error(EINVAL));
    }
    let mut text = Text::new();
    let name = text.read_any(args.address(0)?);
    let name = match name {
        Ok(name) if name.len() <= MEMORY_NAME_MAX => name,
        Err(Error(EFAULT)) => return Err(Error(EFAULT)),
        _ => return Err(Error(EINVAL)),
    };
    if is_huge {
        return Err(Error(ENODEV)); // There are no pages of any other size.
    }
    const BEFORE: &[u8] = b"/memfd:";
    const AFTER: &[u8] = b" (deleted)";
    let mut full = [0; BEFORE.len() + MEMORY_NAME_MAX + AFTER.len()];
    let mut len = 0;
    for part in [BEFORE, name, AFTER] {
        full[len..len + part.len()].copy_from_slice(part);
        len += part.len();
    }
    let can_run = flags & MEMORY_CANNOT_RUN == 0;
    let seals = match flags {
        _ if !can_run => seal::EXECUTE,
        _ if flags & MEMORY_ALLOWS_SEALS != 0 => 0,
        _ => seal::SEAL,
    };
    let file = OpenFile::for_memory(&full[..len], if can_run { 0o777 } else { 0o666 }, seals)?;
    thread.process().files.insert(file, flags & MEMORY_CLOSE_ON_EXEC != 0).map(i64::from)
}

/// The flags of an open file, as `fcntl` returns them.
pub fn flags_for_program(thread: &Thread, file: &OpenFile) -> i64 {
    swap_flags(thread, file.flags()) as i64
}

/// The flags that `fcntl` changes, from the program. Fails if the program may not.
pub fn check_new_flags(thread: &'static Thread, file: &OpenFile, flags: u32) -> Result<u32> {
    let flags = swap_flags(thread, flags);
    if flags & O_NOATIME != 0 && file.flags() & O_NOATIME == 0 {
        crate::names::may_configure(thread.process(), &file.attributes()?)?;
    }
    Ok(flags)
}
