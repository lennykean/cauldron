//! Locks, and sleeping until another thread changes something.

use core::arch::wasm32::{memory_atomic_notify, memory_atomic_wait32};
use core::cell::UnsafeCell;
use core::ops::{Deref, DerefMut};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// Sleeps while `word` holds `expected`, but at most this many nanoseconds. A
/// negative number means forever.
pub fn sleep_while(word: &AtomicU32, expected: u32, timeout: i64) {
    unsafe { memory_atomic_wait32(word.as_ptr().cast(), expected as i32, timeout) };
}

/// Wakes one thread that sleeps on `word`.
pub fn wake_one(word: &AtomicU32) {
    unsafe { memory_atomic_notify(word.as_ptr().cast(), 1) };
}

/// Wakes all threads that sleep on `word`.
pub fn wake_all(word: &AtomicU32) {
    unsafe { memory_atomic_notify(word.as_ptr().cast(), u32::MAX) };
}

/// Marks a moment when other threads can do something in between. It is usually very
/// short. In stress tests a thread sometimes stays here for a while, to find out
/// what happens then.
#[inline(always)]
pub fn gap() {
    #[cfg(feature = "checks")]
    crate::checks::gap();
}

const FREE: u32 = 0;
const HELD: u32 = 1;
const HELD_WITH_WAITERS: u32 = 2;

/// How often to look again before going to sleep. A lock is held for a few
/// hundred nanoseconds at most, and sleeping costs many times that.
const SPINS: u32 = 200;

/// Data that only one thread can use at a time.
///
/// A worker is never stopped while it is inside the kernel (see `thread`), so a
/// lock is always released again. Do not sleep while holding one: use
/// `thread::wait`, which releases it first.
#[repr(C)]
pub struct Lock<T> {
    word: AtomicU32,
    value: UnsafeCell<T>,
}

unsafe impl<T> Sync for Lock<T> {}

impl<T> Lock<T> {
    pub const fn new(value: T) -> Self {
        Self { word: AtomicU32::new(FREE), value: UnsafeCell::new(value) }
    }

    #[inline(always)]
    pub fn lock(&self) -> Guard<'_, T> {
        gap();
        if self.word.compare_exchange(FREE, HELD, SeqCst, SeqCst).is_err() {
            self.lock_slowly();
        }
        Guard { lock: self }
    }

    /// Returns `None` if somebody has the lock.
    pub fn try_lock(&self) -> Option<Guard<'_, T>> {
        match self.word.compare_exchange(FREE, HELD, SeqCst, SeqCst) {
            Ok(_) => Some(Guard { lock: self }),
            // There must not even be a guard for a moment, because its end frees the lock.
            Err(_) => None,
        }
    }

    #[cold]
    #[inline(never)]
    fn lock_slowly(&self) {
        for _ in 0..SPINS {
            if self.word.load(SeqCst) == FREE
                && self.word.compare_exchange(FREE, HELD, SeqCst, SeqCst).is_ok()
            {
                return;
            }
        }
        while self.word.swap(HELD_WITH_WAITERS, SeqCst) != FREE {
            sleep_while(&self.word, HELD_WITH_WAITERS, -1);
        }
    }

    pub fn is_held(&self) -> bool {
        self.word.load(SeqCst) != FREE
    }

    /// Puts something else there, and returns what it was. The lock is free again when
    /// the caller drops that.
    pub fn replace(&self, value: T) -> T {
        core::mem::replace(&mut *self.lock(), value)
    }
}

/// For something small that is always read and replaced as a whole.
impl<T: Copy> Lock<T> {
    pub fn get(&self) -> T {
        *self.lock()
    }

    pub fn set(&self, value: T) {
        *self.lock() = value;
    }
}

pub struct Guard<'a, T> {
    lock: &'a Lock<T>,
}

impl<'a, T> Guard<'a, T> {
    /// The lock that this guard belongs to, to take it again later.
    pub fn owner(&self) -> &'a Lock<T> {
        self.lock
    }
}

impl<T> Deref for Guard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        unsafe { &*self.lock.value.get() }
    }
}

impl<T> DerefMut for Guard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        unsafe { &mut *self.lock.value.get() }
    }
}

impl<T> Drop for Guard<'_, T> {
    #[inline(always)]
    fn drop(&mut self) {
        if self.lock.word.swap(FREE, SeqCst) == HELD_WITH_WAITERS {
            wake_one(&self.lock.word);
        }
        gap();
    }
}

/// A field that needs no lock of its own, because a rule says who may use it.
/// Every use of this type has a comment with that rule.
#[derive(Default)]
#[repr(transparent)]
pub struct Field<T>(UnsafeCell<T>);

unsafe impl<T> Sync for Field<T> {}

impl<T: Copy> Field<T> {
    pub const fn new(value: T) -> Self {
        Self(UnsafeCell::new(value))
    }

    #[inline(always)]
    pub fn get(&self) -> T {
        unsafe { *self.0.get() }
    }

    #[inline(always)]
    pub fn set(&self, value: T) {
        unsafe { *self.0.get() = value }
    }

    pub fn address(&self) -> *mut T {
        self.0.get()
    }

    #[inline(always)]
    pub fn replace(&self, value: T) -> T {
        let old = self.get();
        self.set(value);
        old
    }
}
