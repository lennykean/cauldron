//! Linux's own system calls, for emulated programs. See docs/machine.md.
//!
//! The numbers are Linux's generic ones, which arm64 uses. The emulator turns
//! those of x86-64 into these. Each group of calls has a file of its own, with
//! the calls that belong to it.
//!
//! A pointer means an address in the program's memory. Use [`Args::address`] and
//! the functions of `Address`, which check every access.

mod aio;
mod alarms;
mod events;
mod files;
mod futex;
mod ipc;
mod limits;
mod mapping;
pub mod pieces;
mod prctl;
mod processes;
mod ptrace;
mod queues;
mod scheduling;
pub mod seccomp;
mod signals;
mod sockets;
pub mod system;
mod terminals;
mod time;
mod tracing;
mod users;

use crate::abi::EINTR;
use crate::program::{self, Address};
use crate::thread::{Thread, enter, leave};
use crate::{Error, Result};

/// A call that Linux has and we do not.
pub const ENOSYS: i32 = 38;

/// The arguments of a call, as the program passed them.
pub struct Args(pub [i64; 6]);

impl Args {
    pub fn long(&self, index: usize) -> i64 {
        self.0[index]
    }

    /// Linux only looks at the lower half where the C type is `int`.
    pub fn int(&self, index: usize) -> i32 {
        self.0[index] as i32
    }

    pub fn uint(&self, index: usize) -> u32 {
        self.0[index] as u32
    }

    /// A length. Longer ones than the kernel can handle become the most it can.
    pub fn size(&self, index: usize) -> u32 {
        (self.0[index] as u64).min(0x7fff_f000) as u32
    }

    pub fn address(&self, index: usize) -> Result<Address> {
        Address::of(self.0[index] as u64)
    }
}

/// A call of the program. Its own filters can refuse it. What it points to has to be mapped,
/// if there is an emulator that says what is.
#[unsafe(export_name = "linux_1.call")]
pub extern "C" fn call(number: u32, a0: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64) -> i64 {
    let thread = enter();
    let result = match seccomp::refusal(thread) {
        None => {
            program::check_pages(thread.cpu.get() != 0);
            carry_out(thread, number, &Args([a0, a1, a2, a3, a4, a5]))
        }
        Some(result) => result,
    };
    leave(thread, result)
}

/// A call that the emulator makes for itself, for example after a signal handler, with
/// addresses in its own memory, or in pages that the program does not have yet. Filters are
/// only about what the program does.
#[unsafe(export_name = "linux_1.own_call")]
pub extern "C" fn own_call(number: u32, a0: i64, a1: i64, a2: i64, a3: i64, a4: i64, a5: i64) -> i64 {
    let thread = enter();
    leave(thread, carry_out(thread, number, &Args([a0, a1, a2, a3, a4, a5])))
}

/// Not inlined, because it may only use the stack after `enter`.
#[inline(never)]
fn carry_out(thread: &'static Thread, number: u32, args: &Args) -> i64 {
    let group = match number {
        // io_setup, io_destroy, io_submit, io_cancel, io_getevents, io_pgetevents
        0..=4 | 292 => aio::call,
        // Extended attributes, getcwd
        5..=17 => files::call,
        // eventfd2, epoll_*
        19..=22 | 441 => events::call,
        // dup, dup3, fcntl
        23..=25 => files::call,
        // inotify_*
        26..=28 => events::call,
        // ioctl
        29 => terminals::call,
        // flock, everything with paths, open files, read and write, sendfile
        32..=71 => files::call,
        // pselect6, ppoll, signalfd4
        72..=74 => events::call,
        // splice, readlinkat, stat, sync
        75..=84 => files::call,
        // timerfd_*, pidfd_open
        85..=87 | 434 => events::call,
        // utimensat
        88 => files::call,
        // umask, readahead, fadvise64, syncfs
        166 | 213 | 223 | 267 => files::call,
        // mq_*
        180..=185 => queues::call,
        // System V message queues, semaphores, shared memory
        186..=197 => ipc::call,
        // mremap, msync. The emulator does the rest of `mmap` itself.
        216 | 227 => mapping::call,
        // Sockets, accept4, recvmmsg, sendmmsg
        198..=212 | 242 | 243 | 269 => sockets::call,
        // renameat2, memfd_create, copy_file_range, preadv2, pwritev2, statx
        276 | 279 | 285..=287 | 291 => files::call,
        // Mounts, close_range, openat2, faccessat2, mounts, fchmodat2
        428..=433 | 436 | 437 | 439 | 442 | 452 => files::call,
        // futex, set_robust_list, get_robust_list, futex_waitv
        98..=100 | 449 => futex::call,
        // exit, exit_group, waitid, threads, unshare
        93..=97 => processes::call,
        // getitimer, setitimer, timer_*
        102 | 103 | 107..=111 => alarms::call,
        // nanosleep, clocks
        101 | 112..=115 | 169..=171 | 266 => time::call,
        // tkill, tgkill, rt_sigsuspend, rt_sigpending, rt_sigtimedwait, sending with a value,
        // pidfd_send_signal
        130 | 131 | 133 | 136..=138 | 240 | 424 => signals::call,
        // kill, rt_sigaction, rt_sigprocmask
        128..=139 => processes::call,
        // Groups and sessions, getpid, getppid, gettid
        154..=157 | 172 | 173 | 178 => processes::call,
        // clone, execve, wait4, execveat, membarrier, clone3
        220 | 221 | 260 | 281 | 283 | 435 => processes::call,
        // process_vm_readv, process_vm_writev
        270 | 271 => tracing::call,
        // ptrace
        117 => ptrace::call,
        // Users, scheduling, limits, uname, prctl, getrandom
        _ => system::call,
    };
    let result = group(thread, number, args);
    match result {
        // The emulator may make the call again, and then it goes on.
        Err(Error(EINTR)) if never_restarts(number) => thread.never_restarts.set(true),
        Err(Error(EINTR)) => {}
        _ => thread.forget_call(),
    }
    match result {
        Ok(value) => value,
        Err(Error(ENOSYS)) => -(system::refusal(number) as i64),
        Err(error) => -(error.0 as i64),
    }
}

/// Calls that Linux ends in any case when a signal comes in, even if that only stops the process
/// for a while. All others that wait go on after a stop. See signal(7).
fn never_restarts(number: u32) -> bool {
    // io_getevents, epoll_pwait, rt_sigtimedwait, semtimedop, semop, epoll_pwait2
    matches!(number, 4 | 22 | 137 | 192 | 193 | 441)
}
