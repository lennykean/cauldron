//! What time it is.
//!
//! The host has two clocks: one that knows the date, and one that only goes on
//! evenly. The second one starts somewhere else in every tab and on every
//! computer. So the kernel adds an offset to it, and the monotonic clock of a
//! machine goes on where it stopped after the machine was saved and loaded. All
//! deadlines in the kernel are on this clock, and nothing else in the kernel may
//! keep a time from the host.
//!
//! JavaScript cannot tell how long a thread has used a processor. What the kernel
//! reports is the time that a thread did not spend asleep in a call.

use crate::abi::{CLOCK_MONOTONIC, CLOCK_REALTIME, EINVAL, Timespec};
use crate::file_system::Time;
use crate::host;
use crate::process::Process;
use crate::sync::Field;
use crate::thread::{THREADS, Thread};
use crate::{Error, Result};
use core::hint::spin_loop;
use core::sync::atomic::{AtomicI64, AtomicU32, Ordering::SeqCst, fence};

pub const SECOND: Time = 1_000_000_000;

/// The host's date can be this much too early, because JavaScript only counts whole
/// milliseconds.
const DATE_STEP: Time = SECOND / 1000;

/// The host does not say when somebody changes its date, or when the computer was
/// asleep. So whoever waits for a date looks at the clock at least this often.
const LONGEST_WAIT_FOR_DATE: Time = 10 * SECOND;

/// The shortest time after which to look again at how long threads have run.
const SHORTEST_WAIT_FOR_CPU: Time = SECOND / 1000;

/// The date has jumped if it differs by this much from what the other clock says.
/// Setting it right in small steps does not count.
const JUMP: Time = SECOND / 10;

/// What the monotonic clock says when a machine starts. A real computer has run for a while
/// before its first container starts. So nobody tests programs with a clock that begins at
/// 0, and some break: they take a small number for "never", or subtract an hour from it.
pub const AT_START: Time = 100_000 * SECOND;

/// From the host's even clock to the monotonic one.
static OFFSET: AtomicI64 = AtomicI64::new(0);

/// The latest time that anybody saw on the monotonic clock.
static LATEST: AtomicI64 = AtomicI64::new(AT_START);

/// The monotonic clock: nanoseconds since the machine started, plus `AT_START`, without the
/// time for which it was only a file.
pub fn now() -> Time {
    let time = host::clock(CLOCK_MONOTONIC).saturating_add(OFFSET.load(SeqCst));
    // The host's clocks in two workers can differ by some microseconds. Programs
    // compare times from different threads, and must not see that it goes back.
    let mut latest = LATEST.load(SeqCst);
    while time > latest {
        match LATEST.compare_exchange(latest, time, SeqCst, SeqCst) {
            Ok(_) => return time,
            Err(other) => latest = other,
        }
    }
    latest
}

/// The date: nanoseconds since 1970. It can jump in both directions.
///
/// The host only knows it in milliseconds. So this is the even clock with an offset
/// that changes when the result does not fit what the host says.
pub fn date() -> Time {
    /// From the host's even clock to the date.
    static TO_DATE: AtomicI64 = AtomicI64::new(0);
    static LATEST: AtomicI64 = AtomicI64::new(0);
    let earliest = host::clock(CLOCK_REALTIME);
    let even = host::clock(CLOCK_MONOTONIC);
    let date = even + TO_DATE.load(SeqCst);
    let right = date.clamp(earliest, earliest + DATE_STEP);
    if right != date {
        TO_DATE.store(right - even, SeqCst);
    }
    // Two threads can do this at the same time, and the clocks do not go at the same
    // speed. A date that is a little earlier than the one before is no jump.
    let latest = LATEST.load(SeqCst);
    if (1..2 * DATE_STEP).contains(&(latest - right)) {
        return latest;
    }
    LATEST.store(right, SeqCst);
    right
}

/// How often the date has jumped since the machine started. That is only noticed if
/// somebody asks from time to time.
pub fn date_jumps() -> u32 {
    /// The date minus the monotonic clock, when somebody last asked.
    static DIFFERENCE: AtomicI64 = AtomicI64::new(Time::MIN);
    static JUMPS: AtomicU32 = AtomicU32::new(0);
    let difference = date() - now();
    let before = DIFFERENCE.swap(difference, SeqCst);
    if before != Time::MIN && (difference - before).abs() > JUMP {
        JUMPS.fetch_add(1, SeqCst);
    }
    JUMPS.load(SeqCst)
}

/// Starts the monotonic clock of a new machine, or lets that of a loaded one go on
/// from the last moment that anybody saw. Only while no thread runs.
///
/// Before the memory is copied for saving, somebody has to call `now`. Otherwise
/// that moment is older than it should be, and every timeout takes longer.
pub fn go_on() {
    OFFSET.store(LATEST.load(SeqCst) - host::clock(CLOCK_MONOTONIC), SeqCst);
}

impl Timespec {
    pub fn from_nanoseconds(time: Time) -> Self {
        Self { sec: time.div_euclid(SECOND), nsec: time.rem_euclid(SECOND) }
    }

    /// Times that are too long to count become the longest one.
    pub fn nanoseconds(&self) -> Result<Time> {
        if self.sec < 0 || !(0..SECOND).contains(&self.nsec) {
            return Err(Error(EINVAL));
        }
        Ok(self.sec.saturating_mul(SECOND).saturating_add(self.nsec))
    }
}

/// The clocks that a program can wait for.
#[derive(Clone, Copy)]
#[repr(C, u32)]
pub enum Clock {
    Monotonic,
    Date,
    /// How long all threads of a process have run.
    Process(&'static Process),
    /// How long one thread has run.
    Thread(&'static Thread),
}

impl Clock {
    pub fn now(self) -> Time {
        match self {
            Clock::Monotonic => now(),
            Clock::Date => date(),
            Clock::Process(process) => process_time(process),
            Clock::Thread(thread) => thread_time(thread),
        }
    }

    /// When to look whether this clock has reached a moment, as a time on the
    /// monotonic clock. Except for that clock itself, it can still be too early
    /// then. `None` if the moment has come.
    pub fn next_look(self, moment: Time) -> Option<Time> {
        if matches!(self, Clock::Monotonic) {
            return (now() < moment).then_some(moment);
        }
        let left = moment.saturating_sub(self.now());
        if left <= 0 {
            return None;
        }
        let wait = match self {
            Clock::Monotonic | Clock::Thread(_) => left,
            Clock::Date => left.min(LONGEST_WAIT_FOR_DATE),
            // All of them can run at the same time.
            Clock::Process(process) => left / threads_of(process).count().max(1) as Time,
        };
        Some(now().saturating_add(wait.max(SHORTEST_WAIT_FOR_CPU)))
    }
}

// --- How long threads have run ----------------------------------------------------

/// The time for which a thread has run. While it runs, this holds the moment when
/// it would have started if it had never slept. While it sleeps, this holds the
/// time for which it has run so far, as -1 minus that time.
///
/// Only the thread itself changes this, so one number is enough to always give
/// others a value that fits.
#[repr(transparent)]
pub struct RunTime(AtomicI64);

impl RunTime {
    /// Has no meaning before `start` or `reset`. All bytes are zero, because this is part of a
    /// static array, and the module would be larger otherwise.
    pub const NEW: Self = Self(AtomicI64::new(0));

    pub fn at(&self, now: Time) -> Time {
        match self.0.load(SeqCst) {
            started @ 0.. => (now - started).max(0),
            stopped => -1 - stopped,
        }
    }

    /// Begins to count from 0.
    pub fn start(&self) {
        self.0.store(now(), SeqCst);
    }

    /// The same, but it only counts from the next `go_on`.
    pub fn reset(&self) {
        self.0.store(-1, SeqCst);
    }

    /// The thread goes to sleep, or its program ends. Returns the time.
    pub fn pause(&self) -> Time {
        let now = now();
        self.0.store(-1 - self.at(now), SeqCst);
        now
    }

    /// The thread is awake again. Changes nothing if it was all the time.
    pub fn go_on(&self) {
        let now = now();
        self.0.store((now - self.at(now)).max(0), SeqCst);
    }
}

pub fn thread_time(thread: &Thread) -> Time {
    thread.run_time.at(now())
}

fn threads_of(process: &'static Process) -> impl Iterator<Item = &'static Thread> {
    THREADS.iter().filter(move |thread| thread.process.get() == process.number())
}

/// Goes up before and after a thread leaves its process. So it is odd in between.
static LEAVING: AtomicU32 = AtomicU32::new(0);

/// How long all threads have run that have ended, of all containers together.
pub static EARLIER_RUN_TIME: Field<Time> = Field::new(0);

/// Takes a thread out of its process with `leave`, and lets the process and its container
/// keep its time. With the process table locked.
pub fn keep_run_time(thread: &Thread, leave: impl FnOnce()) {
    let process = thread.process();
    LEAVING.fetch_add(1, SeqCst);
    fence(SeqCst);
    let time = thread_time(thread);
    for total in [&process.earlier_run_time, &process.container().earlier_run_time, &EARLIER_RUN_TIME] {
        total.set(total.get() + time);
    }
    leave();
    LEAVING.fetch_add(1, SeqCst);
}

/// How long all threads of a process have run, also those that have ended. This needs no
/// lock, because some programs ask very often.
pub fn process_time(process: &'static Process) -> Time {
    loop {
        let before = LEAVING.load(SeqCst);
        let now = now();
        let of_threads = threads_of(process).map(|thread| thread.run_time.at(now)).sum::<Time>();
        let time = process.earlier_run_time.get() + of_threads;
        fence(SeqCst);
        // Otherwise a thread may have counted twice, or not at all.
        if before.is_multiple_of(2) && LEAVING.load(SeqCst) == before {
            return time;
        }
        spin_loop();
    }
}
