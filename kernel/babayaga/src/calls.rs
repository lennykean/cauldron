//! Every wosix call, in one place. entry.rs calls these.
//!
//! They must not be inlined. entry.rs first checks that the thread may still use
//! the kernel's memory, and a function's stack frame is part of that memory.

use crate::abi::*;
use crate::clock::Clock;
use crate::files::OpenHow;
use crate::mounts::Location;
use crate::names::{self, Existing, Path};
use crate::process::{Process, Report, WEXITED, Which};
use crate::program::{Address, Input, Output};
use crate::signals::Action;
use crate::sockets::{self, Words};
use crate::terminal::Terminal;
use crate::thread::{Thread, current};
use crate::{Error, Result, alarms, files, host, process, reply, terminal, waiting};

/// Turns nothing into 0.
fn done(result: Result<()>) -> i32 {
    reply(result.map(|()| 0))
}

fn count(result: Result<u32>) -> i32 {
    reply(result.map(|count| count as i32))
}

/// A path from the program's memory.
struct Text([u8; PATH_MAX as usize]);

impl Text {
    fn new() -> Self {
        Self([0; PATH_MAX as usize])
    }

    fn read(&mut self, dirfd: i32, text: Address, len: u32) -> Result<Path<'_>> {
        Ok(Path { dirfd, text: Ok(process::read_path(text, len, &mut self.0)?) })
    }
}

/// Reads a path and finds its file. Only the flags in `known` are allowed.
fn find(who: &Process, dirfd: i32, text: Address, len: u32, flags: u32, known: u32) -> Result<Location> {
    names::check_flags(flags, known)?;
    names::find(who, Text::new().read(dirfd, text, len)?, flags)
}

// --- Processes ------------------------------------------------------------------

#[inline(never)]
pub fn spawn(thread: &'static Thread, options: Address, options_size: u32) -> i32 {
    reply(process::spawn(thread, options, options_size))
}

/// Returns the number of the child if the program belongs to one after `vfork`.
#[inline(never)]
pub fn exec(thread: &'static Thread, options: Address, options_size: u32) -> i32 {
    reply(process::exec_with_options(thread, options, options_size).map(|child| child as i32))
}

#[inline(never)]
pub fn vfork(thread: &'static Thread) -> i32 {
    done(process::vfork(thread))
}

#[inline(never)]
pub fn fork(thread: &'static Thread, state: Address, ranges: Address, count: u32) -> i32 {
    reply(process::fork(thread, state, ranges, count))
}

/// Only returns after `vfork`.
#[inline(never)]
pub fn exit(thread: &'static Thread, status: i32) {
    process::exit(thread, status);
}

#[inline(never)]
pub fn wait(thread: &'static Thread, pid: i32, status: Address, options: u32) -> i32 {
    let wait = || {
        if options & !(WNOHANG | WUNTRACED | WCONTINUED) != 0 {
            return Err(Error(EINVAL));
        }
        let which = Which::from_number(thread.process(), pid);
        let tell = |report: &Report| status.write_optional(&report.status);
        let report = process::wait(thread, which, options | WEXITED, tell)?;
        Ok(report.map_or(0, |report| report.pid))
    };
    reply(wait())
}

#[inline(never)]
pub fn getargs(thread: &'static Thread, buf: Address, len: u32) -> i32 {
    let args = thread.process().args.lock();
    let args = args.bytes();
    let copied = if (len as usize) < args.len() { Ok(()) } else { buf.write_bytes(args) };
    reply(copied.map(|()| args.len() as i32))
}

/// Does not enter the kernel. Even if the thread was condemned in the meantime,
/// it can only get a wrong number, and it cannot do anything with it.
#[inline(always)]
pub fn getpid() -> i32 {
    current().pid.get()
}

#[inline(never)]
pub fn getppid(thread: &'static Thread) -> i32 {
    process::parent_of(thread.process())
}

#[inline(never)]
pub fn getpgid(thread: &'static Thread, pid: i32) -> i32 {
    reply(process::group_of(thread.process(), pid))
}

#[inline(never)]
pub fn setpgid(thread: &'static Thread, pid: i32, group: i32) -> i32 {
    done(process::set_group(thread.process(), pid, group))
}

#[inline(never)]
pub fn setsid(thread: &'static Thread) -> i32 {
    reply(process::start_session(thread.process()))
}

// --- Users ------------------------------------------------------------------------

#[inline(never)]
pub fn getuid(thread: &'static Thread) -> i32 {
    thread.process().user.get().uid as i32
}

#[inline(never)]
pub fn geteuid(thread: &'static Thread) -> i32 {
    thread.process().user.get().euid as i32
}

#[inline(never)]
pub fn getgid(thread: &'static Thread) -> i32 {
    thread.process().user.get().gid as i32
}

#[inline(never)]
pub fn getegid(thread: &'static Thread) -> i32 {
    thread.process().user.get().egid as i32
}

#[inline(never)]
pub fn getgroups(thread: &'static Thread, limit: u32, groups: Address) -> i32 {
    let user = thread.process().user.get();
    let list = user.groups();
    let copied = match limit as usize {
        0 => Ok(()),
        limit if limit < list.len() => Err(Error(EINVAL)),
        _ => list.iter().enumerate().try_for_each(|(index, id)| groups.add(index as u32 * 4).write(id)),
    };
    reply(copied.map(|()| list.len() as i32))
}

// --- Signals ----------------------------------------------------------------------

#[inline(never)]
pub fn kill(thread: &'static Thread, pid: i32, sig: i32) -> i32 {
    done(process::kill(thread.process(), pid, sig))
}

#[inline(never)]
pub fn sigaction(thread: &'static Thread, sig: i32, action: Address, old: Address) -> i32 {
    let change = || {
        let new = action.read_optional::<Sigaction>()?.map(|new| Action {
            handler: new.handler as u64,
            flags: new.flags as u64,
            restorer: 0,
            mask: new.mask,
        });
        let previous = process::change_action(thread.process(), sig, new)?;
        old.write_optional(&Sigaction {
            handler: previous.handler as u32,
            flags: previous.flags as u32,
            mask: previous.mask,
        })
    };
    done(change())
}

#[inline(never)]
pub fn sigprocmask(thread: &'static Thread, how: i32, set: Address, old: Address) -> i32 {
    let change = || {
        let set = set.read_optional::<u64>()?;
        if set.is_some() && !matches!(how, SIG_BLOCK | SIG_UNBLOCK | SIG_SETMASK) {
            return Err(Error(EINVAL));
        }
        let previous = thread.blocked();
        if let Some(set) = set {
            thread.block(match how {
                SIG_BLOCK => previous | set,
                SIG_UNBLOCK => previous & !set,
                _ => set,
            });
        }
        old.write_optional(&previous)
    };
    done(change())
}

#[inline(never)]
pub fn sigsuspend(thread: &'static Thread, mask: u64) -> i32 {
    reply(waiting::wait_for_signal(thread, mask))
}

#[inline(never)]
pub fn alarm(thread: &'static Thread, after: i64, every: i64) -> i64 {
    let set = || {
        if after < 0 || every < 0 {
            return Err(Error(EINVAL));
        }
        let mut table = process::lock();
        let alarm = alarms::find_or_add(thread.process(), alarms::REAL, Clock::Monotonic, SIGALRM)?;
        Ok(alarm.set(&mut table, after, false, every).left())
    };
    set().unwrap_or_else(|error| -error.0 as i64)
}

// --- Open files -------------------------------------------------------------------

#[inline(never)]
pub fn openat(thread: &'static Thread, dirfd: i32, path: Address, path_len: u32, flags: u32, mode: u32) -> i32 {
    let known = O_ACCMODE | O_CREAT | O_EXCL | O_NOCTTY | O_TRUNC | O_APPEND | O_NONBLOCK;
    let how = OpenHow { flags: flags & (known | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC), mode, rules: 0 };
    let open = || {
        if flags & O_ACCMODE == O_ACCMODE {
            return Err(Error(EINVAL));
        }
        let mut text = Text::new();
        let path = text.read(dirfd, path, path_len)?;
        thread.process().open(dirfd, path.text?, how)
    };
    reply(open())
}

#[inline(never)]
pub fn close(thread: &'static Thread, fd: i32) -> i32 {
    done(thread.process().files.close(fd))
}

#[inline(never)]
pub fn read(thread: &'static Thread, fd: i32, buf: Address, len: u32) -> i32 {
    let mut to = Output::to_program(buf, len.min(files::MAX_TRANSFER));
    let result = thread.process().files.get(fd).and_then(|file| file.read(&mut to));
    count(result.map(|()| to.written()))
}

#[inline(never)]
pub fn write(thread: &'static Thread, fd: i32, buf: Address, len: u32) -> i32 {
    let mut from = Input::from_program(buf, len.min(files::MAX_TRANSFER));
    let file = thread.process().files.get(fd);
    count(file.and_then(|file| files::write(thread, &file, file.flags(), &mut from)))
}

#[inline(never)]
pub fn pread(thread: &'static Thread, fd: i32, buf: Address, len: u32, position: i64) -> i32 {
    let mut to = Output::to_program(buf, len.min(files::MAX_TRANSFER));
    let read = || {
        let file = thread.process().files.get(fd)?;
        file.read_at(u64::try_from(position).map_err(|_| Error(EINVAL))?, file.flags(), &mut to)
    };
    let result = { read }();
    count(result.map(|()| to.written()))
}

#[inline(never)]
pub fn pwrite(thread: &'static Thread, fd: i32, buf: Address, len: u32, position: i64) -> i32 {
    let mut from = Input::from_program(buf, len.min(files::MAX_TRANSFER));
    let process = thread.process();
    let write = || {
        let file = process.files.get(fd)?;
        let position = u64::try_from(position).map_err(|_| Error(EINVAL))?;
        file.write_at(process, position, file.flags(), &mut from)
    };
    let result = { write }();
    count(result.map(|()| from.taken()))
}

#[inline(never)]
pub fn lseek(thread: &'static Thread, fd: i32, offset: i64, whence: i32) -> i64 {
    let is_known = (SEEK_SET..=SEEK_END).contains(&whence);
    let whence = if is_known { whence } else { -1 };
    let file = thread.process().files.get(fd);
    file.and_then(|file| file.seek(offset, whence)).unwrap_or_else(|error| -error.0 as i64)
}

#[inline(never)]
pub fn ftruncate(thread: &'static Thread, fd: i32, size: i64) -> i32 {
    let process = thread.process();
    done(process.files.get(fd).and_then(|file| file.truncate(process, size)))
}

#[inline(never)]
pub fn fsync(thread: &'static Thread, fd: i32) -> i32 {
    done(thread.process().files.get(fd).and_then(|file| file.sync()))
}

#[inline(never)]
pub fn dup(thread: &'static Thread, fd: i32) -> i32 {
    reply(thread.process().files.duplicate_from(fd, 0, false))
}

#[inline(never)]
pub fn dup3(thread: &'static Thread, fd: i32, new_fd: i32, flags: u32) -> i32 {
    if fd == new_fd || flags & !O_CLOEXEC != 0 {
        return -EINVAL;
    }
    reply(thread.process().files.duplicate(fd, new_fd, flags & O_CLOEXEC != 0).map(|()| new_fd))
}

#[inline(never)]
pub fn fcntl(thread: &'static Thread, fd: i32, command: i32, argument: i32) -> i32 {
    let files = &thread.process().files;
    let flags = |mask| files.get(fd).map(|file| file.flags() & mask);
    reply(match command {
        F_DUPFD | F_DUPFD_CLOEXEC => files.duplicate_from(fd, argument, command == F_DUPFD_CLOEXEC),
        F_GETFD => files.closes_on_exec(fd).map(i32::from),
        F_SETFD => files.set_close_on_exec(fd, argument & FD_CLOEXEC != 0).map(|()| 0),
        F_GETFL => flags(O_ACCMODE | O_APPEND | O_NONBLOCK | O_DIRECTORY).map(|flags| flags as i32),
        F_SETFL => files
            .get(fd)
            .and_then(|file| file.change_flags(argument as u32 & (O_APPEND | O_NONBLOCK)))
            .map(|()| 0),
        _ => Err(Error(EINVAL)),
    })
}

#[inline(never)]
pub fn pipe2(thread: &'static Thread, fds: Address, flags: u32) -> i32 {
    if flags & !(O_CLOEXEC | O_NONBLOCK) != 0 {
        return -EINVAL;
    }
    let files = &thread.process().files;
    let result = files.create_pipe(flags).and_then(|numbers| {
        fds.write(&numbers).inspect_err(|_| {
            for fd in numbers {
                let _ = files.close(fd);
            }
        })
    });
    done(result)
}

#[inline(never)]
pub fn poll(thread: &'static Thread, fds: Address, count: u32, timeout: Address, mask: Address) -> i32 {
    let poll = || {
        let timeout = timeout.read_optional::<Timespec>()?.map(|timeout| timeout.nanoseconds()).transpose()?;
        waiting::poll(thread, fds, count as usize, timeout, mask.read_optional()?)
    };
    reply(poll())
}

// --- File system ------------------------------------------------------------------

#[inline(never)]
pub fn fstat(thread: &'static Thread, fd: i32, stat: Address) -> i32 {
    let describe = || {
        let file = thread.process().files.get(fd)?;
        stat.write(&names::describe(&file.attributes()?, &file.file))
    };
    done(describe())
}

#[inline(never)]
pub fn fstatat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    stat: Address,
    flags: u32,
) -> i32 {
    let describe = || {
        let file = find(thread.process(), dirfd, text, path_len, flags, AT_SYMLINK_NOFOLLOW)?;
        stat.write(&names::describe(&file.attributes(file.node)?, &file))
    };
    done(describe())
}

#[inline(never)]
pub fn faccessat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    access: i32,
    flags: u32,
) -> i32 {
    let check = || {
        if access & !(R_OK | W_OK | X_OK) != 0 {
            return Err(Error(EINVAL));
        }
        names::check_flags(flags, AT_EACCESS | AT_SYMLINK_NOFOLLOW)?;
        names::check_access(thread.process(), Text::new().read(dirfd, text, path_len)?, access, flags)
    };
    done(check())
}

#[inline(never)]
pub fn getdents(thread: &'static Thread, fd: i32, buf: Address, len: u32) -> i32 {
    let process = thread.process();
    count(process.files.get(fd).and_then(|file| file.list(&process.root(&file.file), buf, len)))
}

#[inline(never)]
pub fn mkdirat(thread: &'static Thread, dirfd: i32, text: Address, path_len: u32, mode: u32) -> i32 {
    let mut buffer = Text::new();
    let path = buffer.read(dirfd, text, path_len);
    done(path.and_then(|path| names::create_directory(thread.process(), path, mode)))
}

#[inline(never)]
pub fn unlinkat(thread: &'static Thread, dirfd: i32, text: Address, path_len: u32, flags: u32) -> i32 {
    let mut buffer = Text::new();
    done(buffer.read(dirfd, text, path_len).and_then(|path| names::remove(thread.process(), path, flags)))
}

#[inline(never)]
pub fn renameat(
    thread: &'static Thread,
    from_dirfd: i32,
    from: Address,
    from_len: u32,
    to_dirfd: i32,
    to: Address,
    to_len: u32,
) -> i32 {
    let rename = || {
        let mut buffers = [Text::new(), Text::new()];
        let [first, second] = &mut buffers;
        let (from, to) = (first.read(from_dirfd, from, from_len)?, second.read(to_dirfd, to, to_len)?);
        names::rename(thread.process(), from, to, Existing::Replace)
    };
    done(rename())
}

#[allow(clippy::too_many_arguments)] // The call has that many.
#[inline(never)]
pub fn linkat(
    thread: &'static Thread,
    from_dirfd: i32,
    from: Address,
    from_len: u32,
    to_dirfd: i32,
    to: Address,
    to_len: u32,
    flags: u32,
) -> i32 {
    let link = || {
        let mut buffers = [Text::new(), Text::new()];
        let [first, second] = &mut buffers;
        let (from, to) = (first.read(from_dirfd, from, from_len)?, second.read(to_dirfd, to, to_len)?);
        names::link(thread.process(), from, to, flags)
    };
    done(link())
}

#[inline(never)]
pub fn symlinkat(
    thread: &'static Thread,
    target: Address,
    target_len: u32,
    dirfd: i32,
    text: Address,
    path_len: u32,
) -> i32 {
    let create = || {
        let mut buffers = [Text::new(), Text::new()];
        let [first, second] = &mut buffers;
        let target = first.read(dirfd, target, target_len)?;
        names::create_symlink(thread.process(), target.text?, second.read(dirfd, text, path_len)?)
    };
    done(create())
}

#[inline(never)]
pub fn readlinkat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    buf: Address,
    len: u32,
) -> i32 {
    let file = find(thread.process(), dirfd, text, path_len, AT_SYMLINK_NOFOLLOW, AT_SYMLINK_NOFOLLOW);
    count(file.and_then(|file| names::read_link(&file, buf, len)))
}

#[inline(never)]
pub fn fchmodat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    mode: u32,
    flags: u32,
) -> i32 {
    let file = find(thread.process(), dirfd, text, path_len, flags, AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH);
    done(file.and_then(|file| names::change_mode(thread.process(), &file, mode)))
}

#[inline(never)]
pub fn fchownat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    uid: u32,
    gid: u32,
    flags: u32,
) -> i32 {
    let file = find(thread.process(), dirfd, text, path_len, flags, AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH);
    done(file.and_then(|file| names::change_owner(thread.process(), &file, uid, gid)))
}

#[inline(never)]
pub fn utimensat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    times: Address,
    flags: u32,
) -> i32 {
    let known = AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH;
    let find = || find(thread.process(), dirfd, text, path_len, flags, known);
    let change = || {
        names::check_flags(flags, known)?;
        names::change_times(thread.process(), times.read_optional()?, find)
    };
    done(change())
}

#[inline(never)]
pub fn chdir(thread: &'static Thread, path: Address, path_len: u32) -> i32 {
    let mut buffer = [0; PATH_MAX as usize];
    let path = process::read_path(path, path_len, &mut buffer);
    done(path.and_then(|path| process::change_directory(thread.process(), path)))
}

#[inline(never)]
pub fn fchdir(thread: &'static Thread, fd: i32) -> i32 {
    done(process::change_to_open_directory(thread.process(), fd))
}

#[inline(never)]
pub fn getcwd(thread: &'static Thread, buf: Address, len: u32) -> i32 {
    let get = || {
        let mut buffer = [0; PATH_MAX as usize];
        let process = thread.process();
        let directory = &process.directory().file.clone();
        let root = process.root(directory);
        let (start, is_below) = directory.path(&root, &mut buffer, PATH_MAX as usize)?;
        if !is_below {
            // It is outside of `/`, so it has no path. C libraries on Linux say it like this too.
            return Err(Error(ENOENT));
        }
        let path = &buffer[start..];
        if path.len() > len as usize {
            return Err(Error(ERANGE));
        }
        buf.write_bytes(path)?;
        Ok(path.len() as i32)
    };
    reply(get())
}

#[inline(never)]
pub fn mknodat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    mode: u32,
    device: u64,
) -> i32 {
    let mut buffer = Text::new();
    let path = buffer.read(dirfd, text, path_len);
    done(path.and_then(|path| names::create_node(thread.process(), path, mode, device)))
}

#[inline(never)]
pub fn statvfsat(
    thread: &'static Thread,
    dirfd: i32,
    text: Address,
    path_len: u32,
    result: Address,
    flags: u32,
) -> i32 {
    let file = find(thread.process(), dirfd, text, path_len, flags, AT_EMPTY_PATH);
    done(file.and_then(|file| result.write(&names::describe_storage(&file))))
}

#[inline(never)]
pub fn umask(thread: &'static Thread, mask: u32) -> i32 {
    thread.process().umask.replace(mask & 0o777) as i32
}

// --- Terminals --------------------------------------------------------------------

/// Calls `act` with the terminal behind a file, and whether that is its master.
fn terminal<T>(
    thread: &'static Thread,
    fd: i32,
    act: impl FnOnce(&'static Terminal, bool) -> Result<T>,
) -> Result<T> {
    let file = thread.process().files.get(fd)?;
    let (terminal, is_master) = terminal::of(&file)?;
    terminal.check_alive(is_master)?;
    act(terminal, is_master)
}

#[inline(never)]
pub fn tcgetattr(thread: &'static Thread, fd: i32, termios: Address) -> i32 {
    done(terminal(thread, fd, |terminal, _| termios.write(&terminal.settings())))
}

#[inline(never)]
pub fn tcsetattr(thread: &'static Thread, fd: i32, action: i32, termios: Address) -> i32 {
    done(terminal(thread, fd, |terminal, is_master| {
        terminal.change_settings_as(is_master, action, termios.read()?)
    }))
}

#[inline(never)]
pub fn tcgetpgrp(thread: &'static Thread, fd: i32) -> i32 {
    reply(terminal(thread, fd, |terminal, is_master| terminal.foreground(is_master)))
}

#[inline(never)]
pub fn tcsetpgrp(thread: &'static Thread, fd: i32, group: i32) -> i32 {
    done(terminal(thread, fd, |terminal, _| terminal.set_foreground(group)))
}

#[inline(never)]
pub fn tcgetwinsize(thread: &'static Thread, fd: i32, size: Address) -> i32 {
    done(terminal(thread, fd, |terminal, _| size.write(&terminal.size())))
}

// --- Time -------------------------------------------------------------------------

#[inline(never)]
pub fn clock_gettime(_thread: &'static Thread, clock: i32, time: Address) -> i32 {
    if clock != CLOCK_REALTIME && clock != CLOCK_MONOTONIC {
        return -EINVAL;
    }
    done(time.write(&Timespec::from_nanoseconds(host::now(clock))))
}

#[inline(never)]
pub fn clock_nanosleep(thread: &'static Thread, clock: i32, flags: u32, time: Address, left: Address) -> i32 {
    done(waiting::sleep(thread, clock, flags, time, left))
}

// --- Sockets ----------------------------------------------------------------------

#[inline(never)]
pub fn socket(thread: &'static Thread, family: i32, kind: u32, protocol: i32) -> i32 {
    reply(sockets::create(thread, family, kind, protocol))
}

#[inline(never)]
pub fn socketpair(thread: &'static Thread, family: i32, kind: u32, protocol: i32, fds: Address) -> i32 {
    done(sockets::create_pair(thread, family, kind, protocol, fds))
}

#[inline(never)]
pub fn bind(thread: &'static Thread, fd: i32, address: Address, len: u32) -> i32 {
    done(sockets::bind(thread, fd, address, len))
}

#[inline(never)]
pub fn listen(thread: &'static Thread, fd: i32, backlog: i32) -> i32 {
    done(sockets::listen(thread, fd, backlog))
}

#[inline(never)]
pub fn accept4(thread: &'static Thread, fd: i32, address: Address, len: Address, flags: u32) -> i32 {
    reply(sockets::accept(thread, fd, address, len, flags))
}

#[inline(never)]
pub fn connect(thread: &'static Thread, fd: i32, address: Address, len: u32) -> i32 {
    done(sockets::connect(thread, fd, address, len))
}

#[inline(never)]
pub fn sendmsg(thread: &'static Thread, fd: i32, message: Address, flags: u32) -> i32 {
    count(sockets::send_message(thread, fd, message, flags, Words::Short))
}

#[inline(never)]
pub fn recvmsg(thread: &'static Thread, fd: i32, message: Address, flags: u32) -> i32 {
    count(sockets::receive_message(thread, fd, message, flags, Words::Short))
}

#[inline(never)]
pub fn shutdown(thread: &'static Thread, fd: i32, how: i32) -> i32 {
    done(sockets::shut_down(thread, fd, how as u32))
}

#[inline(never)]
pub fn getsockopt(
    thread: &'static Thread,
    fd: i32,
    level: i32,
    option: i32,
    value: Address,
    len: Address,
) -> i32 {
    done(sockets::get_option(thread, fd, level, option, value, len))
}

#[inline(never)]
pub fn setsockopt(
    thread: &'static Thread,
    fd: i32,
    level: i32,
    option: i32,
    value: Address,
    len: u32,
) -> i32 {
    done(sockets::set_option(thread, fd, level, option, value, len))
}

#[inline(never)]
pub fn getsockname(thread: &'static Thread, fd: i32, address: Address, len: Address) -> i32 {
    done(sockets::get_own_name(thread, fd, address, len))
}

#[inline(never)]
pub fn getpeername(thread: &'static Thread, fd: i32, address: Address, len: Address) -> i32 {
    done(sockets::get_peer_name(thread, fd, address, len))
}
