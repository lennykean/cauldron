//! Limits, and what a process has used so far.

use super::Args;
use crate::abi::{EINVAL, EPERM};
use crate::clock;
use crate::file_system::Time;
use crate::files::MAX_FILES;
use crate::process::{self, Process};
use crate::program::Address;
use crate::settings::{Limit, limit};
use crate::thread::Thread;
use crate::users;
use crate::{Error, Result};

/// `/proc/sys/fs/nr_open`.
const MOST_FILES: u64 = MAX_FILES as u64;

/// Clock ticks per second, for `times`.
const TICK: Time = 10_000_000;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let process = thread.process();
    match number {
        153 => times(thread, args.address(0)?),
        163 => {
            let limit = change_limit(process, 0, args.uint(0), None)?;
            args.address(1)?.write(&limit).map(|()| 0)
        }
        164 => {
            let limit = args.address(1)?.read()?;
            change_limit(process, 0, args.uint(0), Some(limit)).map(|_| 0)
        }
        165 => getrusage(thread, args.int(0), args.address(1)?),
        261 => {
            let limit = args.address(2)?.read_optional()?;
            let before = change_limit(process, args.int(0), args.uint(1), limit)?;
            args.address(3)?.write_optional(&before).map(|()| 0)
        }
        _ => Err(Error(super::ENOSYS)),
    }
}

/// Returns the limit from before, and changes it if there is a new one.
fn change_limit(caller: &'static Process, pid: i32, which: u32, new: Option<Limit>) -> Result<Limit> {
    let user = caller.user.get();
    process::with_process(caller, pid, |process| {
        let is_own = core::ptr::eq(process, caller);
        if !is_own && !user.is_same_as(&process.user.get()) && !user.can(users::SYS_RESOURCE) {
            return Err(Error(EPERM));
        }
        let mut settings = process.settings.lock();
        let limit = settings.limits.get_mut(which as usize).ok_or(Error(EINVAL))?;
        let before = *limit;
        if let Some(new) = new {
            if new.soft > new.hard {
                return Err(Error(EINVAL));
            }
            let is_too_high = which as usize == limit::FILES && new.hard > MOST_FILES;
            if is_too_high || new.hard > before.hard && !user.can(users::SYS_RESOURCE) {
                return Err(Error(EPERM));
            }
            *limit = new;
            if which as usize == limit::FILES {
                process.files.set_limit(new.soft);
            }
        }
        Ok(before)
    })?
}

// --- What was used ------------------------------------------------------------------

/// `struct rusage` with 64-bit numbers.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Usage {
    user_seconds: i64,
    user_microseconds: i64,
    system: [i64; 2],
    /// The most memory that it used at once, in KB.
    memory: i64,
    others: [i64; 13],
}

impl Usage {
    /// All of the time counts as the program's own. Nobody measures how much of it the
    /// kernel used, because looking at the clock takes longer than most calls.
    pub fn new(time: Time) -> Self {
        let microseconds = time / 1000;
        Self {
            user_seconds: microseconds / 1_000_000,
            user_microseconds: microseconds % 1_000_000,
            ..Self::default()
        }
    }
}

fn getrusage(thread: &'static Thread, who: i32, to: Address) -> Result<i64> {
    const PROCESS: i32 = 0;
    const CHILDREN: i32 = -1;
    const THREAD: i32 = 1;
    let process = thread.process();
    let time = match who {
        PROCESS => clock::process_time(process),
        CHILDREN => process.run_time_of_children.get(),
        THREAD => clock::thread_time(thread),
        _ => return Err(Error(EINVAL)),
    };
    // Nobody knows it for children that have ended.
    let most = if who == CHILDREN { 0 } else { process.most_memory()[1] };
    let usage = Usage { memory: most as i64 / 1024, ..Usage::new(time) };
    to.write(&usage).map(|()| 0)
}

/// Returns the ticks since some moment in the past.
fn times(thread: &'static Thread, to: Address) -> Result<i64> {
    let process = thread.process();
    let [own, children] = [clock::process_time(process), process.run_time_of_children.get()];
    // User and system time, for itself and for its children.
    to.write_optional(&[own / TICK, 0, children / TICK, 0])?;
    Ok(clock::now() / TICK)
}
