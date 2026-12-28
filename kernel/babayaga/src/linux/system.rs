//! Facts about the system, and all calls that nobody else takes care of: those that
//! a container may not make, and those that do not exist here.
//!
//! docs/linux-calls.md lists every call with what becomes of it, and
//! test/linux-calls.mjs compares it with this code.

use super::{Args, ENOSYS, limits, prctl, scheduling, seccomp, users};
use crate::abi::{EFAULT, EINVAL, EOPNOTSUPP, EPERM};
use crate::clock;
use crate::proc::machine::{Memory, load_averages};
use crate::program::Address;
use crate::process::{ARM64, X86_64};
use crate::thread::Thread;
use crate::{Error, Result, host, process};
use core::sync::atomic::{AtomicU64, Ordering::SeqCst};

/// The version that programs see. Some choose their methods by it.
pub const RELEASE: &[u8] = b"6.8.0";
pub const VERSION: &[u8] = b"#1 SMP PREEMPT_DYNAMIC Cauldron";

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        30 | 31 | 118..=127 | 140 | 141 | 168 | 274 | 275 => scheduling::call(thread, number, args),
        90 | 91 | 143..=152 | 158 | 159 | 174..=177 => users::call(thread, number, args),
        153 | 163..=165 | 261 => limits::call(thread, number, args),
        92 => prctl::personality(thread, args.long(0)),
        160 => uname(thread, args.address(0)?),
        167 => prctl::prctl(thread, args),
        179 => sysinfo(thread, args.address(0)?),
        277 => seccomp::seccomp(thread, args.uint(0), args.uint(1), args.address(2)?),
        278 => getrandom(args.address(0)?, args.long(1), args.uint(2)),
        _ => Err(Error(ENOSYS)),
    }
}

/// How a call fails that nobody carries out: because a container may not make it, or
/// because it does not exist.
///
/// Docker's filter returns EPERM for what it knows and does not allow, and also for
/// unused numbers before the last one that it knows.
pub fn refusal(number: u32) -> i32 {
    match number {
        // lookup_dcookie, mounts, nfsservctl, vhangup, quotactl, acct
        18 | 39..=42 | 58 | 60 | 89 => EPERM,
        // unshare, kexec_load, modules, clock_settime, syslog, reboot, names, settimeofday
        97 | 104..=106 | 112 | 116 | 142 | 161 | 162 | 170 => EPERM,
        // keys, swap, NUMA, perf_event_open
        217..=219 | 224 | 225 | 235..=239 | 241 => EPERM,
        // Numbers that nobody uses
        244..=259 | 295..=423 => EPERM,
        // fanotify_init, open_by_handle_at, setns, kcmp, finit_module, bpf, userfaultfd,
        // kexec_file_load
        262 | 265 | 268 | 272 | 273 | 280 | 282 | 294 => EPERM,
        // io_uring_*, mounting in several steps, pidfd_getfd, process_madvise,
        // mount_setattr, quotactl_fd, landlock_restrict_self, set_mempolicy_home_node
        425..=433 | 438 | 440 | 442 | 443 | 446 | 450 => EPERM,
        // name_to_handle_at, and Landlock as if it was switched off
        264 | 444 | 445 => EOPNOTSUPP,
        _ => ENOSYS,
    }
}

/// `struct new_utsname`: fields of 65 bytes.
fn uname(thread: &Thread, to: Address) -> Result<i64> {
    const FIELD: usize = 65;
    let settings = thread.process().settings.get();
    let is_32_bit = settings.personality & 0xFF == 8;
    let machine: &[u8] = match (thread.process().machine(), is_32_bit) {
        (X86_64, false) => b"x86_64",
        (X86_64, true) => b"i686",
        (ARM64, true) => b"armv8l",
        _ => b"aarch64",
    };
    let (host, domain) = {
        let names = thread.process().container().names.lock();
        (names.host, names.domain)
    };
    let domain = if domain.bytes().is_empty() { b"(none)" } else { domain.bytes() };
    // Old programs can ask for a version that begins with 2.6.
    let release = if settings.personality & prctl::UNAME_26 != 0 { b"2.6.68" } else { RELEASE };
    let texts = [b"Linux", host.bytes(), release, VERSION, machine, domain];
    let mut fields = [[0u8; FIELD]; 6];
    for (field, text) in fields.iter_mut().zip(texts) {
        field[..text.len()].copy_from_slice(text);
    }
    to.write(&fields).map(|()| 0)
}

// --- Memory of the machine ------------------------------------------------------------

/// How much memory programs are told that there is, in bytes. The host can change it.
static TOTAL: AtomicU64 = AtomicU64::new(4 << 30);

/// For `docker info` and for programs that choose their sizes by it.
#[unsafe(export_name = "host.set_memory")]
pub extern "C" fn set_memory(megabytes: u32) {
    TOTAL.store((megabytes as u64) << 20, SeqCst);
}

pub fn total_memory() -> u64 {
    TOTAL.load(SeqCst)
}

/// `struct sysinfo` with 64-bit numbers.
#[repr(C)]
#[derive(Clone, Copy)]
struct Facts {
    uptime: i64,
    loads: [u64; 3],
    total: u64,
    free: u64,
    shared: u64,
    buffers: u64,
    total_swap: u64,
    free_swap: u64,
    processes: u16,
    padding: [u16; 3],
    high: [u64; 2],
    unit: u32,
    rest: u32,
}

fn sysinfo(thread: &Thread, to: Address) -> Result<i64> {
    let Memory { total, free, shared, .. } = Memory::now();
    let mut threads = 0;
    process::each_thread(thread.process().container(), |_, _, _| threads += 1);
    let facts = Facts {
        uptime: clock::now() / clock::SECOND,
        // These have 16 bits behind the point.
        loads: load_averages().map(|average| average << 5),
        total,
        free,
        shared,
        buffers: 0,
        total_swap: 0,
        free_swap: 0,
        processes: threads,
        padding: [0; 3],
        high: [0; 2],
        unit: 1,
        rest: 0,
    };
    to.write(&facts).map(|()| 0)
}

/// Fills in random bytes. They come from the browser, so a machine that was set back
/// gets other ones than before.
fn getrandom(to: Address, len: i64, flags: u32) -> Result<i64> {
    const RANDOM: u32 = 2;
    const INSECURE: u32 = 4;
    const KNOWN: u32 = 7;
    /// The most for one call.
    const MOST: i64 = 0x01FF_FFFF;
    if flags & !KNOWN != 0 || flags & (RANDOM | INSECURE) == RANDOM | INSECURE {
        return Err(Error(EINVAL));
    }
    let len = if (0..=MOST).contains(&len) { len as u32 } else { MOST as u32 };
    let mut bytes = [0u8; 1024];
    let mut done = 0;
    while done < len {
        let part = &mut bytes[..(len - done).min(1024) as usize];
        host::random(part);
        match to.add(done).write_bytes(part) {
            Err(Error(EFAULT)) if done > 0 => break,
            result => result?,
        }
        done += part.len() as u32;
    }
    Ok(done as i64)
}
