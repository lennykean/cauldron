//! Timers that send a signal: the three of `setitimer`, and those of `timer_create`.
//!
//! One that goes off again and again sends its signal, and then waits until somebody takes
//! it. Only then it is set for the next time. So a short interval costs nothing while the
//! program is too slow for it, and the signal can say how many times the program missed.
//!
//! The kernel thread sends the signals, see timers.rs. Everything here is only used with
//! the process table locked, because sending a signal needs that too.

use crate::abi::{EAGAIN, EINVAL, SIGALRM};
use crate::clock::{self, Clock, SECOND};
use crate::file_system::Time;
use crate::process::{self, Process, State, Table};
use crate::settings::limit;
use crate::signals::{FROM_KERNEL, Origin, SI_TIMER};
use crate::sync::Field;
use crate::timers::{Schedule, Timer};
use crate::{Error, Result, heap};
use core::iter::successors;
use core::ptr;

/// The timers of `setitimer`, in the order of its numbers. `timer_create` counts from 0 up.
pub const REAL: i32 = -1;
pub const VIRTUAL: i32 = -2;
pub const PROFILE: i32 = -3;

/// How long to wait if a signal could not be sent, or if the program ignores it. Linux
/// also looks at a timer that nobody listens to only this often.
const SHORTEST_PAUSE: Time = SECOND / 1000;

/// How long to wait at most before looking again at run time that does not go up.
const LONGEST_PAUSE: Time = SECOND / 50;

/// What happens when a timer goes off.
#[derive(Clone, Copy)]
pub struct Notice {
    /// 0 if nothing happens. The program then asks how much time is left.
    pub signal: i32,
    /// The only thread that can get the signal, or 0.
    pub tid: i32,
    pub value: u64,
}

/// What there is to do for a timer.
enum Next {
    /// Nothing, until somebody sets it or takes its signal.
    Wait,
    /// Look at its clock again at this time on the monotonic clock.
    Look(Time),
    GoOff,
}

#[repr(C)]
pub struct Alarm {
    /// At the start, because this is what `due` gets.
    timer: Timer,
    /// The next one of the same process.
    next: Field<*const Alarm>,
    id: i32,
    process: &'static Process,
    clock: Clock,
    /// The number of the thread or process whose run time it counts, see `has_clock`.
    counted: i32,
    notice: Notice,
    /// While `is_sent`, this still has the time at which the signal was sent.
    schedule: Field<Schedule>,
    /// Does its signal wait to be taken? Then the timer does not run.
    is_sent: Field<bool>,
    /// How often it went off while the program ignored the signal.
    ignored: Field<u64>,
    /// How often it went off between the signal that was taken last and that moment.
    overrun: Field<i32>,
    /// For a clock that counts run time: what it said the last time, and how long to wait
    /// if it does not go on.
    seen: Field<Time>,
    pause: Field<Time>,
}

/// The timers of one process.
#[repr(C)]
pub struct Alarms {
    first: Field<*const Alarm>,
    /// The number of the next one from `timer_create`.
    next_id: Field<i32>,
}

impl Alarms {
    #[allow(clippy::declare_interior_mutable_const)] // Only used to create the process table.
    pub const NEW: Self = Self { first: Field::new(ptr::null()), next_id: Field::new(0) };

    fn iter(&self) -> impl Iterator<Item = &'static Alarm> {
        let first = unsafe { self.first.get().as_ref() };
        successors(first, |alarm| unsafe { alarm.next.get().as_ref() })
    }

    /// The caller has to keep the process table locked while it uses the result.
    pub fn find(&self, id: i32) -> Result<&'static Alarm> {
        self.iter().find(|alarm| alarm.id == id).ok_or(Error(EINVAL))
    }

    /// Takes out the first one that is meant.
    fn remove(&self, is_meant: impl Fn(&Alarm) -> bool) -> Option<&'static Alarm> {
        let alarm = self.iter().find(|alarm| is_meant(alarm))?;
        let before = self.iter().find(|other| ptr::eq(other.next.get(), alarm));
        before.map_or(&self.first, |before| &before.next).set(alarm.next.get());
        Some(alarm)
    }

    /// As on Linux, the number of a timer that is gone does not come back soon.
    fn take_id(&self) -> i32 {
        loop {
            let id = self.next_id.get();
            self.next_id.set(id.wrapping_add(1) & i32::MAX);
            if self.find(id).is_err() {
                return id;
            }
        }
    }
}

/// Adds a timer that is not set.
fn add(process: &'static Process, id: i32, clock: Clock, notice: Notice) -> Result<&'static Alarm> {
    let alarm = heap::allocate(size_of::<Alarm>())?.cast::<Alarm>();
    let new = Alarm {
        timer: Timer::new(due),
        next: Field::new(process.alarms.first.get()),
        id,
        process,
        clock,
        counted: match clock {
            Clock::Monotonic | Clock::Date => 0,
            Clock::Process(process) => process.pid.get(),
            Clock::Thread(thread) => thread.tid.get(),
        },
        notice,
        schedule: Field::new(Schedule::never(clock)),
        is_sent: Field::new(false),
        ignored: Field::new(0),
        overrun: Field::new(0),
        seen: Field::new(0),
        pause: Field::new(0),
    };
    unsafe {
        alarm.write(new);
        process.alarms.first.set(alarm);
        Ok(&*alarm)
    }
}

/// For `timer_create`. `describe` gets the number of the timer, and says what it does.
pub fn create(
    process: &'static Process,
    clock: Clock,
    describe: impl FnOnce(i32) -> Result<Notice>,
) -> Result<i32> {
    let id = process.alarms.take_id();
    let limit = process.settings.lock().limits[limit::PENDING_SIGNALS].soft;
    if process.alarms.iter().filter(|alarm| alarm.id >= 0).count() as u64 >= limit {
        return Err(Error(EAGAIN));
    }
    add(process, id, clock, describe(id)?).map(|_| id)
}

/// One of the timers of `setitimer`. Before the first use, there is none.
pub fn find_or_add(process: &'static Process, id: i32, clock: Clock, signal: i32) -> Result<&'static Alarm> {
    let notice = Notice { signal, tid: 0, value: 0 };
    process.alarms.find(id).or_else(|_| add(process, id, clock, notice))
}

/// For `timer_delete`. A signal that the timer has already sent stays.
pub fn delete(process: &Process, id: i32) -> Result<()> {
    let found = {
        let _table = process::lock();
        process.alarms.remove(|alarm| alarm.id == id)
    };
    found.map(release).ok_or(Error(EINVAL))
}

/// For the end of a process, and for a new program: that one keeps the timers of
/// `setitimer`. The process table must not be locked.
pub fn end_all(process: &Process, keeps_itimers: bool) {
    loop {
        let found = {
            let _table = process::lock();
            process.alarms.remove(|alarm| alarm.id >= 0 || !keeps_itimers)
        };
        let Some(alarm) = found else { return };
        release(alarm);
    }
}

/// Nobody can find the timer any more. But the kernel thread may be about to send its
/// signal, for which it needs the process table. So this waits, without that lock.
fn release(alarm: &'static Alarm) {
    alarm.timer.end();
    heap::release(ptr::from_ref(alarm).cast_mut().cast(), size_of::<Alarm>());
}

/// Somebody has taken a signal of this process. If a timer waits for that, it goes on, and
/// the signal says how often it went off in the meantime.
pub fn signal_taken(process: &Process, signal: i32, origin: &mut Origin) {
    if process.alarms.first.get().is_null() {
        return;
    }
    // As on Linux, it does not matter who has sent the signal.
    if signal == SIGALRM
        && let Ok(alarm) = process.alarms.find(REAL)
    {
        alarm.go_on();
    }
    if origin.code == SI_TIMER
        && let Ok(alarm) = process.alarms.find(origin.pid)
    {
        origin.status = origin.status.saturating_add(alarm.go_on());
    }
}

/// The kernel's timer is due.
fn due(timer: &Timer) {
    let alarm = unsafe { &*ptr::from_ref(timer).cast::<Alarm>() };
    let mut table = process::lock();
    alarm.look(&mut table);
    // The signal may have ended the process, and then the timer is gone when the lock is
    // released.
}

impl Alarm {
    /// Sets the timer, as `timer_settime` does. Returns what was set before.
    pub fn set(&self, table: &mut Table, first: Time, is_moment: bool, interval: Time) -> Schedule {
        let old = self.schedule(table);
        self.timer.clear();
        let interval = if first == 0 { 0 } else { interval };
        self.schedule.set(Schedule::new(self.clock, first, is_moment, interval));
        self.is_sent.set(false);
        self.ignored.set(0);
        self.overrun.set(0);
        self.pause.set(0);
        self.look(table);
        old
    }

    /// What the timer is set to. If it is time for the signal, that is sent first: a program
    /// that sees no time left can count on having the signal.
    pub fn schedule(&self, table: &mut Table) -> Schedule {
        if let Next::GoOff = self.next() {
            self.go_off(table);
        }
        let schedule = self.schedule.get();
        // One of `timer_create` counts on while its signal waits, but this one does not.
        let has_stopped = self.id == REAL && self.is_sent.get();
        if has_stopped { Schedule { next: None, ..schedule } } else { schedule }
    }

    pub fn overrun(&self) -> i32 {
        self.overrun.get()
    }

    /// Sends the signal if it is time for it, and sets the kernel's timer for the next
    /// moment when there may be something to do.
    fn look(&self, table: &mut Table) {
        match self.next() {
            Next::Wait => {}
            Next::Look(when) => self.timer.set(when),
            Next::GoOff => self.go_off(table),
        }
    }

    fn next(&self) -> Next {
        let Schedule { clock, next, .. } = self.schedule.get();
        let Some(next) = next else { return Next::Wait };
        if self.is_sent.get() || self.notice.signal == 0 || !self.has_clock() {
            return Next::Wait;
        }
        let Some(when) = clock.next_look(next) else { return Next::GoOff };
        if matches!(clock, Clock::Monotonic | Clock::Date) {
            return Next::Look(when);
        }
        // Run time only goes on while somebody runs. If nobody does, look less often.
        let time = clock.now();
        let is_still = self.seen.replace(time) == time;
        let pause = if is_still { (2 * self.pause.get()).clamp(SHORTEST_PAUSE, LONGEST_PAUSE) } else { 0 };
        self.pause.set(pause);
        Next::Look(when.max(clock::now() + pause))
    }

    /// Sets the kernel's timer for the next look at the clock, but not before `earliest`.
    fn look_later(&self, earliest: Time) {
        match self.next() {
            Next::Wait => {}
            Next::Look(when) => self.timer.set(when.max(earliest)),
            Next::GoOff => self.timer.set(earliest),
        }
    }

    /// Is the thread or process still there whose run time it counts? Somebody else may
    /// have its place in the table by now.
    fn has_clock(&self) -> bool {
        let container = self.process.container();
        match self.clock {
            Clock::Monotonic | Clock::Date => true,
            Clock::Process(process) => {
                process.pid.get() == self.counted
                    && process.state.get() == State::Running
                    && process.is_in(container)
            }
            Clock::Thread(thread) => {
                thread.tid.get() == self.counted
                    && thread.process.get() != 0
                    && thread.process().is_in(container)
            }
        }
    }

    fn go_off(&self, table: &mut Table) {
        let Ok(is_waiting) = self.send(table) else {
            // There was no memory for it.
            return self.timer.set(clock::now() + SHORTEST_PAUSE);
        };
        let mut schedule = self.schedule.get();
        if schedule.interval == 0 {
            schedule.next = None;
            return self.schedule.set(schedule);
        }
        let waits = match self.id {
            // On Linux, this one stops if the program ignores the signal, and the next
            // SIGALRM that somebody takes sets it again.
            REAL => true,
            VIRTUAL | PROFILE => false,
            _ => is_waiting,
        };
        if waits {
            return self.is_sent.set(true);
        }
        self.ignored.set(self.ignored.get() + schedule.count());
        self.schedule.set(schedule);
        self.look_later(clock::now() + SHORTEST_PAUSE);
    }

    /// Returns whether the signal waits now to be taken.
    fn send(&self, table: &mut Table) -> Result<bool> {
        let Notice { signal, tid, value } = self.notice;
        let thread = match tid {
            0 => None,
            _ => match self.process.thread(tid) {
                // Nobody will ever take a signal for a thread that has ended.
                None => return Ok(true),
                found => found,
            },
        };
        let origin = match self.id {
            0.. => Origin { code: SI_TIMER, pid: self.id, value, ..Origin::default() },
            _ => FROM_KERNEL,
        };
        table.deliver(self.process, thread, signal, origin)
    }

    /// Its signal was taken: sets the timer for the next time after now. Returns how often
    /// it went off in between.
    fn go_on(&self) -> i32 {
        if !self.is_sent.replace(false) {
            return 0;
        }
        let mut schedule = self.schedule.get();
        let count = self.ignored.replace(0) + schedule.count();
        self.schedule.set(schedule);
        self.overrun.set(count.saturating_sub(1).min(i32::MAX as u64) as i32);
        self.look_later(clock::now());
        self.overrun.get()
    }
}
