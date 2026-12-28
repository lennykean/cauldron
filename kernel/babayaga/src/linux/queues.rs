//! `mq_open` and the calls that belong to it. The queues themselves are in crate::queues.

use super::files::Text;
use super::{Args, ENOSYS};
use crate::abi::*;
use crate::files::{self, InUse, SpecialKind};
use crate::names;
use crate::program::Address;
use crate::queues::{COOKIE, Message, OpenQueue, PRIORITIES, Room, Way, directory_of};
use crate::signals::COUNT;
use crate::system_v::messages::read_data;
use crate::thread::Thread;
use crate::{Error, Result, clock, sockets};

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        180 => open(thread, args),
        181 => remove(thread, args.address(0)?),
        182 => send(thread, args),
        183 => receive(thread, args),
        184 => notify(thread, args.int(0), args.address(1)?),
        185 => exchange_attributes(thread, args),
        _ => Err(Error(ENOSYS)),
    }
}

/// `struct mq_attr`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Attributes {
    /// 0 or O_NONBLOCK.
    flags: i64,
    room: Room,
    count: i64,
    reserved: [i64; 4],
}

/// Reads the name of a queue. The C library has already removed the slash at its beginning.
fn read_name(from: Address, to: &mut Text) -> Result<&[u8]> {
    match to.read(Ok(from))? {
        b"." | b".." => Err(Error(EACCES)),
        name if name.contains(&b'/') => Err(Error(EACCES)),
        name => Ok(name),
    }
}

fn open(thread: &'static Thread, args: &Args) -> Result<i64> {
    let process = thread.process();
    let attributes = args.address(3)?.read_optional::<Attributes>()?;
    let mut buffer = Text::new();
    let name = read_name(args.address(0)?, &mut buffer)?;
    process.files.check_room()?;
    let room = attributes.map(|attributes| attributes.room);
    let directory = directory_of(process)?;
    let file = files::open_queue(process, &directory, name, args.uint(1), args.uint(2), room)?.keep();
    // Every descriptor of a queue closes when another program starts.
    process.files.add(file, true, 0).map(i64::from).inspect_err(|_| file.release())
}

fn remove(thread: &'static Thread, name: Address) -> Result<i64> {
    let mut buffer = Text::new();
    let name = read_name(name, &mut buffer)?;
    let process = thread.process();
    names::remove_from(process, &directory_of(process)?, name)?;
    Ok(0)
}

/// The queue that a program has open with this number.
fn find(thread: &Thread, fd: i32) -> Result<(InUse, &'static OpenQueue)> {
    let file = thread.process().files.get(fd)?;
    let queue = file.special_of::<OpenQueue>(SpecialKind::Queue).ok_or(Error(EBADF))?;
    Ok((file, queue))
}

/// The end of a wait on the monotonic clock. Programs pass it as a date.
fn read_end(thread: &Thread, from: Address) -> Result<Option<i64>> {
    let Some(time) = from.read_optional::<Timespec>()? else { return Ok(None) };
    let end = time.nanoseconds()?;
    let left = || clock::now().saturating_add(end.saturating_sub(clock::date()));
    Ok(Some(thread.deadline(left)))
}

fn send(thread: &Thread, args: &Args) -> Result<i64> {
    let until = read_end(thread, args.address(4)?)?;
    let priority = args.uint(3);
    if priority >= PRIORITIES {
        return Err(Error(EINVAL));
    }
    let (file, open) = find(thread, args.int(0))?;
    if !files::writes(file.flags()) {
        return Err(Error(EBADF));
    }
    if args.long(2) as u64 > open.queue.room.bytes as u64 {
        return Err(Error(EMSGSIZE));
    }
    let data = read_data(args.address(1)?, args.long(2) as usize)?;
    let can_wait = file.flags() & O_NONBLOCK == 0;
    open.queue.send(thread, Message { priority, data }, can_wait, until)?;
    Ok(0)
}

fn receive(thread: &Thread, args: &Args) -> Result<i64> {
    let until = read_end(thread, args.address(4)?)?;
    let (file, open) = find(thread, args.int(0))?;
    if !files::reads(file.flags()) {
        return Err(Error(EBADF));
    }
    if (args.long(2) as u64) < open.queue.room.bytes as u64 {
        return Err(Error(EMSGSIZE));
    }
    let can_wait = file.flags() & O_NONBLOCK == 0;
    let message = open.queue.receive(thread, can_wait, until)?;
    args.address(3)?.write_optional(&message.priority)?;
    args.address(1)?.write_bytes(&message.data)?;
    Ok(message.data.len() as i64)
}

/// `struct sigevent`, as far as it counts here.
#[repr(C)]
#[derive(Clone, Copy)]
struct SignalEvent {
    value: u64,
    /// Or a netlink socket, if the C library starts a thread.
    signal: i32,
    notify: i32,
    reserved: [i32; 12],
}

const _: () = assert!(size_of::<SignalEvent>() == 64);

fn notify(thread: &'static Thread, fd: i32, event: Address) -> Result<i64> {
    let process = thread.process();
    let Some(event) = event.read_optional::<SignalEvent>()? else {
        find(thread, fd)?.1.queue.remove_notice(&process.files);
        return Ok(0);
    };
    let way = match event.notify {
        // Linux allows 0 as well.
        0 if (0..=COUNT).contains(&event.signal) => Way::Signal { signal: event.signal, value: event.value },
        1 => Way::Nothing,
        2 => {
            let cookie = Address::of(event.value)?.read::<[u8; COOKIE]>()?;
            Way::Bytes(sockets::netlink(process, event.signal)?, cookie)
        }
        _ => return Err(Error(EINVAL)),
    };
    find(thread, fd)?.1.queue.set_notice(process, way)?;
    Ok(0)
}

/// `mq_getsetattr`. Only O_NONBLOCK can change.
fn exchange_attributes(thread: &Thread, args: &Args) -> Result<i64> {
    let new = args.address(1)?.read_optional::<Attributes>()?;
    if new.is_some_and(|new| new.flags & !(O_NONBLOCK as i64) != 0) {
        return Err(Error(EINVAL));
    }
    let (file, open) = find(thread, args.int(0))?;
    let flags = file.flags();
    let old = Attributes {
        flags: (flags & O_NONBLOCK) as i64,
        room: open.queue.room,
        count: open.queue.count() as i64,
        reserved: [0; 4],
    };
    if let Some(new) = new {
        file.change_flags(flags & !O_NONBLOCK | new.flags as u32)?;
    }
    args.address(2)?.write_optional(&old)?;
    Ok(0)
}
