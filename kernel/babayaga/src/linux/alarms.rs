//! `setitimer`, `timer_create` and the calls that belong to them. The timers themselves
//! are in crate::alarms.

use super::time::{
    CLOCK_BOOTTIME_ALARM, CLOCK_MONOTONIC_COARSE, CLOCK_MONOTONIC_RAW, CLOCK_REALTIME_ALARM,
    CLOCK_REALTIME_COARSE, Itimerspec, Timeval, find as find_clock, is_device,
};
use super::{Args, ENOSYS};
use crate::abi::*;
use crate::alarms::{self, Alarm, Notice, PROFILE, REAL, VIRTUAL};
use crate::clock::Clock;
use crate::process::{self, Process, Table};
use crate::program::Address;
use crate::signals;
use crate::thread::Thread;
use crate::timers::Schedule;
use crate::{Error, Result};

const EOPNOTSUPP: i32 = 95;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let process = thread.process();
    match number {
        // getitimer
        102 => {
            let id = itimer(args.int(0))?;
            let mut table = process::lock();
            let schedule = process.alarms.find(id).ok().map(|alarm| alarm.schedule(&mut table));
            drop(table);
            args.address(1)?.write(&Itimerval::of(schedule))
        }
        // setitimer
        103 => setitimer(process, args),
        // timer_create
        107 => timer_create(thread, args),
        // timer_gettime
        108 => {
            let spec =
                with_timer(process, args.int(0), |alarm, table| Itimerspec::of(&alarm.schedule(table)))?;
            args.address(1)?.write(&spec)
        }
        // timer_getoverrun
        109 => return with_timer(process, args.int(0), |alarm, _| alarm.overrun() as i64),
        // timer_settime
        110 => timer_settime(process, args),
        // timer_delete
        111 => check_id(args.int(0)).and_then(|id| alarms::delete(process, id)),
        _ => Err(Error(ENOSYS)),
    }
    .map(|()| 0)
}

// --- setitimer ------------------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy)]
struct Itimerval {
    interval: Timeval,
    value: Timeval,
}

impl Itimerval {
    fn of(schedule: Option<Schedule>) -> Self {
        /// A running timer never shows 0.
        const SHORTEST: i64 = 1000;
        let (interval, left) = schedule.map_or((0, 0), |schedule| (schedule.interval, schedule.left()));
        let left = if left == 0 { 0 } else { left.max(SHORTEST) };
        Self { interval: Timeval::from_nanoseconds(interval), value: Timeval::from_nanoseconds(left) }
    }
}

fn itimer(which: i32) -> Result<i32> {
    match which {
        0 => Ok(REAL),
        1 => Ok(VIRTUAL),
        2 => Ok(PROFILE),
        _ => Err(Error(EINVAL)),
    }
}

fn setitimer(process: &'static Process, args: &Args) -> Result<()> {
    // As on Linux, no address means that the timer is turned off.
    let (first, interval) = match args.address(1)?.read_optional::<Itimerval>()? {
        Some(new) => (new.value.nanoseconds()?, new.interval.nanoseconds()?),
        None => (0, 0),
    };
    let id = itimer(args.int(0))?;
    // For JavaScript, the time in the kernel is run time as well.
    let (clock, signal) = match id {
        REAL => (Clock::Monotonic, SIGALRM),
        VIRTUAL => (Clock::Process(process), SIGVTALRM),
        _ => (Clock::Process(process), SIGPROF),
    };
    let old = {
        let mut table = process::lock();
        let alarm = alarms::find_or_add(process, id, clock, signal)?;
        alarm.set(&mut table, first, false, interval)
    };
    args.address(2)?.write_optional(&Itimerval::of(Some(old)))
}

// --- timer_create ---------------------------------------------------------------------

/// `struct sigevent`.
#[repr(C)]
#[derive(Clone, Copy)]
struct SignalEvent {
    value: u64,
    signal: i32,
    notify: i32,
    tid: i32,
    reserved: [i32; 11],
}

const _: () = assert!(size_of::<SignalEvent>() == 64);

const SIGEV_SIGNAL: i32 = 0;
const SIGEV_NONE: i32 = 1;
/// The C library starts the thread. For the kernel, this is a signal like any other.
const SIGEV_THREAD: i32 = 2;
const SIGEV_THREAD_ID: i32 = 4;

fn timer_create(thread: &'static Thread, args: &Args) -> Result<()> {
    let process = thread.process();
    let event = args.address(1)?.read_optional::<SignalEvent>()?;
    let number = args.int(0);
    if is_device(number) {
        return Err(Error(EOPNOTSUPP));
    }
    let clock = find_clock(thread, number)?;
    match number {
        CLOCK_MONOTONIC_RAW | CLOCK_REALTIME_COARSE | CLOCK_MONOTONIC_COARSE => {
            return Err(Error(EOPNOTSUPP));
        }
        // To wake up a computer that sleeps, a program needs a right that containers do not
        // have.
        CLOCK_REALTIME_ALARM | CLOCK_BOOTTIME_ALARM => return Err(Error(EPERM)),
        _ => {}
    }
    let id = {
        let _table = process::lock();
        alarms::create(process, clock, |id| notice(process, event, id))?
    };
    args.address(2)?.write(&id).inspect_err(|_| {
        let _ = alarms::delete(process, id);
    })
}

fn notice(process: &Process, event: Option<SignalEvent>, id: i32) -> Result<Notice> {
    let Some(SignalEvent { value, signal, notify, tid, .. }) = event else {
        return Ok(Notice { signal: SIGALRM, tid: 0, value: id as u64 });
    };
    let is_signal = (1..=signals::COUNT).contains(&signal);
    match notify {
        SIGEV_NONE => Ok(Notice { signal: 0, tid: 0, value }),
        SIGEV_SIGNAL | SIGEV_THREAD if is_signal => Ok(Notice { signal, tid: 0, value }),
        SIGEV_THREAD_ID if is_signal && process.thread(tid).is_some() => Ok(Notice { signal, tid, value }),
        _ => Err(Error(EINVAL)),
    }
}

/// The timers of `setitimer` have negative numbers, which programs cannot use here.
fn check_id(id: i32) -> Result<i32> {
    if id >= 0 { Ok(id) } else { Err(Error(EINVAL)) }
}

fn with_timer<T>(process: &Process, id: i32, act: impl FnOnce(&Alarm, &mut Table) -> T) -> Result<T> {
    let mut table = process::lock();
    let alarm = process.alarms.find(check_id(id)?)?;
    Ok(act(alarm, &mut table))
}

fn timer_settime(process: &Process, args: &Args) -> Result<()> {
    let new = args.address(2)?;
    if new == Address::NULL {
        return Err(Error(EINVAL));
    }
    let (first, interval) = new.read::<Itimerspec>()?.nanoseconds()?;
    let is_moment = args.uint(1) & TIMER_ABSTIME != 0;
    let old = with_timer(process, args.int(0), |alarm, table| alarm.set(table, first, is_moment, interval))?;
    args.address(3)?.write_optional(&Itimerspec::of(&old))
}
