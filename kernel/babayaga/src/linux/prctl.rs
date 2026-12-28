//! `prctl` and `personality`: what a process or a thread sets about itself.
//!
//! tests/guest/prctl.c tries every number. Those that are about parts of a real
//! processor fail, as they do on processors without these parts.

use super::{Args, users::change};
use crate::abi::{EINVAL, EPERM};
use crate::process;
use crate::program::Address;
use crate::settings::MEMORY_ERRORS_DEFAULT;
use crate::thread::Thread;
use crate::users;
use crate::{Error, Result};

pub fn prctl(thread: &'static Thread, args: &Args) -> Result<i64> {
    let process = thread.process();
    let [a, b, c, d] = [args.long(1), args.long(2), args.long(3), args.long(4)];
    let rest_is_zero = b == 0 && c == 0 && d == 0;
    let has_no_arguments = a == 0 && rest_is_zero;
    let require = |is_right: bool| if is_right { Ok(()) } else { Err(Error(EINVAL)) };
    match args.int(0) {
        // PR_SET_PDEATHSIG, PR_GET_PDEATHSIG
        1 => {
            require((0..=64).contains(&a))?;
            thread.settings.lock().signal_of_parent = a as i32;
            Ok(0)
        }
        2 => write_int(args, thread.settings.lock().signal_of_parent),
        // PR_GET_DUMPABLE, PR_SET_DUMPABLE
        3 => Ok(process.settings.lock().is_dumpable as i64),
        4 => {
            require(a == 0 || a == 1)?;
            process.settings.lock().is_dumpable = a == 1;
            Ok(0)
        }
        // PR_GET_KEEPCAPS, PR_SET_KEEPCAPS
        7 => Ok((process.user.lock().secure_bits & users::KEEP_CAPABILITIES != 0) as i64),
        8 => {
            require(a == 0 || a == 1)?;
            change(thread, |user| user.keep_capabilities(a == 1))
        }
        // PR_GET_TIMING, PR_SET_TIMING: there is only one way to count time.
        13 => Ok(0),
        14 => require(a == 0).map(|()| 0),
        // PR_SET_NAME, PR_GET_NAME
        15 => {
            let name = read_name(args.address(1)?)?;
            thread.settings.lock().set_name(&name);
            Ok(0)
        }
        16 => {
            let name = thread.settings.lock().name;
            args.address(1)?.write(&name)?;
            Ok(0)
        }
        // PR_GET_SECCOMP: Docker's own filter is active.
        21 => Ok(2),
        // PR_SET_SECCOMP
        22 => super::seccomp::set_mode(thread, a, args.address(2)?),
        // PR_CAPBSET_READ, PR_CAPBSET_DROP
        23 => {
            require((0..=users::LAST_CAPABILITY as i64).contains(&a))?;
            Ok((process.user.lock().bounding >> a & 1) as i64)
        }
        24 => change(thread, |user| user.drop_from_bounding(a as u64)),
        // PR_GET_SECUREBITS, PR_SET_SECUREBITS
        27 => Ok(process.user.lock().secure_bits as i64),
        28 => change(thread, |user| user.set_secure_bits(a as u64)),
        // PR_SET_TIMERSLACK, PR_GET_TIMERSLACK
        29 => {
            let mut settings = thread.settings.lock();
            settings.timer_slack = if a == 0 { settings.default_timer_slack } else { a as u64 };
            Ok(0)
        }
        30 => Ok(thread.settings.lock().timer_slack as i64),
        // PR_TASK_PERF_EVENTS_DISABLE, PR_TASK_PERF_EVENTS_ENABLE: there are none.
        31 | 32 => Ok(0),
        // PR_MCE_KILL, PR_MCE_KILL_GET: what happens when memory breaks.
        33 => {
            require(c | d == 0 && (a == 0 && b == 0 || a == 1 && (0..=2).contains(&b)))?;
            thread.settings.lock().memory_errors = if a == 0 { MEMORY_ERRORS_DEFAULT } else { b as u8 };
            Ok(0)
        }
        34 => {
            require(has_no_arguments)?;
            Ok(thread.settings.lock().memory_errors as i64)
        }
        // PR_SET_MM needs a capability that Docker does not give.
        35 => Err(Error(if process.can(users::SYS_RESOURCE) { EINVAL } else { EPERM })),
        // PR_SET_CHILD_SUBREAPER, PR_GET_CHILD_SUBREAPER
        36 => {
            process.settings.lock().adopts_orphans = a != 0;
            Ok(0)
        }
        37 => write_int(args, process.settings.lock().adopts_orphans as i32),
        // PR_SET_NO_NEW_PRIVS, PR_GET_NO_NEW_PRIVS
        38 => {
            require(a == 1 && rest_is_zero)?;
            process.user.lock().no_new_privileges = true;
            Ok(0)
        }
        39 => {
            require(has_no_arguments)?;
            Ok(process.user.lock().no_new_privileges as i64)
        }
        // PR_SET_THP_DISABLE, PR_GET_THP_DISABLE
        41 => {
            require(rest_is_zero)?;
            process.settings.lock().no_huge_pages = a != 0;
            Ok(0)
        }
        42 => {
            require(has_no_arguments)?;
            Ok(process.settings.lock().no_huge_pages as i64)
        }
        // PR_CAP_AMBIENT
        47 => ambient(thread, a, b, c | d),
        // PR_SET_PTRACER: who may look into this program besides its parents. Here, everybody
        // may who has the same user, see `kernel/yama/ptrace_scope` in `/proc/sys`.
        0x5961_6d61 => {
            let is_somebody = matches!(a, 0 | -1) || process::find_process(thread, a as i32).is_some();
            require(is_somebody).map(|()| 0)
        }
        // PR_SET_IO_FLUSHER, PR_GET_IO_FLUSHER
        57 | 58 => Err(Error(if process.can(users::SYS_RESOURCE) { EINVAL } else { EPERM })),
        // PR_SET_MDWE, PR_GET_MDWE
        65 => {
            require(rest_is_zero && matches!(a, 0 | 1 | 3))?;
            let mut settings = process.settings.lock();
            if settings.written_code != 0 && settings.written_code != a as u32 {
                return Err(Error(EPERM));
            }
            settings.written_code = a as u32;
            Ok(0)
        }
        66 => {
            require(has_no_arguments)?;
            Ok(process.settings.lock().written_code as i64)
        }
        // PR_SET_MEMORY_MERGE, PR_GET_MEMORY_MERGE
        67 => {
            require(rest_is_zero)?;
            process.settings.lock().merges_memory = a != 0;
            Ok(0)
        }
        68 => {
            require(has_no_arguments)?;
            Ok(process.settings.lock().merges_memory as i64)
        }
        _ => Err(Error(EINVAL)),
    }
}

fn write_int(args: &Args, value: i32) -> Result<i64> {
    args.address(1)?.write(&value).map(|()| 0)
}

/// The name ends with a zero, and may be right before memory that cannot be read.
fn read_name(from: Address) -> Result<[u8; 16]> {
    let mut name = [0; 16];
    for (index, byte) in name[..15].iter_mut().enumerate() {
        *byte = from.add(index as u32).read()?;
        if *byte == 0 {
            break;
        }
    }
    Ok(name)
}

fn ambient(thread: &Thread, operation: i64, capability: i64, rest: i64) -> Result<i64> {
    const IS_SET: i64 = 1;
    const RAISE: i64 = 2;
    const LOWER: i64 = 3;
    const CLEAR_ALL: i64 = 4;
    if operation == CLEAR_ALL && capability | rest == 0 {
        return change(thread, |user| Ok(user.ambient = 0));
    }
    if operation == CLEAR_ALL || rest != 0 || !(0..=users::LAST_CAPABILITY as i64).contains(&capability) {
        return Err(Error(EINVAL));
    }
    match operation {
        IS_SET => Ok((thread.process().user.lock().ambient >> capability & 1) as i64),
        RAISE => change(thread, |user| user.raise_ambient(capability as u64)),
        LOWER => change(thread, |user| Ok(user.ambient &= !(1 << capability))),
        _ => Err(Error(EINVAL)),
    }
}

/// The version of Linux begins with 2.6, for programs that expect that.
pub const UNAME_26: u32 = 0x2_0000;

/// Docker lets a few values through, and `0xFFFFFFFF`, which only asks. Here, a program can also ask
/// for the same addresses at every start: they are the same anyway, and `lldb` starts no program
/// without this.
pub fn personality(thread: &Thread, wanted: i64) -> Result<i64> {
    const LINUX_32: u32 = 8;
    const SAME_ADDRESSES: u32 = 0x4_0000;
    const ASK: i64 = 0xFFFF_FFFF;
    let mut settings = thread.process().settings.lock();
    let before = settings.personality;
    if wanted == ASK {
        return Ok(before as i64);
    }
    let wanted = u32::try_from(wanted).map_err(|_| Error(EPERM))?;
    if wanted & !(LINUX_32 | UNAME_26 | SAME_ADDRESSES) != 0 {
        return Err(Error(EPERM));
    }
    // The arm64 processors of the last years cannot run 32-bit programs.
    if wanted & LINUX_32 != 0 && !thread.process().is_x86() {
        return Err(Error(EINVAL));
    }
    settings.personality = wanted;
    Ok(before as i64)
}
