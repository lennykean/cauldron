//! What a process does with its signals, and those that wait to be taken.
//!
//! Everything here is only used with the process table locked, because any process
//! can send a signal at any time. The one exception is which signals a thread
//! blocks: programs change that so often that it is an atomic number, see
//! `Thread::block`.

use crate::abi::*;
use crate::sync::Field;
use crate::watchers::Watchers;
use crate::{Error, Result, heap};
use core::ptr;
use core::sync::atomic::{AtomicU64, Ordering::SeqCst};

pub const COUNT: i32 = 64;

/// Signals from this one on are for real-time use. They have a value, and each one
/// that is sent also arrives.
const FIRST_REAL_TIME: i32 = 32;

/// How many signals can wait in one queue. More fail with EAGAIN.
const MAX_QUEUED: u32 = 4096;

/// A set of signals, as programs pass it: bit 0 is signal 1.
pub const fn bit(signal: i32) -> u64 {
    1 << (signal - 1)
}

/// Nobody can handle, ignore or block these.
pub const UNSTOPPABLE: u64 = bit(SIGKILL) | bit(SIGSTOP);

/// Those that stop a process. They and SIGCONT remove each other from the queue.
pub const STOPPING: u64 = bit(SIGSTOP) | bit(SIGTSTP) | bit(SIGTTIN) | bit(SIGTTOU);

/// Something that the program itself did just now. These are taken first.
const FAULTS: u64 = bit(SIGSEGV) | bit(SIGBUS) | bit(SIGILL) | bit(SIGTRAP) | bit(SIGFPE) | bit(SIGSYS);

// Values of `Origin::code`. All from the kernel are above 0.
/// From `kill`.
pub const SI_USER: i32 = 0;
/// From a timer of `timer_create`. `pid` is its number then, and `status` says how often it
/// went off again before the signal was taken.
pub const SI_TIMER: i32 = -2;
/// From `mq_notify`.
pub const SI_MESGQ: i32 = -3;
/// From `tgkill`, for one thread.
pub const SI_TKILL: i32 = -6;
pub const SI_KERNEL: i32 = 0x80;
pub const CLD_EXITED: i32 = 1;
pub const CLD_KILLED: i32 = 2;
/// A thread has stopped for whoever debugs it.
pub const CLD_TRAPPED: i32 = 4;
pub const CLD_STOPPED: i32 = 5;
pub const CLD_CONTINUED: i32 = 6;
/// At an instruction that is a breakpoint.
pub const TRAP_BRKPT: i32 = 1;
/// The thread was told to run one instruction, and has done it.
pub const TRAP_TRACE: i32 = 2;

/// Where a signal comes from, as in Linux's `siginfo`.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Origin {
    /// `si_code`: 0 for `kill`, 1 for a child that exited, and so on.
    pub code: i32,
    pub pid: i32,
    pub uid: u32,
    pub status: i32,
    pub value: u64,
    pub address: u64,
}

impl Origin {
    pub const NONE: Self = Self { code: 0, pid: 0, uid: 0, status: 0, value: 0, address: 0 };
}

/// From the kernel itself, for example because of Ctrl-C.
pub const FROM_KERNEL: Origin = Origin { code: SI_KERNEL, ..Origin::NONE };

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Reaction {
    Ignore,
    Default(DefaultAction),
    Handle,
}

/// What a program wants to happen, in the layout of `rt_sigaction`. All zeros is
/// the default. For a wasm program, the handler is a function pointer.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Action {
    pub handler: u64,
    pub flags: u64,
    pub restorer: u64,
    pub mask: u64,
}

const DEFAULT: Action = Action { handler: SIG_DFL as u64, flags: 0, restorer: 0, mask: 0 };
const IGNORE: u64 = SIG_IGN as u64;

/// The flags that Linux knows. It forgets others, so that programs can find out.
const KNOWN_FLAGS: u64 = (SA_NOCLDSTOP
    | SA_NOCLDWAIT
    | SA_SIGINFO
    | SA_ONSTACK
    | SA_RESTART
    | SA_NODEFER
    | SA_RESETHAND) as u64
    | 0x0400_0000 // SA_RESTORER
    | 0x800; // SA_EXPOSE_TAGBITS

impl Action {
    pub fn has(&self, flag: u32) -> bool {
        self.flags & flag as u64 != 0
    }
}

// --- Signals that wait --------------------------------------------------------------

/// Signals that were sent, but not taken yet: to a process, or to one thread.
#[repr(C)]
pub struct Pending {
    /// Which ones there are. Atomic, because `Thread::block` reads it without a lock.
    set: AtomicU64,
    first: Field<*mut Queued>,
    count: Field<u32>,
}

#[repr(C)]
struct Queued {
    next: *mut Queued,
    signal: i32,
    origin: Origin,
}

impl Pending {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self =
        Self { set: AtomicU64::new(0), first: Field::new(ptr::null_mut()), count: Field::new(0) };

    #[inline(always)]
    pub fn set(&self) -> u64 {
        self.set.load(SeqCst)
    }

    /// Adds a signal. An ordinary one that is already there is not added twice, except that
    /// each timer has a signal of its own. Returns whether it was added.
    pub fn add(&self, signal: i32, origin: Origin) -> Result<bool> {
        if origin.code == SI_TIMER {
            if self.count_again(signal, origin.pid) {
                return Ok(false);
            }
        } else if self.set() & bit(signal) != 0 && signal < FIRST_REAL_TIME {
            return Ok(false);
        }
        let block = if self.count.get() < MAX_QUEUED {
            heap::allocate(size_of::<Queued>())
        } else {
            Err(Error(EAGAIN))
        };
        match block {
            Ok(block) => {
                let queued = block.cast::<Queued>();
                unsafe { queued.write(Queued { next: ptr::null_mut(), signal, origin }) };
                let mut last = self.first.address();
                while !unsafe { *last }.is_null() {
                    last = unsafe { &raw mut (**last).next };
                }
                unsafe { *last = queued };
                self.count.set(self.count.get() + 1);
            }
            // Only the origin gets lost, unless each one counts.
            Err(_) if signal >= FIRST_REAL_TIME || origin.code == SI_TIMER => return Err(Error(EAGAIN)),
            Err(_) => {}
        }
        self.set.fetch_or(bit(signal), SeqCst);
        Ok(true)
    }

    /// A timer goes off again. If its last signal still waits, that one says so.
    fn count_again(&self, signal: i32, timer: i32) -> bool {
        let mut next = self.first.get();
        while let Some(queued) = unsafe { next.as_mut() } {
            let Queued { origin, .. } = queued;
            if queued.signal == signal && origin.code == SI_TIMER && origin.pid == timer {
                origin.status = origin.status.saturating_add(1);
                return true;
            }
            next = queued.next;
        }
        false
    }

    /// Takes the oldest of these signals.
    fn take(&self, signal: i32) -> Origin {
        let mut found = None;
        let mut is_last = true;
        let mut at = self.first.address();
        unsafe {
            while !(*at).is_null() {
                let queued = *at;
                if (*queued).signal != signal {
                    at = &raw mut (*queued).next;
                } else if found.is_none() {
                    found = Some((*queued).origin);
                    *at = (*queued).next;
                    self.release(queued);
                } else {
                    is_last = false;
                    break;
                }
            }
        }
        if is_last {
            self.set.fetch_and(!bit(signal), SeqCst);
        }
        found.unwrap_or(FROM_KERNEL)
    }

    /// Forgets all signals of a set.
    pub fn remove(&self, signals: u64) {
        if self.set() & signals == 0 {
            return;
        }
        let mut at = self.first.address();
        unsafe {
            while !(*at).is_null() {
                let queued = *at;
                if bit((*queued).signal) & signals != 0 {
                    *at = (*queued).next;
                    self.release(queued);
                } else {
                    at = &raw mut (*queued).next;
                }
            }
        }
        self.set.fetch_and(!signals, SeqCst);
    }

    fn release(&self, queued: *mut Queued) {
        heap::release(queued.cast(), size_of::<Queued>());
        self.count.set(self.count.get() - 1);
    }
}

/// The next one of these signals. Those for the thread come before those for its process.
/// In both, what a thread did itself comes first, and then the lowest number.
pub fn next(own: &Pending, shared: &Pending, allowed: u64) -> Option<i32> {
    let first_of = |pending: &Pending| {
        let ready = pending.set() & allowed;
        let first = if ready & FAULTS != 0 { ready & FAULTS } else { ready };
        if first == 0 { None } else { Some(first.trailing_zeros() as i32 + 1) }
    };
    first_of(own).or_else(|| first_of(shared))
}

/// Takes a signal that `next` has returned. One for the thread comes before one for
/// its process.
pub fn take(own: &Pending, shared: &Pending, signal: i32) -> Origin {
    if own.set() & bit(signal) != 0 { own.take(signal) } else { shared.take(signal) }
}

// --- What a process does with them ----------------------------------------------------

#[repr(C)]
pub struct Signals {
    actions: [Field<Action>; COUNT as usize],
    /// Signals for the process. Any thread that does not block them can take them.
    pub pending: Pending,
    /// Those who wait for a `signalfd`. They hear about every signal that is queued, for the
    /// process or for one of its threads.
    pub watchers: Watchers,
}

impl Signals {
    #[allow(clippy::declare_interior_mutable_const)] // Only used to create the process table.
    pub const NEW: Self = Self {
        actions: [const { Field::new(DEFAULT) }; COUNT as usize],
        pending: Pending::NEW,
        watchers: Watchers::NEW,
    };

    /// For a new process that goes on with the same program.
    pub fn copy_from(&self, other: &Signals) {
        for (new, action) in self.actions.iter().zip(&other.actions) {
            new.set(action.get());
        }
        self.pending.remove(!0);
    }

    /// For a new program: its handlers are gone, but what it ignores stays so.
    pub fn forget_handlers(&self) {
        for action in &self.actions {
            action
                .set(Action { handler: if action.get().handler == IGNORE { IGNORE } else { 0 }, ..DEFAULT });
        }
    }

    /// For a process that has no parent.
    pub fn reset(&self) {
        self.stop_ignoring(!0);
        self.pending.remove(!0);
    }

    /// Resets these signals to their default action.
    pub fn stop_ignoring(&self, signals: u64) {
        for (index, action) in self.actions.iter().enumerate() {
            if signals & 1 << index != 0 {
                action.set(DEFAULT);
            }
        }
    }

    pub fn action(&self, signal: i32) -> Result<Action> {
        self.actions.get(signal.wrapping_sub(1) as usize).map(Field::get).ok_or(Error(EINVAL))
    }

    pub fn set_action(&self, signal: i32, mut action: Action) -> Result<()> {
        self.action(signal)?;
        if bit(signal) & UNSTOPPABLE != 0 {
            return Err(Error(EINVAL));
        }
        action.mask &= !UNSTOPPABLE;
        action.flags &= KNOWN_FLAGS;
        self.actions[(signal - 1) as usize].set(action);
        Ok(())
    }

    pub fn reaction(&self, signal: i32) -> Reaction {
        let action = self.actions[(signal - 1) as usize].get();
        match (action.handler, default_action(signal)) {
            (IGNORE, _) | (0, Some(DefaultAction::Ignore)) => Reaction::Ignore,
            // Signals without a name, for real-time use, end a program as well.
            (0, default) => Reaction::Default(default.unwrap_or(DefaultAction::End)),
            _ => Reaction::Handle,
        }
    }

    /// Does the program not want to know how its children end?
    pub fn ignores_children(&self) -> bool {
        let action = self.actions[(SIGCHLD - 1) as usize].get();
        action.handler == IGNORE || action.has(SA_NOCLDWAIT)
    }

    /// Returns what to do for a signal that a thread is about to handle.
    pub fn begin_handler(&self, signal: i32) -> Action {
        let field = &self.actions[(signal - 1) as usize];
        let action = field.get();
        if action.has(SA_RESETHAND) {
            field.set(Action { handler: 0, ..action });
        }
        action
    }
}
