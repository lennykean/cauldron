//! `io_setup`, `io_submit` and the calls that belong to them. nginx tries them at every
//! start, and databases use them to have the disk do several things at once.
//!
//! `io_submit` does all the work, and when it returns, the results are there. Programs do
//! not notice: on Linux too, it waits for every file that is not open with O_DIRECT.
//!
//! The emulator finds the place for the results, because only it knows the mappings of the
//! program. See `set_up_ring` in cpu/crates/linux/src/calls.rs.

use super::events::{Counter, read_mask};
use super::files::flags_for_call;
use super::pieces::PieceList;
use super::{Args, ENOSYS};
use crate::abi::*;
use crate::aio::{Contexts, Event};
use crate::files::{self, OpenFile, SpecialKind, reads, writes};
use crate::program::{Address, Input, Output, Piece};
use crate::thread::Thread;
use crate::{Error, Result, attention, waiting};

/// What the program wants, `struct iocb`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Request {
    data: u64,
    key: u32,
    /// Those of `preadv2`.
    flags: u32,
    operation: u16,
    priority: u16,
    fd: i32,
    buffer: u64,
    len: u64,
    position: i64,
    reserved: u64,
    options: u32,
    event_fd: i32,
}

/// Where `key` is.
const KEY: u32 = 8;

const READ: u16 = 0;
const WRITE: u16 = 1;
const SYNC: u16 = 2;
const SYNC_DATA: u16 = 3;
const READ_PIECES: u16 = 7;
const WRITE_PIECES: u16 = 8;

/// An option: add 1 to an eventfd when it is done.
const TELLS: u32 = 1;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let contexts = &thread.process().contexts;
    match number {
        // io_setup, with the address and the length of the ring from the emulator
        0 => {
            let to = pointer(args.long(1) as u64)?;
            if to.read::<u64>()? != 0 {
                return Err(Error(EINVAL));
            }
            let ring = args.address(2)?;
            contexts.set_up(args.uint(0), ring, args.uint(3))?;
            to.write(&(ring.0 as u64)).map(|()| 0)
        }
        // io_destroy, which tells the emulator what to unmap
        1 => contexts.destroy(context(args)?).map(i64::from),
        // io_submit
        2 => submit(thread, contexts, args),
        // io_cancel. What a program could cancel is done already.
        3 => pointer(args.long(1) as u64)?.add(KEY).read::<u32>().and(Err(Error(EINVAL))),
        // io_getevents, io_pgetevents
        4 | 292 => {
            let timeout = optional::<Timespec>(args.long(4) as u64)?;
            let mask = if number == 4 { None } else { mask(args.long(5) as u64)? };
            let nanoseconds = |Timespec { sec, nsec }| sec.saturating_mul(1_000_000_000).saturating_add(nsec);
            let until = thread.deadline_after(timeout.map(nanoseconds));
            let context = context(args)?;
            waiting::with_mask(thread, mask, || {
                let (least, most) = (args.long(1), args.long(2));
                if !contexts.exists(context) || least < 0 || least > most {
                    return Err(Error(EINVAL));
                }
                let limit = |count: i64| count.min(1 << 20) as u32;
                let count = contexts.wait(context, limit(least), limit(most), args.address(3)?, until)?;
                Ok(count as i64)
            })
        }
        _ => Err(Error(ENOSYS)),
    }
}

/// Whatever is no address is no context either.
fn context(args: &Args) -> Result<Address> {
    args.address(0).map_err(|_| Error(EINVAL))
}

/// An address where something can be. Nothing is ever in the first pages, so that programs find
/// null pointers.
fn pointer(address: u64) -> Result<Address> {
    const NULL_PAGES: u32 = 0x1_0000;
    Address::of(address)
        .and_then(|address| if address.0 >= NULL_PAGES { Ok(address) } else { Err(Error(EFAULT)) })
}

fn optional<T: Copy>(address: u64) -> Result<Option<T>> {
    if address == 0 { Ok(None) } else { pointer(address)?.read().map(Some) }
}

/// `struct __aio_sigset`: the address and the size of a mask.
fn mask(from: u64) -> Result<Option<u64>> {
    let Some([mask, size]) = optional::<[u64; 2]>(from)? else { return Ok(None) };
    read_mask(Address::of(mask)?, size as i64)
}

fn submit(thread: &'static Thread, contexts: &Contexts, args: &Args) -> Result<i64> {
    let (context, count) = (context(args)?, args.long(1));
    if count < 0 || !contexts.exists(context) {
        return Err(Error(EINVAL));
    }
    for index in 0..count {
        let place = (args.long(2) as u64).wrapping_add(8 * index as u64);
        let request = pointer(place).and_then(|place| pointer(place.read()?));
        match request.and_then(|request| submit_one(thread, contexts, context, request)) {
            Ok(()) => {}
            // The program finds out with its next call, which begins with this request.
            Err(_) if index > 0 => return Ok(index),
            Err(error) => return Err(error),
        }
    }
    Ok(count)
}

fn submit_one(
    thread: &'static Thread,
    contexts: &Contexts,
    context: Address,
    address: Address,
) -> Result<()> {
    let request: Request = address.read()?;
    if request.reserved != 0 || (request.len as i64) < 0 {
        return Err(Error(EINVAL));
    }
    let files = &thread.process().files;
    let file = files.get(request.fd)?;
    let told = if request.options & TELLS != 0 { Some(files.get(request.event_fd)?) } else { None };
    let find_counter = |file: &OpenFile| file.special_of::<Counter>(SpecialKind::Event).ok_or(Error(EINVAL));
    let counter = told.as_deref().map(find_counter).transpose()?;
    address.add(KEY).write(&0u32)?;

    let place = contexts.reserve(context)?;
    let result = carry_out(thread, &file, &request);
    if result == Ok(Err(Error(EINTR))) && !attention::has_news(thread) {
        // It was only a pause. The program makes the call again, or gets to know that this
        // request was not taken.
        contexts.finish(place, None);
        return Err(Error(EINTR));
    }
    // The next request begins from nothing, even if a signal has interrupted this one.
    thread.forget_call();
    let event = result.map(|result| Event {
        data: request.data,
        request: address.0 as u64,
        result: result.map_or_else(|Error(error)| -error as i64, i64::from),
        second_result: 0,
    });
    contexts.finish(place, event.ok());
    if let (Ok(_), Some(counter)) = (result, counter) {
        counter.count_one();
    }
    result.map(drop)
}

/// Does what a request asks for. What goes wrong with the file is a result like any other. The
/// outer error is for a request that makes no sense, for which there is no result.
fn carry_out(thread: &'static Thread, file: &OpenFile, request: &Request) -> Result<Result<u32>> {
    let is_write = match request.operation {
        READ | READ_PIECES => false,
        WRITE | WRITE_PIECES => true,
        SYNC | SYNC_DATA => return save(thread, request),
        _ => return Err(Error(EINVAL)),
    };
    let flags = flags_for_call(file, request.flags)?;
    if !(if is_write { writes(flags) } else { reads(flags) }) {
        return Err(Error(EBADF));
    }
    if file.is_directory() {
        return Err(Error(EINVAL));
    }
    let (list, one);
    let pieces: &[Piece] = if matches!(request.operation, READ_PIECES | WRITE_PIECES) {
        list = PieceList::read(pointer(request.buffer)?, request.len)?;
        &list
    } else {
        let address = Address::of(request.buffer)?;
        if request.len > 0 && pointer(request.buffer).is_err() {
            return Ok(Err(Error(EFAULT)));
        }
        one = [Piece { address, len: request.len.min(i32::MAX as u64) as u32 }];
        &one
    };
    let len: u64 = pieces.iter().map(|piece| piece.len as u64).sum();
    let position = u64::try_from(request.position).map_err(|_| Error(EINVAL))?;
    if position + len > i64::MAX as u64 {
        return Err(Error(EINVAL));
    }
    // Pipes and sockets have no position. Linux does not look at it then.
    let position = file.check_position().is_ok().then_some(position);
    Ok(if is_write {
        let mut from = Input::from_pieces(pieces);
        let result = match position {
            Some(position) => file.write_at(thread.process(), position, flags, &mut from),
            None => file.write_with(thread.process(), flags, &mut from),
        };
        files::finish_write(thread, result, &from)
    } else {
        let mut to = Output::to_pieces(pieces);
        let result = match position {
            Some(position) => file.read_at(position, flags, &mut to),
            None => file.read_with(flags, &mut to),
        };
        result.map(|()| to.written())
    })
}

fn save(thread: &'static Thread, request: &Request) -> Result<Result<u32>> {
    if request.buffer != 0 || request.len != 0 || request.position != 0 || request.flags != 0 {
        return Err(Error(EINVAL));
    }
    // fsync, fdatasync
    let number = if request.operation == SYNC { 82 } else { 83 };
    match super::files::call(thread, number, &Args([request.fd as i64, 0, 0, 0, 0, 0])) {
        // There is nothing to save, for example in a pipe.
        Err(Error(EINVAL)) => Err(Error(EINVAL)),
        result => Ok(result.map(|_| 0)),
    }
}
