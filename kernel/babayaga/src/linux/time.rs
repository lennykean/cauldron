//! Clocks, and sleeping for a time. What a clock says comes from crate::clock.

use super::{Args, ENOSYS};
use crate::abi::{CLOCK_MONOTONIC, CLOCK_REALTIME, EINVAL, EPERM, TIMER_ABSTIME};
use crate::clock::{self, Clock, SECOND};
use crate::file_system::Time;
use crate::process;
use crate::program::Address;
use crate::thread::Thread;
use crate::timers::Schedule;
use crate::waiting::{sleep_for, sleep_until};
use crate::{Error, Result};
use core::ptr;

pub use crate::abi::Timespec;

const CLOCK_PROCESS_CPUTIME_ID: i32 = 2;
const CLOCK_THREAD_CPUTIME_ID: i32 = 3;
pub const CLOCK_MONOTONIC_RAW: i32 = 4;
pub const CLOCK_REALTIME_COARSE: i32 = 5;
pub const CLOCK_MONOTONIC_COARSE: i32 = 6;
pub const CLOCK_BOOTTIME: i32 = 7;
pub const CLOCK_REALTIME_ALARM: i32 = 8;
pub const CLOCK_BOOTTIME_ALARM: i32 = 9;
const CLOCK_TAI: i32 = 11;

const EOPNOTSUPP: i32 = 95;

/// Linux moves the coarse clocks this often.
const TICK: Time = SECOND / 1000;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        // nanosleep
        101 => sleep_for(thread, args.address(0)?.read::<Timespec>()?.nanoseconds()?, args.address(1)?),
        // clock_settime, settimeofday: Docker does not let containers do this.
        112 | 170 => Err(Error(EPERM)),
        // clock_gettime
        113 => {
            let time = read(thread, args.int(0))?;
            args.address(1)?.write(&Timespec::from_nanoseconds(time))
        }
        // clock_getres
        114 => {
            let resolution = if is_coarse(args.int(0), thread)? { TICK } else { 1 };
            args.address(1)?.write_optional(&Timespec::from_nanoseconds(resolution))
        }
        // clock_nanosleep
        115 => clock_nanosleep(thread, args),
        // gettimeofday
        169 => {
            args.address(0)?.write_optional(&Timeval::from_nanoseconds(clock::date()))?;
            // The time zone. Linux does not know it either.
            args.address(1)?.write_optional(&[0u32; 2])
        }
        // adjtimex
        171 => return adjust(args.address(0)?),
        // clock_adjtime
        266 => {
            if args.int(0) != CLOCK_REALTIME {
                find(thread, args.int(0))?;
                return Err(Error(EOPNOTSUPP));
            }
            return adjust(args.address(1)?);
        }
        _ => Err(Error(ENOSYS)),
    }
    .map(|()| 0)
}

/// What `setitimer`, `select` and others use instead of `Timespec`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Timeval {
    pub sec: i64,
    pub usec: i64,
}

impl Timeval {
    pub fn from_nanoseconds(time: Time) -> Self {
        Self { sec: time.div_euclid(SECOND), usec: time.rem_euclid(SECOND) / 1000 }
    }

    pub fn nanoseconds(&self) -> Result<Time> {
        if self.sec < 0 || !(0..1_000_000).contains(&self.usec) {
            return Err(Error(EINVAL));
        }
        Ok(self.sec.saturating_mul(SECOND).saturating_add(self.usec * 1000))
    }
}

/// The time between two, and the time until the first one.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Itimerspec {
    interval: Timespec,
    value: Timespec,
}

impl Itimerspec {
    pub fn of(schedule: &Schedule) -> Self {
        Self {
            interval: Timespec::from_nanoseconds(schedule.interval),
            value: Timespec::from_nanoseconds(schedule.left()),
        }
    }

    /// The first value is the time until it goes off, or the moment, the second one
    /// the time after that.
    pub fn nanoseconds(&self) -> Result<(Time, Time)> {
        Ok((self.value.nanoseconds()?, self.interval.nanoseconds()?))
    }
}

// --- Clocks -----------------------------------------------------------------------

// A negative number stands for the run time of some thread or process. Its lowest
// bits say what is counted, the third one whether it is a thread, and the rest is
// the thread's or process's number, inverted.
const COUNTS: i32 = 3;
const COUNTS_ALL: i32 = 2;
const COUNTS_DEVICE: i32 = 3;
const IS_THREAD: i32 = 4;

/// The clock with one of Linux's numbers.
pub fn find(thread: &'static Thread, number: i32) -> Result<Clock> {
    Ok(match number {
        // International atomic time only differs if somebody told Linux by how much.
        CLOCK_REALTIME | CLOCK_REALTIME_COARSE | CLOCK_REALTIME_ALARM | CLOCK_TAI => Clock::Date,
        CLOCK_MONOTONIC
        | CLOCK_MONOTONIC_RAW
        | CLOCK_MONOTONIC_COARSE
        | CLOCK_BOOTTIME
        | CLOCK_BOOTTIME_ALARM => Clock::Monotonic,
        CLOCK_PROCESS_CPUTIME_ID => Clock::Process(thread.process()),
        CLOCK_THREAD_CPUTIME_ID => Clock::Thread(thread),
        0.. => return Err(Error(EINVAL)),
        _ if number & COUNTS == COUNTS_DEVICE => return Err(Error(EINVAL)),
        _ => {
            let whose = !(number >> 3);
            match (number & IS_THREAD != 0, whose) {
                (true, 0) => Clock::Thread(thread),
                (false, 0) => Clock::Process(thread.process()),
                (true, _) => Clock::Thread(process::find_thread(thread, whose).ok_or(Error(EINVAL))?),
                (false, _) => Clock::Process(process::find_process(thread, whose).ok_or(Error(EINVAL))?),
            }
        }
    })
}

/// Does the number stand for a clock that is an open file? Nobody can open one here.
pub fn is_device(number: i32) -> bool {
    number < 0 && number & (COUNTS | IS_THREAD) == COUNTS_DEVICE
}

fn read(thread: &'static Thread, number: i32) -> Result<Time> {
    let time = find(thread, number)?.now();
    Ok(match number {
        CLOCK_REALTIME_COARSE | CLOCK_MONOTONIC_COARSE => time - time.rem_euclid(TICK),
        _ => time,
    })
}

fn is_coarse(number: i32, thread: &'static Thread) -> Result<bool> {
    find(thread, number)?;
    Ok(match number {
        CLOCK_REALTIME_COARSE | CLOCK_MONOTONIC_COARSE => true,
        0.. => false,
        _ => number & COUNTS != COUNTS_ALL,
    })
}

// --- Sleeping ---------------------------------------------------------------------

fn clock_nanosleep(thread: &'static Thread, args: &Args) -> Result<()> {
    let number = args.int(0);
    if is_device(number) {
        return Err(Error(EOPNOTSUPP));
    }
    let clock = find(thread, number)?;
    if matches!(
        number,
        CLOCK_THREAD_CPUTIME_ID | CLOCK_MONOTONIC_RAW | CLOCK_REALTIME_COARSE | CLOCK_MONOTONIC_COARSE
    ) {
        return Err(Error(EOPNOTSUPP));
    }
    let time = args.address(2)?.read::<Timespec>()?.nanoseconds()?;
    match (clock, args.uint(1) & TIMER_ABSTIME != 0) {
        // To wake up a computer that sleeps, a program needs a right that containers
        // do not have.
        _ if matches!(number, CLOCK_REALTIME_ALARM | CLOCK_BOOTTIME_ALARM) => Err(Error(EPERM)),
        // A thread that sleeps does not run, so this would never end.
        (Clock::Thread(other), _) if ptr::eq(other, thread) => Err(Error(EINVAL)),
        (clock, true) => sleep_until(thread, clock, time),
        // For a length of time, it does not matter what date it is.
        (Clock::Date | Clock::Monotonic, false) => sleep_for(thread, time, args.address(3)?),
        (clock, false) => sleep_until(thread, clock, thread.deadline(|| clock.now().saturating_add(time))),
    }
}

// --- How exact the clock is -------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy)]
struct Timex {
    modes: u32,
    offset: i64,
    frequency: i64,
    max_error: i64,
    estimated_error: i64,
    status: i32,
    constant: i64,
    precision: i64,
    tolerance: i64,
    time: Timeval,
    tick: i64,
    /// Mostly about the signal of an exact clock, which there is not.
    others: [u64; 14],
}

const _: () = assert!(size_of::<Timex>() == 208);

/// `adjtimex`. Programs can only ask for the values here.
fn adjust(address: Address) -> Result<i64> {
    const IS_SYNCHRONIZED: i32 = 1;
    const IN_NANOSECONDS: i32 = 0x2000;
    let old = address.read::<Timex>()?;
    if old.modes != 0 {
        return Err(Error(EPERM));
    }
    let now = clock::date();
    address.write(&Timex {
        modes: 0,
        offset: 0,
        frequency: 0,
        max_error: 100_000,
        estimated_error: 0,
        status: IS_SYNCHRONIZED | IN_NANOSECONDS,
        constant: 7,
        precision: 1,
        tolerance: 32_768_000,
        time: Timeval { sec: now.div_euclid(SECOND), usec: now.rem_euclid(SECOND) },
        tick: 10_000,
        others: [0; 14],
    })?;
    Ok(0)
}
