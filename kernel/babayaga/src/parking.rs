//! Threads that wait for a long time leave their workers.
//!
//! A worker takes about 10 MB, and most threads of most programs do nothing but wait. So
//! after a while, a thread that waits gives its worker back, and gets another one as soon
//! as somebody wakes it:
//!
//! 1. In the call, `sleep_or_park` returns true. The call ends with EINTR at once, and leaves
//!    everything as it is. So those who would have woken the thread still do: a futex has it in
//!    its queue, an epoll set in its list, and so on.
//! 2. The emulator goes back to the instruction that makes the call, and asks for signals, as
//!    it does after every EINTR. Now everything about the thread is in memory.
//! 3. There, `leave` gives the worker back, unless somebody has woken the thread since it fell
//!    asleep. The thread is `Life::Parked`.
//! 4. `Thread::wake` changes that to `Life::Waiting`. The next worker goes on after step 2, and
//!    the call is made again. It finds out for itself what has happened.
//!
//! Only some calls do this: those that threads are in when they wait for long. A call that
//! waits for one file must not, if another thread could close the file in the meantime: the
//! next attempt would take another file with the same number. It also must not if others can see
//! that it waits, as with the two ends of a FIFO that is being opened.

use crate::clock;
use crate::epoll::Set;
use crate::file_system::Time;
use crate::files::OpenFile;
use crate::futex::Waiter;
use crate::host;
use crate::process;
use crate::sync::Field;
use crate::thread::{self, Kind, Life, Then, Thread};
use core::cell::UnsafeCell;
use core::mem::MaybeUninit;
use core::ptr;
use core::sync::atomic::{AtomicI64, Ordering::SeqCst};

/// How long every thread keeps its worker.
static PATIENCE: AtomicI64 = AtomicI64::new(10_000_000_000);
/// After so much run time, a thread keeps it twice as long, and so on. It has probably put a lot of
/// translated code in place, which the next worker has to do again.
const WORK: Time = 2_000_000_000;
/// But never so many times as long.
const MOST: Time = 12;

/// What there is to know about a thread that is about to leave its worker, or that has left
/// it. Only the thread itself changes this. All bytes are zero at first, see `RunTime`.
pub struct Parking {
    is_set: Field<bool>,
    /// The current call must not leave: it could not find out how long it was away.
    pub stays: Field<bool>,
    /// What `Thread::wakeups` was before the thread fell asleep.
    seen: Field<u32>,
    /// When the wait is over, on the monotonic clock, or 0.
    until: Field<Time>,
    /// The thread's place in the queue of a futex, if it has one. That of the call itself goes
    /// away with its stack.
    waiter: UnsafeCell<MaybeUninit<Waiter>>,
    has_waiter: Field<bool>,
    /// The epoll set that the thread waits for. It stays open that long.
    set: Field<*const OpenFile>,
    /// Somebody has woken the thread in the queue of a futex. So the call that is made again is
    /// over at once.
    pub was_woken: Field<bool>,
    /// The host would like to have the worker back, and the thread keeps it only so long. Or 0.
    asked: AtomicI64,
}

unsafe impl Sync for Parking {}

impl Parking {
    #[allow(clippy::declare_interior_mutable_const)] // Only used for statics.
    pub const NONE: Self = Self {
        is_set: Field::new(false),
        stays: Field::new(false),
        seen: Field::new(0),
        until: Field::new(0),
        waiter: UnsafeCell::new(MaybeUninit::zeroed()),
        has_waiter: Field::new(false),
        set: Field::new(ptr::null()),
        was_woken: Field::new(false),
        asked: AtomicI64::new(0),
    };
}

/// For the host: how many milliseconds a thread sleeps before it leaves its worker.
#[unsafe(export_name = "host.set_patience")]
extern "C" fn set_patience(milliseconds: f64) {
    PATIENCE.store((milliseconds * 1e6) as Time, SeqCst);
}

/// For the host: the worker of this thread keeps memory that nobody needs any more. So the thread
/// leaves it in its next wait that is longer than this.
#[unsafe(export_name = "host.ask_to_leave")]
extern "C" fn ask_to_leave(thread: &'static Thread, pass: u32, milliseconds: f64) {
    if thread.has_pass(pass) {
        thread.parking.asked.store((milliseconds * 1e6) as Time, SeqCst);
        // If it sleeps already, it finds out again for how long.
        thread.wake();
    }
}

impl Thread {
    /// Like `sleep`, for calls that can wait without a worker. If this returns true, the call has
    /// to end with EINTR at once, and the thread stays wherever others look for whom to wake.
    pub fn sleep_or_park(&'static self, seen: u32, until: Option<Time>) -> bool {
        if self.has_signal() {
            return false;
        }
        let patience = self.patience();
        let first = patience.map(|patience| clock::now() + patience);
        // Shortly before the end, it is not worth it.
        let least = patience.map_or(0, |patience| patience.min(PATIENCE.load(SeqCst)));
        let is_worth_it = |first: &Time| until.is_none_or(|until| until > first + least);
        let Some(first) = first.filter(is_worth_it) else {
            self.sleep_through(seen, until);
            return false;
        };
        self.sleep_through(seen, Some(first));
        if self.wakeups() != seen || self.has_signal() || clock::now() < first {
            return false;
        }
        self.parking.seen.set(seen);
        self.parking.until.set(until.unwrap_or(0));
        self.parking.is_set.set(true);
        true
    }

    /// The same for calls that wait for files. No other thread may be there to close them.
    pub fn sleep_or_park_alone(&'static self, seen: u32, until: Option<Time>) -> bool {
        if self.process().threads.get() == 1 && !self.parking.stays.get() {
            return self.sleep_or_park(seen, until);
        }
        self.sleep_and_stay(seen, until)
    }

    /// For calls that cannot leave.
    pub fn sleep_and_stay(&'static self, seen: u32, until: Option<Time>) -> bool {
        self.sleep(seen, until);
        false
    }

    /// How long the thread sleeps before it leaves its worker, if it can do that.
    fn patience(&self) -> Option<Time> {
        let process = self.process();
        let can_leave = process.is_emulated() && self.cpu.get() != 0 && !process.is_borrowing();
        can_leave.then(|| {
            let patience = PATIENCE.load(SeqCst);
            let asked = self.parking.asked.load(SeqCst);
            if asked != 0 {
                return patience.min(asked);
            }
            let times = (1 + clock::thread_time(self) / WORK).min(MOST);
            patience.saturating_mul(times)
        })
    }

    /// A new thread has a new worker.
    pub fn begin_parking(&self) {
        self.parking.asked.store(0, SeqCst);
    }

    #[inline(always)]
    pub fn is_parking(&self) -> bool {
        self.parking.is_set.get()
    }

    /// Is it on its way out of its worker, in `leave`? Then it does nothing for its program any more.
    /// With the process table locked.
    pub fn is_leaving(&self) -> bool {
        self.is_parking() && self.kind.get() == Kind::Saved && self.is_lying()
    }

    /// Lets the thread stay in the queue of a futex when its call is over. Returns false if
    /// somebody has woken it there. Then it does not leave its worker.
    pub fn stay_in_queue(&self, waiter: &Waiter) -> bool {
        let own = unsafe { (*self.parking.waiter.get()).write(waiter.twin()) };
        let is_there = waiter.give_place_to(own);
        self.parking.has_waiter.set(is_there);
        self.parking.is_set.set(is_there);
        is_there
    }

    /// The thread is in the list of an epoll set, and stays there.
    pub fn stay_in_set(&self, set: &'static OpenFile) {
        self.parking.set.set(set.share());
    }

    /// The call is made again or over, so nobody has to wake the thread for it any more.
    pub fn stop_parking(&'static self) {
        let Parking { is_set, waiter, has_waiter, set, was_woken, .. } = &self.parking;
        if !is_set.replace(false) {
            return;
        }
        was_woken.set(has_waiter.replace(false) && unsafe { (*waiter.get()).assume_init_ref() }.end());
        if let Some(file) = unsafe { set.replace(ptr::null()).as_ref() } {
            if let Ok(set) = Set::of(file) {
                set.forget_waiting(self);
            }
            file.release();
        }
    }

    /// The last thing that a thread does in the kernel before it is parked. As in
    /// `host.stopped`, there is nothing on the stack.
    #[inline(always)]
    pub fn park(&self) {
        let has_end = self.parking.until.get() != 0;
        self.set_life(Life::Parked);
        // Whoever has woken it a moment ago did not know that yet.
        if !self.is_asleep() {
            self.unpark();
        }
        if has_end {
            // `host.work` calls `wake_overdue`, and has to know if this is the first one.
            host::ring(host::TIME);
        }
    }

    /// Somebody has woken the thread. If it is parked, it needs a worker now.
    #[inline(always)]
    pub fn unpark(&self) {
        if self.change_life(Life::Parked, Life::Waiting) {
            host::ring(host::WORKERS);
        }
    }
}

/// Gives the worker of the current thread back. Only returns if somebody has woken the thread
/// in the meantime.
pub fn leave(table: process::Table, thread: &'static Thread) -> process::Table {
    thread.lie_down_since(thread.parking.seen.get());
    if !thread.is_asleep() {
        thread.get_up();
        return table;
    }
    // Whoever asks from now on means the next worker.
    thread.parking.asked.store(0, SeqCst);
    thread.kind.set(Kind::Saved);
    drop(table);
    process::leave_program(thread, Then::Parked)
}

/// Wakes the threads whose time is up. Returns how long it takes until there is another one.
pub fn wake_overdue() -> Option<Time> {
    let mut next = None;
    for thread in thread::all().filter(|thread| thread.life() == Life::Parked) {
        let until = thread.parking.until.get();
        if until == 0 {
            continue;
        }
        match until - clock::now() {
            ..=0 => thread.wake(),
            left => next = Some(next.map_or(left, |next: Time| next.min(left))),
        }
    }
    next
}
