//! A lock for what all threads of a process share.

use core::cell::UnsafeCell;
use core::ops::{Deref, DerefMut};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

const FREE: u32 = 0;
const TAKEN: u32 = 1;
/// Taken, and somebody may be asleep.
const AWAITED: u32 = 2;

/// How many locks the thread of this instance has. That is not in the memory of the process, because each thread needs
/// its own number, and it has to be right after a trap at any place.
#[cfg(target_family = "wasm")]
mod held {
    use core::arch::{asm, global_asm};

    global_asm!(".globaltype held_locks, i32", "held_locks:");

    #[inline(always)]
    pub fn count() -> u32 {
        let count: u32;
        unsafe {
            asm!("global.get held_locks", "local.set {}", out(local) count, options(nomem, nostack))
        };
        count
    }

    /// The compiler must not move a change of the memory over this. So it does not get `nomem`.
    #[inline(always)]
    pub fn set(count: u32) {
        unsafe { asm!("local.get {}", "global.set held_locks", in(local) count, options(nostack)) };
    }
}

#[cfg(not(target_family = "wasm"))]
mod held {
    pub fn count() -> u32 {
        0
    }

    pub fn set(_: u32) {}
}

/// Whether the thread of this instance has a lock. After a trap, that means that it broke in our own code, and has left
/// something half changed. Whoever takes the lock would wait for ever.
pub fn is_held() -> bool {
    held::count() != 0
}

/// This instance runs another thread now. The last one can have ended with a lock.
pub fn begin() {
    held::set(0);
}

/// Threads are only held by the kernel in `check_in` and `take_signal`, and nobody
/// has a lock there. So whoever waits for a lock gets it soon.
#[repr(C)]
pub struct Lock<T> {
    state: AtomicU32,
    value: UnsafeCell<T>,
}

unsafe impl<T: Send> Sync for Lock<T> {}

impl<T> Lock<T> {
    pub const fn new(value: T) -> Self {
        Self { state: AtomicU32::new(FREE), value: UnsafeCell::new(value) }
    }

    #[inline]
    pub fn lock(&self) -> Guard<'_, T> {
        if self.state.compare_exchange(FREE, TAKEN, SeqCst, SeqCst).is_err() {
            self.wait();
        }
        held::set(held::count() + 1);
        Guard(self)
    }

    #[cold]
    fn wait(&self) {
        for _ in 0..200 {
            if self.state.load(SeqCst) == FREE
                && self.state.compare_exchange(FREE, TAKEN, SeqCst, SeqCst).is_ok()
            {
                return;
            }
            core::hint::spin_loop();
        }
        while self.state.swap(AWAITED, SeqCst) != FREE {
            sleep(&self.state, AWAITED);
        }
    }

    #[inline]
    fn unlock(&self) {
        // The child of a `fork` gives back what its parent took, in another instance.
        held::set(held::count().saturating_sub(1));
        if self.state.swap(FREE, SeqCst) == AWAITED {
            wake(&self.state);
        }
    }

    /// Takes the lock and keeps it. For `fork`: the child gets a copy of the memory
    /// in which this thread has all locks, so that nothing is half changed.
    pub fn take(&self) {
        core::mem::forget(self.lock());
    }

    /// What the lock protects, after `take`.
    ///
    /// # Safety
    /// Only for the thread that called `take`.
    #[allow(clippy::mut_from_ref)]
    pub unsafe fn value(&self) -> &mut T {
        unsafe { &mut *self.value.get() }
    }

    /// Gives back what `take` took.
    ///
    /// # Safety
    /// Only for the thread that called `take`, or for its copy in a new process.
    pub unsafe fn give_back(&self) {
        self.unlock();
    }
}

pub struct Guard<'a, T>(&'a Lock<T>);

impl<T> Deref for Guard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        unsafe { &*self.0.value.get() }
    }
}

impl<T> DerefMut for Guard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        unsafe { &mut *self.0.value.get() }
    }
}

impl<T> Drop for Guard<'_, T> {
    fn drop(&mut self) {
        self.0.unlock();
    }
}

/// Sleeps while the number has this value. Can also return for no reason.
pub fn sleep(number: &AtomicU32, value: u32) {
    sleep_for(number, value, -1);
}

/// The same, but not longer than this many nanoseconds. A negative number means no limit.
#[cfg(target_family = "wasm")]
pub fn sleep_for(number: &AtomicU32, value: u32, limit: i64) {
    unsafe {
        core::arch::wasm32::memory_atomic_wait32(number.as_ptr().cast(), value as i32, limit)
    };
}

/// Wakes everybody who sleeps on this number.
#[cfg(target_family = "wasm")]
pub fn wake(number: &AtomicU32) {
    unsafe { core::arch::wasm32::memory_atomic_notify(number.as_ptr().cast(), u32::MAX) };
}

#[cfg(not(target_family = "wasm"))]
pub fn sleep_for(_: &AtomicU32, _: u32, _: i64) {
    core::hint::spin_loop();
}

#[cfg(not(target_family = "wasm"))]
pub fn wake(_: &AtomicU32) {}
