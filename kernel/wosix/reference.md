<!-- Generated from wosix.toml by generate.mjs. Do not edit. -->
# wosix call reference

Import module: `wosix_1`. A negative result is an error number.

## Processes

### spawn

`spawn(options, options_size)`

Starts a program in a new process. The new process gets copies of the caller's open files, except those marked O_CLOEXEC, and its current directory, umask, blocked and ignored signals. Then the actions are applied. If the program turns out to be broken after spawn has returned, the new process exits with status 127.

| Parameter | Type |  |
|---|---|---|
| `options` | pointer to `spawn_options` | read by the kernel |
| `options_size` | `size` |  |

**Returns** the new process. **Errors:** `E2BIG` `EACCES` `EAGAIN` `EBADF` `EFAULT` `EINVAL` `ELOOP` `EMFILE` `ENAMETOOLONG` `ENOENT` `ENOEXEC` `ENOMEM` `ENOTDIR` `ENOTTY` `EPERM`

### exec

`exec(options, options_size)`

Replaces the program of this process. Takes the same options as spawn, but only the path, the arguments and the environment may be used. Files marked O_CLOEXEC are closed, and signals with a handler go back to their default. After `vfork`, it also returns if it succeeds, see there.

| Parameter | Type |  |
|---|---|---|
| `options` | pointer to `spawn_options` | read by the kernel |
| `options_size` | `size` |  |

Only returns if it fails. **Errors:** `E2BIG` `EACCES` `EAGAIN` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOEXEC` `ENOMEM` `ENOTDIR`

### exit

`exit(status)`

Ends the process. The parent sees the lowest 8 bits of the status. Only returns after `vfork`.

| Parameter | Type |  |
|---|---|---|
| `status` | `i32` |  |

Does not return.

### vfork

`vfork()`

Creates a new process with copies of the same things as `spawn`, and with the same signal handlers. The calling thread goes on as this new process, in the same memory, until it calls `exec` or `exit`. Then the program runs elsewhere, or the new process has ended, and the thread belongs to the caller of `vfork` again: `exec` returns the number of the new process, and `exit` returns as well. Until then, the new process gets no signals. It can call `vfork` itself.

**Returns** 0, as the new process. **Can wait.** Continues after every handler. **Errors:** `EAGAIN` `ENOMEM`

### fork

`fork(state, ranges, count)`

Copies the process. The new process starts with a new instance of the program. Then it gets a copy of these ranges of the memory, and calls the export `wosix_forked` with `state` instead of `_start`. A program that wants to go on where it was has to save its stack in memory before, because wasm hides the real one. The C library does that, see libc/port/src/process/wasm32/wosix_fork.c.

| Parameter | Type |  |
|---|---|---|
| `state` | pointer to `byte` | read by the kernel |
| `ranges` | pointer to `range` | read by the kernel |
| `count` | `u32` |  |

**Returns** the new process. **Can wait.** Continues after every handler. **Errors:** `EAGAIN` `EFAULT` `EINVAL` `ENOMEM`

### wait

`wait(pid, status, options)`

Waits for a child to end. pid is a process, -1 for any child, 0 for any child in the caller's process group, or minus a group number. The status has Linux's layout: the exit status in bits 8 to 15, or the signal that ended the process in bits 0 to 6.

| Parameter | Type |  |
|---|---|---|
| `pid` | `pid` |  |
| `status` | pointer to `i32` | written by the kernel, or null |
| `options` | `flags` |  |

**Returns** the process that ended, or 0 with WNOHANG if none has. **Can wait.** Continues after a handler with `SA_RESTART`. **Errors:** `ECHILD` `EFAULT` `EINTR` `EINVAL`

### getargs

`getargs(buf, len)`

Copies the program's arguments and environment, in the layout that starts with args_header. If the buffer is too small, nothing is copied. Call it with a length of 0 to learn the size. POSIX has no such call: there, exec puts the arguments in the new program's memory, which a wasm kernel cannot do because only the program knows where it has room.

| Parameter | Type |  |
|---|---|---|
| `buf` | pointer to `byte` | written by the kernel |
| `len` | `size` |  |

**Returns** the size of the whole block. **Errors:** `EFAULT`

### getpid

`getpid()`

Cannot fail.

**Returns** the caller's process number.

### getppid

`getppid()`

Cannot fail.

**Returns** the parent's process number, or 0 for process 1.

### getpgid

`getpgid(pid)`

Returns the group of a process, or of the caller with 0.

| Parameter | Type |  |
|---|---|---|
| `pid` | `pid` |  |

**Returns** the process group. **Errors:** `ESRCH`

### setpgid

`setpgid(pid, group)`

Moves the caller (pid 0) or one of its children to a process group in the same session. Group 0 stands for a new group with the number of that process.

| Parameter | Type |  |
|---|---|---|
| `pid` | `pid` |  |
| `group` | `pid` |  |

**Returns** 0. **Errors:** `EACCES` `EINVAL` `EPERM` `ESRCH`

### setsid

`setsid()`

Starts a new session without a terminal. Fails if the caller already leads a process group.

**Returns** the new session, which is also the new process group. **Errors:** `EPERM`

## Users

### getuid

`getuid()`

Cannot fail.

**Returns** the user.

### geteuid

`geteuid()`

Cannot fail.

**Returns** the user whose permissions count.

### getgid

`getgid()`

Cannot fail.

**Returns** the group.

### getegid

`getegid()`

Cannot fail.

**Returns** the group whose permissions count.

### getgroups

`getgroups(count, groups)`

Lists the groups of the user besides the main one. With a count of 0, it only returns the number.

| Parameter | Type |  |
|---|---|---|
| `count` | `u32` |  |
| `groups` | pointer to `user` | written by the kernel |

**Returns** how many other groups the user is in. **Errors:** `EFAULT` `EINVAL`

## Signals

### kill

`kill(pid, sig)`

Sends a signal to a process, to the caller's process group (pid 0), to every process except process 1 and the caller (-1), or to a process group (minus the group number). Signal 0 only checks that the target exists. Process 1 only receives signals that it has a handler for, as in a Linux container.

| Parameter | Type |  |
|---|---|---|
| `pid` | `pid` |  |
| `sig` | `signal` |  |

**Returns** 0. **Errors:** `EINVAL` `EPERM` `ESRCH`

### sigaction

`sigaction(sig, action, old)`

Changes what the program does with a signal, and reports what it did before. A handler runs at the end of a call, or at a check-in. The kernel then calls the program's export `wosix_signal` with the handler, the signal, its flags, and four numbers for siginfo_t: code, process, user and status.

| Parameter | Type |  |
|---|---|---|
| `sig` | `signal` |  |
| `action` | pointer to `sigaction` | read by the kernel, or null |
| `old` | pointer to `sigaction` | written by the kernel, or null |

**Returns** 0. **Errors:** `EFAULT` `EINVAL`

### sigprocmask

`sigprocmask(how, set, old)`

Changes which signals are blocked. A blocked signal waits until it is no longer blocked.

| Parameter | Type |  |
|---|---|---|
| `how` | `i32` |  |
| `set` | pointer to `signals` | read by the kernel, or null |
| `old` | pointer to `signals` | written by the kernel, or null |

**Returns** 0. **Errors:** `EFAULT` `EINVAL`

### sigsuspend

`sigsuspend(mask)`

Blocks exactly these signals, waits until a handler has run, and then blocks the same signals as before.

| Parameter | Type |  |
|---|---|---|
| `mask` | `signals` |  |

**Returns** only an error. **Can wait.** **Errors:** `EINTR`

### alarm

`alarm(after, every)`

Sends SIGALRM to the process after this many nanoseconds. If `every` is not 0, the signal comes again each time after that many more. A process has one alarm: a new one takes the place of the old one, and 0 turns it off.

| Parameter | Type |  |
|---|---|---|
| `after` | `i64` |  |
| `every` | `i64` |  |

**Returns** how many nanoseconds the previous alarm had left, or 0. **Errors:** `EINVAL` `ENOMEM`

## Open files

### openat

`openat(dirfd, path, path_len, flags, mode)`

Opens a file. With O_CREAT it is created with this mode, minus the umask.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `flags` | `flags` |  |
| `mode` | `mode` |  |

**Returns** the open file number. **Errors:** `EACCES` `EBADF` `EEXIST` `EFAULT` `EINVAL` `EISDIR` `ELOOP` `EMFILE` `ENAMETOOLONG` `ENOENT` `ENOMEM` `ENOTDIR` `ENXIO` `EROFS`

### close

`close(fd)`

Closes an open file number.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |

**Returns** 0. **Errors:** `EBADF`

### read

`read(fd, buf, len)`

Reads from an open file. Waits until there is something to read, unless the file has O_NONBLOCK.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `buf` | pointer to `byte` | written by the kernel |
| `len` | `size` |  |

**Returns** the number of bytes, or 0 at the end. **Can wait.** Continues after a handler with `SA_RESTART`. **Errors:** `EAGAIN` `EBADF` `EFAULT` `EINTR` `EIO` `EISDIR`

### write

`write(fd, buf, len)`

Writes to an open file. A pipe takes up to PIPE_BUF bytes in one piece. Writing to a pipe that nobody can read from fails with EPIPE and sends SIGPIPE.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `buf` | pointer to `byte` | read by the kernel |
| `len` | `size` |  |

**Returns** the number of bytes. **Can wait.** Continues after a handler with `SA_RESTART`. **Errors:** `EAGAIN` `EBADF` `EFAULT` `EFBIG` `EINTR` `EIO` `ENOMEM` `ENOSPC` `EPIPE`

### pread

`pread(fd, buf, len, position)`

Reads from a position in a file, and does not move the file's own position.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `buf` | pointer to `byte` | written by the kernel |
| `len` | `size` |  |
| `position` | `i64` |  |

**Returns** the number of bytes, or 0 at the end. **Errors:** `EBADF` `EFAULT` `EINVAL` `EIO` `EISDIR` `ESPIPE`

### pwrite

`pwrite(fd, buf, len, position)`

Writes to a position in a file, and does not move the file's own position.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `buf` | pointer to `byte` | read by the kernel |
| `len` | `size` |  |
| `position` | `i64` |  |

**Returns** the number of bytes. **Errors:** `EBADF` `EFAULT` `EFBIG` `EINVAL` `EIO` `ENOMEM` `ENOSPC` `ESPIPE`

### lseek

`lseek(fd, offset, whence)`

Moves the position of an open file: SEEK_SET, SEEK_CUR or SEEK_END. In a directory, only to 0 or to a `next` from getdents.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `offset` | `i64` |  |
| `whence` | `i32` |  |

**Returns** the new position. **Errors:** `EBADF` `EINVAL` `ESPIPE`

### ftruncate

`ftruncate(fd, size)`

Makes a file shorter or longer. New space is filled with zeros.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `size` | `i64` |  |

**Returns** 0. **Errors:** `EBADF` `EFBIG` `EINVAL`

### fsync

`fsync(fd)`

Returns once everything written to the file is safe.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |

**Returns** 0. **Errors:** `EBADF` `EINVAL` `EIO`

### dup

`dup(fd)`

Gives an open file a second number, the lowest that is free.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |

**Returns** the new number. **Errors:** `EBADF` `EMFILE`

### dup3

`dup3(fd, new_fd, flags)`

Makes new_fd refer to the same open file as fd, and closes what new_fd was before. Flag: O_CLOEXEC.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `new_fd` | `fd` |  |
| `flags` | `flags` |  |

**Returns** new_fd. **Errors:** `EBADF` `EINVAL`

### fcntl

`fcntl(fd, command, argument)`

Works on an open file: F_DUPFD and F_DUPFD_CLOEXEC copy it to a number that is at least the argument, F_GETFD and F_SETFD read and set FD_CLOEXEC, F_GETFL and F_SETFL read and set its flags. Of those, only O_APPEND and O_NONBLOCK change.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `command` | `i32` |  |
| `argument` | `i32` |  |

**Returns** depends on the command. **Errors:** `EBADF` `EINVAL` `EMFILE`

### pipe2

`pipe2(fds, flags)`

Creates a pipe. fds[0] is the reading end and fds[1] the writing end. Flags: O_CLOEXEC, O_NONBLOCK.

| Parameter | Type |  |
|---|---|---|
| `fds` | pointer to 2 × `fd` | written by the kernel |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EFAULT` `EINVAL` `EMFILE` `ENOMEM`

### poll

`poll(fds, count, timeout, mask)`

Waits until one of several open files is ready. Without a timeout it waits forever. With a mask, exactly those signals are blocked while it waits. This is POSIX's ppoll. The C library builds poll, select and pselect on it.

| Parameter | Type |  |
|---|---|---|
| `fds` | pointer to `pollfd` | read and written by the kernel |
| `count` | `u32` |  |
| `timeout` | pointer to `timespec` | read by the kernel, or null |
| `mask` | pointer to `signals` | read by the kernel, or null |

**Returns** how many files have something to report, or 0 when the time is up. **Can wait.** **Errors:** `EFAULT` `EINTR` `EINVAL`

## File system

### fstat

`fstat(fd, stat)`

Describes an open file.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `stat` | pointer to `stat` | written by the kernel |

**Returns** 0. **Errors:** `EBADF` `EFAULT`

### fstatat

`fstatat(dirfd, path, path_len, stat, flags)`

Describes a file. Flag: AT_SYMLINK_NOFOLLOW.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `stat` | pointer to `stat` | written by the kernel |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR`

### faccessat

`faccessat(dirfd, path, path_len, access, flags)`

Checks whether the caller may read (R_OK), write (W_OK) or run (X_OK) a file. Flags: AT_EACCESS, AT_SYMLINK_NOFOLLOW.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `access` | `i32` |  |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `EROFS`

### getdents

`getdents(fd, buf, len)`

Reads the next entries of an open directory, each one a directory_entry.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `buf` | pointer to `byte` | written by the kernel |
| `len` | `size` |  |

**Returns** the number of bytes, or 0 at the end. **Errors:** `EBADF` `EFAULT` `EINVAL` `ENOTDIR`

### mkdirat

`mkdirat(dirfd, path, path_len, mode)`

Creates a directory with this mode, minus the umask.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `mode` | `mode` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EEXIST` `EFAULT` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOMEM` `ENOTDIR` `EROFS`

### unlinkat

`unlinkat(dirfd, path, path_len, flags)`

Removes a name of a file, or an empty directory with AT_REMOVEDIR. An open file can still be used.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EBUSY` `EFAULT` `EINVAL` `EISDIR` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `ENOTEMPTY` `EPERM` `EROFS`

### renameat

`renameat(from_dirfd, from, from_len, to_dirfd, to, to_len)`

Gives a file another name, in the same file system. Replaces what had that name before, in one step.

| Parameter | Type |  |
|---|---|---|
| `from_dirfd` | `fd` |  |
| `from` | pointer to `byte` | read by the kernel |
| `from_len` | `size` |  |
| `to_dirfd` | `fd` |  |
| `to` | pointer to `byte` | read by the kernel |
| `to_len` | `size` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EBUSY` `EFAULT` `EINVAL` `EISDIR` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `ENOTEMPTY` `EROFS` `EXDEV`

### linkat

`linkat(from_dirfd, from, from_len, to_dirfd, to, to_len, flags)`

Gives a file one more name. Flag: AT_SYMLINK_FOLLOW, to link to the target of a symlink and not to the symlink.

| Parameter | Type |  |
|---|---|---|
| `from_dirfd` | `fd` |  |
| `from` | pointer to `byte` | read by the kernel |
| `from_len` | `size` |  |
| `to_dirfd` | `fd` |  |
| `to` | pointer to `byte` | read by the kernel |
| `to_len` | `size` |  |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EEXIST` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `EPERM` `EROFS` `EXDEV`

### symlinkat

`symlinkat(target, target_len, dirfd, path, path_len)`

Creates a symlink. The target does not have to exist.

| Parameter | Type |  |
|---|---|---|
| `target` | pointer to `byte` | read by the kernel |
| `target_len` | `size` |  |
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EEXIST` `EFAULT` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `EROFS`

### readlinkat

`readlinkat(dirfd, path, path_len, buf, len)`

Reads the target of a symlink. There is no zero byte at the end.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `buf` | pointer to `byte` | written by the kernel |
| `len` | `size` |  |

**Returns** the number of bytes. If the target is longer, the rest is lost. **Errors:** `EACCES` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR`

### fchmodat

`fchmodat(dirfd, path, path_len, mode, flags)`

Changes a file's permissions. Flags: AT_SYMLINK_NOFOLLOW, and AT_EMPTY_PATH for dirfd itself.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `mode` | `mode` |  |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `EOPNOTSUPP` `EPERM` `EROFS`

### fchownat

`fchownat(dirfd, path, path_len, uid, gid, flags)`

Changes a file's owner and group. -1 leaves one as it is. Flags: AT_SYMLINK_NOFOLLOW, and AT_EMPTY_PATH for dirfd itself.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `uid` | `user` |  |
| `gid` | `user` |  |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `EPERM` `EROFS`

### utimensat

`utimensat(dirfd, path, path_len, times, flags)`

Sets when a file was last read and changed. Without times, both become the current time. nsec can be UTIME_NOW or UTIME_OMIT. Flags: AT_SYMLINK_NOFOLLOW, and AT_EMPTY_PATH for dirfd itself.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `times` | pointer to 2 × `timespec` | read by the kernel, or null |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `EPERM` `EROFS`

### chdir

`chdir(path, path_len)`

Changes the current directory.

| Parameter | Type |  |
|---|---|---|
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |

**Returns** 0. **Errors:** `EACCES` `EFAULT` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR`

### fchdir

`fchdir(fd)`

Changes the current directory to an open directory.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `ENOTDIR`

### getcwd

`getcwd(buf, len)`

Returns the path of the current directory. There is no zero byte at the end.

| Parameter | Type |  |
|---|---|---|
| `buf` | pointer to `byte` | written by the kernel |
| `len` | `size` |  |

**Returns** the length of the path, without a zero byte. **Errors:** `EFAULT` `ENOENT` `ERANGE`

### mknodat

`mknodat(dirfd, path, path_len, mode, device)`

Creates a FIFO, a socket, a device or an empty file, depending on the file type in the mode. The umask applies.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `mode` | `mode` |  |
| `device` | `u64` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EEXIST` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOMEM` `ENOTDIR` `EPERM` `EROFS`

### statvfsat

`statvfsat(dirfd, path, path_len, result, flags)`

Describes the file system that a file is in. With AT_EMPTY_PATH and an empty path, that is the open file `dirfd`.

| Parameter | Type |  |
|---|---|---|
| `dirfd` | `fd` |  |
| `path` | pointer to `byte` | read by the kernel |
| `path_len` | `size` |  |
| `result` | pointer to `statvfs` | written by the kernel |
| `flags` | `flags` |  |

**Returns** 0. **Errors:** `EACCES` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR`

### umask

`umask(mask)`

Sets which permissions new files do not get.

| Parameter | Type |  |
|---|---|---|
| `mask` | `mode` |  |

**Returns** the previous mask.

## Terminal

### tcgetattr

`tcgetattr(fd, termios)`

Reads the settings of a terminal.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `termios` | pointer to `termios` | written by the kernel |

**Returns** 0. **Errors:** `EBADF` `EFAULT` `ENOTTY`

### tcsetattr

`tcsetattr(fd, action, termios)`

Changes the settings of a terminal: TCSANOW, TCSADRAIN, or TCSAFLUSH to also drop input that nobody has read.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `action` | `i32` |  |
| `termios` | pointer to `termios` | read by the kernel |

**Returns** 0. **Errors:** `EBADF` `EFAULT` `EINVAL` `ENOTTY`

### tcgetpgrp

`tcgetpgrp(fd)`

Returns the process group that Ctrl-C goes to.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |

**Returns** the process group in the foreground. **Errors:** `EBADF` `ENOTTY`

### tcsetpgrp

`tcsetpgrp(fd, group)`

Puts a process group of the caller's session in the foreground.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `group` | `pid` |  |

**Returns** 0. **Errors:** `EBADF` `EINVAL` `ENOTTY` `EPERM`

### tcgetwinsize

`tcgetwinsize(fd, size)`

Returns the size of a terminal. SIGWINCH reports a change.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `size` | pointer to `winsize` | written by the kernel |

**Returns** 0. **Errors:** `EBADF` `EFAULT` `ENOTTY`

## Time

### clock_gettime

`clock_gettime(clock, time)`

Reads a clock: CLOCK_REALTIME or CLOCK_MONOTONIC.

| Parameter | Type |  |
|---|---|---|
| `clock` | `i32` |  |
| `time` | pointer to `timespec` | written by the kernel |

**Returns** 0. **Errors:** `EFAULT` `EINVAL`

### clock_nanosleep

`clock_nanosleep(clock, flags, time, left)`

Sleeps for a while, or with TIMER_ABSTIME until a moment. If a signal ends the sleep early, `left` says how much was left.

| Parameter | Type |  |
|---|---|---|
| `clock` | `i32` |  |
| `flags` | `flags` |  |
| `time` | pointer to `timespec` | read by the kernel |
| `left` | pointer to `timespec` | written by the kernel, or null |

**Returns** 0. **Can wait.** **Errors:** `EFAULT` `EINTR` `EINVAL`

## Sockets

### socket

`socket(family, kind, protocol)`

Creates a socket. The families are AF_UNIX, AF_INET and AF_INET6. The kind is SOCK_STREAM and so on, with SOCK_CLOEXEC and SOCK_NONBLOCK. A protocol of 0 is the usual one. read, write, poll and close work on sockets too.

| Parameter | Type |  |
|---|---|---|
| `family` | `i32` |  |
| `kind` | `flags` |  |
| `protocol` | `i32` |  |

**Returns** the number of the socket. **Errors:** `EAFNOSUPPORT` `EINVAL` `EMFILE` `ENOMEM` `EPERM` `EPROTONOSUPPORT`

### socketpair

`socketpair(family, kind, protocol, fds)`

Creates two sockets that are connected to each other. The family has to be AF_UNIX.

| Parameter | Type |  |
|---|---|---|
| `family` | `i32` |  |
| `kind` | `flags` |  |
| `protocol` | `i32` |  |
| `fds` | pointer to 2 × `fd` | written by the kernel |

**Returns** 0. **Errors:** `EAFNOSUPPORT` `EFAULT` `EINVAL` `EMFILE` `ENOMEM` `EOPNOTSUPP` `EPROTONOSUPPORT`

### bind

`bind(fd, address, len)`

Gives a socket an address of its own. Port 0 means any free one. For AF_UNIX, this creates a file.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `address` | pointer to `byte` | read by the kernel |
| `len` | `size` |  |

**Returns** 0. **Errors:** `EACCES` `EADDRINUSE` `EADDRNOTAVAIL` `EAFNOSUPPORT` `EBADF` `EFAULT` `EINVAL` `ELOOP` `ENAMETOOLONG` `ENOENT` `ENOTDIR` `ENOTSOCK` `EROFS`

### listen

`listen(fd, backlog)`

Lets others connect to a socket. The backlog says how many can wait for accept4.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `backlog` | `i32` |  |

**Returns** 0. **Errors:** `EADDRINUSE` `EBADF` `EINVAL` `ENOTSOCK` `EOPNOTSUPP`

### accept4

`accept4(fd, address, len, flags)`

Waits until somebody connects. `address` gets the address of the other side. At first, `len` says how much fits, and then how long the address is. Flags: SOCK_CLOEXEC, SOCK_NONBLOCK.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `address` | pointer to `byte` | written by the kernel, or null |
| `len` | pointer to `size` | read and written by the kernel, or null |
| `flags` | `flags` |  |

**Returns** the number of a new socket, for this connection. **Can wait.** Continues after a handler with `SA_RESTART`. **Errors:** `EAGAIN` `EBADF` `ECONNABORTED` `EFAULT` `EINTR` `EINVAL` `EMFILE` `ENOMEM` `ENOTSOCK` `EOPNOTSUPP`

### connect

`connect(fd, address, len)`

Connects a socket to an address. With O_NONBLOCK, this can return EINPROGRESS. The socket is ready for writing once there is a result, and SO_ERROR has it. For SOCK_DGRAM, it only sets where messages go from now on.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `address` | pointer to `byte` | read by the kernel |
| `len` | `size` |  |

**Returns** 0. **Can wait.** Continues after a handler with `SA_RESTART`. **Errors:** `EACCES` `EADDRNOTAVAIL` `EAFNOSUPPORT` `EAGAIN` `EALREADY` `EBADF` `ECONNABORTED` `ECONNREFUSED` `ECONNRESET` `EFAULT` `EHOSTUNREACH` `EINPROGRESS` `EINTR` `EINVAL` `EISCONN` `ENETUNREACH` `ENOENT` `ENOTSOCK` `EPROTOTYPE` `ETIMEDOUT`

### sendmsg

`sendmsg(fd, message, flags)`

Sends data over a socket. If nobody can receive it any more, the process also gets SIGPIPE, except with MSG_NOSIGNAL. The C library builds send and sendto on this.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `message` | pointer to `msghdr` | read by the kernel |
| `flags` | `flags` |  |

**Returns** the number of bytes. **Can wait.** Continues after a handler with `SA_RESTART`. **Errors:** `EACCES` `EAFNOSUPPORT` `EAGAIN` `EBADF` `ECONNREFUSED` `ECONNRESET` `EDESTADDRREQ` `EFAULT` `EHOSTUNREACH` `EINTR` `EINVAL` `EISCONN` `EMSGSIZE` `ENETUNREACH` `ENOENT` `ENOMEM` `ENOTCONN` `ENOTSOCK` `EOPNOTSUPP` `EPERM` `EPIPE`

### recvmsg

`recvmsg(fd, message, flags)`

Receives data from a socket. The C library builds recv and recvfrom on this.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `message` | pointer to `msghdr` | read and written by the kernel |
| `flags` | `flags` |  |

**Returns** the number of bytes, or 0 at the end. **Can wait.** Continues after a handler with `SA_RESTART`. **Errors:** `EAGAIN` `EBADF` `ECONNREFUSED` `ECONNRESET` `EFAULT` `EINTR` `EINVAL` `EMSGSIZE` `ENOMEM` `ENOTCONN` `ENOTSOCK` `EOPNOTSUPP`

### shutdown

`shutdown(fd, how)`

Ends one or both directions of a connection: SHUT_RD, SHUT_WR or SHUT_RDWR.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `how` | `i32` |  |

**Returns** 0. **Errors:** `EBADF` `EINVAL` `ENOTCONN` `ENOTSOCK`

### getsockopt

`getsockopt(fd, level, option, value, len)`

Reads an option. Levels, options and values are those of Linux. Most values are an i32. SO_RCVTIMEO and SO_SNDTIMEO are two i64: seconds and microseconds.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `level` | `i32` |  |
| `option` | `i32` |  |
| `value` | pointer to `byte` | written by the kernel |
| `len` | pointer to `size` | read and written by the kernel |

**Returns** 0. **Errors:** `EBADF` `EFAULT` `EINVAL` `ENOPROTOOPT` `ENOTSOCK` `EOPNOTSUPP`

### setsockopt

`setsockopt(fd, level, option, value, len)`

Changes an option. See getsockopt.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `level` | `i32` |  |
| `option` | `i32` |  |
| `value` | pointer to `byte` | read by the kernel |
| `len` | `size` |  |

**Returns** 0. **Errors:** `EBADF` `EDOM` `EFAULT` `EINVAL` `EISCONN` `ENODEV` `ENOPROTOOPT` `ENOTSOCK` `EOPNOTSUPP` `EPERM`

### getsockname

`getsockname(fd, address, len)`

Returns the socket's own address. At first, `len` says how much fits, and then how long the address is.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `address` | pointer to `byte` | written by the kernel |
| `len` | pointer to `size` | read and written by the kernel |

**Returns** 0. **Errors:** `EBADF` `EFAULT` `EINVAL` `ENOTSOCK`

### getpeername

`getpeername(fd, address, len)`

Returns the address of the other side of a connection. See getsockname.

| Parameter | Type |  |
|---|---|---|
| `fd` | `fd` |  |
| `address` | pointer to `byte` | written by the kernel |
| `len` | pointer to `size` | read and written by the kernel |

**Returns** 0. **Errors:** `EBADF` `EFAULT` `EINVAL` `ENOTCONN` `ENOTSOCK`

## Structures

### string

Text inside the program's memory. There is no zero byte at the end.

8 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `ptr` | pointer to `byte` |  |
| 4 | `len` | `size` |  |

### timespec

A point in time, or a duration.

16 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `sec` | `i64` |  |
| 8 | `nsec` | `i64` |  |

### spawn_options

What to start. New fields can be added at the end, because the program passes the size it knows about. Missing fields count as zero.

56 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `path` | `string` | The program file |
| 8 | `args` | pointer to `string` | The arguments, starting with the program's name |
| 12 | `args_count` | `u32` |  |
| 16 | `env` | pointer to `string` | The environment, as NAME=value |
| 20 | `env_count` | `u32` |  |
| 24 | `actions` | pointer to `spawn_action` | What the new process does before the program starts, in order |
| 28 | `actions_count` | `u32` |  |
| 32 | `flags` | `flags` | Which of the fields below to use, and SPAWN_SETSID |
| 36 | `group` | `pid` | With SPAWN_SETPGROUP: the process group to join, or 0 for a new one |
| 40 | `default_signals` | `signals` | With SPAWN_SETSIGDEF: signals that are no longer ignored |
| 48 | `blocked_signals` | `signals` | With SPAWN_SETSIGMASK: signals that start out blocked |

### spawn_action

One thing that a new process does before its program starts.

28 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `kind` | `u32` | SPAWN_CLOSE and so on |
| 4 | `fd` | `fd` | The open file number to change or use |
| 8 | `source` | `fd` | SPAWN_DUP: the number to copy |
| 12 | `flags` | `flags` | SPAWN_OPEN: as in openat |
| 16 | `mode` | `mode` | SPAWN_OPEN: as in openat |
| 20 | `path` | `string` | SPAWN_OPEN: the file to open. SPAWN_CHDIR: the directory |

### range

A part of the program's memory.

8 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `start` | `size` |  |
| 4 | `length` | `size` |  |

### args_header

The start of what getargs returns. The arguments follow, then the environment. Each one ends with a zero byte, because that is what C programs need.

8 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `args_count` | `u32` |  |
| 4 | `env_count` | `u32` |  |

### sigaction

What a program does with a signal.

16 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `handler` | `u32` | SIG_DFL, SIG_IGN, or a function pointer of the program |
| 4 | `flags` | `flags` | SA_RESTART and so on |
| 8 | `mask` | `signals` | Signals that are also blocked while the handler runs |

### stat

Everything about a file except its name and contents.

112 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `dev` | `u64` | The file system |
| 8 | `ino` | `u64` | The file's number in it |
| 16 | `mode` | `mode` |  |
| 20 | `nlink` | `u32` | How many names the file has |
| 24 | `uid` | `user` |  |
| 28 | `gid` | `user` |  |
| 32 | `rdev` | `u64` | For a device: which one |
| 40 | `size` | `i64` |  |
| 48 | `blocks` | `i64` | Space in use, in units of 512 bytes |
| 56 | `block_size` | `u32` | A good size for reads and writes |
| 60 | `reserved` | `u32` |  |
| 64 | `atim` | `timespec` | Last read |
| 80 | `mtim` | `timespec` | Last change of the contents |
| 96 | `ctim` | `timespec` | Last change of anything |

### statvfs

How large a file system is, and how much of it is free. This is the layout of Linux on 32-bit CPUs.

88 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `type` | `u32` | Linux's number for this kind of file system |
| 4 | `block_size` | `u32` |  |
| 8 | `blocks` | `u64` |  |
| 16 | `free` | `u64` | Free blocks |
| 24 | `available` | `u64` | Free blocks for everybody but the administrator |
| 32 | `files` | `u64` |  |
| 40 | `free_files` | `u64` | How many files can be created |
| 48 | `id` | `u64` |  |
| 56 | `longest_name` | `u32` |  |
| 60 | `fragment_size` | `u32` | The unit of the numbers of blocks |
| 64 | `flags` | `flags` | ST_RDONLY and so on |
| 68 | `reserved` | 5 × `u32` |  |

### directory_entry

One entry of getdents. The name follows and ends with a zero byte. The next entry starts `size` bytes after this one. This is Linux's layout.

24 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `ino` | `u64` |  |
| 8 | `next` | `i64` | The position after this entry, for lseek |
| 16 | `size` | `u16` | A multiple of 8 |
| 18 | `type` | `u8` | DT_REG and so on |
| 19 | `name` | `u8` |  |

### pollfd

One open file to wait for.

8 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `fd` | `fd` | A negative number is skipped |
| 4 | `events` | `i16` | What to wait for: POLLIN and POLLOUT |
| 6 | `revents` | `i16` | Filled in: what is the case |

### iovec

One piece of the data of a message.

8 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `base` | pointer to `byte` | recvmsg writes there |
| 4 | `len` | `size` |  |

### msghdr

A message, for sendmsg and recvmsg. recvmsg changes the lengths to what it filled in.

28 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `name` | pointer to `byte` | The address of the other side, or null |
| 4 | `name_len` | `size` |  |
| 8 | `iov` | pointer to `iovec` | The pieces of the data |
| 12 | `iov_count` | `u32` |  |
| 16 | `control` | pointer to `byte` | What goes along with the data: several cmsghdr, or null |
| 20 | `control_len` | `size` |  |
| 24 | `flags` | `flags` | Filled in by recvmsg: MSG_TRUNC and so on |

### cmsghdr

The start of something that goes along with a message. Its data follows at once, and the next one begins at a multiple of 4.

12 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `len` | `size` | With this header |
| 4 | `level` | `i32` | SOL_SOCKET |
| 8 | `kind` | `i32` | SCM_RIGHTS: numbers of open files, which the receiver gets |

### termios

Terminal settings. This is the layout of Linux's own call, not that of a C library.

36 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `iflag` | `flags` | Input: ICRNL and so on |
| 4 | `oflag` | `flags` | Output: OPOST, ONLCR |
| 8 | `cflag` | `flags` | Control. Kept, but without effect |
| 12 | `lflag` | `flags` | Local: ICANON, ECHO, ISIG and so on |
| 16 | `line` | `u8` |  |
| 17 | `cc` | 19 × `u8` | Special characters, by VINTR and so on |

### winsize

The size of a terminal.

8 bytes.

| Offset | Field | Type |  |
|---|---|---|---|
| 0 | `row` | `u16` |  |
| 2 | `col` | `u16` |  |
| 4 | `xpixel` | `u16` |  |
| 6 | `ypixel` | `u16` |  |

## Constants

### Open flags

| Name | Value |  |
|---|---|---|
| `O_RDONLY` | 0 |  |
| `O_WRONLY` | 01 |  |
| `O_RDWR` | 02 |  |
| `O_ACCMODE` | 03 | The bits that hold the three above |
| `O_CREAT` | 0100 | Create the file if it does not exist |
| `O_EXCL` | 0200 | With O_CREAT: fail if the file exists |
| `O_NOCTTY` | 0400 |  |
| `O_TRUNC` | 01000 | Empty the file |
| `O_APPEND` | 02000 | Every write goes to the end of the file |
| `O_NONBLOCK` | 04000 | Fail with EAGAIN instead of waiting |
| `O_DIRECTORY` | 0200000 | Fail if it is not a directory |
| `O_NOFOLLOW` | 0400000 |  |
| `O_CLOEXEC` | 02000000 | A program that this process starts does not get the file |

### Families of sockets

| Name | Value |  |
|---|---|---|
| `AF_UNSPEC` | 0 | In connect: ends the connection |
| `AF_UNIX` | 1 | In the same container. An address is a path |
| `AF_INET` | 2 | IPv4 |
| `AF_INET6` | 10 | IPv6 |

### Kinds of sockets

| Name | Value |  |
|---|---|---|
| `SOCK_STREAM` | 01 | A connection for bytes |
| `SOCK_DGRAM` | 02 | Messages without a connection |
| `SOCK_RAW` | 03 | Only for ICMP, and only for root |
| `SOCK_SEQPACKET` | 05 | A connection for messages |
| `SOCK_NONBLOCK` | 04000 | Set O_NONBLOCK |
| `SOCK_CLOEXEC` | 02000000 | Close it when another program starts |

### Directions of a connection

| Name | Value |  |
|---|---|---|
| `SHUT_RD` | 0 |  |
| `SHUT_WR` | 1 | The other side reads the end once it has read everything else |
| `SHUT_RDWR` | 2 |  |

### Flags for messages

| Name | Value |  |
|---|---|---|
| `MSG_OOB` | 0x1 | Urgent data. Not supported |
| `MSG_PEEK` | 0x2 | Leave the data where it is |
| `MSG_CTRUNC` | 0x8 | Filled in: there was not enough room for `control` |
| `MSG_TRUNC` | 0x20 | Filled in: the message was longer. In the flags of recvmsg: return its real length |
| `MSG_DONTWAIT` | 0x40 | As with O_NONBLOCK, for this call |
| `MSG_EOR` | 0x80 | The end of a record |
| `MSG_WAITALL` | 0x100 | Wait until all of the room is filled |
| `MSG_NOSIGNAL` | 0x4000 | No SIGPIPE |
| `MSG_CMSG_CLOEXEC` | 0x40000000 | Close the files that come with the message when another program starts |

### Options of sockets

| Name | Value |  |
|---|---|---|
| `SOL_SOCKET` | 1 | The level of all options below |
| `SO_REUSEADDR` | 2 |  |
| `SO_TYPE` | 3 |  |
| `SO_ERROR` | 4 | Returns the error that waits, and forgets it |
| `SO_BROADCAST` | 6 |  |
| `SO_SNDBUF` | 7 |  |
| `SO_RCVBUF` | 8 |  |
| `SO_KEEPALIVE` | 9 |  |
| `SO_LINGER` | 13 |  |
| `SO_REUSEPORT` | 15 |  |
| `SO_PASSCRED` | 16 |  |
| `SO_PEERCRED` | 17 | Who connected: the process, its user and its group, as three i32 |
| `SO_RCVLOWAT` | 18 |  |
| `SO_RCVTIMEO` | 20 | 66 means the same, for C libraries with a `long` of 32 bits |
| `SO_SNDTIMEO` | 21 | The same as 67 |
| `SO_ACCEPTCONN` | 30 |  |

### Kinds of what goes along with a message

| Name | Value |  |
|---|---|---|
| `SCM_RIGHTS` | 1 | Open files |
| `SCM_CREDENTIALS` | 2 | Who sent it: the process, its user and its group, as three i32 |

### Limits

| Name | Value |  |
|---|---|---|
| `PIPE_BUF` | 4096 | A write to a pipe of up to this size is never split |
| `PATH_MAX` | 4096 | The longest path, plus one |
| `NAME_MAX` | 255 | The longest name of one file |

### Paths

| Name | Value |  |
|---|---|---|
| `AT_FDCWD` | -100 | As dirfd: the current directory |

### Flags for paths

| Name | Value |  |
|---|---|---|
| `AT_SYMLINK_NOFOLLOW` | 0x100 | If the path is a symlink, use the symlink itself |
| `AT_REMOVEDIR` | 0x200 | unlinkat: remove a directory |
| `AT_EACCESS` | 0x200 | faccessat: check the effective user |
| `AT_SYMLINK_FOLLOW` | 0x400 | linkat: if the path is a symlink, use its target |
| `AT_EMPTY_PATH` | 0x1000 | With an empty path: use dirfd itself |

### File types

| Name | Value |  |
|---|---|---|
| `S_IFMT` | 0170000 | The bits of a mode that hold the type |
| `S_IFIFO` | 010000 | Pipe |
| `S_IFCHR` | 020000 | Character device |
| `S_IFDIR` | 040000 | Directory |
| `S_IFBLK` | 060000 | Block device |
| `S_IFREG` | 0100000 | Ordinary file |
| `S_IFLNK` | 0120000 | Symlink |
| `S_IFSOCK` | 0140000 | Socket |

### Types in directory entries

| Name | Value |  |
|---|---|---|
| `DT_UNKNOWN` | 0 |  |
| `DT_FIFO` | 1 |  |
| `DT_CHR` | 2 |  |
| `DT_DIR` | 4 |  |
| `DT_BLK` | 6 |  |
| `DT_REG` | 8 |  |
| `DT_LNK` | 10 |  |
| `DT_SOCK` | 12 |  |

### Access

| Name | Value |  |
|---|---|---|
| `F_OK` | 0 | Does it exist? |
| `X_OK` | 1 |  |
| `W_OK` | 2 |  |
| `R_OK` | 4 |  |

### Positions

| Name | Value |  |
|---|---|---|
| `SEEK_SET` | 0 | From the start |
| `SEEK_CUR` | 1 | From the current position |
| `SEEK_END` | 2 | From the end |

### Commands for fcntl

| Name | Value |  |
|---|---|---|
| `F_DUPFD` | 0 |  |
| `F_GETFD` | 1 |  |
| `F_SETFD` | 2 |  |
| `F_GETFL` | 3 |  |
| `F_SETFL` | 4 |  |
| `F_DUPFD_CLOEXEC` | 1030 |  |
| `FD_CLOEXEC` | 1 | The flag for F_GETFD and F_SETFD |

### Events for poll

| Name | Value |  |
|---|---|---|
| `POLLIN` | 0x1 | There is something to read, or the end was reached |
| `POLLPRI` | 0x2 |  |
| `POLLOUT` | 0x4 | There is room to write |
| `POLLERR` | 0x8 | Only reported: nobody can read from the pipe |
| `POLLHUP` | 0x10 | Only reported: nobody can write to the pipe any more |
| `POLLNVAL` | 0x20 | Only reported: not an open file number |

### Clocks

| Name | Value |  |
|---|---|---|
| `CLOCK_REALTIME` | 0 | Since 1970 |
| `CLOCK_MONOTONIC` | 1 | Since the container started |

### Flags for clock_nanosleep

| Name | Value |  |
|---|---|---|
| `TIMER_ABSTIME` | 1 | The time is a moment, not a duration |

### Special times for utimensat

| Name | Value |  |
|---|---|---|
| `UTIME_NOW` | 0x3fffffff | As nsec: use the current time |
| `UTIME_OMIT` | 0x3ffffffe | As nsec: do not change this one |

### Options for wait

| Name | Value |  |
|---|---|---|
| `WNOHANG` | 1 | Do not wait |
| `WUNTRACED` | 2 | Also report stopped children |
| `WCONTINUED` | 8 | Also report continued children |

### Options for spawn

| Name | Value |  |
|---|---|---|
| `SPAWN_SETPGROUP` | 2 | Use the group from the options |
| `SPAWN_SETSIGDEF` | 4 | Use default_signals |
| `SPAWN_SETSIGMASK` | 8 | Use blocked_signals |
| `SPAWN_SETSID` | 128 | Start a new session |

### Actions for spawn

| Name | Value |  |
|---|---|---|
| `SPAWN_CLOSE` | 1 | Close fd |
| `SPAWN_DUP` | 2 | Make fd refer to the same open file as source |
| `SPAWN_OPEN` | 3 | Open a file as fd |
| `SPAWN_CHDIR` | 4 | Change the current directory to the path |
| `SPAWN_FCHDIR` | 5 | Change the current directory to the directory that is open as fd |
| `SPAWN_FOREGROUND` | 6 | Put the new process's group in the foreground of the terminal that is open as fd |

### Handlers

| Name | Value |  |
|---|---|---|
| `SIG_DFL` | 0 | The default action |
| `SIG_IGN` | 1 | Ignore the signal |

### Flags for sigaction

| Name | Value |  |
|---|---|---|
| `SA_NOCLDSTOP` | 0x1 | No SIGCHLD when children stop or continue |
| `SA_NOCLDWAIT` | 0x2 | SIGCHLD: do not keep the status of children |
| `SA_SIGINFO` | 0x4 | The handler takes three arguments |
| `SA_ONSTACK` | 0x8000000 | Accepted, but there is only one stack |
| `SA_RESTART` | 0x10000000 | Continue an interrupted call |
| `SA_NODEFER` | 0x40000000 | Do not block the signal while its handler runs |
| `SA_RESETHAND` | 0x80000000 | Go back to the default when the handler starts |

### What sigprocmask does

| Name | Value |  |
|---|---|---|
| `SIG_BLOCK` | 0 | Block these too |
| `SIG_UNBLOCK` | 1 | Stop blocking these |
| `SIG_SETMASK` | 2 | Block exactly these |

### When tcsetattr takes effect

| Name | Value |  |
|---|---|---|
| `TCSANOW` | 0 | At once |
| `TCSADRAIN` | 1 | After all output |
| `TCSAFLUSH` | 2 | After all output, and drop unread input |

### Terminal input

| Name | Value |  |
|---|---|---|
| `ISTRIP` | 040 | Clear the eighth bit |
| `INLCR` | 0100 | Turn \n into \r |
| `IGNCR` | 0200 | Drop \r |
| `ICRNL` | 0400 | Turn \r into \n |
| `IXON` | 02000 | Ctrl-S and Ctrl-Q stop and resume output |
| `IUTF8` | 040000 | Characters can be several bytes |

### Terminal output

| Name | Value |  |
|---|---|---|
| `OPOST` | 01 | Process output at all |
| `ONLCR` | 04 | Turn \n into \r\n |

### Terminal control

| Name | Value |  |
|---|---|---|
| `B38400` | 017 |  |
| `CS8` | 060 |  |
| `CREAD` | 0200 |  |

### Terminal behavior

| Name | Value |  |
|---|---|---|
| `ISIG` | 01 | Ctrl-C, Ctrl-\ and Ctrl-Z send signals |
| `ICANON` | 02 | Handle input line by line |
| `ECHO` | 010 | Show input |
| `ECHOE` | 020 | Erase characters on the screen |
| `ECHOK` | 040 | Show that a line was dropped |
| `ECHONL` | 0100 | Show line ends even without ECHO |
| `NOFLSH` | 0200 | Keep input when a signal is sent |
| `TOSTOP` | 0400 | Check background writes for SIGTTOU |
| `ECHOCTL` | 01000 | Show control characters as ^X |
| `ECHOKE` | 04000 | Erase a dropped line on the screen |
| `IEXTEN` | 0100000 | Ctrl-W and Ctrl-V work |

### Special characters of the terminal

| Name | Value |  |
|---|---|---|
| `VINTR` | 0 | Ctrl-C |
| `VQUIT` | 1 | Ctrl-\ |
| `VERASE` | 2 | Backspace |
| `VKILL` | 3 | Ctrl-U |
| `VEOF` | 4 | Ctrl-D |
| `VTIME` | 5 | Without ICANON: how long to wait for more, in tenths of a second |
| `VMIN` | 6 | Without ICANON: how many bytes to wait for |
| `VSTART` | 8 | Ctrl-Q |
| `VSTOP` | 9 | Ctrl-S |
| `VSUSP` | 10 | Ctrl-Z |
| `VEOL` | 11 | One more character that ends a line |
| `VWERASE` | 14 | Ctrl-W |
| `VLNEXT` | 15 | Ctrl-V |
| `VEOL2` | 16 | One more character that ends a line |

### Signals

| Name | Value |  |
|---|---|---|
| `SIGHUP` | 1 |  |
| `SIGINT` | 2 | Ctrl-C |
| `SIGQUIT` | 3 | Ctrl-\ |
| `SIGILL` | 4 |  |
| `SIGTRAP` | 5 |  |
| `SIGABRT` | 6 |  |
| `SIGBUS` | 7 |  |
| `SIGFPE` | 8 |  |
| `SIGKILL` | 9 | Cannot be handled |
| `SIGUSR1` | 10 |  |
| `SIGSEGV` | 11 |  |
| `SIGUSR2` | 12 |  |
| `SIGPIPE` | 13 |  |
| `SIGALRM` | 14 |  |
| `SIGTERM` | 15 |  |
| `SIGCHLD` | 17 |  |
| `SIGCONT` | 18 |  |
| `SIGSTOP` | 19 | Cannot be handled |
| `SIGTSTP` | 20 | Ctrl-Z |
| `SIGTTIN` | 21 |  |
| `SIGTTOU` | 22 |  |
| `SIGURG` | 23 |  |
| `SIGXCPU` | 24 |  |
| `SIGXFSZ` | 25 |  |
| `SIGVTALRM` | 26 |  |
| `SIGPROF` | 27 |  |
| `SIGWINCH` | 28 |  |
| `SIGPOLL` | 29 |  |
| `SIGSYS` | 31 |  |

### Error numbers

| Name | Value |  |
|---|---|---|
| `EPERM` | 1 | Not permitted |
| `ENOENT` | 2 | No such file or directory |
| `ESRCH` | 3 | No such process |
| `EINTR` | 4 | Interrupted by a signal |
| `EIO` | 5 | Input or output error |
| `ENXIO` | 6 | No such device or address |
| `E2BIG` | 7 | Arguments too long |
| `ENOEXEC` | 8 | Not a program |
| `EBADF` | 9 | Not an open file number |
| `ECHILD` | 10 | No child process |
| `EAGAIN` | 11 | Would have to wait, or out of processes |
| `ENOMEM` | 12 | Out of memory |
| `EACCES` | 13 | Permission denied |
| `EFAULT` | 14 | Address outside the program's memory |
| `EBUSY` | 16 | In use |
| `EEXIST` | 17 | File exists |
| `EXDEV` | 18 | Link to another file system |
| `ENODEV` | 19 | No such device |
| `ENOTDIR` | 20 | Not a directory |
| `EISDIR` | 21 | Is a directory |
| `EINVAL` | 22 | Invalid argument |
| `ENFILE` | 23 | Too many open files in the container |
| `EMFILE` | 24 | Too many open files in the process |
| `ENOTTY` | 25 | Not a terminal |
| `ETXTBSY` | 26 | The program file is in use |
| `EFBIG` | 27 | File too large |
| `ENOSPC` | 28 | No space left |
| `ESPIPE` | 29 | Has no position to move |
| `EROFS` | 30 | Read-only file system |
| `EMLINK` | 31 | Too many links |
| `EPIPE` | 32 | Nobody can read from the pipe |
| `EDOM` | 33 | Argument outside the domain of the function |
| `ERANGE` | 34 | Result too large |
| `EDEADLK` | 35 | Would wait forever |
| `ENAMETOOLONG` | 36 | Name too long |
| `ENOLCK` | 37 | No locks available |
| `ENOSYS` | 38 | Call not supported |
| `ENOTEMPTY` | 39 | Directory not empty |
| `ELOOP` | 40 | Too many symbolic links |
| `ENOMSG` | 42 | No message of that type |
| `EIDRM` | 43 | Identifier removed |
| `ENOLINK` | 67 | Link was cut |
| `EPROTO` | 71 | Protocol error |
| `EMULTIHOP` | 72 | Reserved |
| `EBADMSG` | 74 | Bad message |
| `EOVERFLOW` | 75 | Value too large for its type |
| `EILSEQ` | 84 | Invalid byte sequence |
| `ENOTSOCK` | 88 | Not a socket |
| `EDESTADDRREQ` | 89 | Destination address needed |
| `EMSGSIZE` | 90 | Message too long |
| `EPROTOTYPE` | 91 | Wrong protocol type for the socket |
| `ENOPROTOOPT` | 92 | Protocol option not available |
| `EPROTONOSUPPORT` | 93 | Protocol not supported |
| `EOPNOTSUPP` | 95 | Not supported on this socket or file |
| `ENOTSUP` | 95 | Not supported. The same number as EOPNOTSUPP |
| `EAFNOSUPPORT` | 97 | Address family not supported |
| `EADDRINUSE` | 98 | Address in use |
| `EADDRNOTAVAIL` | 99 | Address not available |
| `ENETDOWN` | 100 | Network is down |
| `ENETUNREACH` | 101 | Network cannot be reached |
| `ENETRESET` | 102 | Connection dropped by the network |
| `ECONNABORTED` | 103 | Connection aborted |
| `ECONNRESET` | 104 | Connection reset |
| `ENOBUFS` | 105 | No buffer space |
| `EISCONN` | 106 | Already connected |
| `ENOTCONN` | 107 | Not connected |
| `ETIMEDOUT` | 110 | Timed out |
| `ECONNREFUSED` | 111 | Connection refused |
| `EHOSTUNREACH` | 113 | Host cannot be reached |
| `EALREADY` | 114 | Already in progress |
| `EINPROGRESS` | 115 | In progress |
| `ESTALE` | 116 | Reserved |
| `EUCLEAN` | 117 | The files of a container or an image are damaged |
| `EDQUOT` | 122 | Reserved |
| `ECANCELED` | 125 | Canceled |
| `EOWNERDEAD` | 130 | The previous owner died |
| `ENOTRECOVERABLE` | 131 | State cannot be recovered |
