//! Linux's futex calls, and the lists of locks. How they work is in crate::futex.

use super::time::Timespec;
use super::{Args, ENOSYS};
use crate::abi::{CLOCK_MONOTONIC, CLOCK_REALTIME, EINVAL, EPERM};
use crate::clock::Clock;
use crate::futex::{Deadline, Key, Locks, Wait, Waiter, requeue, wait, wake, wake_with_operation};
use crate::program::Address;
use crate::thread::Thread;
use crate::{Error, Result, process};
use core::mem::MaybeUninit;

const ALL_BITS: u32 = u32::MAX;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        98 => futex(thread, args).map(i64::from),
        99 => {
            if args.uint(1) as usize != size_of::<Locks>() {
                return Err(Error(EINVAL));
            }
            thread.settings.lock().locks = args.address(0)?.0;
            Ok(0)
        }
        100 => locks_of(thread, args),
        449 => wait_for_several(args),
        _ => Err(Error(ENOSYS)),
    }
}

/// `get_robust_list`. As on Linux, others only see it with the right to debug the thread, which
/// here everybody has for the threads of their own process.
fn locks_of(thread: &'static Thread, args: &Args) -> Result<i64> {
    let tid = args.int(0);
    let locks = if tid == 0 || tid == thread.tid.get() {
        thread.settings.get().locks
    } else if let Some(other) = process::find_thread(thread, tid) {
        other.settings.get().locks
    } else {
        // There is such a thread in another process, or this fails.
        process::with_process(thread.process(), tid, |_| ())?;
        return Err(Error(EPERM));
    };
    args.address(2)?.write(&(size_of::<Locks>() as u64))?;
    args.address(1)?.write(&(locks as u64))?;
    Ok(0)
}

fn futex(thread: &'static Thread, args: &Args) -> Result<i32> {
    const PRIVATE: u32 = 128;
    const USES_DATE: u32 = 256;
    const WAIT: u32 = 0;
    const WAKE: u32 = 1;
    const REQUEUE: u32 = 3;
    const CMP_REQUEUE: u32 = 4;
    const WAKE_OP: u32 = 5;
    const WAIT_BITSET: u32 = 9;
    const WAKE_BITSET: u32 = 10;

    let (address, flags, value) = (args.address(0)?, args.uint(1), args.uint(2));
    let command = flags & !(PRIVATE | USES_DATE);
    let is_private = flags & PRIVATE != 0;
    let uses_date = flags & USES_DATE != 0;
    // Linux looks at the time before it looks at anything else.
    let time = match command {
        WAIT | WAIT_BITSET => {
            args.address(3)?.read_optional::<Timespec>()?.map(|time| time.nanoseconds()).transpose()?
        }
        _ => None,
    };
    if uses_date && command != WAIT_BITSET {
        return Err(Error(ENOSYS));
    }
    let bits = args.uint(5);
    if matches!(command, WAIT_BITSET | WAKE_BITSET) && bits == 0 {
        return Err(Error(EINVAL));
    }
    let key = || Key::of(address, is_private);
    let other = || {
        let address = args.address(4)?;
        Ok((address, Key::of(address, is_private)?))
    };
    match command {
        WAIT => {
            let deadline =
                thread.deadline_after(time).map(|moment| Deadline { clock: Clock::Monotonic, moment });
            wait_for_one(address, value, Waiter::new(key()?, ALL_BITS), deadline)
        }
        WAIT_BITSET => {
            let clock = if uses_date { Clock::Date } else { Clock::Monotonic };
            let deadline = time.map(|moment| Deadline { clock, moment });
            wait_for_one(address, value, Waiter::new(key()?, bits), deadline)
        }
        WAKE => Ok(wake(key()?, value as i32, ALL_BITS)),
        WAKE_BITSET => Ok(wake(key()?, value as i32, bits)),
        REQUEUE | CMP_REQUEUE => {
            let expected = (command == CMP_REQUEUE).then(|| args.uint(5));
            requeue((address, key()?), other()?.1, value as i32, args.int(3), expected)
        }
        WAKE_OP => wake_with_operation(key()?, other()?, value as i32, args.int(3), args.uint(5)),
        // FUTEX_FD is gone from Linux, too. The others are for mutexes that pass on
        // the priority of who waits, which says nothing about a worker in a browser.
        // The C library tells the program that it does not have them.
        _ => Err(Error(ENOSYS)),
    }
}

fn wait_for_one(address: Address, expected: u32, waiter: Waiter, deadline: Option<Deadline>) -> Result<i32> {
    wait(&[Wait { address, expected, waiter }], deadline).map(|_| 0)
}

#[repr(C)]
#[derive(Clone, Copy)]
struct WaitOptions {
    value: u64,
    address: u64,
    flags: u32,
    reserved: u32,
}

/// `futex_waitv`. Not inlined, because of the space for the list.
#[inline(never)]
fn wait_for_several(args: &Args) -> Result<i64> {
    const MOST: usize = 128;
    const SIZE_U32: u32 = 2;
    const PRIVATE: u32 = 128;

    let (list, count) = (args.address(0)?, args.uint(1) as usize);
    if args.uint(2) != 0 || count == 0 || count > MOST || list == Address::NULL {
        return Err(Error(EINVAL));
    }
    let mut deadline = None;
    let time = args.address(3)?;
    if time != Address::NULL {
        let clock = match args.int(4) {
            CLOCK_REALTIME => Clock::Date,
            CLOCK_MONOTONIC => Clock::Monotonic,
            _ => return Err(Error(EINVAL)),
        };
        deadline = Some(Deadline { clock, moment: time.read::<Timespec>()?.nanoseconds()? });
    }
    let mut waits = [const { MaybeUninit::<Wait>::uninit() }; MOST];
    for (index, wait) in waits[..count].iter_mut().enumerate() {
        let options = list.add((index * size_of::<WaitOptions>()) as u32).read::<WaitOptions>()?;
        let is_known = options.flags & !PRIVATE == SIZE_U32 && options.reserved == 0;
        let expected = u32::try_from(options.value).ok().filter(|_| is_known).ok_or(Error(EINVAL))?;
        let address = Args([options.address as i64; 6]).address(0)?;
        let waiter = Waiter::new(Key::of(address, options.flags & PRIVATE != 0)?, ALL_BITS);
        wait.write(Wait { address, expected, waiter });
    }
    let waits = unsafe { waits[..count].assume_init_ref() };
    wait(waits, deadline).map(|index| index as i64)
}
