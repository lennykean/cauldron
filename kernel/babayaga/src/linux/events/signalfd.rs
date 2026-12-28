//! `signalfd`: signals as something to read.
//!
//! The file only says which signals. Whose they are depends on who reads it: after a
//! `fork`, parent and child each get their own from the same file. So those who wait are
//! in the `Watchers` of their process, and not in the file.

use super::super::processes::check_size;
use super::{Args, check_flags, open, release};
use crate::abi::*;
use crate::files::{Special, SpecialKind};
use crate::process;
use crate::program::Output;
use crate::signals::{self, Origin, SI_TIMER, UNSTOPPABLE};
use crate::thread::{Thread, current};
use crate::watchers::Watchers;
use crate::{Error, Result};
use core::mem::transmute;
use core::sync::atomic::{AtomicU64, Ordering::SeqCst};

struct SignalFile {
    /// The signals that it is about.
    wanted: AtomicU64,
}

/// `signalfd4`. Creates a file, or changes the signals of one.
pub fn call(thread: &'static Thread, args: &Args) -> Result<i64> {
    check_size(args.long(2))?;
    let wanted = args.address(1)?.read::<u64>()? & !UNSTOPPABLE;
    let (fd, flags) = (args.int(0), args.uint(3));
    check_flags(flags)?;
    if fd == -1 {
        return open(thread, SignalFile { wanted: AtomicU64::new(wanted) }, flags);
    }
    let file = thread.process().files.get(fd)?;
    let signals: &SignalFile = file.special_of(SpecialKind::Signals).ok_or(Error(EINVAL))?;
    signals.wanted.store(wanted, SeqCst);
    signals.watchers().notify(POLLIN);
    Ok(fd as i64)
}

/// `struct signalfd_siginfo`. What does not belong to the kind of signal is 0.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Info {
    signal: i32,
    error: i32,
    code: i32,
    pid: i32,
    uid: u32,
    fd: i32,
    timer: i32,
    band: u32,
    overrun: i32,
    trap: u32,
    status: i32,
    /// The lower half of `value`.
    number: i32,
    value: u64,
    user_time: u64,
    system_time: u64,
    address: u64,
    reserved: [u32; 12],
}

const SIZE: usize = 128;
const _: () = assert!(size_of::<Info>() == SIZE);

impl Info {
    fn new(signal: i32, origin: &Origin) -> Self {
        let &Origin { code, pid, uid, status, value, address } = origin;
        let info = Self { signal, code, number: value as i32, value, ..Self::default() };
        match code {
            SI_TIMER => Self { timer: pid, overrun: status, ..info },
            // Only these have a status or an address.
            1.. if signal == SIGCHLD => Self { pid, uid, status, ..info },
            _ => Self { pid, uid, address, ..info },
        }
    }

    fn bytes(&self) -> &[u8; SIZE] {
        // The type has no gaps.
        unsafe { transmute(self) }
    }
}

impl SignalFile {
    fn take(&self, thread: &'static Thread) -> Option<Info> {
        let process = thread.process();
        let _table = process::lock();
        let wanted = self.wanted.load(SeqCst);
        let signal = signals::next(&thread.pending, &process.signals.pending, wanted)?;
        Some(Info::new(signal, &process::take_signal(thread, process, signal)))
    }
}

impl Special for SignalFile {
    fn kind(&self) -> SpecialKind {
        SpecialKind::Signals
    }

    fn read(&self, to: &mut Output, can_wait: bool) -> Result<()> {
        if to.room() < SIZE {
            return Err(Error(EINVAL));
        }
        let thread = current();
        let first = self.watchers().wait_or_fail(POLLIN, can_wait, || Ok(self.take(thread)))?;
        to.write(first.bytes())?;
        while to.room() >= SIZE
            && let Some(next) = self.take(thread)
        {
            // As on Linux, a signal is lost if it cannot be written.
            if to.write(next.bytes()).is_err() {
                break;
            }
        }
        Ok(())
    }

    fn poll(&self) -> i32 {
        // Without a lock, because the caller may hold one of an epoll set.
        let thread = current();
        let waiting = thread.pending.set() | thread.process().signals.pending.set();
        if waiting & self.wanted.load(SeqCst) != 0 { POLLIN } else { 0 }
    }

    fn watchers(&self) -> &Watchers {
        &current().process().signals.watchers
    }

    fn close(&'static self) {
        release(self);
    }
}
