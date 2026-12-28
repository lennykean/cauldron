//! `eventfd`: a number that threads add to, and that others wait for.

use super::{check_flags, open, release};
use crate::abi::*;
use crate::files::{Special, SpecialKind};
use crate::program::{Input, Output};
use crate::sync::Lock;
use crate::thread::Thread;
use crate::watchers::Watchers;
use crate::{Error, Result};

const SEMAPHORE: u32 = 1;

/// The number never gets higher than this.
const MOST: u64 = u64::MAX - 1;

pub struct Counter {
    count: Lock<u64>,
    /// Does a read only take 1, instead of everything?
    is_semaphore: bool,
    watchers: Watchers,
}

pub fn create(thread: &Thread, count: u32, flags: u32) -> Result<i64> {
    check_flags(flags & !SEMAPHORE)?;
    let is_semaphore = flags & SEMAPHORE != 0;
    open(thread, Counter { count: Lock::new(count as u64), is_semaphore, watchers: Watchers::NEW }, flags)
}

impl Counter {
    /// For the kernel, which counts something and never waits.
    pub fn count_one(&self) {
        let _ = self.add(1);
        self.watchers.notify(POLLIN);
    }

    fn take(&self) -> Option<u64> {
        let mut count = self.count.lock();
        if *count == 0 {
            return None;
        }
        let taken = if self.is_semaphore { 1 } else { *count };
        *count -= taken;
        Some(taken)
    }

    fn add(&self, more: u64) -> Option<()> {
        let mut count = self.count.lock();
        *count = count.checked_add(more).filter(|&sum| sum <= MOST)?;
        Some(())
    }
}

impl Special for Counter {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Event
    }

    fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        if to.room() < size_of::<u64>() {
            return Err(Error(EINVAL));
        }
        let taken = self.watchers.wait_or_fail(POLLIN, can_wait, || Ok(self.take()))?;
        // As in Linux, each read counts as a change, even if there was room before.
        self.watchers.notify(POLLOUT);
        to.write(&taken.to_ne_bytes())
    }

    fn write(&self, from: &mut Input, can_wait: bool) -> Result<()> {
        if from.left() < size_of::<u64>() {
            return Err(Error(EINVAL));
        }
        let mut more = [0; size_of::<u64>()];
        from.read(&mut more)?;
        let more = u64::from_ne_bytes(more);
        if more == u64::MAX {
            return Err(Error(EINVAL));
        }
        self.watchers.wait_or_fail(POLLOUT, can_wait, || Ok(self.add(more)))?;
        self.watchers.notify(POLLIN);
        Ok(())
    }

    fn poll(&self) -> i32 {
        let count = *self.count.lock();
        let mut state = 0;
        if count > 0 {
            state |= POLLIN;
        }
        if count < MOST {
            state |= POLLOUT;
        }
        state
    }

    fn watchers(&self) -> &Watchers {
        &self.watchers
    }

    fn close(&'static self) {
        release(self);
    }
}
