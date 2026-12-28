//! Calls that move data between two open files without the program in between.
//!
//! On Linux, `splice` moves pages from one place to another. Here, everything goes
//! through a buffer in the kernel, and the calls only differ in where they wait and
//! when they stop.

use super::super::pieces::PieceList;
use super::*;
use crate::file_system::Kind;
use crate::files::{self, InUse, O_DIRECT, OpenFile, SpecialKind, reads, writes};
use crate::heap::Buffer;
use crate::pipe::{self, Pipe};
use crate::program::{Input, Output};
use core::cell::Cell;
use core::ptr;

/// The most that goes through the kernel at a time.
const STEP: usize = 64 << 10;

const DO_NOT_WAIT: u32 = 2;
const SPLICE_FLAGS: u32 = 15;

/// A position that the program passes by its address, or the one of the open file.
struct Offset<'a> {
    file: &'a OpenFile,
    /// Where the program wants the new one, if it passed one.
    address: Option<Address>,
    value: Cell<u64>,
}

impl<'a> Offset<'a> {
    fn read(file: &'a OpenFile, address: Address) -> Result<Self> {
        let given: Option<u64> = address.read_optional()?;
        let value = given.unwrap_or_else(|| file.position());
        Ok(Self { file, address: given.map(|_| address), value: Cell::new(value) })
    }

    /// Can the next `len` bytes be there?
    fn check(&self, len: u64) -> Result<()> {
        check_size(len)?;
        let end = self.value.get().checked_add(len).ok_or(Error(EINVAL))?;
        check_size(self.value.get().max(end))
    }

    fn advance(&self, len: u32) {
        self.value.set(self.value.get() + len as u64);
    }

    /// Stores the new position where the old one came from.
    fn save(&self) -> Result<()> {
        match self.address {
            Some(address) => address.write(&self.value.get()),
            None => self.file.set_position(self.value.get()),
        }
    }
}

/// Fails if this is negative for the program.
fn check_size(size: u64) -> Result<()> {
    if size as i64 >= 0 { Ok(()) } else { Err(Error(EINVAL)) }
}

fn both(thread: &'static Thread, from: i32, to: i32) -> Result<(InUse, InUse)> {
    let files = &thread.process().files;
    Ok((files.get(from)?, files.get(to)?))
}

fn check_modes(from: &OpenFile, to: &OpenFile) -> Result<()> {
    if reads(from.flags()) && writes(to.flags()) { Ok(()) } else { Err(Error(EBADF)) }
}

fn can_wait(file: &OpenFile, flags: u32) -> bool {
    file.flags() & O_NONBLOCK == 0 && flags & DO_NOT_WAIT == 0
}

/// What a call returns that has moved some data and then met an error.
fn result(thread: &'static Thread, done: u64, error: Option<Error>) -> Result<i64> {
    match error {
        Some(Error(EPIPE)) => files::send_broken_pipe(thread),
        Some(error) if done == 0 => return Err(error),
        _ => {}
    }
    if done == 0 && error.is_some() { Err(Error(EPIPE)) } else { Ok(done as i64) }
}

/// Moves up to `len` bytes, one buffer after the other. `read` puts something into the
/// buffer, or nothing at the end. `write` takes it all, unless there is an error. Then
/// `give_back` gets the rest.
fn copy(
    thread: &'static Thread,
    len: u64,
    mut read: impl FnMut(&mut Output) -> Result<()>,
    mut write: impl FnMut(&mut Input) -> Result<()>,
    give_back: impl FnOnce(&mut Input) -> Result<()>,
) -> Result<i64> {
    // As on Linux. /dev/zero never ends, and nothing can stop a thread in the middle of this.
    let len = len.min(files::MAX_TRANSFER as u64);
    let mut buffer = Buffer::new(len.min(STEP as u64) as usize)?;
    let mut done = 0;
    let mut error = None;
    while done < len && error.is_none() {
        let room = (len - done).min(buffer.len() as u64) as usize;
        let mut to = Output::to_kernel(&mut buffer[..room]);
        if let Err(problem) = read(&mut to) {
            error = Some(problem);
            break;
        }
        let count = to.written() as usize;
        if count == 0 {
            break;
        }
        let mut from = Input::from_kernel(&buffer[..count]);
        error = write(&mut from).err();
        done += from.taken() as u64;
        if from.left() > 0 {
            give_back(&mut from)?;
            break;
        }
    }
    result(thread, done, error)
}

/// Writes a part of what a call moves. After an interruption, `from` says how far it came:
/// when the call is made again, it begins with other data, so it cannot go on from there.
fn write_part(
    thread: &'static Thread,
    to: &OpenFile,
    offset: Option<&Offset>,
    from: &mut Input,
) -> Result<()> {
    let who = thread.process();
    let result = match offset {
        Some(offset) => to.write_at(who, offset.value.get(), to.flags(), from),
        None => to.write(who, from),
    };
    if result == Err(Error(EINTR)) {
        from.skip(thread.progress.replace(0) as usize);
    }
    if let Some(offset) = offset {
        offset.advance(from.taken());
    }
    result
}

// --- Files ----------------------------------------------------------------------------------------

pub fn sendfile(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (from, to) = (thread.process().files.get(args.int(1))?, args.int(0));
    if !reads(from.flags()) {
        return Err(Error(EBADF));
    }
    let offset = args.address(2)?;
    if offset != Address::NULL {
        from.check_position()?;
    }
    let offset = Offset::read(&from, offset)?;
    let len = args.long(3) as u64;
    offset.check(len)?;
    let to = &*thread.process().files.get(to)?;
    if !writes(to.flags()) {
        return Err(Error(EBADF));
    }
    let has_position = from.check_position().is_ok();
    if let Some(end) = to.pipe() {
        // As on Linux. Programs like `cat` then copy with read and write. If this waited for
        // data, it would keep everybody else from writing into the other pipe.
        if from.pipe().is_some() {
            return Err(Error(EINVAL));
        }
        let result =
            fill_pipe(thread, &end.pipe, len, can_wait(to, 0), &from, has_position.then_some(&offset));
        offset.save()?;
        return result;
    }
    if !has_position || from.file.kind == Kind::Directory || to.flags() & O_APPEND != 0 {
        return Err(Error(EINVAL));
    }
    let read = |to: &mut Output| from.read_at(offset.value.get(), from.flags(), to);
    let write = |from: &mut Input| {
        let result = write_part(thread, to, None, from);
        offset.advance(from.taken());
        result
    };
    // The position only counts what was written, so there is nothing to give back.
    let result = copy(thread, len, read, write, |_| Ok(()));
    offset.save()?;
    result
}

pub fn copy_file_range(thread: &'static Thread, args: &Args) -> Result<i64> {
    let files = &thread.process().files;
    let (from, to) = (files.get(args.int(0))?, files.get(args.int(2))?);
    let from_offset = Offset::read(&from, args.address(1)?)?;
    let to_offset = Offset::read(&to, args.address(3)?)?;
    check_flags(args.uint(5), 0)?;
    for file in [&from, &to] {
        match file.file.kind {
            Kind::Directory => return Err(Error(EISDIR)),
            Kind::File if file.is_file() => {}
            _ => return Err(Error(EINVAL)),
        }
    }
    if !reads(from.flags()) || !writes(to.flags()) || to.flags() & O_APPEND != 0 {
        return Err(Error(EBADF));
    }
    if from.file.device() != to.file.device() {
        return Err(Error(EXDEV));
    }
    let len = args.long(4) as u64;
    let (start, target) = (from_offset.value.get(), to_offset.value.get());
    if start.checked_add(len).is_none() || target.checked_add(len).is_none() {
        return Err(Error(EOVERFLOW));
    }
    check_size(start)?;
    let len = len.min(from.attributes()?.size.saturating_sub(start));
    let len = files::limit_len(thread.process(), target, len)?;
    to_offset.check(len)?;
    if from.file.is_same_file(&to.file) && target + len > start && target < start + len {
        return Err(Error(EINVAL));
    }
    if len == 0 {
        return DONE;
    }
    let read = |to: &mut Output| from.read_at(from_offset.value.get(), from.flags(), to);
    let write = |from: &mut Input| {
        let result = write_part(thread, &to, Some(&to_offset), from);
        from_offset.advance(from.taken());
        result
    };
    let result = copy(thread, len, read, write, |_| Ok(()))?;
    from_offset.save()?;
    to_offset.save()?;
    Ok(result)
}

// --- Pipes ------------------------------------------------------------------------------------------

/// Reads from anything that `splice` can read from. The position is the one of the
/// program if there is one.
fn read_from(file: &OpenFile, offset: Option<&Offset>, can_wait: bool, to: &mut Output) -> Result<()> {
    let mut flags = file.flags();
    if !can_wait {
        flags |= O_NONBLOCK;
    }
    let Some(offset) = offset else { return file.read_with(flags, to) };
    let before = to.written();
    file.read_at(offset.value.get(), flags, to)?;
    offset.advance(to.written() - before);
    Ok(())
}

/// Moves data into a pipe, as much as fits into it now. It waits for room if there is
/// none at all, and for data if there is nothing at all.
fn fill_pipe(
    thread: &'static Thread,
    pipe: &Pipe,
    len: u64,
    can_wait: bool,
    from: &OpenFile,
    offset: Option<&Offset>,
) -> Result<i64> {
    const PAGE: usize = pipe::PAGE;
    let skew = offset.map_or(0, |offset| offset.value.get() as usize % PAGE);
    let pages = len.min(files::MAX_TRANSFER as u64) as usize / PAGE + 2;
    let mut room = match pipe.reserve(pages, can_wait) {
        Ok(room) => room,
        Err(error) => return result(thread, 0, Some(error)),
    };
    let len = len.min((room.pages() * PAGE - skew) as u64) as usize;
    let mut buffer = Buffer::new(len.min(STEP))?;
    let mut done = 0;
    while done < len {
        // Every step ends together with a page of the file.
        let skew = (skew + done) % PAGE;
        let wanted = (len - done).min(STEP - skew);
        let mut to = Output::to_kernel(&mut buffer[..wanted]);
        if let Err(error) = read_from(from, offset, can_wait && done == 0, &mut to) {
            return result(thread, done as u64, Some(error));
        }
        let count = to.written() as usize;
        room.fill(&buffer[..count], skew)?;
        done += count;
        if count < wanted {
            break;
        }
    }
    Ok(done as i64)
}

pub fn splice(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (len, flags) = (args.long(4) as u64, args.uint(5));
    if len == 0 {
        return DONE;
    }
    check_flags(flags, SPLICE_FLAGS)?;
    let (from, to) = both(thread, args.int(0), args.int(2))?;
    let addresses = [args.address(1)?, args.address(3)?];
    let has_offset = addresses.map(|address| address != Address::NULL);
    if has_offset[0] && from.pipe().is_some() || has_offset[1] && to.pipe().is_some() {
        return Err(Error(ESPIPE));
    }
    let offsets = (Offset::read(&from, addresses[0])?, Offset::read(&to, addresses[1])?);
    check_modes(&from, &to)?;
    match (from.pipe(), to.pipe()) {
        (Some(source), Some(target)) => {
            if ptr::eq(&*source.pipe, &*target.pipe) {
                return Err(Error(EINVAL));
            }
            let can_wait = can_wait(&from, flags) && can_wait(&to, 0);
            let len = len.min(files::MAX_TRANSFER as u64) as usize;
            pass_on(thread, &source.pipe, &target.pipe, len, false, can_wait)
        }
        (Some(source), None) => {
            let offset = &offsets.1;
            let has_position = to.check_position().is_ok();
            if has_offset[1] && !has_position || to.flags() & O_APPEND != 0 {
                return Err(Error(EINVAL));
            }
            offset.check(len)?;
            // Otherwise it would first wait until there is something in the pipe.
            if !can_be_spliced(&to) {
                return Err(Error(EINVAL));
            }
            let place = has_offset[1].then_some(offset);
            let result = empty_pipe(thread, &source.pipe, len, can_wait(&from, flags), &to, place);
            if has_offset[1] {
                offset.save()?;
            }
            result
        }
        (None, Some(target)) => {
            let offset = &offsets.0;
            let has_position = from.check_position().is_ok();
            if has_offset[0] && !has_position || !can_be_spliced(&from) {
                return Err(Error(EINVAL));
            }
            offset.check(len)?;
            let can_wait = can_wait(&to, flags);
            let result =
                fill_pipe(thread, &target.pipe, len, can_wait, &from, has_position.then_some(offset));
            if has_position {
                offset.save()?;
            }
            result
        }
        _ => Err(Error(EINVAL)),
    }
}

/// From one pipe to another. The whole thing stays in the kernel's memory.
fn pass_on(
    thread: &'static Thread,
    from: &Pipe,
    to: &Pipe,
    len: usize,
    keep: bool,
    can_wait: bool,
) -> Result<i64> {
    match from.pass_on(to, len, keep, can_wait) {
        Ok(len) => Ok(len as i64),
        Err(error) => result(thread, 0, Some(error)),
    }
}

/// Can `splice` read from this, and write to it? Files that count or report something cannot do it.
fn can_be_spliced(file: &OpenFile) -> bool {
    match file.special() {
        Some(file) => {
            matches!(file.kind(), SpecialKind::Socket | SpecialKind::Terminal | SpecialKind::TerminalMaster)
        }
        None => file.file.kind != Kind::Directory,
    }
}

/// Moves data out of a pipe until it is empty. It waits if it is empty at first.
fn empty_pipe(
    thread: &'static Thread,
    pipe: &Pipe,
    len: u64,
    can_wait: bool,
    to: &OpenFile,
    offset: Option<&Offset>,
) -> Result<i64> {
    if !pipe.wait_for_data(can_wait)? {
        return DONE;
    }
    let read = |to: &mut Output| match pipe.read(to, false) {
        Err(Error(EAGAIN)) => Ok(()),
        result => result,
    };
    let write = |from: &mut Input| write_part(thread, to, offset, from);
    // What the target did not take has to stay in the pipe.
    copy(thread, len, read, write, |rest| pipe.unread(rest))
}

pub fn tee(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (len, flags) = (args.long(2) as u64, args.uint(3));
    check_flags(flags, SPLICE_FLAGS)?;
    if len == 0 {
        return DONE;
    }
    let (from, to) = both(thread, args.int(0), args.int(1))?;
    check_modes(&from, &to)?;
    let (Some(source), Some(target)) = (from.pipe(), to.pipe()) else { return Err(Error(EINVAL)) };
    if ptr::eq(&*source.pipe, &*target.pipe) {
        return Err(Error(EINVAL));
    }
    let can_wait = can_wait(&from, flags) && can_wait(&to, 0);
    let len = len.min(files::MAX_TRANSFER as u64) as usize;
    pass_on(thread, &source.pipe, &target.pipe, len, true, can_wait)
}

/// Moves data between a pipe and the program's memory. For us, that is a `readv` or a
/// `writev` which does not wait for more than it has to.
pub fn vmsplice(thread: &'static Thread, args: &Args) -> Result<i64> {
    let flags = args.uint(3);
    check_flags(flags, SPLICE_FLAGS)?;
    let file = thread.process().files.get(args.int(0))?;
    let Some(end) = file.pipe() else { return Err(Error(EBADF)) };
    let pieces = PieceList::read(args.address(1)?, args.long(2) as u64)?;
    let can_wait = can_wait(&file, flags);
    if !writes(file.flags()) {
        let mut to = Output::to_pieces(&pieces);
        end.pipe.read(&mut to, can_wait)?;
        return Ok(to.written() as i64);
    }
    let mut from = Input::from_pieces(&pieces);
    if from.left() == 0 {
        return DONE;
    }
    if let Err(error) = end.pipe.wait_for_room(can_wait) {
        return result(thread, 0, Some(error));
    }
    let error = end.pipe.write(&mut from, file.flags() & O_DIRECT != 0, false).err();
    result(thread, from.taken() as u64, error)
}
