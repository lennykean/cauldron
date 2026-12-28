//! Reading and writing, and what else is about the contents of an open file.

use super::super::pieces::PieceList;
use super::*;
use crate::file_system::Kind;
use crate::files::{self, InUse, OpenFile, reads, writes};
use crate::host;
use crate::mounts::Type;
use crate::names;
use crate::program::{Input, Output};

fn file(thread: &'static Thread, args: &Args) -> Result<InUse> {
    thread.process().files.get(args.int(0))
}

fn position(args: &Args, index: usize) -> Result<u64> {
    u64::try_from(args.long(index)).map_err(|_| Error(EINVAL))
}

/// How many bytes to move. No address space has room for some of these numbers, so the end
/// of the buffer is a wrong address.
fn length(args: &Args) -> Result<u32> {
    const LARGEST_ADDRESS_SPACE: u64 = 1 << 48;
    if args.long(2) as u64 > LARGEST_ADDRESS_SPACE { Err(Error(EFAULT)) } else { Ok(args.size(2)) }
}

fn pieces(args: &Args) -> Result<PieceList> {
    PieceList::read(args.address(1)?, args.long(2) as u64)
}

pub fn read(thread: &'static Thread, args: &Args) -> Result<i64> {
    let file = file(thread, args)?;
    let mut to = Output::to_program(args.address(1)?, length(args)?);
    file.read(&mut to)?;
    Ok(to.written() as i64)
}

pub fn write(thread: &'static Thread, args: &Args) -> Result<i64> {
    let file = file(thread, args)?;
    let mut from = Input::from_program(args.address(1)?, length(args)?);
    files::write(thread, &file, file.flags(), &mut from).map(i64::from)
}

pub fn readv(thread: &'static Thread, args: &Args) -> Result<i64> {
    let file = file(thread, args)?;
    read_pieces(&file, args, None, file.flags())
}

pub fn writev(thread: &'static Thread, args: &Args) -> Result<i64> {
    let file = file(thread, args)?;
    write_pieces(thread, &file, args, None, file.flags())
}

pub fn pread64(thread: &'static Thread, args: &Args) -> Result<i64> {
    let position = position(args, 3)?;
    let file = file(thread, args)?;
    let mut to = Output::to_program(args.address(1)?, length(args)?);
    file.read_at(position, file.flags(), &mut to)?;
    Ok(to.written() as i64)
}

pub fn pwrite64(thread: &'static Thread, args: &Args) -> Result<i64> {
    let position = position(args, 3)?;
    let file = file(thread, args)?;
    let mut from = Input::from_program(args.address(1)?, length(args)?);
    let result = file.write_at(thread.process(), position, file.flags(), &mut from);
    files::finish_write(thread, result, &from).map(i64::from)
}

pub fn preadv(thread: &'static Thread, args: &Args) -> Result<i64> {
    let position = position(args, 3)?;
    let file = file(thread, args)?;
    read_pieces(&file, args, Some(position), file.flags())
}

pub fn pwritev(thread: &'static Thread, args: &Args) -> Result<i64> {
    let position = position(args, 3)?;
    let file = file(thread, args)?;
    write_pieces(thread, &file, args, Some(position), file.flags())
}

pub fn preadv2(thread: &'static Thread, args: &Args) -> Result<i64> {
    let position = if args.long(3) == -1 { None } else { Some(position(args, 3)?) };
    let file = file(thread, args)?;
    read_pieces(&file, args, position, flags_for_call(&file, args.uint(5))?)
}

pub fn pwritev2(thread: &'static Thread, args: &Args) -> Result<i64> {
    let position = if args.long(3) == -1 { None } else { Some(position(args, 3)?) };
    let file = file(thread, args)?;
    write_pieces(thread, &file, args, position, flags_for_call(&file, args.uint(5))?)
}

/// What the flags of `preadv2` mean, as flags of an open file.
pub fn flags_for_call(file: &OpenFile, flags: u32) -> Result<u32> {
    const HIGH_PRIORITY: u32 = 1;
    const DATA_SYNC: u32 = 2;
    const SYNC: u32 = 4;
    const NO_WAIT: u32 = 8;
    const APPEND: u32 = 0x10;
    if flags & !(HIGH_PRIORITY | DATA_SYNC | SYNC | NO_WAIT | APPEND) != 0 {
        return Err(Error(EOPNOTSUPP));
    }
    let mut all = file.flags();
    if flags & (DATA_SYNC | SYNC) != 0 {
        all |= files::O_DSYNC;
    }
    if flags & APPEND != 0 {
        all |= O_APPEND;
    }
    if flags & NO_WAIT != 0 {
        // As with tmpfs. Whoever asks for this has another way.
        if file.is_file() {
            return Err(Error(EOPNOTSUPP));
        }
        all |= O_NONBLOCK;
    }
    Ok(all)
}

fn read_pieces(file: &OpenFile, args: &Args, position: Option<u64>, flags: u32) -> Result<i64> {
    if position.is_some() {
        file.check_position()?;
    }
    if !reads(flags) {
        return Err(Error(EBADF));
    }
    let pieces = pieces(args)?;
    let mut to = Output::to_pieces(&pieces);
    match position {
        Some(position) => file.read_at(position, flags, &mut to)?,
        None => file.read_with(flags, &mut to)?,
    }
    Ok(to.written() as i64)
}

fn write_pieces(
    thread: &'static Thread,
    file: &OpenFile,
    args: &Args,
    position: Option<u64>,
    flags: u32,
) -> Result<i64> {
    if position.is_some() {
        file.check_position()?;
    }
    if !writes(flags) {
        return Err(Error(EBADF));
    }
    let pieces = pieces(args)?;
    let mut from = Input::from_pieces(&pieces);
    let written = match position {
        Some(position) => {
            let result = file.write_at(thread.process(), position, flags, &mut from);
            files::finish_write(thread, result, &from)
        }
        None => files::write(thread, file, flags, &mut from),
    };
    written.map(i64::from)
}

pub fn lseek(thread: &'static Thread, args: &Args) -> Result<i64> {
    file(thread, args)?.seek(args.long(1), args.int(2))
}

// --- Room for data --------------------------------------------------------------------------

pub fn fallocate(thread: &'static Thread, args: &Args) -> Result<i64> {
    const KEEP_SIZE: u32 = 1;
    const PUNCH_HOLE: u32 = 2;
    const ZERO_RANGE: u32 = 0x10;
    let (mode, start, len) = (args.uint(1), args.long(2), args.long(3));
    let file = file(thread, args)?;
    if start < 0 || len <= 0 {
        return Err(Error(EINVAL));
    }
    let punches = mode & PUNCH_HOLE != 0;
    let zeroes = mode & ZERO_RANGE != 0;
    if mode & !(KEEP_SIZE | PUNCH_HOLE | ZERO_RANGE) != 0
        || punches && (zeroes || mode & KEEP_SIZE == 0)
        // Files in memory cannot do this on Linux, but those on a disk can.
        || zeroes && file.file.mount.instance.kind == Type::MEMORY
    {
        return Err(Error(EOPNOTSUPP));
    }
    if !writes(file.flags()) {
        return Err(Error(EBADF));
    }
    match file.file.kind {
        Kind::File => {}
        Kind::Pipe => return Err(Error(ESPIPE)),
        _ => return Err(Error(ENODEV)),
    }
    let (start, end) = (start as u64, start.checked_add(len).ok_or(Error(EFBIG))? as u64);
    let file = &file.file;
    let grows = !punches && mode & KEEP_SIZE == 0;
    // Files in memory cannot go beyond the limit even if they keep their size.
    if grows || !punches && file.mount.instance.kind == Type::MEMORY {
        files::check_growth(thread.process(), file, end)?;
    }
    names::remove_rights(thread.process(), file)?;
    let now = host::now(CLOCK_REALTIME);
    if punches || zeroes {
        file.punch(start, end, now)?;
    }
    if !punches {
        file.allocate(start, end, grows, now)?;
    }
    DONE
}

/// Programs say what they are going to read. The page cache decides for itself, so
/// this only checks what Linux checks.
pub fn fadvise64(thread: &'static Thread, args: &Args) -> Result<i64> {
    const LAST_ADVICE: u32 = 5;
    let file = file(thread, args)?;
    if file.file.kind == Kind::Pipe {
        return Err(Error(ESPIPE));
    }
    if args.long(2) < 0 || args.uint(3) > LAST_ADVICE { Err(Error(EINVAL)) } else { DONE }
}

pub fn readahead(thread: &'static Thread, args: &Args) -> Result<i64> {
    let file = file(thread, args)?;
    if !reads(file.flags()) {
        return Err(Error(EBADF));
    }
    if file.is_file() { DONE } else { Err(Error(EINVAL)) }
}

// --- Saving ------------------------------------------------------------------------------------

pub fn sync(thread: &'static Thread) -> Result<i64> {
    for mount in thread.process().container().mounts.all() {
        // It does not say whether that worked.
        let _ = mount.0.sync();
    }
    DONE
}

pub fn syncfs(thread: &'static Thread, args: &Args) -> Result<i64> {
    file(thread, args)?.file.mount.sync()?;
    DONE
}

pub fn fsync(thread: &'static Thread, args: &Args) -> Result<i64> {
    file(thread, args)?.sync()?;
    DONE
}

pub fn sync_file_range(thread: &'static Thread, args: &Args) -> Result<i64> {
    const FLAGS: u32 = 7;
    let (start, len, flags) = (args.long(1), args.long(2), args.uint(3));
    let file = file(thread, args)?;
    check_flags(flags, FLAGS)?;
    if start < 0 || start.wrapping_add(len) < start {
        return Err(Error(EINVAL));
    }
    match file.file.kind {
        Kind::File | Kind::Directory | Kind::BlockDevice | Kind::Symlink if file.has_kind() => DONE,
        _ => Err(Error(ESPIPE)),
    }
}
