//! Turns the calls of x86-64 into Linux's generic ones, which the kernel knows.
//!
//! x86-64 has numbers of its own. It also has old calls that newer architectures never got,
//! such as `open` and `fork`. Most of them are a newer call with other arguments, and
//! [`to_generic`] is enough. For the others, [`carry_out`] prepares something in memory.

use crate::architecture::Call;
use crate::kernel::errno::*;
use crate::kernel::{self, Error, Result, address_of, number::*};
use crate::mappings::{READ, WRITE};
use crate::memory;
use guest::{Control, memory as guest_memory};
use x64::Cpu;
use x64::state::{FS, GS};

// Old calls that need more than other arguments.
const POLL: u32 = OLD | 7;
const SELECT: u32 = OLD | 23;
const SAME_FILE: u32 = OLD | 33;
const ALARM: u32 = OLD | 37;
const GETDENTS: u32 = OLD | 78;
const UTIME: u32 = OLD | 132;
const ARCH_PRCTL: u32 = OLD | 158;
const IOPL: u32 = OLD | 172;
const IOPERM: u32 = OLD | 173;
const TIME: u32 = OLD | 201;
const UTIMES: u32 = OLD | 235;
const FUTIMESAT: u32 = OLD | 261;

/// The current directory, instead of an open one.
const HERE: u64 = -100i64 as u64;

/// The generic number of each call, from Linux's `asm/unistd_64.h` and
/// `asm-generic/unistd.h`. From 424 on, both are the same.
#[rustfmt::skip]
static NUMBERS: [u32; 335] = [
    // 0: read, write, open, close, stat, fstat, lstat, poll
    63, 64, OLD, 57, OLD, 80, OLD, OLD,
    // 8: lseek, mmap, mprotect, munmap, brk, rt_sigaction, rt_sigprocmask, rt_sigreturn
    62, 222, 226, 215, 214, 134, 135, 139,
    // 16: ioctl, pread64, pwrite64, readv, writev, access, pipe, select
    29, 67, 68, 65, 66, OLD, OLD, OLD,
    // 24: sched_yield, mremap, msync, mincore, madvise, shmget, shmat, shmctl
    124, 216, 227, 232, 233, 194, 196, 195,
    // 32: dup, dup2, pause, nanosleep, getitimer, alarm, setitimer, getpid
    23, OLD, OLD, 101, 102, OLD, 103, 172,
    // 40: sendfile, socket, connect, accept, sendto, recvfrom, sendmsg, recvmsg
    71, 198, 203, 202, 206, 207, 211, 212,
    // 48: shutdown, bind, listen, getsockname, getpeername, socketpair, setsockopt, getsockopt
    210, 200, 201, 204, 205, 199, 208, 209,
    // 56: clone, fork, vfork, execve, exit, wait4, kill, uname
    220, OLD, OLD, 221, 93, 260, 129, 160,
    // 64: semget, semop, semctl, shmdt, msgget, msgsnd, msgrcv, msgctl
    190, 193, 191, 197, 186, 189, 188, 187,
    // 72: fcntl, flock, fsync, fdatasync, truncate, ftruncate, getdents, getcwd
    25, 32, 82, 83, 45, 46, OLD, 17,
    // 80: chdir, fchdir, rename, mkdir, rmdir, creat, link, unlink
    49, 50, OLD, OLD, OLD, OLD, OLD, OLD,
    // 88: symlink, readlink, chmod, fchmod, chown, fchown, lchown, umask
    OLD, OLD, OLD, 52, OLD, 55, OLD, 166,
    // 96: gettimeofday, getrlimit, getrusage, sysinfo, times, ptrace, getuid, syslog
    169, 163, 165, 179, 153, 117, 174, 116,
    // 104: getgid, setuid, setgid, geteuid, getegid, setpgid, getppid, getpgrp
    176, 146, 144, 175, 177, 154, 173, OLD,
    // 112: setsid, setreuid, setregid, getgroups, setgroups, setresuid, getresuid, setresgid
    157, 145, 143, 158, 159, 147, 148, 149,
    // 120: getresgid, getpgid, setfsuid, setfsgid, getsid, capget, capset, rt_sigpending
    150, 155, 151, 152, 156, 90, 91, 136,
    // 128: rt_sigtimedwait, rt_sigqueueinfo, rt_sigsuspend, sigaltstack, utime, mknod, uselib,
    // personality
    137, 138, 133, 132, OLD, OLD, OLD, 92,
    // 136: ustat, statfs, fstatfs, sysfs, getpriority, setpriority, sched_setparam, sched_getparam
    OLD, 43, 44, OLD, 141, 140, 118, 121,
    // 144: sched_setscheduler, sched_getscheduler, sched_get_priority_max, sched_get_priority_min,
    // sched_rr_get_interval, mlock, munlock, mlockall
    119, 120, 125, 126, 127, 228, 229, 230,
    // 152: munlockall, vhangup, modify_ldt, pivot_root, _sysctl, prctl, arch_prctl, adjtimex
    231, 58, OLD, 41, OLD, 167, OLD, 171,
    // 160: setrlimit, chroot, sync, acct, settimeofday, mount, umount2, swapon
    164, 51, 81, 89, 170, 40, 39, 224,
    // 168: swapoff, reboot, sethostname, setdomainname, iopl, ioperm, create_module, init_module
    225, 142, 161, 162, OLD, OLD, OLD, 105,
    // 176: delete_module, get_kernel_syms, query_module, quotactl, nfsservctl, getpmsg, putpmsg,
    // afs_syscall
    106, OLD, OLD, 60, 42, OLD, OLD, OLD,
    // 184: tuxcall, security, gettid, readahead, setxattr, lsetxattr, fsetxattr, getxattr
    OLD, OLD, 178, 213, 5, 6, 7, 8,
    // 192: lgetxattr, fgetxattr, listxattr, llistxattr, flistxattr, removexattr, lremovexattr,
    // fremovexattr
    9, 10, 11, 12, 13, 14, 15, 16,
    // 200: tkill, time, futex, sched_setaffinity, sched_getaffinity, set_thread_area, io_setup,
    // io_destroy
    130, OLD, 98, 122, 123, OLD, 0, 1,
    // 208: io_getevents, io_submit, io_cancel, get_thread_area, lookup_dcookie, epoll_create,
    // epoll_ctl_old, epoll_wait_old
    4, 2, 3, OLD, 18, OLD, OLD, OLD,
    // 216: remap_file_pages, getdents64, set_tid_address, restart_syscall, semtimedop, fadvise64,
    // timer_create, timer_settime
    234, 61, 96, 128, 192, 223, 107, 110,
    // 224: timer_gettime, timer_getoverrun, timer_delete, clock_settime, clock_gettime,
    // clock_getres, clock_nanosleep, exit_group
    108, 109, 111, 112, 113, 114, 115, 94,
    // 232: epoll_wait, epoll_ctl, tgkill, utimes, vserver, mbind, set_mempolicy, get_mempolicy
    OLD, 21, 131, OLD, OLD, 235, 237, 236,
    // 240: mq_open, mq_unlink, mq_timedsend, mq_timedreceive, mq_notify, mq_getsetattr, kexec_load,
    // waitid
    180, 181, 182, 183, 184, 185, 104, 95,
    // 248: add_key, request_key, keyctl, ioprio_set, ioprio_get, inotify_init, inotify_add_watch,
    // inotify_rm_watch
    217, 218, 219, 30, 31, OLD, 27, 28,
    // 256: migrate_pages, openat, mkdirat, mknodat, fchownat, futimesat, newfstatat, unlinkat
    238, 56, 34, 33, 54, OLD, 79, 35,
    // 264: renameat, linkat, symlinkat, readlinkat, fchmodat, faccessat, pselect6, ppoll
    38, 37, 36, 78, 53, 48, 72, 73,
    // 272: unshare, set_robust_list, get_robust_list, splice, tee, sync_file_range, vmsplice,
    // move_pages
    97, 99, 100, 76, 77, 84, 75, 239,
    // 280: utimensat, epoll_pwait, signalfd, timerfd_create, eventfd, fallocate, timerfd_settime,
    // timerfd_gettime
    88, 22, OLD, 85, OLD, 47, 86, 87,
    // 288: accept4, signalfd4, eventfd2, epoll_create1, dup3, pipe2, inotify_init1, preadv
    242, 74, 19, 20, 24, 59, 26, 69,
    // 296: pwritev, rt_tgsigqueueinfo, perf_event_open, recvmmsg, fanotify_init, fanotify_mark,
    // prlimit64, name_to_handle_at
    70, 240, 241, 243, 262, 263, 261, 264,
    // 304: open_by_handle_at, clock_adjtime, syncfs, sendmmsg, setns, getcpu, process_vm_readv,
    // process_vm_writev
    265, 266, 267, 269, 268, 168, 270, 271,
    // 312: kcmp, finit_module, sched_setattr, sched_getattr, renameat2, seccomp, getrandom,
    // memfd_create
    272, 273, 274, 275, 276, 277, 278, 279,
    // 320: kexec_file_load, bpf, execveat, userfaultfd, membarrier, mlock2, copy_file_range,
    // preadv2
    294, 280, 281, 282, 283, 284, 285, 286,
    // 328: pwritev2, pkey_mprotect, pkey_alloc, pkey_free, statx, io_pgetevents, rseq
    287, 288, 289, 290, 291, 292, 293,
];

pub fn to_generic(number: u32, arguments: [u64; 6]) -> Call {
    match number {
        0..335 => match NUMBERS[number as usize] {
            OLD => renamed(number, arguments),
            number => Call { number, arguments },
        },
        424..OLD => Call { number, arguments },
        // Nobody knows this number, so the program gets ENOSYS.
        _ => Call { number: OLD, arguments },
    }
}

/// Old calls that are a newer one with other arguments. All others keep their number.
fn renamed(number: u32, a: [u64; 6]) -> Call {
    const O_WRONLY_CREAT_TRUNC: u64 = 0o1101;
    const SIGCHLD: u64 = 17;
    const CLONE_VM_AND_VFORK: u64 = 0x4100;
    const AT_REMOVEDIR: u64 = 0x200;
    const AT_SYMLINK_NOFOLLOW: u64 = 0x100;
    const WRONG_FLAG: u64 = 1;
    let (number, arguments): (u32, &[u64]) = match number {
        // open, creat
        2 => (OPENAT, &[HERE, a[0], a[1], a[2]]),
        85 => (OPENAT, &[HERE, a[0], O_WRONLY_CREAT_TRUNC, a[1]]),
        // stat, lstat
        4 => (NEWFSTATAT, &[HERE, a[0], a[1]]),
        6 => (NEWFSTATAT, &[HERE, a[0], a[1], AT_SYMLINK_NOFOLLOW]),
        // access, pipe
        21 => (FACCESSAT, &[HERE, a[0], a[1]]),
        22 => (PIPE2, &[a[0]]),
        // dup2. It allows the same file twice, and dup3 does not.
        33 if a[0] as u32 != a[1] as u32 => (DUP3, &[a[0], a[1]]),
        // pause waits for no file, without an end.
        34 => (PPOLL, &[]),
        // fork, vfork
        57 => (CLONE, &[SIGCHLD]),
        58 => (CLONE, &[CLONE_VM_AND_VFORK | SIGCHLD]),
        // rename, mkdir, rmdir, link, unlink, symlink, readlink
        82 => (RENAMEAT, &[HERE, a[0], HERE, a[1]]),
        83 => (MKDIRAT, &[HERE, a[0], a[1]]),
        84 => (UNLINKAT, &[HERE, a[0], AT_REMOVEDIR]),
        86 => (LINKAT, &[HERE, a[0], HERE, a[1]]),
        87 => (UNLINKAT, &[HERE, a[0]]),
        88 => (SYMLINKAT, &[a[0], HERE, a[1]]),
        89 => (READLINKAT, &[HERE, a[0], a[1], a[2]]),
        // chmod, chown, lchown
        90 => (FCHMODAT, &[HERE, a[0], a[1]]),
        92 => (FCHOWNAT, &[HERE, a[0], a[1], a[2]]),
        94 => (FCHOWNAT, &[HERE, a[0], a[1], a[2], AT_SYMLINK_NOFOLLOW]),
        // getpgrp, mknod
        111 => (GETPGID, &[]),
        133 => (MKNODAT, &[HERE, a[0], a[1], a[2]]),
        // epoll_create. The size means nothing, but 0 and less are not allowed.
        213 if a[0] as i32 <= 0 => (EPOLL_CREATE1, &[WRONG_FLAG]),
        213 => (EPOLL_CREATE1, &[]),
        // epoll_wait, inotify_init, signalfd, eventfd
        232 => (EPOLL_PWAIT, &[a[0], a[1], a[2], a[3], 0, 8]),
        253 => (INOTIFY_INIT1, &[]),
        282 => (SIGNALFD4, &[a[0], a[1], a[2]]),
        284 => (EVENTFD2, &[a[0]]),
        _ => (OLD | number, &a),
    };
    let mut all = [0; 6];
    all[..arguments.len()].copy_from_slice(arguments);
    Call { number, arguments: all }
}

/// Carries out a call that the emulator has nothing else to do with.
pub fn carry_out(cpu: &mut Cpu, call: &Call) -> i64 {
    if call.number < OLD {
        return kernel::call(call.number, call.arguments);
    }
    old_call(cpu, call).unwrap_or_else(|Error(error)| -error as i64)
}

fn old_call(cpu: &mut Cpu, call: &Call) -> Result<i64> {
    const F_GETFD: u64 = 1;
    let a = &call.arguments;
    let control = &cpu.control;
    match call.number {
        POLL => {
            let milliseconds = a[2] as i32 as i64;
            let limit = [milliseconds / 1000, milliseconds % 1000 * 1_000_000];
            let limit = if milliseconds < 0 { 0 } else { address_of(&limit) as u64 };
            kernel::call_with(PPOLL, &[a[0], a[1], limit, 0, 8])
        }
        SELECT => select(control, a),
        SAME_FILE => kernel::call_with(FCNTL, &[a[0], F_GETFD]).map(|_| a[0] as i32 as i64),
        ALARM => alarm(a[0] as u32),
        GETDENTS => list(control, a),
        TIME => {
            const CLOCK_REALTIME: u64 = 0;
            let mut now = [0i64; 2];
            kernel::call_with(CLOCK_GETTIME, &[CLOCK_REALTIME, own(&mut now)])?;
            if a[0] != 0 {
                check_access(a[0], 8, WRITE)?;
                guest_memory::write(control, a[0], now[0] as u64);
            }
            Ok(now[0])
        }
        UTIME => {
            let times =
                read_pairs::<1>(control, a[1])?.map(|[[read, changed]]| [[read, 0], [changed, 0]]);
            set_times(HERE, a[0], times)
        }
        UTIMES => set_times(HERE, a[0], times_of_day(control, a[1])?),
        FUTIMESAT => set_times(a[0], a[1], times_of_day(control, a[2])?),
        ARCH_PRCTL => arch_prctl(cpu, a[0], a[1]),
        IOPL | IOPERM => Err(Error(EPERM)),
        _ => Err(Error(ENOSYS)),
    }
}

/// The address of something that the kernel is going to change.
fn own<T: ?Sized>(value: &mut T) -> u64 {
    (value as *mut T).cast::<u8>() as usize as u64
}

fn check_access(address: u64, length: u64, protection: u8) -> Result<()> {
    let is_allowed = memory::allows(address..address.saturating_add(length), protection);
    if is_allowed { Ok(()) } else { Err(Error(EFAULT)) }
}

/// Reads pairs of 64-bit numbers. `None` if the address is 0.
fn read_pairs<const N: usize>(control: &Control, address: u64) -> Result<Option<[[i64; 2]; N]>> {
    if address == 0 {
        return Ok(None);
    }
    check_access(address, 16 * N as u64, READ)?;
    let read = |at: usize| guest_memory::read::<u64>(control, address + 8 * at as u64) as i64;
    Ok(Some(core::array::from_fn(|n| [read(2 * n), read(2 * n + 1)])))
}

const MICROSECONDS: i64 = 1_000_000;

/// The time is in microseconds, and Linux writes back what is left of it.
fn select(control: &Control, a: &[u64; 6]) -> Result<i64> {
    let time = read_pairs::<1>(control, a[4])?;
    let Some([[seconds, micros]]) = time else {
        return kernel::call_with(PSELECT6, &a[..4]);
    };
    let mut limit = [seconds + micros / MICROSECONDS, micros % MICROSECONDS * 1000];
    let result = kernel::call_with(PSELECT6, &[a[0], a[1], a[2], a[3], own(&mut limit)]);
    if limit[0] >= 0 && limit[1] >= 0 && check_access(a[4], 16, WRITE).is_ok() {
        guest_memory::write(control, a[4], limit[0] as u64);
        guest_memory::write(control, a[4] + 8, limit[1] as u64 / 1000);
    }
    result
}

/// Returns how many seconds were left of the last one.
fn alarm(seconds: u32) -> Result<i64> {
    const ITIMER_REAL: u64 = 0;
    let new = [0, 0, seconds as i64, 0];
    let mut old = [0i64; 4];
    let new = address_of(&new) as u64;
    kernel::call_with(SETITIMER, &[ITIMER_REAL, new, own(&mut old)])?;
    let [_, _, seconds, micros] = old;
    // 0 would mean that there was none.
    Ok(seconds + (micros >= MICROSECONDS / 2 || seconds == 0 && micros > 0) as i64)
}

/// `getdents`. Its entries are as long as those of `getdents64`, but have the type at the end
/// instead of before the name.
fn list(control: &Control, a: &[u64; 6]) -> Result<i64> {
    let length = kernel::call_with(GETDENTS64, &a[..3])?;
    let end = a[1] + length as u64;
    let mut entry = a[1];
    while entry < end {
        let length = guest_memory::read::<u16>(control, entry + 16) as u64;
        let kind = guest_memory::read::<u8>(control, entry + 18);
        guest_memory::copy(control, entry + 18, entry + 19, length as usize - 19);
        guest_memory::write(control, entry + length - 1, kind);
        entry += length;
    }
    Ok(length)
}

/// Two times in microseconds, as `utimes` has them.
fn times_of_day(control: &Control, address: u64) -> Result<Option<[[i64; 2]; 2]>> {
    let Some(times) = read_pairs::<2>(control, address)? else { return Ok(None) };
    if times.iter().any(|[_, micros]| !(0..MICROSECONDS).contains(micros)) {
        return Err(Error(EINVAL));
    }
    Ok(Some(times.map(|[seconds, micros]| [seconds, micros * 1000])))
}

/// Without times, it is now.
fn set_times(directory: u64, path: u64, times: Option<[[i64; 2]; 2]>) -> Result<i64> {
    let address = times.as_ref().map_or(0, |times| address_of(times) as u64);
    kernel::call_with(UTIMENSAT, &[directory, path, address, 0])
}

/// The bases of the segments `fs` and `gs`. The C library has the thread's data at `fs`.
fn arch_prctl(cpu: &mut Cpu, command: u64, address: u64) -> Result<i64> {
    const SET_GS: u64 = 0x1001;
    const SET_FS: u64 = 0x1002;
    const GET_FS: u64 = 0x1003;
    const GET_GS: u64 = 0x1004;
    const GET_CPUID: u64 = 0x1011;
    const SET_CPUID: u64 = 0x1012;
    let register = if matches!(command, SET_FS | GET_FS) { FS } else { GS } as usize;
    match command {
        SET_FS | SET_GS if address >> 47 != 0 => return Err(Error(EPERM)),
        SET_FS | SET_GS => cpu.regs[register] = address,
        GET_FS | GET_GS => {
            check_access(address, 8, WRITE)?;
            guest_memory::write(&cpu.control, address, cpu.regs[register]);
        }
        // `cpuid` always works.
        GET_CPUID => return Ok(1),
        SET_CPUID => return Err(Error(ENODEV)),
        // Among others, whether there are protected return addresses.
        _ => return Err(Error(EINVAL)),
    }
    Ok(0)
}
