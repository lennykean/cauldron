//! Calls about the memory of other processes: `process_vm_readv` and `process_vm_writev`.
//! Debuggers and profilers use them. Others copy from their own memory this way, because a wrong
//! address is only an error then, and no signal.

use super::pieces::PieceList;
use super::{Args, ENOSYS};
use crate::abi::*;
use crate::process::{Contents, Look};
use crate::program::{Input, Output, Piece};
use crate::thread::Thread;
use crate::{Error, Result};
use alloc::vec::Vec;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        270 => copy(thread, args, |pieces| Own::To(Output::to_pieces(pieces))),
        271 => copy(thread, args, |pieces| Own::From(Input::from_pieces(pieces))),
        _ => Err(Error(ENOSYS)),
    }
}

/// The caller's side of a copy.
enum Own<'a> {
    To(Output<'a>),
    From(Input<'a>),
}

impl Own<'_> {
    fn left(&self) -> usize {
        match self {
            Own::To(to) => to.room(),
            Own::From(from) => from.left(),
        }
    }

    fn skip(&mut self, len: usize) {
        match self {
            Own::To(to) => to.skip(len),
            Own::From(from) => from.skip(len),
        }
    }

    /// Copies up to `len` bytes between here and an address of the other process. Returns how
    /// many. That is 0 if there is nothing.
    fn copy(&mut self, other: &Contents, address: u64, len: usize) -> Result<usize> {
        match self {
            Own::To(to) => {
                let bytes = other.read(address, len)?;
                to.write(&bytes).map(|()| bytes.len())
            }
            Own::From(from) => {
                let mut part = from.clone();
                part.limit(len);
                let count = other.write(address, &mut part, false)?;
                from.skip(count);
                Ok(count)
            }
        }
    }
}

/// The parts of the other memory: where each one begins and how long it is. Whether there is
/// anything turns out later.
fn ranges(args: &Args) -> Result<Vec<[u64; 2]>> {
    const MOST: u64 = 1024;
    let count = args.long(4) as u64;
    if count > MOST {
        return Err(Error(EINVAL));
    }
    let mut ranges = Vec::new();
    ranges.try_reserve_exact(count as usize).map_err(|_| Error(ENOMEM))?;
    for index in 0..count as u32 {
        ranges.push(args.address(3)?.add(index * size_of::<[u64; 2]>() as u32).read()?);
    }
    Ok(ranges)
}

/// Copies until one side is full or something is missing. The checks are in the same order as
/// on Linux: who has nothing to copy never learns whether the process exists.
fn copy(thread: &'static Thread, args: &Args, begin: impl Fn(&[Piece]) -> Own) -> Result<i64> {
    if args.long(5) != 0 {
        return Err(Error(EINVAL)); // There are no flags.
    }
    let pieces = PieceList::read(args.address(1)?, args.long(2) as u64)?;
    let mut own = begin(&pieces);
    if own.left() == 0 {
        return Ok(0);
    }
    let ranges = ranges(args)?;
    if ranges.iter().all(|[_, len]| *len == 0) {
        return Ok(0);
    }
    let look = Look::at(thread.process().container(), args.int(0)).filter(|look| !look.has_ended());
    let look = look.ok_or(Error(ESRCH))?;
    if !look.may_trace() {
        return Err(Error(EPERM));
    }
    // This is what the call had done before a pause.
    let mut done = thread.progress.get() as u64;
    own.skip(done as usize);
    let mut skipped = done;
    for [start, len] in ranges {
        let mut at = skipped.min(len);
        skipped -= at;
        while at < len && own.left() > 0 {
            let count = (len - at).min(own.left() as u64) as usize;
            match own.copy(&look.contents, start.wrapping_add(at), count) {
                Ok(count @ 1..) => (at, done) = (at + count as u64, done + count as u64),
                Err(Error(EINTR)) => {
                    thread.progress.set(done as u32);
                    return Err(Error(EINTR));
                }
                _ if done > 0 => return Ok(done as i64),
                other => return Err(other.err().unwrap_or(Error(EFAULT))),
            }
        }
    }
    Ok(done as i64)
}
