//! `timerfd`: a timer that a program can read, and wait for like any file.
//!
//! Whether it has gone off only depends on the clock, and is calculated when
//! somebody asks. The kernel's timer is only there to wake those who wait. It is
//! set again when the program has read the file, so a timer that nobody reads costs
//! nothing, however short its interval is.

use super::super::time::{
    CLOCK_BOOTTIME, CLOCK_BOOTTIME_ALARM, CLOCK_REALTIME_ALARM, Itimerspec, find as find_clock,
};
use super::{Args, check_flags, open, release};
use crate::abi::*;
use crate::clock::{Clock, date_jumps};
use crate::files::{Special, SpecialKind};
use crate::program::Output;
use crate::sync::{Guard, Lock};
use crate::thread::Thread;
use crate::timers::{Schedule, Timer};
use crate::watchers::Watchers;
use crate::{Error, Result};
use core::ptr;

const ECANCELED: i32 = 125;

#[repr(C)]
struct TimerFile {
    /// At the start, because this is what `due` gets.
    timer: Timer,
    clock: Clock,
    state: Lock<State>,
    watchers: Watchers,
}

struct State {
    schedule: Schedule,
    /// With TFD_TIMER_CANCEL_ON_SET: how often the date had jumped when the program
    /// last heard of it. If it jumps again, reading fails.
    jumps: Option<u32>,
    has_jumped: bool,
}

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        // timerfd_create
        85 => return create(thread, args.int(0), args.uint(1)),
        // timerfd_settime
        86 => set(thread, args)?,
        // timerfd_gettime
        _ => with_file(thread, args.int(0), |file| {
            let schedule = file.state.lock().schedule;
            args.address(1)?.write(&Itimerspec::of(&schedule))
        })?,
    }
    Ok(0)
}

fn create(thread: &'static Thread, clock: i32, flags: u32) -> Result<i64> {
    check_flags(flags)?;
    match clock {
        CLOCK_REALTIME | CLOCK_MONOTONIC | CLOCK_BOOTTIME => {}
        // Containers may not wake up a computer that sleeps.
        CLOCK_REALTIME_ALARM | CLOCK_BOOTTIME_ALARM => return Err(Error(EPERM)),
        _ => return Err(Error(EINVAL)),
    }
    let clock = find_clock(thread, clock)?;
    let state = State { schedule: Schedule::never(clock), jumps: None, has_jumped: false };
    let state = Lock::new(state);
    open(thread, TimerFile { timer: Timer::new(due), clock, state, watchers: Watchers::NEW }, flags)
}

/// Does something with a file of this kind. It stays open during that time.
fn with_file<T>(thread: &Thread, fd: i32, act: impl FnOnce(&TimerFile) -> Result<T>) -> Result<T> {
    let file = thread.process().files.get(fd)?;
    act(file.special_of(SpecialKind::Timer).ok_or(Error(EINVAL))?)
}

/// `timerfd_settime`.
fn set(thread: &'static Thread, args: &Args) -> Result<()> {
    const IS_MOMENT: u32 = 1;
    const CANCEL_ON_SET: u32 = 2;
    let new = args.address(2)?.read::<Itimerspec>()?;
    let flags = args.uint(1);
    if flags & !(IS_MOMENT | CANCEL_ON_SET) != 0 {
        return Err(Error(EINVAL));
    }
    let (first, interval) = new.nanoseconds()?;
    let old = with_file(thread, args.int(0), |file| {
        let mut state = file.state.lock();
        let clock = file.clock;
        let old = Itimerspec::of(&state.schedule);
        let is_moment = flags & IS_MOMENT != 0;
        state.schedule = Schedule::new(clock, first, is_moment, interval);
        let is_date = matches!(clock, Clock::Date) && is_moment;
        state.jumps = (is_date && flags & CANCEL_ON_SET != 0).then(date_jumps);
        state.has_jumped = false;
        file.timer.clear();
        let is_ready = file.look(&mut state);
        drop(state);
        if is_ready {
            file.watchers.notify(POLLIN);
        }
        Ok(old)
    })?;
    args.address(3)?.write_optional(&old)
}

/// The kernel's timer is due.
fn due(timer: &Timer) {
    let file = unsafe { &*ptr::from_ref(timer).cast::<TimerFile>() };
    if file.look(&mut file.state.lock()) {
        file.watchers.notify(POLLIN);
    }
}

impl TimerFile {
    /// Can the program read something? If not, sets the kernel's timer for the next
    /// moment when that may have changed.
    fn look(&self, state: &mut Guard<State>) -> bool {
        if state.jumps.is_some_and(|jumps| jumps != date_jumps()) {
            state.has_jumped = true;
        }
        if state.has_jumped {
            return true;
        }
        let Schedule { clock, next, .. } = state.schedule;
        match next.map(|next| clock.next_look(next)) {
            None => false,
            Some(None) => true,
            Some(Some(when)) => {
                self.timer.set(when);
                false
            }
        }
    }

    /// How often it has gone off since the last time, if it has.
    fn take(&self) -> Result<Option<u64>> {
        let mut state = self.state.lock();
        if state.has_jumped {
            state.has_jumped = false;
            state.jumps = Some(date_jumps());
            return Err(Error(ECANCELED));
        }
        let count = state.schedule.count();
        if count > 0 {
            self.look(&mut state);
        }
        Ok((count > 0).then_some(count))
    }
}

impl Special for TimerFile {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Timer
    }

    fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        if to.room() < size_of::<u64>() {
            return Err(Error(EINVAL));
        }
        let count = self.watchers.wait_or_fail(POLLIN, can_wait, || self.take())?;
        to.write(&count.to_ne_bytes())
    }

    fn poll(&self) -> i32 {
        let state = self.state.lock();
        let has_gone_off = state.schedule.next.is_some_and(|next| next <= state.schedule.clock.now());
        if state.has_jumped || has_gone_off { POLLIN } else { 0 }
    }

    fn watchers(&self) -> &Watchers {
        &self.watchers
    }

    fn close(&'static self) {
        self.timer.end();
        release(self);
    }
}
