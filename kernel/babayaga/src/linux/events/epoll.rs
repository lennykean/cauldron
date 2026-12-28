//! Linux's epoll calls. How sets work is in crate::epoll.

use super::super::time::Timespec;
use super::{Args, add, read_mask};
use crate::abi::{EINVAL, O_CLOEXEC};
use crate::epoll::{Events, Set};
use crate::file_system::Time;
use crate::program::Address;
use crate::thread::Thread;
use crate::waiting::with_mask;
use crate::{Error, Result};

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        // epoll_create1
        20 => match args.uint(0) {
            flags if flags & !O_CLOEXEC != 0 => Err(Error(EINVAL)),
            flags => add(thread, Set::open(thread.process().container.get())?, flags),
        },
        21 => control(thread, args).map(|()| 0),
        // epoll_pwait
        22 => {
            let milliseconds = args.int(3) as Time;
            wait(thread, args, (milliseconds >= 0).then_some(milliseconds * 1_000_000))
        }
        // epoll_pwait2
        _ => {
            let timeout = args.address(3)?.read_optional::<Timespec>()?;
            wait(thread, args, timeout.map(|timeout| timeout.nanoseconds()).transpose()?)
        }
    }
}

fn events(thread: &Thread, address: Address) -> Events {
    Events { address, is_packed: thread.process().is_x86() }
}

/// `epoll_ctl`.
fn control(thread: &'static Thread, args: &Args) -> Result<()> {
    const ADD: i32 = 1;
    const DELETE: i32 = 2;
    const CHANGE: i32 = 3;
    let (operation, fd) = (args.int(1), args.int(2));
    let event = if operation == DELETE { None } else { Some(events(thread, args.address(3)?).read()?) };
    let files = &thread.process().files;
    let (outer, file) = (files.get(args.int(0))?, files.get(fd)?);
    // Files that never change cannot be in a set.
    file.watchers().ok_or(Error(crate::abi::EPERM))?;
    let set = Set::of(&outer)?;
    if core::ptr::eq(&*outer, &*file) {
        return Err(Error(EINVAL));
    }
    match (operation, event) {
        (ADD, Some(event)) => set.add(&file, fd, event),
        (CHANGE, Some(event)) => set.change(&file, fd, event),
        (DELETE, _) => set.remove(&file, fd),
        _ => Err(Error(EINVAL)),
    }
}

fn wait(thread: &'static Thread, args: &Args, timeout: Option<Time>) -> Result<i64> {
    let mask = read_mask(args.address(4)?, args.long(5))?;
    let to = events(thread, args.address(1)?);
    let most = args.int(2);
    if most <= 0 || most > to.most() {
        return Err(Error(EINVAL));
    }
    // This keeps the set open, even if another thread closes it.
    let file = thread.process().files.get(args.int(0))?;
    let set = Set::of(&file)?;
    let until = thread.deadline_after(timeout);
    with_mask(thread, mask, || set.wait(thread, to, most as usize, until)).map(|count| count as i64)
}
