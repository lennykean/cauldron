//! Waiting until another thread changes a number in the program's memory. Linux
//! calls this a futex. Mutexes, condition variables, semaphores and joining
//! threads are all built on it, in every program with threads.
//!
//! The kernel only knows a number while somebody waits for it. Who waits is in one
//! of 256 queues. The address says which, so different numbers can share one.
//!
//! # Why no wakeup gets lost
//!
//! A thread that waits:
//!
//! 1. locks the queue,
//! 2. reads the number, and leaves if it is not what the program expects,
//! 3. adds itself to the queue,
//! 4. unlocks the queue,
//! 5. reads its own `Thread::wakeups`,
//! 6. leaves if somebody has marked it as woken,
//! 7. sleeps, unless `wakeups` has changed since step 5. Then it goes to step 5.
//!
//! A thread that wakes others:
//!
//! 1. changes the number (the program does this, before the call),
//! 2. locks the queue,
//! 3. takes threads out of the queue, and marks each as woken,
//! 4. unlocks the queue,
//! 5. changes the `wakeups` of each, and then ends its sleep.
//!
//! The lock puts steps 1 to 4 of the one before or after steps 2 to 4 of the other:
//!
//! - **The waiting thread was first.** Then the other one finds it in the queue. If
//!   the mark comes before step 6, the waiting thread sees it. If it comes later,
//!   then `wakeups` changes after step 5, and the sleep ends or does not begin: the
//!   browser compares the number and falls asleep in one step.
//! - **The other one was first.** Then the number changed before the queue was
//!   unlocked, and the waiting thread locks the queue after that. So it reads the
//!   new number in step 2, and does not wait.
//!
//! This also needs that a wakeup is never spent on somebody who has stopped
//! waiting. When its time is up or a signal comes in, a thread has to take itself
//! out of the queue, with the lock. If it is not there any more, somebody has
//! marked it and counted it, and it has to say that it was woken, whatever else
//! happened. That includes the pause of a machine: the call then ends, instead of
//! being made again.

use crate::abi::{EAGAIN, EFAULT, EINTR, EINVAL, ETIMEDOUT};
use crate::clock::Clock;
use crate::file_system::Time;
use crate::linux::ENOSYS;
use crate::list::{Item, Link, List};
use crate::program::{self, Address};
use crate::sync::{Field, Guard, Lock};
use crate::thread::{Thread, ThreadSet, current};
use crate::{Error, Result};
use core::ptr;
use core::sync::atomic::{AtomicPtr, Ordering::SeqCst};

/// There can be at most `MAX_THREADS` threads in all of them together.
const QUEUES: usize = 256;

/// One processor should not have to wait because another one uses the next queue.
#[repr(C, align(64))]
struct Queue(Lock<List<Waiter>>);

static ALL: [Queue; QUEUES] = [const { Queue(Lock::new(List::EMPTY)) }; QUEUES];

/// What makes two addresses the same number, also in different processes.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Key {
    /// Whose memory it is in: the process, and whether the program said that no
    /// other process uses the number. As in Linux, those who say so and those who
    /// do not never find each other.
    space: u32,
    address: u32,
}

/// Set if the space is the memory that the processes of a container share. The rest
/// is the container's number then.
const SHARED: u32 = 1 << 31;

/// Nothing is ever here. It is where a null pointer leads, also if the program
/// added a little to it.
const NULL_PAGE: u32 = 4096;

impl Key {
    /// Checks the address as well.
    pub fn of(address: Address, is_private: bool) -> Result<Key> {
        if !address.0.is_multiple_of(4) {
            return Err(Error(EINVAL));
        }
        let process = current().process();
        if !is_private {
            load(address)?;
            if let Some(place) = address.in_shared()? {
                return Ok(Key { space: SHARED | process.container().number(), address: place });
            }
        }
        let space = process.memory() << 1 | is_private as u32;
        Ok(Key { space, address: address.0 })
    }

    fn queue(&self) -> &'static Queue {
        // Multiplying mixes the lower bits of the address into the upper ones.
        let mixed = (self.address >> 2 ^ self.space.rotate_left(20)).wrapping_mul(0x9E37_79B1);
        &ALL[(mixed >> 24) as usize % QUEUES]
    }
}

/// Reads the number. The program must have its own memory there.
fn load(address: Address) -> Result<u32> {
    if address.0 < NULL_PAGE { Err(Error(EFAULT)) } else { address.load() }
}

/// A thread that waits for one number. This is on the kernel stack of that thread,
/// so others may only touch it as long as it is in a queue and they hold its lock.
#[repr(C)]
pub struct Waiter {
    thread: &'static Thread,
    /// Only a wakeup for one of these bits counts.
    bits: u32,
    /// Only used with the lock of the queue.
    key: Field<Key>,
    link: Link<Waiter>,
    /// The queue that this is in. Null means that somebody has woken the thread, or
    /// that it does not wait yet. Only changed with the lock of the queue.
    queue: AtomicPtr<Queue>,
}

impl Item for Waiter {
    fn link(&self) -> &Link<Self> {
        &self.link
    }
}

impl Waiter {
    pub fn new(key: Key, bits: u32) -> Self {
        Self {
            thread: current(),
            bits,
            key: Field::new(key),
            link: Link::new(),
            queue: AtomicPtr::new(ptr::null_mut()),
        }
    }

    /// Adds this to the queue, if the number is what the program expects.
    fn begin(&self, address: Address, expected: u32) -> Result<()> {
        let queue = self.key.get().queue();
        let mut waiters = queue.0.lock();
        if load(address)? != expected {
            return Err(Error(EAGAIN));
        }
        waiters.push(self);
        self.queue.store(ptr::from_ref(queue).cast_mut(), SeqCst);
        Ok(())
    }

    /// Another one for the same thread and the same bits, which is not in a queue.
    pub fn twin(&self) -> Self {
        Self { thread: self.thread, ..Self::new(self.key.get(), self.bits) }
    }

    /// Puts another one in the queue instead of this one. Returns false if somebody has woken
    /// this one before.
    pub fn give_place_to(&self, other: &Self) -> bool {
        let is_new = |waiters: &mut List<Waiter>, queue: &Queue| {
            // It can wait for another number by now, see `requeue`.
            other.key.set(self.key.get());
            waiters.push(other);
            other.queue.store(ptr::from_ref(queue).cast_mut(), SeqCst);
        };
        self.end_with(is_new)
    }

    /// Only after `begin`.
    fn was_woken(&self) -> bool {
        self.queue.load(SeqCst).is_null()
    }

    /// Takes this out of its queue. Returns true if somebody woke it before.
    pub fn end(&self) -> bool {
        !self.end_with(|_, _| ())
    }

    /// The same, but it returns false then. Calls `act` before anybody else can use the queue.
    fn end_with(&self, act: impl FnOnce(&mut List<Waiter>, &Queue)) -> bool {
        while let Some(queue) = unsafe { self.queue.load(SeqCst).as_ref() } {
            let mut waiters = queue.0.lock();
            // Another thread can have moved it to a different queue just before.
            if ptr::eq(self.queue.load(SeqCst), queue) {
                waiters.remove(self);
                self.queue.store(ptr::null_mut(), SeqCst);
                act(&mut waiters, queue);
                return true;
            }
        }
        false
    }

    /// Marks the thread as woken. After this, the waiter may not exist any more.
    /// Who calls this has the lock, and wakes the threads after releasing it.
    fn wake(&self, waiters: &mut List<Waiter>, woken: &mut ThreadSet) {
        waiters.remove(self);
        woken.insert(self.thread);
        self.queue.store(ptr::null_mut(), SeqCst);
    }
}

/// When a wait ends.
#[derive(Clone, Copy)]
pub struct Deadline {
    pub clock: Clock,
    pub moment: Time,
}

/// One number to wait for, and what it has to be.
pub struct Wait {
    pub address: Address,
    pub expected: u32,
    pub waiter: Waiter,
}

/// Waits until somebody wakes one of these. Returns which. The list must stay where
/// it is until this returns.
pub fn wait(waits: &[Wait], deadline: Option<Deadline>) -> Result<usize> {
    let thread = current();
    if thread.parking.was_woken.replace(false) {
        // That was while the thread had no worker, and only one thing to wait for.
        return Ok(0);
    }
    let mut begun = 0;
    let mut result = Ok(());
    for wait in waits {
        result = wait.waiter.begin(wait.address, wait.expected);
        if result.is_err() {
            break;
        }
        begun += 1;
    }
    let waits = &waits[..begun];
    if result.is_ok() {
        result = sleep(waits, deadline);
    }
    if thread.is_parking() {
        return result.map(|()| 0);
    }
    // Whoever was woken says so, even if something else happened too.
    let mut woken = None;
    for (index, wait) in waits.iter().enumerate() {
        if wait.waiter.end() {
            woken = Some(index);
        }
    }
    match (woken, result) {
        (Some(index), _) => Ok(index),
        (None, Err(error)) => Err(error),
        // `sleep` only returns this after somebody was woken.
        (None, Ok(())) => unreachable!(),
    }
}

/// Sleeps until somebody has woken one of these, or it is over.
fn sleep(waits: &[Wait], deadline: Option<Deadline>) -> Result<()> {
    let thread = current();
    loop {
        let seen = thread.wakeups();
        if waits.iter().any(|wait| wait.waiter.was_woken()) {
            return Ok(());
        }
        let until = match deadline {
            Some(Deadline { clock, moment }) => Some(clock.next_look(moment).ok_or(Error(ETIMEDOUT))?),
            None => None,
        };
        if thread.has_signal() {
            return Err(Error(EINTR));
        }
        match waits {
            [wait] => {
                if thread.sleep_or_park(seen, until) && thread.stay_in_queue(&wait.waiter) {
                    return Err(Error(EINTR));
                }
            }
            _ => thread.sleep(seen, until),
        }
    }
}

/// Wakes threads that wait for a number and one of these bits, in the order in
/// which they came. As in Linux, `most` below 1 also wakes one. Returns how many.
pub fn wake(key: Key, most: i32, bits: u32) -> i32 {
    let mut woken = ThreadSet::EMPTY;
    let mut waiters = key.queue().0.lock();
    let count = wake_some(&mut waiters, key, most, bits, &mut woken);
    drop(waiters);
    woken.wake();
    count
}

fn wake_some(waiters: &mut List<Waiter>, key: Key, most: i32, bits: u32, woken: &mut ThreadSet) -> i32 {
    let mut count = 0;
    for waiter in waiters.iter() {
        if waiter.key.get() == key && waiter.bits & bits != 0 {
            waiter.wake(waiters, woken);
            count += 1;
            if count >= most {
                break;
            }
        }
    }
    count
}

/// What the C library notes about the locks of a thread that others have to get if it ends
/// suddenly ("robust" ones). They are in a list, whose last entry leads back to its start.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Locks {
    first: u64,
    /// From an entry of the list to the number of its lock.
    offset: i64,
    /// A lock that the thread is just taking or giving back, or 0.
    pending: u64,
}

/// Marks the locks that a thread still has when it ends, and wakes somebody who waits for
/// each. Only the thread itself can do this, because nobody else reaches its memory.
pub fn leave_locks(thread: &Thread) {
    /// As in Linux, because the list could be a circle without the start.
    const MOST: usize = 2048;
    let start = Address(core::mem::take(&mut thread.settings.lock().locks));
    if start == Address::NULL {
        return;
    }
    // The emulator has called for the end, but the addresses come from the program.
    program::check_pages(thread.cpu.get() != 0);
    let Ok(Locks { first, offset, pending }) = start.read() else { return };
    let mut entry = first;
    for _ in 0..MOST {
        // By its place, because the program can write the same address in several ways.
        if Address::of(entry & !1).is_ok_and(|place| place == start) {
            break;
        }
        // Whoever gets the lock may use its memory for something else, so this comes first.
        let next = Address::of(entry & !1).and_then(Address::read::<u64>);
        if !is_same_entry(entry, pending) && leave_lock(thread, entry, offset, false).is_err() {
            return;
        }
        let Ok(next) = next else { break };
        entry = next;
    }
    if !is_same_entry(pending, 0) {
        let _ = leave_lock(thread, pending, offset, true);
    }
}

/// The lowest bit says that a lock hands on priorities. No lock can do that here.
fn is_same_entry(one: u64, other: u64) -> bool {
    one & !1 == other & !1
}

fn leave_lock(thread: &Thread, entry: u64, offset: i64, is_pending: bool) -> Result<()> {
    const HAS_WAITERS: u32 = 1 << 31;
    const OWNER_DIED: u32 = 1 << 30;
    const OWNER: u32 = OWNER_DIED - 1;
    let address = Address::of((entry & !1).wrapping_add_signed(offset))?;
    let key = Key::of(address, false)?;
    let mut value = load(address)?;
    while value & OWNER == thread.tid.get() as u32 {
        let before = address.exchange(value, value & HAS_WAITERS | OWNER_DIED)?;
        if before == value {
            if value & HAS_WAITERS != 0 {
                wake(key, 1, u32::MAX);
            }
            return Ok(());
        }
        value = before;
    }
    if is_pending && value & OWNER == 0 {
        // Perhaps it has given the lock back, but did not get to wake anybody.
        wake(key, 1, u32::MAX);
    }
    Ok(())
}

/// The queues of two numbers, locked. It can be the same one twice.
struct Both {
    one: Guard<'static, List<Waiter>>,
    other: Option<Guard<'static, List<Waiter>>>,
}

impl Both {
    fn lock(one: &'static Queue, other: &'static Queue) -> Self {
        if ptr::eq(one, other) {
            return Self { one: one.0.lock(), other: None };
        }
        // Everybody does this in the same order. Otherwise two threads could each
        // have one lock and wait for the other one.
        if ptr::from_ref(one) < ptr::from_ref(other) {
            let one = one.0.lock();
            Self { one, other: Some(other.0.lock()) }
        } else {
            let other = other.0.lock();
            Self { one: one.0.lock(), other: Some(other) }
        }
    }

    fn other(&mut self) -> &mut List<Waiter> {
        match &mut self.other {
            Some(other) => other,
            None => &mut self.one,
        }
    }
}

/// Wakes up to `most_woken` threads that wait for the number at `from`, and lets up
/// to `most_moved` others wait for the one at `to` instead. A condition variable
/// uses this, so that its threads do not all wake up just to wait for its mutex.
/// Returns how many it woke or moved. If `expected` is given, the number at `from`
/// has to be that.
pub fn requeue(
    from: (Address, Key),
    to: Key,
    most_woken: i32,
    most_moved: i32,
    expected: Option<u32>,
) -> Result<i32> {
    if most_woken < 0 || most_moved < 0 {
        return Err(Error(EINVAL));
    }
    let (address, from) = from;
    let mut woken = ThreadSet::EMPTY;
    let target = to.queue();
    let mut queues = Both::lock(from.queue(), target);
    if let Some(expected) = expected {
        if load(address)? != expected {
            return Err(Error(EAGAIN));
        }
    }
    let mut count = 0;
    for waiter in queues.one.iter() {
        if count - most_woken >= most_moved {
            break;
        }
        if waiter.key.get() != from {
            continue;
        }
        count += 1;
        if count <= most_woken {
            waiter.wake(&mut queues.one, &mut woken);
            continue;
        }
        // In the same queue, the waiter keeps its place.
        if let Some(other) = &mut queues.other {
            queues.one.remove(waiter);
            other.push(waiter);
            waiter.queue.store(ptr::from_ref(target).cast_mut(), SeqCst);
        }
        waiter.key.set(to);
    }
    drop(queues);
    woken.wake();
    Ok(count)
}

/// Changes the number at `other`, wakes threads that wait for `one`, and also those
/// that wait for `other` if its old value was as `operation` says.
pub fn wake_with_operation(
    one: Key,
    other: (Address, Key),
    most: i32,
    most_other: i32,
    operation: u32,
) -> Result<i32> {
    let (address, other) = other;
    let mut woken = ThreadSet::EMPTY;
    let mut queues = Both::lock(one.queue(), other.queue());
    let old = operate(address, operation)? as i32;
    let is_true = compare(old, operation)?;
    let mut count = wake_some(&mut queues.one, one, most, u32::MAX, &mut woken);
    if is_true {
        count += wake_some(queues.other(), other, most_other, u32::MAX, &mut woken);
    }
    drop(queues);
    woken.wake();
    Ok(count)
}

/// A field of 12 bits with a sign.
fn signed(operation: u32, shift: u32) -> i32 {
    (operation << (20 - shift)) as i32 >> 20
}

/// Replaces the number in one step, and returns the old one.
fn operate(address: Address, operation: u32) -> Result<u32> {
    let mut by = signed(operation, 12) as u32;
    if operation >> 31 != 0 {
        by = 1 << (by & 31);
    }
    let mut old = load(address)?;
    loop {
        let new = match operation >> 28 & 7 {
            0 => by,
            1 => old.wrapping_add(by),
            2 => old | by,
            3 => old & !by,
            4 => old ^ by,
            _ => return Err(Error(ENOSYS)),
        };
        match address.exchange(old, new)? {
            found if found == old => return Ok(old),
            found => old = found,
        }
    }
}

fn compare(old: i32, operation: u32) -> Result<bool> {
    let with = signed(operation, 0);
    Ok(match operation >> 24 & 15 {
        0 => old == with,
        1 => old != with,
        2 => old < with,
        3 => old <= with,
        4 => old > with,
        5 => old >= with,
        _ => return Err(Error(ENOSYS)),
    })
}
