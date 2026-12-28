//! What the kernel has to do at some moment, although no thread waits for it: ring
//! a timerfd, or send the signal of an alarm.
//!
//! All timers of the machine are in one queue. The kernel thread sleeps until the
//! first one is due, then runs it. A thread that waits with a timeout needs no
//! timer, because it can sleep for a limited time by itself.
//!
//! The queue is a pairing heap: a tree where no timer is due before the one above
//! it. The links are part of the timers, so setting one needs no memory. That
//! takes constant time, and removing one grows with the logarithm of their number.

use crate::clock::{self, Clock};
use crate::file_system::Time;
use crate::host;
use crate::sync::{Field, Lock};
use crate::thread::{self, Thread, ThreadSet};
use core::ptr;

/// Only used with the queue locked, except for `due`, which never changes.
#[repr(C)]
pub struct Timer {
    /// On the monotonic clock.
    when: Field<Time>,
    is_set: Field<bool>,
    /// The first of those that come after this one.
    child: Field<*const Timer>,
    /// The next one with the same parent.
    next: Field<*const Timer>,
    /// The one before it with the same parent, or the parent if there is none.
    previous: Field<*const Timer>,
    /// The kernel thread calls this. The timer is no longer set then, but the
    /// function may set it again. No lock is held.
    due: fn(&Timer),
}

/// When a timer of a program goes off: never, once, or again and again. This only
/// calculates.
#[derive(Clone, Copy)]
pub struct Schedule {
    pub clock: Clock,
    /// The next time on that clock, if there is one.
    pub next: Option<Time>,
    /// The time between two, or 0 for only once.
    pub interval: Time,
}

impl Schedule {
    pub const fn never(clock: Clock) -> Self {
        Self { clock, next: None, interval: 0 }
    }

    /// `first` is a moment on the clock, or a length of time from now on. As in all
    /// of Linux's calls, 0 means never.
    pub fn new(clock: Clock, first: Time, is_moment: bool, interval: Time) -> Self {
        // A length of time does not change when somebody sets the date.
        let is_date = matches!(clock, Clock::Date);
        let clock = if is_date && !is_moment { Clock::Monotonic } else { clock };
        let next = match (first, is_moment) {
            (0, _) => None,
            (_, true) => Some(first),
            (_, false) => Some(clock.now().saturating_add(first)),
        };
        Self { clock, next, interval }
    }

    /// Counts how often it went off until now. The next time is after now.
    pub fn count(&mut self) -> u64 {
        let Some(next) = self.next else { return 0 };
        let late = self.clock.now() - next;
        if late < 0 {
            return 0;
        }
        if self.interval == 0 {
            self.next = None;
            return 1;
        }
        let count = late / self.interval + 1;
        self.next = Some(next.saturating_add(count * self.interval));
        count as u64
    }

    /// The time until it goes off again. 0 if it does not.
    pub fn left(&self) -> Time {
        let mut later = *self;
        later.count();
        later.next.map_or(0, |next| (next - self.clock.now()).max(1))
    }
}

struct Queue {
    first: *const Timer,
    /// The timer whose function is running, and the thread that runs it.
    running: *const Timer,
    runner: *const Thread,
    /// Threads that wait until that function has returned.
    waiting: ThreadSet,
    /// When the kernel thread will look again by itself.
    next_look: Time,
}

static QUEUE: Lock<Queue> = Lock::new(Queue {
    first: ptr::null(),
    running: ptr::null(),
    runner: ptr::null(),
    waiting: ThreadSet::EMPTY,
    next_look: Time::MAX,
});

impl Timer {
    pub const fn new(due: fn(&Timer)) -> Self {
        Self {
            when: Field::new(0),
            is_set: Field::new(false),
            child: Field::new(ptr::null()),
            next: Field::new(ptr::null()),
            previous: Field::new(ptr::null()),
            due,
        }
    }

    /// Makes the timer due at a moment on the monotonic clock, instead of what was
    /// set before. It has to stay where it is until `end`.
    pub fn set(&self, when: Time) {
        let mut queue = QUEUE.lock();
        queue.remove(self);
        self.when.set(when);
        self.is_set.set(true);
        queue.first = join(queue.first, self);
        if when < queue.next_look {
            // The kernel thread asks for the next moment after every ring.
            queue.next_look = when;
            drop(queue);
            host::ring(host::TIME);
        }
    }

    /// The timer is not due any more. Its function may be running at this moment.
    pub fn clear(&self) {
        QUEUE.lock().remove(self);
    }

    /// For whoever is about to release the timer: when this returns, its function
    /// is not running, and will not run again. The caller must not hold a lock
    /// that the function takes.
    pub fn end(&self) {
        let mut queue = QUEUE.lock();
        loop {
            queue.remove(self);
            // The function itself may be what ends the timer.
            if !ptr::eq(queue.running, self) || ptr::eq(queue.runner, thread::current()) {
                return;
            }
            // This also returns when there is a signal. The function is short, so
            // it does not matter that the thread does not sleep then.
            let lock = queue.owner();
            queue = thread::wait(queue, ThreadSet::EMPTY, |queue| &mut queue.waiting)
                .unwrap_or_else(|_| lock.lock());
        }
    }
}

impl Queue {
    fn remove(&mut self, timer: &Timer) {
        if !timer.is_set.replace(false) {
            return;
        }
        let rest = join_all(timer.child.replace(ptr::null()));
        if ptr::eq(self.first, timer) {
            self.first = rest;
            return;
        }
        // Everything but the first timer has something before it.
        let previous = unsafe { &*timer.previous.replace(ptr::null()) };
        let next = timer.next.replace(ptr::null());
        if ptr::eq(previous.child.get(), timer) {
            previous.child.set(next);
        } else {
            previous.next.set(next);
        }
        if let Some(next) = unsafe { next.as_ref() } {
            next.previous.set(previous);
        }
        self.first = join(self.first, rest);
    }
}

/// Makes one tree of two. Both timers are at the top of theirs, or null.
fn join(one: *const Timer, other: *const Timer) -> *const Timer {
    let (Some(one), Some(other)) = (unsafe { one.as_ref() }, unsafe { other.as_ref() }) else {
        return if one.is_null() { other } else { one };
    };
    let (first, second) = if other.when.get() < one.when.get() { (other, one) } else { (one, other) };
    let child = first.child.replace(second);
    second.previous.set(first);
    second.next.set(child);
    if let Some(child) = unsafe { child.as_ref() } {
        child.previous.set(second);
    }
    first
}

/// Makes one tree of all timers that had the same parent. Joining them in pairs
/// before joining the pairs is what keeps the trees flat.
fn join_all(mut timer: *const Timer) -> *const Timer {
    let take = |timer: *const Timer| match unsafe { timer.as_ref() } {
        Some(timer) => {
            timer.previous.set(ptr::null());
            timer.next.replace(ptr::null())
        }
        None => ptr::null(),
    };
    let mut pairs = ptr::null();
    while !timer.is_null() {
        let (one, other) = (timer, take(timer));
        timer = take(other);
        let pair = join(one, other);
        unsafe { &*pair }.next.set(pairs);
        pairs = pair;
    }
    let mut all = ptr::null();
    while !pairs.is_null() {
        let pair = pairs;
        pairs = take(pair);
        all = join(all, pair);
    }
    all
}

/// Runs everything that is due. Returns the time until the next timer, or `None`
/// if none is set. Only the kernel thread calls this.
pub fn run() -> Option<Time> {
    let mut queue = QUEUE.lock();
    // Setting a timer does not have to wake this thread in the meantime.
    queue.next_look = Time::MIN;
    loop {
        let Some(timer) = (unsafe { queue.first.as_ref() }) else {
            queue.next_look = Time::MAX;
            return None;
        };
        let left = timer.when.get().saturating_sub(clock::now());
        if left > 0 {
            queue.next_look = timer.when.get();
            return Some(left);
        }
        queue.remove(timer);
        queue.running = timer;
        queue.runner = thread::current();
        drop(queue);
        (timer.due)(timer);
        // From here on, the timer may not exist any more.
        queue = QUEUE.lock();
        queue.running = ptr::null();
        let waiting = queue.waiting.take();
        if !waiting.is_empty() {
            drop(queue);
            waiting.wake();
            queue = QUEUE.lock();
        }
    }
}

/// For the stress tests: sets and removes timers at random, and looks at all links after
/// every step.
#[cfg(feature = "checks")]
pub fn check(rounds: u32, seed: u32) {
    const COUNT: u32 = 60;
    static TIMERS: [Timer; COUNT as usize] = [const { Timer::new(|_| {}) }; COUNT as usize];
    let mut number = seed | 1;
    let mut random = |below: u32| {
        number = number.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (number >> 8) % below
    };
    // Nothing is due during the test. Many times are the same.
    let begin = clock::now() + 1_000_000_000_000;
    for _ in 0..rounds {
        let timer = &TIMERS[random(COUNT) as usize];
        match random(3) {
            0 => timer.clear(),
            _ => timer.set(begin + random(COUNT / 2) as Time),
        }
        let queue = QUEUE.lock();
        for timer in &TIMERS {
            check_links(&queue, timer, COUNT);
        }
    }
    for timer in &TIMERS {
        timer.clear();
    }
}

/// Is a timer that is set somewhere below the first one, and all others in no tree?
#[cfg(feature = "checks")]
fn check_links(queue: &Queue, timer: &Timer, count: u32) {
    if !timer.is_set.get() {
        assert!([&timer.child, &timer.next, &timer.previous].iter().all(|link| link.get().is_null()));
        return;
    }
    let mut timer = timer;
    for _ in 0..count {
        let Some(previous) = (unsafe { timer.previous.get().as_ref() }) else { break };
        if ptr::eq(previous.child.get(), timer) {
            assert!(previous.when.get() <= timer.when.get());
        } else {
            assert!(ptr::eq(previous.next.get(), timer));
        }
        timer = previous;
    }
    assert!(ptr::eq(queue.first, timer) && timer.next.get().is_null());
}
