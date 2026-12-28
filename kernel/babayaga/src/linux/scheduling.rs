//! Priorities, scheduling policies and processors.
//!
//! The browser schedules the workers, and nobody can tell it how. So these calls
//! only remember what a program asks for. They fail where Docker's administrator
//! may not do it, because programs then choose something else, and say so.

use super::Args;
use crate::abi::{E2BIG, EACCES, EINVAL, EPERM, ESRCH, Timespec};
use crate::process::{self, Process};
use crate::program::Address;
use crate::settings::{PROCESSORS, ThreadSettings, limit, policy};
use crate::sync::Lock;
use crate::thread::Thread;
use crate::users;
use crate::{Error, Result};

const RESET_ON_FORK: i32 = 0x4000_0000;
/// For `sched_setparam`, and for `sched_setattr` with a flag: the policy stays.
const SAME_POLICY: i32 = -1;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let who = args.int(0);
    match number {
        30 => set_io_priority(thread, who, args.int(1), args.int(2)),
        31 => io_priority(thread, who, args.int(1)),
        118 => {
            let priority = read_priority(who, args.address(1)?)?;
            set_policy(thread, who, Request { priority, ..NOTHING })
        }
        119 => {
            let wanted = args.int(1);
            if wanted < 0 {
                return Err(Error(EINVAL));
            }
            let priority = read_priority(who, args.address(2)?)?;
            let resets = wanted & RESET_ON_FORK != 0;
            set_policy(thread, who, Request { policy: wanted & !RESET_ON_FORK, priority, resets, ..NOTHING })
        }
        120 => with_thread(thread, not_negative(who)?, |_, settings| {
            let settings = settings.lock();
            Ok(settings.policy as i64 | if settings.resets_on_fork { RESET_ON_FORK as i64 } else { 0 })
        }),
        121 => {
            let to = args.address(1)?;
            if to == Address::NULL {
                return Err(Error(EINVAL));
            }
            with_thread(thread, not_negative(who)?, |_, _| Ok(0))?;
            // Nobody has a policy with priorities.
            to.write(&0i32).map(|()| 0)
        }
        122 => set_processors(thread, who, args.uint(1), args.address(2)?),
        123 => processors(thread, who, args.uint(1), args.address(2)?),
        // sched_yield. The processor is the browser's.
        124 => Ok(0),
        125 | 126 => match u8::try_from(who).unwrap_or(u8::MAX) {
            policy::FIRST_IN_FIRST_OUT | policy::ROUND_ROBIN => Ok(if number == 125 { 99 } else { 1 }),
            policy::NORMAL | policy::BATCH | policy::IDLE | policy::DEADLINE => Ok(0),
            _ => Err(Error(EINVAL)),
        },
        127 => {
            with_thread(thread, not_negative(who)?, |_, _| Ok(0))?;
            args.address(1)?.write(&Timespec { sec: 0, nsec: 3_000_000 }).map(|()| 0)
        }
        140 => set_nice(thread, who, args.int(1), args.int(2)),
        141 => nice(thread, who, args.int(1)),
        168 => {
            let processor = thread.settings.lock().processor(thread.index());
            args.address(0)?.write_optional(&processor)?;
            args.address(1)?.write_optional(&0u32)?;
            Ok(0)
        }
        274 => set_attributes(thread, who, args.address(1)?, args.uint(2)),
        275 => attributes(thread, who, args.address(1)?, args.uint(2), args.uint(3)),
        _ => Err(Error(super::ENOSYS)),
    }
}

/// Some calls check this first, and others just find no such thread.
fn not_negative(tid: i32) -> Result<i32> {
    if tid < 0 { Err(Error(EINVAL)) } else { Ok(tid) }
}

/// Looks at one thread of the container. 0 is the caller.
fn with_thread<T>(
    caller: &'static Thread,
    tid: i32,
    look: impl FnOnce(&'static Process, &'static Lock<ThreadSettings>) -> Result<T>,
) -> Result<T> {
    if tid == 0 {
        return look(caller.process(), &caller.settings);
    }
    let mut found = None;
    process::each_thread(caller.process().container(), |process, number, settings| {
        if number == tid {
            found = Some((process, settings));
        }
    });
    let (process, settings) = found.ok_or(Error(ESRCH))?;
    look(process, settings)
}

// --- Policies ---------------------------------------------------------------------

/// `None` for `nice` means that it stays the same.
struct Request {
    policy: i32,
    priority: i32,
    nice: Option<i8>,
    resets: bool,
    /// Everything else is checked, but does not change anything.
    only_resets: bool,
}

const NOTHING: Request =
    Request { policy: SAME_POLICY, priority: 0, nice: None, resets: false, only_resets: false };

fn read_priority(pid: i32, from: Address) -> Result<i32> {
    if from == Address::NULL || pid < 0 { Err(Error(EINVAL)) } else { from.read() }
}

fn set_policy(caller: &'static Thread, tid: i32, request: Request) -> Result<i64> {
    let user = caller.process().user.get();
    with_thread(caller, tid, |process, settings| {
        let is_free = user.can(users::SYS_NICE);
        let owner = process.user.get();
        let limits = process.settings.lock().limits;
        let mut settings = settings.lock();
        let (wanted, resets) = match request.policy {
            SAME_POLICY => (settings.policy, settings.resets_on_fork),
            other => (u8::try_from(other).unwrap_or(u8::MAX), request.resets),
        };
        let has_priorities = matches!(wanted, policy::FIRST_IN_FIRST_OUT | policy::ROUND_ROBIN);
        if !matches!(wanted, policy::NORMAL..=policy::BATCH | policy::IDLE)
            || !(0..=99).contains(&request.priority)
            || has_priorities != (request.priority != 0)
        {
            return Err(Error(EINVAL));
        }
        let nice = request.nice.unwrap_or(settings.nice);
        let may_lower = |nice: i8| 20 - nice as i64 <= limits[limit::NICE].soft as i64;
        let is_fair = matches!(wanted, policy::NORMAL | policy::BATCH);
        let is_allowed = is_free
            || !(is_fair && nice < settings.nice && !may_lower(nice)
                || has_priorities && limits[limit::REAL_TIME].soft < request.priority as u64
                || settings.policy == policy::IDLE && wanted != policy::IDLE && !may_lower(settings.nice)
                || !user.may_schedule(&owner)
                || settings.resets_on_fork && !resets);
        if !is_allowed {
            return Err(Error(EPERM));
        }
        settings.resets_on_fork = resets;
        if !request.only_resets {
            settings.policy = wanted;
        }
        if is_fair {
            settings.nice = nice;
        }
        Ok(0)
    })
}

/// `struct sched_attr`. Programs that know an older version pass a smaller size.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Attributes {
    size: u32,
    policy: u32,
    flags: u64,
    nice: i32,
    priority: u32,
    runtime: u64,
    deadline: u64,
    period: u64,
    least: u32,
    most: u32,
}

impl Attributes {
    /// For the policy with deadlines.
    fn has_right_times(&self) -> bool {
        self.runtime >= 1024
            && self.runtime <= self.deadline
            && (self.period == 0 || self.deadline <= self.period)
    }
}

const FIRST_SIZE: u32 = 48;
/// With `least` and `most`.
const SECOND_SIZE: u32 = 56;
const LARGEST_SIZE: u32 = 4096;

fn set_attributes(caller: &'static Thread, tid: i32, from: Address, flags: u32) -> Result<i64> {
    const RESETS: u64 = 1;
    const KEEP_POLICY: u64 = 8;
    const KEEP_PARAMETERS: u64 = 16;
    /// Sets `least` or `most`.
    const LIMITS_USE: u64 = 0x60;
    const KNOWN: u64 = 0x7F;
    if from == Address::NULL || tid < 0 || flags != 0 {
        return Err(Error(EINVAL));
    }
    let known = size_of::<Attributes>() as u32;
    let size = match from.read::<u32>()? {
        0 => FIRST_SIZE,
        size => size,
    };
    let is_right = (FIRST_SIZE..=LARGEST_SIZE).contains(&size) && !has_more(from, known, size)?;
    if !is_right {
        from.write(&known)?;
        return Err(Error(E2BIG));
    }
    let mut wanted = Attributes::default();
    unsafe { from.read_to((&raw mut wanted).cast(), size.min(known))? };
    let has_flag = |flag: u64| wanted.flags & flag != 0;
    if has_flag(LIMITS_USE) && size < SECOND_SIZE || (wanted.policy as i32) < 0 {
        return Err(Error(EINVAL));
    }
    with_thread(caller, tid, |_, _| Ok(()))?;
    if has_flag(!KNOWN) {
        return Err(Error(EINVAL));
    }
    let policy = if has_flag(KEEP_POLICY) { SAME_POLICY } else { wanted.policy as i32 };
    // Nobody has this policy without a right that Docker does not give.
    if policy == policy::DEADLINE as i32 && wanted.priority == 0 && wanted.has_right_times() {
        return Err(Error(EPERM));
    }
    let only_resets = has_flag(KEEP_PARAMETERS);
    let nice = if only_resets { None } else { Some(wanted.nice.clamp(-20, 19) as i8) };
    let priority = wanted.priority as i32;
    set_policy(caller, tid, Request { policy, priority, nice, resets: has_flag(RESETS), only_resets })
}

/// Is there anything in a structure that a newer kernel would know?
fn has_more(from: Address, known: u32, size: u32) -> Result<bool> {
    for offset in known..size {
        if from.add(offset).read::<u8>()? != 0 {
            return Ok(true);
        }
    }
    Ok(false)
}

fn attributes(caller: &'static Thread, tid: i32, to: Address, size: u32, flags: u32) -> Result<i64> {
    if to == Address::NULL || tid < 0 || !(FIRST_SIZE..=LARGEST_SIZE).contains(&size) || flags != 0 {
        return Err(Error(EINVAL));
    }
    let settings = with_thread(caller, tid, |_, settings| Ok(settings.get()))?;
    let size = size.min(size_of::<Attributes>() as u32);
    let result = Attributes {
        size,
        policy: settings.policy as u32,
        flags: settings.resets_on_fork as u64,
        nice: settings.nice as i32,
        most: 1024,
        ..Attributes::default()
    };
    unsafe { to.write_from((&raw const result).cast(), size)? };
    Ok(0)
}

// --- Processors ---------------------------------------------------------------------

/// The kernel's own size of a set of processors, in bytes.
const SET_SIZE: u32 = 8;

fn processors(caller: &'static Thread, tid: i32, size: u32, to: Address) -> Result<i64> {
    if size * 8 < PROCESSORS || size % 8 != 0 {
        return Err(Error(EINVAL));
    }
    let set = with_thread(caller, tid, |_, settings| Ok(settings.lock().processors))?;
    to.write(&(set as u64))?;
    Ok(SET_SIZE as i64)
}

fn set_processors(caller: &'static Thread, tid: i32, size: u32, from: Address) -> Result<i64> {
    let mut set = [0u8; SET_SIZE as usize];
    from.read_bytes(&mut set[..size.min(SET_SIZE) as usize])?;
    let allowed = caller.process().container().limits.lock().processors();
    let set = u64::from_le_bytes(set) as u32 & allowed;
    let user = caller.process().user.get();
    with_thread(caller, tid, |process, settings| {
        if !user.may_schedule(&process.user.get()) {
            return Err(Error(EPERM));
        }
        if set == 0 {
            return Err(Error(EINVAL));
        }
        settings.lock().processors = set;
        Ok(0)
    })
}

// --- Priorities ---------------------------------------------------------------------

/// The threads that `setpriority` and `ioprio_set` mean.
enum Chosen {
    Caller,
    Thread(i32),
    Group(i32),
    User(u32),
}

impl Chosen {
    /// `kind` is 0 for a thread, 1 for a group of processes and 2 for a user. `who` can
    /// be 0 for that of the caller.
    fn new(caller: &'static Thread, kind: i32, who: i32) -> Result<Self> {
        let process = caller.process();
        match (kind, who) {
            (0, 0) => Ok(Self::Caller),
            (0, tid) => Ok(Self::Thread(tid)),
            (1, 0) => Ok(Self::Group(process.group.get())),
            (1, group) => Ok(Self::Group(group)),
            (2, 0) => Ok(Self::User(process.user.lock().uid)),
            (2, user) => Ok(Self::User(user as u32)),
            _ => Err(Error(EINVAL)),
        }
    }

    fn each(&self, caller: &'static Thread, mut visit: impl FnMut(&'static Process, &mut ThreadSettings)) {
        if let Self::Caller = self {
            return visit(caller.process(), &mut caller.settings.lock());
        }
        process::each_thread(caller.process().container(), |process, tid, settings| {
            let is_chosen = match *self {
                Self::Caller => false,
                Self::Thread(chosen) => tid == chosen,
                Self::Group(group) => process.group.get() == group,
                Self::User(user) => process.user.lock().uid == user,
            };
            if is_chosen {
                visit(process, &mut settings.lock());
            }
        });
    }
}

fn nice(caller: &'static Thread, which: i32, who: i32) -> Result<i64> {
    let mut highest = None;
    Chosen::new(caller, which, who)?.each(caller, |_, settings| {
        // From 40 to 1, because results below 0 are errors.
        highest = highest.max(Some(20 - settings.nice as i64));
    });
    highest.ok_or(Error(ESRCH))
}

fn set_nice(caller: &'static Thread, which: i32, who: i32, nice: i32) -> Result<i64> {
    let nice = nice.clamp(-20, 19) as i8;
    let user = caller.process().user.get();
    let mut result = Err(Error(ESRCH));
    Chosen::new(caller, which, who)?.each(caller, |process, settings| {
        let is_same = core::ptr::eq(process, caller.process());
        let owner = if is_same { user } else { process.user.get() };
        let limit = process.settings.lock().limits[limit::NICE].soft;
        if !user.may_schedule(&owner) {
            result = Err(Error(EPERM));
        } else if nice < settings.nice && 20 - nice as i64 > limit as i64 && !user.can(users::SYS_NICE) {
            if result != Err(Error(EPERM)) {
                result = Err(Error(EACCES));
            }
        } else {
            settings.nice = nice;
            if result == Err(Error(ESRCH)) {
                result = Ok(0);
            }
        }
    });
    result
}

/// The kinds of `who` count from 1 here.
fn io_priority(caller: &'static Thread, which: i32, who: i32) -> Result<i64> {
    let mut best: Option<i64> = None;
    Chosen::new(caller, which.wrapping_sub(1), who)?.each(caller, |_, settings| {
        let own = settings.io_priority as i64;
        best = Some(best.map_or(own, |best| best.min(own)));
    });
    best.ok_or(Error(ESRCH))
}

fn set_io_priority(caller: &'static Thread, which: i32, who: i32, priority: i32) -> Result<i64> {
    const NONE: i32 = 0;
    const REAL_TIME: i32 = 1;
    const BEST_EFFORT: i32 = 2;
    const IDLE: i32 = 3;
    let user = caller.process().user.get();
    match priority >> 13 & 7 {
        REAL_TIME if !user.can(users::SYS_ADMIN) && !user.can(users::SYS_NICE) => return Err(Error(EPERM)),
        NONE if priority & 7 != 0 => return Err(Error(EINVAL)),
        NONE | REAL_TIME | BEST_EFFORT | IDLE => {}
        _ => return Err(Error(EINVAL)),
    }
    let mut result = Err(Error(ESRCH));
    // Here, user 0 is not the caller but really user 0.
    let chosen = if (which, who) == (3, 0) {
        Chosen::User(0)
    } else {
        Chosen::new(caller, which.wrapping_sub(1), who)?
    };
    chosen.each(caller, |process, settings| {
        let owner = process.user.lock().uid;
        let is_allowed = owner == user.euid || owner == user.uid || user.can(users::SYS_NICE);
        if is_allowed {
            settings.io_priority = priority as u16;
        }
        // The first one that fails counts.
        result = match result {
            Err(Error(EPERM)) => result,
            _ if is_allowed => Ok(0),
            _ => Err(Error(EPERM)),
        };
    });
    result
}
