// Generated from wosix.toml by generate.mjs. Do not edit.
//
// Each function is one import of a program. The signature comes from the
// definition, so a mismatch with calls.rs does not compile.
#![cfg_attr(rustfmt, rustfmt_skip)]

use crate::calls;
use crate::program::Address;
use crate::thread::{Restarts, enter, leave, leave_or_repeat};

#[unsafe(export_name = "wosix_1.spawn")]
pub extern "C" fn spawn(options: Address, options_size: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::spawn(thread, options, options_size))
}

#[unsafe(export_name = "wosix_1.exec")]
pub extern "C" fn exec(options: Address, options_size: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::exec(thread, options, options_size))
}

#[unsafe(export_name = "wosix_1.exit")]
pub extern "C" fn exit(status: i32) {
    let thread = enter();
    leave(thread, calls::exit(thread, status))
}

#[unsafe(export_name = "wosix_1.vfork")]
pub extern "C" fn vfork() -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::vfork(thread), Restarts::Always) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.fork")]
pub extern "C" fn fork(state: Address, ranges: Address, count: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::fork(thread, state, ranges, count), Restarts::Always) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.wait")]
pub extern "C" fn wait(pid: i32, status: Address, options: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::wait(thread, pid, status, options), Restarts::IfWanted) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.getargs")]
pub extern "C" fn getargs(buf: Address, len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::getargs(thread, buf, len))
}

#[unsafe(export_name = "wosix_1.getpid")]
pub extern "C" fn getpid() -> i32 {
    calls::getpid()
}

#[unsafe(export_name = "wosix_1.getppid")]
pub extern "C" fn getppid() -> i32 {
    let thread = enter();
    leave(thread, calls::getppid(thread))
}

#[unsafe(export_name = "wosix_1.getpgid")]
pub extern "C" fn getpgid(pid: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::getpgid(thread, pid))
}

#[unsafe(export_name = "wosix_1.setpgid")]
pub extern "C" fn setpgid(pid: i32, group: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::setpgid(thread, pid, group))
}

#[unsafe(export_name = "wosix_1.setsid")]
pub extern "C" fn setsid() -> i32 {
    let thread = enter();
    leave(thread, calls::setsid(thread))
}

#[unsafe(export_name = "wosix_1.getuid")]
pub extern "C" fn getuid() -> i32 {
    let thread = enter();
    leave(thread, calls::getuid(thread))
}

#[unsafe(export_name = "wosix_1.geteuid")]
pub extern "C" fn geteuid() -> i32 {
    let thread = enter();
    leave(thread, calls::geteuid(thread))
}

#[unsafe(export_name = "wosix_1.getgid")]
pub extern "C" fn getgid() -> i32 {
    let thread = enter();
    leave(thread, calls::getgid(thread))
}

#[unsafe(export_name = "wosix_1.getegid")]
pub extern "C" fn getegid() -> i32 {
    let thread = enter();
    leave(thread, calls::getegid(thread))
}

#[unsafe(export_name = "wosix_1.getgroups")]
pub extern "C" fn getgroups(count: u32, groups: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::getgroups(thread, count, groups))
}

#[unsafe(export_name = "wosix_1.kill")]
pub extern "C" fn kill(pid: i32, sig: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::kill(thread, pid, sig))
}

#[unsafe(export_name = "wosix_1.sigaction")]
pub extern "C" fn sigaction(sig: i32, action: Address, old: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::sigaction(thread, sig, action, old))
}

#[unsafe(export_name = "wosix_1.sigprocmask")]
pub extern "C" fn sigprocmask(how: i32, set: Address, old: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::sigprocmask(thread, how, set, old))
}

#[unsafe(export_name = "wosix_1.sigsuspend")]
pub extern "C" fn sigsuspend(mask: u64) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::sigsuspend(thread, mask), Restarts::Never) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.alarm")]
pub extern "C" fn alarm(after: i64, every: i64) -> i64 {
    let thread = enter();
    leave(thread, calls::alarm(thread, after, every))
}

#[unsafe(export_name = "wosix_1.openat")]
pub extern "C" fn openat(dirfd: i32, path: Address, path_len: u32, flags: u32, mode: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::openat(thread, dirfd, path, path_len, flags, mode))
}

#[unsafe(export_name = "wosix_1.close")]
pub extern "C" fn close(fd: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::close(thread, fd))
}

#[unsafe(export_name = "wosix_1.read")]
pub extern "C" fn read(fd: i32, buf: Address, len: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::read(thread, fd, buf, len), Restarts::IfWanted) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.write")]
pub extern "C" fn write(fd: i32, buf: Address, len: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::write(thread, fd, buf, len), Restarts::IfWanted) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.pread")]
pub extern "C" fn pread(fd: i32, buf: Address, len: u32, position: i64) -> i32 {
    let thread = enter();
    leave(thread, calls::pread(thread, fd, buf, len, position))
}

#[unsafe(export_name = "wosix_1.pwrite")]
pub extern "C" fn pwrite(fd: i32, buf: Address, len: u32, position: i64) -> i32 {
    let thread = enter();
    leave(thread, calls::pwrite(thread, fd, buf, len, position))
}

#[unsafe(export_name = "wosix_1.lseek")]
pub extern "C" fn lseek(fd: i32, offset: i64, whence: i32) -> i64 {
    let thread = enter();
    leave(thread, calls::lseek(thread, fd, offset, whence))
}

#[unsafe(export_name = "wosix_1.ftruncate")]
pub extern "C" fn ftruncate(fd: i32, size: i64) -> i32 {
    let thread = enter();
    leave(thread, calls::ftruncate(thread, fd, size))
}

#[unsafe(export_name = "wosix_1.fsync")]
pub extern "C" fn fsync(fd: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::fsync(thread, fd))
}

#[unsafe(export_name = "wosix_1.dup")]
pub extern "C" fn dup(fd: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::dup(thread, fd))
}

#[unsafe(export_name = "wosix_1.dup3")]
pub extern "C" fn dup3(fd: i32, new_fd: i32, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::dup3(thread, fd, new_fd, flags))
}

#[unsafe(export_name = "wosix_1.fcntl")]
pub extern "C" fn fcntl(fd: i32, command: i32, argument: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::fcntl(thread, fd, command, argument))
}

#[unsafe(export_name = "wosix_1.pipe2")]
pub extern "C" fn pipe2(fds: Address, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::pipe2(thread, fds, flags))
}

#[unsafe(export_name = "wosix_1.poll")]
pub extern "C" fn poll(fds: Address, count: u32, timeout: Address, mask: Address) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::poll(thread, fds, count, timeout, mask), Restarts::Never) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.fstat")]
pub extern "C" fn fstat(fd: i32, stat: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::fstat(thread, fd, stat))
}

#[unsafe(export_name = "wosix_1.fstatat")]
pub extern "C" fn fstatat(dirfd: i32, path: Address, path_len: u32, stat: Address, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::fstatat(thread, dirfd, path, path_len, stat, flags))
}

#[unsafe(export_name = "wosix_1.faccessat")]
pub extern "C" fn faccessat(dirfd: i32, path: Address, path_len: u32, access: i32, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::faccessat(thread, dirfd, path, path_len, access, flags))
}

#[unsafe(export_name = "wosix_1.getdents")]
pub extern "C" fn getdents(fd: i32, buf: Address, len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::getdents(thread, fd, buf, len))
}

#[unsafe(export_name = "wosix_1.mkdirat")]
pub extern "C" fn mkdirat(dirfd: i32, path: Address, path_len: u32, mode: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::mkdirat(thread, dirfd, path, path_len, mode))
}

#[unsafe(export_name = "wosix_1.unlinkat")]
pub extern "C" fn unlinkat(dirfd: i32, path: Address, path_len: u32, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::unlinkat(thread, dirfd, path, path_len, flags))
}

#[unsafe(export_name = "wosix_1.renameat")]
pub extern "C" fn renameat(from_dirfd: i32, from: Address, from_len: u32, to_dirfd: i32, to: Address, to_len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::renameat(thread, from_dirfd, from, from_len, to_dirfd, to, to_len))
}

#[unsafe(export_name = "wosix_1.linkat")]
pub extern "C" fn linkat(from_dirfd: i32, from: Address, from_len: u32, to_dirfd: i32, to: Address, to_len: u32, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::linkat(thread, from_dirfd, from, from_len, to_dirfd, to, to_len, flags))
}

#[unsafe(export_name = "wosix_1.symlinkat")]
pub extern "C" fn symlinkat(target: Address, target_len: u32, dirfd: i32, path: Address, path_len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::symlinkat(thread, target, target_len, dirfd, path, path_len))
}

#[unsafe(export_name = "wosix_1.readlinkat")]
pub extern "C" fn readlinkat(dirfd: i32, path: Address, path_len: u32, buf: Address, len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::readlinkat(thread, dirfd, path, path_len, buf, len))
}

#[unsafe(export_name = "wosix_1.fchmodat")]
pub extern "C" fn fchmodat(dirfd: i32, path: Address, path_len: u32, mode: u32, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::fchmodat(thread, dirfd, path, path_len, mode, flags))
}

#[unsafe(export_name = "wosix_1.fchownat")]
pub extern "C" fn fchownat(dirfd: i32, path: Address, path_len: u32, uid: u32, gid: u32, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::fchownat(thread, dirfd, path, path_len, uid, gid, flags))
}

#[unsafe(export_name = "wosix_1.utimensat")]
pub extern "C" fn utimensat(dirfd: i32, path: Address, path_len: u32, times: Address, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::utimensat(thread, dirfd, path, path_len, times, flags))
}

#[unsafe(export_name = "wosix_1.chdir")]
pub extern "C" fn chdir(path: Address, path_len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::chdir(thread, path, path_len))
}

#[unsafe(export_name = "wosix_1.fchdir")]
pub extern "C" fn fchdir(fd: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::fchdir(thread, fd))
}

#[unsafe(export_name = "wosix_1.getcwd")]
pub extern "C" fn getcwd(buf: Address, len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::getcwd(thread, buf, len))
}

#[unsafe(export_name = "wosix_1.mknodat")]
pub extern "C" fn mknodat(dirfd: i32, path: Address, path_len: u32, mode: u32, device: u64) -> i32 {
    let thread = enter();
    leave(thread, calls::mknodat(thread, dirfd, path, path_len, mode, device))
}

#[unsafe(export_name = "wosix_1.statvfsat")]
pub extern "C" fn statvfsat(dirfd: i32, path: Address, path_len: u32, result: Address, flags: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::statvfsat(thread, dirfd, path, path_len, result, flags))
}

#[unsafe(export_name = "wosix_1.umask")]
pub extern "C" fn umask(mask: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::umask(thread, mask))
}

#[unsafe(export_name = "wosix_1.tcgetattr")]
pub extern "C" fn tcgetattr(fd: i32, termios: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::tcgetattr(thread, fd, termios))
}

#[unsafe(export_name = "wosix_1.tcsetattr")]
pub extern "C" fn tcsetattr(fd: i32, action: i32, termios: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::tcsetattr(thread, fd, action, termios))
}

#[unsafe(export_name = "wosix_1.tcgetpgrp")]
pub extern "C" fn tcgetpgrp(fd: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::tcgetpgrp(thread, fd))
}

#[unsafe(export_name = "wosix_1.tcsetpgrp")]
pub extern "C" fn tcsetpgrp(fd: i32, group: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::tcsetpgrp(thread, fd, group))
}

#[unsafe(export_name = "wosix_1.tcgetwinsize")]
pub extern "C" fn tcgetwinsize(fd: i32, size: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::tcgetwinsize(thread, fd, size))
}

#[unsafe(export_name = "wosix_1.clock_gettime")]
pub extern "C" fn clock_gettime(clock: i32, time: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::clock_gettime(thread, clock, time))
}

#[unsafe(export_name = "wosix_1.clock_nanosleep")]
pub extern "C" fn clock_nanosleep(clock: i32, flags: u32, time: Address, left: Address) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::clock_nanosleep(thread, clock, flags, time, left), Restarts::Never) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.socket")]
pub extern "C" fn socket(family: i32, kind: u32, protocol: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::socket(thread, family, kind, protocol))
}

#[unsafe(export_name = "wosix_1.socketpair")]
pub extern "C" fn socketpair(family: i32, kind: u32, protocol: i32, fds: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::socketpair(thread, family, kind, protocol, fds))
}

#[unsafe(export_name = "wosix_1.bind")]
pub extern "C" fn bind(fd: i32, address: Address, len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::bind(thread, fd, address, len))
}

#[unsafe(export_name = "wosix_1.listen")]
pub extern "C" fn listen(fd: i32, backlog: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::listen(thread, fd, backlog))
}

#[unsafe(export_name = "wosix_1.accept4")]
pub extern "C" fn accept4(fd: i32, address: Address, len: Address, flags: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::accept4(thread, fd, address, len, flags), Restarts::IfWanted) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.connect")]
pub extern "C" fn connect(fd: i32, address: Address, len: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::connect(thread, fd, address, len), Restarts::IfWanted) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.sendmsg")]
pub extern "C" fn sendmsg(fd: i32, message: Address, flags: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::sendmsg(thread, fd, message, flags), Restarts::IfWanted) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.recvmsg")]
pub extern "C" fn recvmsg(fd: i32, message: Address, flags: u32) -> i32 {
    loop {
        let thread = enter();
        if let Some(reply) = leave_or_repeat(thread, calls::recvmsg(thread, fd, message, flags), Restarts::IfWanted) {
            return reply;
        }
    }
}

#[unsafe(export_name = "wosix_1.shutdown")]
pub extern "C" fn shutdown(fd: i32, how: i32) -> i32 {
    let thread = enter();
    leave(thread, calls::shutdown(thread, fd, how))
}

#[unsafe(export_name = "wosix_1.getsockopt")]
pub extern "C" fn getsockopt(fd: i32, level: i32, option: i32, value: Address, len: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::getsockopt(thread, fd, level, option, value, len))
}

#[unsafe(export_name = "wosix_1.setsockopt")]
pub extern "C" fn setsockopt(fd: i32, level: i32, option: i32, value: Address, len: u32) -> i32 {
    let thread = enter();
    leave(thread, calls::setsockopt(thread, fd, level, option, value, len))
}

#[unsafe(export_name = "wosix_1.getsockname")]
pub extern "C" fn getsockname(fd: i32, address: Address, len: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::getsockname(thread, fd, address, len))
}

#[unsafe(export_name = "wosix_1.getpeername")]
pub extern "C" fn getpeername(fd: i32, address: Address, len: Address) -> i32 {
    let thread = enter();
    leave(thread, calls::getpeername(thread, fd, address, len))
}
