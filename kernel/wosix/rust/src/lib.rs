//! Generated from wosix.toml by generate.mjs. Do not edit.
//!
//! The wosix calls, for programs written in Rust.
#![cfg_attr(rustfmt, rustfmt_skip)]
#![no_std]

// Open flags
pub const O_RDONLY: u32 = 0;
pub const O_WRONLY: u32 = 0o1;
pub const O_RDWR: u32 = 0o2;
/// The bits that hold the three above
pub const O_ACCMODE: u32 = 0o3;
/// Create the file if it does not exist
pub const O_CREAT: u32 = 0o100;
/// With O_CREAT: fail if the file exists
pub const O_EXCL: u32 = 0o200;
pub const O_NOCTTY: u32 = 0o400;
/// Empty the file
pub const O_TRUNC: u32 = 0o1000;
/// Every write goes to the end of the file
pub const O_APPEND: u32 = 0o2000;
/// Fail with EAGAIN instead of waiting
pub const O_NONBLOCK: u32 = 0o4000;
/// Fail if it is not a directory
pub const O_DIRECTORY: u32 = 0o200000;
pub const O_NOFOLLOW: u32 = 0o400000;
/// A program that this process starts does not get the file
pub const O_CLOEXEC: u32 = 0o2000000;

// Families of sockets
/// In connect: ends the connection
pub const AF_UNSPEC: i32 = 0;
/// In the same container. An address is a path
pub const AF_UNIX: i32 = 1;
/// IPv4
pub const AF_INET: i32 = 2;
/// IPv6
pub const AF_INET6: i32 = 10;

// Kinds of sockets
/// A connection for bytes
pub const SOCK_STREAM: u32 = 0o1;
/// Messages without a connection
pub const SOCK_DGRAM: u32 = 0o2;
/// Only for ICMP, and only for root
pub const SOCK_RAW: u32 = 0o3;
/// A connection for messages
pub const SOCK_SEQPACKET: u32 = 0o5;
/// Set O_NONBLOCK
pub const SOCK_NONBLOCK: u32 = 0o4000;
/// Close it when another program starts
pub const SOCK_CLOEXEC: u32 = 0o2000000;

// Directions of a connection
pub const SHUT_RD: i32 = 0;
/// The other side reads the end once it has read everything else
pub const SHUT_WR: i32 = 1;
pub const SHUT_RDWR: i32 = 2;

// Flags for messages
/// Urgent data. Not supported
pub const MSG_OOB: u32 = 0x1;
/// Leave the data where it is
pub const MSG_PEEK: u32 = 0x2;
/// Filled in: there was not enough room for `control`
pub const MSG_CTRUNC: u32 = 0x8;
/// Filled in: the message was longer. In the flags of recvmsg: return its real length
pub const MSG_TRUNC: u32 = 0x20;
/// As with O_NONBLOCK, for this call
pub const MSG_DONTWAIT: u32 = 0x40;
/// The end of a record
pub const MSG_EOR: u32 = 0x80;
/// Wait until all of the room is filled
pub const MSG_WAITALL: u32 = 0x100;
/// No SIGPIPE
pub const MSG_NOSIGNAL: u32 = 0x4000;
/// Close the files that come with the message when another program starts
pub const MSG_CMSG_CLOEXEC: u32 = 0x40000000;

// Options of sockets
/// The level of all options below
pub const SOL_SOCKET: i32 = 1;
pub const SO_REUSEADDR: i32 = 2;
pub const SO_TYPE: i32 = 3;
/// Returns the error that waits, and forgets it
pub const SO_ERROR: i32 = 4;
pub const SO_BROADCAST: i32 = 6;
pub const SO_SNDBUF: i32 = 7;
pub const SO_RCVBUF: i32 = 8;
pub const SO_KEEPALIVE: i32 = 9;
pub const SO_LINGER: i32 = 13;
pub const SO_REUSEPORT: i32 = 15;
pub const SO_PASSCRED: i32 = 16;
/// Who connected: the process, its user and its group, as three i32
pub const SO_PEERCRED: i32 = 17;
pub const SO_RCVLOWAT: i32 = 18;
/// 66 means the same, for C libraries with a `long` of 32 bits
pub const SO_RCVTIMEO: i32 = 20;
/// The same as 67
pub const SO_SNDTIMEO: i32 = 21;
pub const SO_ACCEPTCONN: i32 = 30;

// Kinds of what goes along with a message
/// Open files
pub const SCM_RIGHTS: i32 = 1;
/// Who sent it: the process, its user and its group, as three i32
pub const SCM_CREDENTIALS: i32 = 2;

// Limits
/// A write to a pipe of up to this size is never split
pub const PIPE_BUF: i32 = 4096;
/// The longest path, plus one
pub const PATH_MAX: i32 = 4096;
/// The longest name of one file
pub const NAME_MAX: i32 = 255;

// Paths
/// As dirfd: the current directory
pub const AT_FDCWD: i32 = -100;

// Flags for paths
/// If the path is a symlink, use the symlink itself
pub const AT_SYMLINK_NOFOLLOW: u32 = 0x100;
/// unlinkat: remove a directory
pub const AT_REMOVEDIR: u32 = 0x200;
/// faccessat: check the effective user
pub const AT_EACCESS: u32 = 0x200;
/// linkat: if the path is a symlink, use its target
pub const AT_SYMLINK_FOLLOW: u32 = 0x400;
/// With an empty path: use dirfd itself
pub const AT_EMPTY_PATH: u32 = 0x1000;

// File types
/// The bits of a mode that hold the type
pub const S_IFMT: u32 = 0o170000;
/// Pipe
pub const S_IFIFO: u32 = 0o10000;
/// Character device
pub const S_IFCHR: u32 = 0o20000;
/// Directory
pub const S_IFDIR: u32 = 0o40000;
/// Block device
pub const S_IFBLK: u32 = 0o60000;
/// Ordinary file
pub const S_IFREG: u32 = 0o100000;
/// Symlink
pub const S_IFLNK: u32 = 0o120000;
/// Socket
pub const S_IFSOCK: u32 = 0o140000;

// Types in directory entries
pub const DT_UNKNOWN: i32 = 0;
pub const DT_FIFO: i32 = 1;
pub const DT_CHR: i32 = 2;
pub const DT_DIR: i32 = 4;
pub const DT_BLK: i32 = 6;
pub const DT_REG: i32 = 8;
pub const DT_LNK: i32 = 10;
pub const DT_SOCK: i32 = 12;

// Access
/// Does it exist?
pub const F_OK: i32 = 0;
pub const X_OK: i32 = 1;
pub const W_OK: i32 = 2;
pub const R_OK: i32 = 4;

// Positions
/// From the start
pub const SEEK_SET: i32 = 0;
/// From the current position
pub const SEEK_CUR: i32 = 1;
/// From the end
pub const SEEK_END: i32 = 2;

// Commands for fcntl
pub const F_DUPFD: i32 = 0;
pub const F_GETFD: i32 = 1;
pub const F_SETFD: i32 = 2;
pub const F_GETFL: i32 = 3;
pub const F_SETFL: i32 = 4;
pub const F_DUPFD_CLOEXEC: i32 = 1030;
/// The flag for F_GETFD and F_SETFD
pub const FD_CLOEXEC: i32 = 1;

// Events for poll
/// There is something to read, or the end was reached
pub const POLLIN: i32 = 0x1;
pub const POLLPRI: i32 = 0x2;
/// There is room to write
pub const POLLOUT: i32 = 0x4;
/// Only reported: nobody can read from the pipe
pub const POLLERR: i32 = 0x8;
/// Only reported: nobody can write to the pipe any more
pub const POLLHUP: i32 = 0x10;
/// Only reported: not an open file number
pub const POLLNVAL: i32 = 0x20;

// Clocks
/// Since 1970
pub const CLOCK_REALTIME: i32 = 0;
/// Since the container started
pub const CLOCK_MONOTONIC: i32 = 1;

// Flags for clock_nanosleep
/// The time is a moment, not a duration
pub const TIMER_ABSTIME: u32 = 1;

// Special times for utimensat
/// As nsec: use the current time
pub const UTIME_NOW: i64 = 0x3fffffff;
/// As nsec: do not change this one
pub const UTIME_OMIT: i64 = 0x3ffffffe;

// Options for wait
/// Do not wait
pub const WNOHANG: u32 = 1;
/// Also report stopped children
pub const WUNTRACED: u32 = 2;
/// Also report continued children
pub const WCONTINUED: u32 = 8;

// Options for spawn
/// Use the group from the options
pub const SPAWN_SETPGROUP: u32 = 2;
/// Use default_signals
pub const SPAWN_SETSIGDEF: u32 = 4;
/// Use blocked_signals
pub const SPAWN_SETSIGMASK: u32 = 8;
/// Start a new session
pub const SPAWN_SETSID: u32 = 128;

// Actions for spawn
/// Close fd
pub const SPAWN_CLOSE: u32 = 1;
/// Make fd refer to the same open file as source
pub const SPAWN_DUP: u32 = 2;
/// Open a file as fd
pub const SPAWN_OPEN: u32 = 3;
/// Change the current directory to the path
pub const SPAWN_CHDIR: u32 = 4;
/// Change the current directory to the directory that is open as fd
pub const SPAWN_FCHDIR: u32 = 5;
/// Put the new process's group in the foreground of the terminal that is open as fd
pub const SPAWN_FOREGROUND: u32 = 6;

// Handlers
/// The default action
pub const SIG_DFL: u32 = 0;
/// Ignore the signal
pub const SIG_IGN: u32 = 1;

// Flags for sigaction
/// No SIGCHLD when children stop or continue
pub const SA_NOCLDSTOP: u32 = 0x1;
/// SIGCHLD: do not keep the status of children
pub const SA_NOCLDWAIT: u32 = 0x2;
/// The handler takes three arguments
pub const SA_SIGINFO: u32 = 0x4;
/// Accepted, but there is only one stack
pub const SA_ONSTACK: u32 = 0x8000000;
/// Continue an interrupted call
pub const SA_RESTART: u32 = 0x10000000;
/// Do not block the signal while its handler runs
pub const SA_NODEFER: u32 = 0x40000000;
/// Go back to the default when the handler starts
pub const SA_RESETHAND: u32 = 0x80000000;

// What sigprocmask does
/// Block these too
pub const SIG_BLOCK: i32 = 0;
/// Stop blocking these
pub const SIG_UNBLOCK: i32 = 1;
/// Block exactly these
pub const SIG_SETMASK: i32 = 2;

// When tcsetattr takes effect
/// At once
pub const TCSANOW: i32 = 0;
/// After all output
pub const TCSADRAIN: i32 = 1;
/// After all output, and drop unread input
pub const TCSAFLUSH: i32 = 2;

// Terminal input
/// Clear the eighth bit
pub const ISTRIP: u32 = 0o40;
/// Turn \n into \r
pub const INLCR: u32 = 0o100;
/// Drop \r
pub const IGNCR: u32 = 0o200;
/// Turn \r into \n
pub const ICRNL: u32 = 0o400;
/// Ctrl-S and Ctrl-Q stop and resume output
pub const IXON: u32 = 0o2000;
/// Characters can be several bytes
pub const IUTF8: u32 = 0o40000;

// Terminal output
/// Process output at all
pub const OPOST: u32 = 0o1;
/// Turn \n into \r\n
pub const ONLCR: u32 = 0o4;

// Terminal control
pub const B38400: u32 = 0o17;
pub const CS8: u32 = 0o60;
pub const CREAD: u32 = 0o200;

// Terminal behavior
/// Ctrl-C, Ctrl-\ and Ctrl-Z send signals
pub const ISIG: u32 = 0o1;
/// Handle input line by line
pub const ICANON: u32 = 0o2;
/// Show input
pub const ECHO: u32 = 0o10;
/// Erase characters on the screen
pub const ECHOE: u32 = 0o20;
/// Show that a line was dropped
pub const ECHOK: u32 = 0o40;
/// Show line ends even without ECHO
pub const ECHONL: u32 = 0o100;
/// Keep input when a signal is sent
pub const NOFLSH: u32 = 0o200;
/// Check background writes for SIGTTOU
pub const TOSTOP: u32 = 0o400;
/// Show control characters as ^X
pub const ECHOCTL: u32 = 0o1000;
/// Erase a dropped line on the screen
pub const ECHOKE: u32 = 0o4000;
/// Ctrl-W and Ctrl-V work
pub const IEXTEN: u32 = 0o100000;

// Special characters of the terminal
/// Ctrl-C
pub const VINTR: i32 = 0;
/// Ctrl-\
pub const VQUIT: i32 = 1;
/// Backspace
pub const VERASE: i32 = 2;
/// Ctrl-U
pub const VKILL: i32 = 3;
/// Ctrl-D
pub const VEOF: i32 = 4;
/// Without ICANON: how long to wait for more, in tenths of a second
pub const VTIME: i32 = 5;
/// Without ICANON: how many bytes to wait for
pub const VMIN: i32 = 6;
/// Ctrl-Q
pub const VSTART: i32 = 8;
/// Ctrl-S
pub const VSTOP: i32 = 9;
/// Ctrl-Z
pub const VSUSP: i32 = 10;
/// One more character that ends a line
pub const VEOL: i32 = 11;
/// Ctrl-W
pub const VWERASE: i32 = 14;
/// Ctrl-V
pub const VLNEXT: i32 = 15;
/// One more character that ends a line
pub const VEOL2: i32 = 16;

// Signals
pub const SIGHUP: i32 = 1;
/// Ctrl-C
pub const SIGINT: i32 = 2;
/// Ctrl-\
pub const SIGQUIT: i32 = 3;
pub const SIGILL: i32 = 4;
pub const SIGTRAP: i32 = 5;
pub const SIGABRT: i32 = 6;
pub const SIGBUS: i32 = 7;
pub const SIGFPE: i32 = 8;
/// Cannot be handled
pub const SIGKILL: i32 = 9;
pub const SIGUSR1: i32 = 10;
pub const SIGSEGV: i32 = 11;
pub const SIGUSR2: i32 = 12;
pub const SIGPIPE: i32 = 13;
pub const SIGALRM: i32 = 14;
pub const SIGTERM: i32 = 15;
pub const SIGCHLD: i32 = 17;
pub const SIGCONT: i32 = 18;
/// Cannot be handled
pub const SIGSTOP: i32 = 19;
/// Ctrl-Z
pub const SIGTSTP: i32 = 20;
pub const SIGTTIN: i32 = 21;
pub const SIGTTOU: i32 = 22;
pub const SIGURG: i32 = 23;
pub const SIGXCPU: i32 = 24;
pub const SIGXFSZ: i32 = 25;
pub const SIGVTALRM: i32 = 26;
pub const SIGPROF: i32 = 27;
pub const SIGWINCH: i32 = 28;
pub const SIGPOLL: i32 = 29;
pub const SIGSYS: i32 = 31;

// Error numbers
/// Not permitted
pub const EPERM: i32 = 1;
/// No such file or directory
pub const ENOENT: i32 = 2;
/// No such process
pub const ESRCH: i32 = 3;
/// Interrupted by a signal
pub const EINTR: i32 = 4;
/// Input or output error
pub const EIO: i32 = 5;
/// No such device or address
pub const ENXIO: i32 = 6;
/// Arguments too long
pub const E2BIG: i32 = 7;
/// Not a program
pub const ENOEXEC: i32 = 8;
/// Not an open file number
pub const EBADF: i32 = 9;
/// No child process
pub const ECHILD: i32 = 10;
/// Would have to wait, or out of processes
pub const EAGAIN: i32 = 11;
/// Out of memory
pub const ENOMEM: i32 = 12;
/// Permission denied
pub const EACCES: i32 = 13;
/// Address outside the program's memory
pub const EFAULT: i32 = 14;
/// In use
pub const EBUSY: i32 = 16;
/// File exists
pub const EEXIST: i32 = 17;
/// Link to another file system
pub const EXDEV: i32 = 18;
/// No such device
pub const ENODEV: i32 = 19;
/// Not a directory
pub const ENOTDIR: i32 = 20;
/// Is a directory
pub const EISDIR: i32 = 21;
/// Invalid argument
pub const EINVAL: i32 = 22;
/// Too many open files in the container
pub const ENFILE: i32 = 23;
/// Too many open files in the process
pub const EMFILE: i32 = 24;
/// Not a terminal
pub const ENOTTY: i32 = 25;
/// The program file is in use
pub const ETXTBSY: i32 = 26;
/// File too large
pub const EFBIG: i32 = 27;
/// No space left
pub const ENOSPC: i32 = 28;
/// Has no position to move
pub const ESPIPE: i32 = 29;
/// Read-only file system
pub const EROFS: i32 = 30;
/// Too many links
pub const EMLINK: i32 = 31;
/// Nobody can read from the pipe
pub const EPIPE: i32 = 32;
/// Argument outside the domain of the function
pub const EDOM: i32 = 33;
/// Result too large
pub const ERANGE: i32 = 34;
/// Would wait forever
pub const EDEADLK: i32 = 35;
/// Name too long
pub const ENAMETOOLONG: i32 = 36;
/// No locks available
pub const ENOLCK: i32 = 37;
/// Call not supported
pub const ENOSYS: i32 = 38;
/// Directory not empty
pub const ENOTEMPTY: i32 = 39;
/// Too many symbolic links
pub const ELOOP: i32 = 40;
/// No message of that type
pub const ENOMSG: i32 = 42;
/// Identifier removed
pub const EIDRM: i32 = 43;
/// Link was cut
pub const ENOLINK: i32 = 67;
/// Protocol error
pub const EPROTO: i32 = 71;
/// Reserved
pub const EMULTIHOP: i32 = 72;
/// Bad message
pub const EBADMSG: i32 = 74;
/// Value too large for its type
pub const EOVERFLOW: i32 = 75;
/// Invalid byte sequence
pub const EILSEQ: i32 = 84;
/// Not a socket
pub const ENOTSOCK: i32 = 88;
/// Destination address needed
pub const EDESTADDRREQ: i32 = 89;
/// Message too long
pub const EMSGSIZE: i32 = 90;
/// Wrong protocol type for the socket
pub const EPROTOTYPE: i32 = 91;
/// Protocol option not available
pub const ENOPROTOOPT: i32 = 92;
/// Protocol not supported
pub const EPROTONOSUPPORT: i32 = 93;
/// Not supported on this socket or file
pub const EOPNOTSUPP: i32 = 95;
/// Not supported. The same number as EOPNOTSUPP
pub const ENOTSUP: i32 = 95;
/// Address family not supported
pub const EAFNOSUPPORT: i32 = 97;
/// Address in use
pub const EADDRINUSE: i32 = 98;
/// Address not available
pub const EADDRNOTAVAIL: i32 = 99;
/// Network is down
pub const ENETDOWN: i32 = 100;
/// Network cannot be reached
pub const ENETUNREACH: i32 = 101;
/// Connection dropped by the network
pub const ENETRESET: i32 = 102;
/// Connection aborted
pub const ECONNABORTED: i32 = 103;
/// Connection reset
pub const ECONNRESET: i32 = 104;
/// No buffer space
pub const ENOBUFS: i32 = 105;
/// Already connected
pub const EISCONN: i32 = 106;
/// Not connected
pub const ENOTCONN: i32 = 107;
/// Timed out
pub const ETIMEDOUT: i32 = 110;
/// Connection refused
pub const ECONNREFUSED: i32 = 111;
/// Host cannot be reached
pub const EHOSTUNREACH: i32 = 113;
/// Already in progress
pub const EALREADY: i32 = 114;
/// In progress
pub const EINPROGRESS: i32 = 115;
/// Reserved
pub const ESTALE: i32 = 116;
/// The files of a container or an image are damaged
pub const EUCLEAN: i32 = 117;
/// Reserved
pub const EDQUOT: i32 = 122;
/// Canceled
pub const ECANCELED: i32 = 125;
/// The previous owner died
pub const EOWNERDEAD: i32 = 130;
/// State cannot be recovered
pub const ENOTRECOVERABLE: i32 = 131;

/// Text inside the program's memory. There is no zero byte at the end.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct String {
    pub ptr: *const u8,
    pub len: u32,
}

const _: () = {
    assert!(core::mem::size_of::<String>() == 8);
    assert!(core::mem::offset_of!(String, ptr) == 0);
    assert!(core::mem::offset_of!(String, len) == 4);
};

/// A point in time, or a duration.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Timespec {
    pub sec: i64,
    pub nsec: i64,
}

const _: () = {
    assert!(core::mem::size_of::<Timespec>() == 16);
    assert!(core::mem::offset_of!(Timespec, sec) == 0);
    assert!(core::mem::offset_of!(Timespec, nsec) == 8);
};

/// What to start. New fields can be added at the end, because the program passes
/// the size it knows about. Missing fields count as zero.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SpawnOptions {
    /// The program file
    pub path: String,
    /// The arguments, starting with the program's name
    pub args: *const String,
    pub args_count: u32,
    /// The environment, as NAME=value
    pub env: *const String,
    pub env_count: u32,
    /// What the new process does before the program starts, in order
    pub actions: *const SpawnAction,
    pub actions_count: u32,
    /// Which of the fields below to use, and SPAWN_SETSID
    pub flags: u32,
    /// With SPAWN_SETPGROUP: the process group to join, or 0 for a new one
    pub group: i32,
    /// With SPAWN_SETSIGDEF: signals that are no longer ignored
    pub default_signals: u64,
    /// With SPAWN_SETSIGMASK: signals that start out blocked
    pub blocked_signals: u64,
}

const _: () = {
    assert!(core::mem::size_of::<SpawnOptions>() == 56);
    assert!(core::mem::offset_of!(SpawnOptions, path) == 0);
    assert!(core::mem::offset_of!(SpawnOptions, args) == 8);
    assert!(core::mem::offset_of!(SpawnOptions, args_count) == 12);
    assert!(core::mem::offset_of!(SpawnOptions, env) == 16);
    assert!(core::mem::offset_of!(SpawnOptions, env_count) == 20);
    assert!(core::mem::offset_of!(SpawnOptions, actions) == 24);
    assert!(core::mem::offset_of!(SpawnOptions, actions_count) == 28);
    assert!(core::mem::offset_of!(SpawnOptions, flags) == 32);
    assert!(core::mem::offset_of!(SpawnOptions, group) == 36);
    assert!(core::mem::offset_of!(SpawnOptions, default_signals) == 40);
    assert!(core::mem::offset_of!(SpawnOptions, blocked_signals) == 48);
};

/// One thing that a new process does before its program starts.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SpawnAction {
    /// SPAWN_CLOSE and so on
    pub kind: u32,
    /// The open file number to change or use
    pub fd: i32,
    /// SPAWN_DUP: the number to copy
    pub source: i32,
    /// SPAWN_OPEN: as in openat
    pub flags: u32,
    /// SPAWN_OPEN: as in openat
    pub mode: u32,
    /// SPAWN_OPEN: the file to open. SPAWN_CHDIR: the directory
    pub path: String,
}

const _: () = {
    assert!(core::mem::size_of::<SpawnAction>() == 28);
    assert!(core::mem::offset_of!(SpawnAction, kind) == 0);
    assert!(core::mem::offset_of!(SpawnAction, fd) == 4);
    assert!(core::mem::offset_of!(SpawnAction, source) == 8);
    assert!(core::mem::offset_of!(SpawnAction, flags) == 12);
    assert!(core::mem::offset_of!(SpawnAction, mode) == 16);
    assert!(core::mem::offset_of!(SpawnAction, path) == 20);
};

/// A part of the program's memory.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Range {
    pub start: u32,
    pub length: u32,
}

const _: () = {
    assert!(core::mem::size_of::<Range>() == 8);
    assert!(core::mem::offset_of!(Range, start) == 0);
    assert!(core::mem::offset_of!(Range, length) == 4);
};

/// The start of what getargs returns. The arguments follow, then the environment.
/// Each one ends with a zero byte, because that is what C programs need.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ArgsHeader {
    pub args_count: u32,
    pub env_count: u32,
}

const _: () = {
    assert!(core::mem::size_of::<ArgsHeader>() == 8);
    assert!(core::mem::offset_of!(ArgsHeader, args_count) == 0);
    assert!(core::mem::offset_of!(ArgsHeader, env_count) == 4);
};

/// What a program does with a signal.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Sigaction {
    /// SIG_DFL, SIG_IGN, or a function pointer of the program
    pub handler: u32,
    /// SA_RESTART and so on
    pub flags: u32,
    /// Signals that are also blocked while the handler runs
    pub mask: u64,
}

const _: () = {
    assert!(core::mem::size_of::<Sigaction>() == 16);
    assert!(core::mem::offset_of!(Sigaction, handler) == 0);
    assert!(core::mem::offset_of!(Sigaction, flags) == 4);
    assert!(core::mem::offset_of!(Sigaction, mask) == 8);
};

/// Everything about a file except its name and contents.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Stat {
    /// The file system
    pub dev: u64,
    /// The file's number in it
    pub ino: u64,
    pub mode: u32,
    /// How many names the file has
    pub nlink: u32,
    pub uid: u32,
    pub gid: u32,
    /// For a device: which one
    pub rdev: u64,
    pub size: i64,
    /// Space in use, in units of 512 bytes
    pub blocks: i64,
    /// A good size for reads and writes
    pub block_size: u32,
    pub reserved: u32,
    /// Last read
    pub atim: Timespec,
    /// Last change of the contents
    pub mtim: Timespec,
    /// Last change of anything
    pub ctim: Timespec,
}

const _: () = {
    assert!(core::mem::size_of::<Stat>() == 112);
    assert!(core::mem::offset_of!(Stat, dev) == 0);
    assert!(core::mem::offset_of!(Stat, ino) == 8);
    assert!(core::mem::offset_of!(Stat, mode) == 16);
    assert!(core::mem::offset_of!(Stat, nlink) == 20);
    assert!(core::mem::offset_of!(Stat, uid) == 24);
    assert!(core::mem::offset_of!(Stat, gid) == 28);
    assert!(core::mem::offset_of!(Stat, rdev) == 32);
    assert!(core::mem::offset_of!(Stat, size) == 40);
    assert!(core::mem::offset_of!(Stat, blocks) == 48);
    assert!(core::mem::offset_of!(Stat, block_size) == 56);
    assert!(core::mem::offset_of!(Stat, reserved) == 60);
    assert!(core::mem::offset_of!(Stat, atim) == 64);
    assert!(core::mem::offset_of!(Stat, mtim) == 80);
    assert!(core::mem::offset_of!(Stat, ctim) == 96);
};

/// How large a file system is, and how much of it is free. This is the layout of Linux on 32-bit CPUs.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Statvfs {
    /// Linux's number for this kind of file system
    pub kind: u32,
    pub block_size: u32,
    pub blocks: u64,
    /// Free blocks
    pub free: u64,
    /// Free blocks for everybody but the administrator
    pub available: u64,
    pub files: u64,
    /// How many files can be created
    pub free_files: u64,
    pub id: u64,
    pub longest_name: u32,
    /// The unit of the numbers of blocks
    pub fragment_size: u32,
    /// ST_RDONLY and so on
    pub flags: u32,
    pub reserved: [u32; 5],
}

const _: () = {
    assert!(core::mem::size_of::<Statvfs>() == 88);
    assert!(core::mem::offset_of!(Statvfs, kind) == 0);
    assert!(core::mem::offset_of!(Statvfs, block_size) == 4);
    assert!(core::mem::offset_of!(Statvfs, blocks) == 8);
    assert!(core::mem::offset_of!(Statvfs, free) == 16);
    assert!(core::mem::offset_of!(Statvfs, available) == 24);
    assert!(core::mem::offset_of!(Statvfs, files) == 32);
    assert!(core::mem::offset_of!(Statvfs, free_files) == 40);
    assert!(core::mem::offset_of!(Statvfs, id) == 48);
    assert!(core::mem::offset_of!(Statvfs, longest_name) == 56);
    assert!(core::mem::offset_of!(Statvfs, fragment_size) == 60);
    assert!(core::mem::offset_of!(Statvfs, flags) == 64);
    assert!(core::mem::offset_of!(Statvfs, reserved) == 68);
};

/// One entry of getdents. The name follows and ends with a zero byte. The next entry
/// starts `size` bytes after this one. This is Linux's layout.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct DirectoryEntry {
    pub ino: u64,
    /// The position after this entry, for lseek
    pub next: i64,
    /// A multiple of 8
    pub size: u16,
    /// DT_REG and so on
    pub kind: u8,
    pub name: [u8; 0],
}

const _: () = {
    assert!(core::mem::size_of::<DirectoryEntry>() == 24);
    assert!(core::mem::offset_of!(DirectoryEntry, ino) == 0);
    assert!(core::mem::offset_of!(DirectoryEntry, next) == 8);
    assert!(core::mem::offset_of!(DirectoryEntry, size) == 16);
    assert!(core::mem::offset_of!(DirectoryEntry, kind) == 18);
    assert!(core::mem::offset_of!(DirectoryEntry, name) == 19);
};

/// One open file to wait for.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Pollfd {
    /// A negative number is skipped
    pub fd: i32,
    /// What to wait for: POLLIN and POLLOUT
    pub events: i16,
    /// Filled in: what is the case
    pub revents: i16,
}

const _: () = {
    assert!(core::mem::size_of::<Pollfd>() == 8);
    assert!(core::mem::offset_of!(Pollfd, fd) == 0);
    assert!(core::mem::offset_of!(Pollfd, events) == 4);
    assert!(core::mem::offset_of!(Pollfd, revents) == 6);
};

/// One piece of the data of a message.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Iovec {
    /// recvmsg writes there
    pub base: *mut u8,
    pub len: u32,
}

const _: () = {
    assert!(core::mem::size_of::<Iovec>() == 8);
    assert!(core::mem::offset_of!(Iovec, base) == 0);
    assert!(core::mem::offset_of!(Iovec, len) == 4);
};

/// A message, for sendmsg and recvmsg. recvmsg changes the lengths to what it filled in.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Msghdr {
    /// The address of the other side, or null
    pub name: *mut u8,
    pub name_len: u32,
    /// The pieces of the data
    pub iov: *const Iovec,
    pub iov_count: u32,
    /// What goes along with the data: several cmsghdr, or null
    pub control: *mut u8,
    pub control_len: u32,
    /// Filled in by recvmsg: MSG_TRUNC and so on
    pub flags: u32,
}

const _: () = {
    assert!(core::mem::size_of::<Msghdr>() == 28);
    assert!(core::mem::offset_of!(Msghdr, name) == 0);
    assert!(core::mem::offset_of!(Msghdr, name_len) == 4);
    assert!(core::mem::offset_of!(Msghdr, iov) == 8);
    assert!(core::mem::offset_of!(Msghdr, iov_count) == 12);
    assert!(core::mem::offset_of!(Msghdr, control) == 16);
    assert!(core::mem::offset_of!(Msghdr, control_len) == 20);
    assert!(core::mem::offset_of!(Msghdr, flags) == 24);
};

/// The start of something that goes along with a message. Its data follows at once,
/// and the next one begins at a multiple of 4.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Cmsghdr {
    /// With this header
    pub len: u32,
    /// SOL_SOCKET
    pub level: i32,
    /// SCM_RIGHTS: numbers of open files, which the receiver gets
    pub kind: i32,
}

const _: () = {
    assert!(core::mem::size_of::<Cmsghdr>() == 12);
    assert!(core::mem::offset_of!(Cmsghdr, len) == 0);
    assert!(core::mem::offset_of!(Cmsghdr, level) == 4);
    assert!(core::mem::offset_of!(Cmsghdr, kind) == 8);
};

/// Terminal settings. This is the layout of Linux's own call, not that of a C library.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Termios {
    /// Input: ICRNL and so on
    pub iflag: u32,
    /// Output: OPOST, ONLCR
    pub oflag: u32,
    /// Control. Kept, but without effect
    pub cflag: u32,
    /// Local: ICANON, ECHO, ISIG and so on
    pub lflag: u32,
    pub line: u8,
    /// Special characters, by VINTR and so on
    pub cc: [u8; 19],
}

const _: () = {
    assert!(core::mem::size_of::<Termios>() == 36);
    assert!(core::mem::offset_of!(Termios, iflag) == 0);
    assert!(core::mem::offset_of!(Termios, oflag) == 4);
    assert!(core::mem::offset_of!(Termios, cflag) == 8);
    assert!(core::mem::offset_of!(Termios, lflag) == 12);
    assert!(core::mem::offset_of!(Termios, line) == 16);
    assert!(core::mem::offset_of!(Termios, cc) == 17);
};

/// The size of a terminal.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Winsize {
    pub row: u16,
    pub col: u16,
    pub xpixel: u16,
    pub ypixel: u16,
}

const _: () = {
    assert!(core::mem::size_of::<Winsize>() == 8);
    assert!(core::mem::offset_of!(Winsize, row) == 0);
    assert!(core::mem::offset_of!(Winsize, col) == 2);
    assert!(core::mem::offset_of!(Winsize, xpixel) == 4);
    assert!(core::mem::offset_of!(Winsize, ypixel) == 6);
};

impl Default for String {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Timespec {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for SpawnOptions {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for SpawnAction {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Range {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for ArgsHeader {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Sigaction {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Stat {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Statvfs {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for DirectoryEntry {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Pollfd {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Iovec {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Msghdr {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Cmsghdr {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Termios {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

impl Default for Winsize {
    fn default() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

#[link(wasm_import_module = "wosix_1")]
unsafe extern "C" {
    /// Starts a program in a new process. The new process gets copies of the caller's
    /// open files, except those marked O_CLOEXEC, and its current directory, umask,
    /// blocked and ignored signals. Then the actions are applied. If the program turns
    /// out to be broken after spawn has returned, the new process exits with status 127.
    /// Returns the new process, or a negative error number.
    pub fn spawn(options: *const SpawnOptions, options_size: u32) -> i32;
    /// Replaces the program of this process. Takes the same options as spawn, but only
    /// the path, the arguments and the environment may be used. Files marked O_CLOEXEC
    /// are closed, and signals with a handler go back to their default. After `vfork`,
    /// it also returns if it succeeds, see there.
    /// Only returns if it fails, with a negative error number.
    pub fn exec(options: *const SpawnOptions, options_size: u32) -> i32;
    /// Ends the process. The parent sees the lowest 8 bits of the status. Only returns after `vfork`.
    pub fn exit(status: i32) -> !;
    /// Creates a new process with copies of the same things as `spawn`, and with the same
    /// signal handlers. The calling thread goes on as this new process, in the same memory,
    /// until it calls `exec` or `exit`. Then the program runs elsewhere, or the new process
    /// has ended, and the thread belongs to the caller of `vfork` again: `exec` returns the
    /// number of the new process, and `exit` returns as well. Until then, the new process
    /// gets no signals. It can call `vfork` itself.
    /// Returns 0, as the new process, or a negative error number.
    pub fn vfork() -> i32;
    /// Copies the process. The new process starts with a new instance of the program. Then
    /// it gets a copy of these ranges of the memory, and calls the export `wosix_forked`
    /// with `state` instead of `_start`. A program that wants to go on where it was has to
    /// save its stack in memory before, because wasm hides the real one. The C library does
    /// that, see libc/port/src/process/wasm32/wosix_fork.c.
    /// Returns the new process, or a negative error number.
    pub fn fork(state: *const u8, ranges: *const Range, count: u32) -> i32;
    /// Waits for a child to end. pid is a process, -1 for any child, 0 for any child in
    /// the caller's process group, or minus a group number. The status has Linux's
    /// layout: the exit status in bits 8 to 15, or the signal that ended the process in
    /// bits 0 to 6.
    /// Returns the process that ended, or 0 with WNOHANG if none has, or a negative error number.
    pub fn wait(pid: i32, status: *mut i32, options: u32) -> i32;
    /// Copies the program's arguments and environment, in the layout that starts with
    /// args_header. If the buffer is too small, nothing is copied. Call it with a
    /// length of 0 to learn the size. POSIX has no such call: there, exec puts the
    /// arguments in the new program's memory, which a wasm kernel cannot do because
    /// only the program knows where it has room.
    /// Returns the size of the whole block, or a negative error number.
    pub fn getargs(buf: *mut u8, len: u32) -> i32;
    /// Cannot fail.
    /// Returns the caller's process number.
    pub fn getpid() -> i32;
    /// Cannot fail.
    /// Returns the parent's process number, or 0 for process 1.
    pub fn getppid() -> i32;
    /// Returns the group of a process, or of the caller with 0.
    /// Returns the process group, or a negative error number.
    pub fn getpgid(pid: i32) -> i32;
    /// Moves the caller (pid 0) or one of its children to a process group in the same
    /// session. Group 0 stands for a new group with the number of that process.
    /// Returns 0, or a negative error number.
    pub fn setpgid(pid: i32, group: i32) -> i32;
    /// Starts a new session without a terminal. Fails if the caller already leads a process group.
    /// Returns the new session, which is also the new process group, or a negative error number.
    pub fn setsid() -> i32;
    /// Cannot fail.
    /// Returns the user.
    pub fn getuid() -> i32;
    /// Cannot fail.
    /// Returns the user whose permissions count.
    pub fn geteuid() -> i32;
    /// Cannot fail.
    /// Returns the group.
    pub fn getgid() -> i32;
    /// Cannot fail.
    /// Returns the group whose permissions count.
    pub fn getegid() -> i32;
    /// Lists the groups of the user besides the main one. With a count of 0, it only returns the number.
    /// Returns how many other groups the user is in, or a negative error number.
    pub fn getgroups(count: u32, groups: *mut u32) -> i32;
    /// Sends a signal to a process, to the caller's process group (pid 0), to every
    /// process except process 1 and the caller (-1), or to a process group (minus the
    /// group number). Signal 0 only checks that the target exists. Process 1 only
    /// receives signals that it has a handler for, as in a Linux container.
    /// Returns 0, or a negative error number.
    pub fn kill(pid: i32, sig: i32) -> i32;
    /// Changes what the program does with a signal, and reports what it did before. A
    /// handler runs at the end of a call, or at a check-in. The kernel then calls the
    /// program's export `wosix_signal` with the handler, the signal, its flags, and four
    /// numbers for siginfo_t: code, process, user and status.
    /// Returns 0, or a negative error number.
    pub fn sigaction(sig: i32, action: *const Sigaction, old: *mut Sigaction) -> i32;
    /// Changes which signals are blocked. A blocked signal waits until it is no longer blocked.
    /// Returns 0, or a negative error number.
    pub fn sigprocmask(how: i32, set: *const u64, old: *mut u64) -> i32;
    /// Blocks exactly these signals, waits until a handler has run, and then blocks the same signals as before.
    /// Returns only an error, or a negative error number.
    pub fn sigsuspend(mask: u64) -> i32;
    /// Sends SIGALRM to the process after this many nanoseconds. If `every` is not 0, the
    /// signal comes again each time after that many more. A process has one alarm: a new one
    /// takes the place of the old one, and 0 turns it off.
    /// Returns how many nanoseconds the previous alarm had left, or 0, or a negative error number.
    pub fn alarm(after: i64, every: i64) -> i64;
    /// Opens a file. With O_CREAT it is created with this mode, minus the umask.
    /// Returns the open file number, or a negative error number.
    pub fn openat(dirfd: i32, path: *const u8, path_len: u32, flags: u32, mode: u32) -> i32;
    /// Closes an open file number.
    /// Returns 0, or a negative error number.
    pub fn close(fd: i32) -> i32;
    /// Reads from an open file. Waits until there is something to read, unless the file has O_NONBLOCK.
    /// Returns the number of bytes, or 0 at the end, or a negative error number.
    pub fn read(fd: i32, buf: *mut u8, len: u32) -> i32;
    /// Writes to an open file. A pipe takes up to PIPE_BUF bytes in one piece. Writing
    /// to a pipe that nobody can read from fails with EPIPE and sends SIGPIPE.
    /// Returns the number of bytes, or a negative error number.
    pub fn write(fd: i32, buf: *const u8, len: u32) -> i32;
    /// Reads from a position in a file, and does not move the file's own position.
    /// Returns the number of bytes, or 0 at the end, or a negative error number.
    pub fn pread(fd: i32, buf: *mut u8, len: u32, position: i64) -> i32;
    /// Writes to a position in a file, and does not move the file's own position.
    /// Returns the number of bytes, or a negative error number.
    pub fn pwrite(fd: i32, buf: *const u8, len: u32, position: i64) -> i32;
    /// Moves the position of an open file: SEEK_SET, SEEK_CUR or SEEK_END. In a directory, only to 0 or to a `next` from getdents.
    /// Returns the new position, or a negative error number.
    pub fn lseek(fd: i32, offset: i64, whence: i32) -> i64;
    /// Makes a file shorter or longer. New space is filled with zeros.
    /// Returns 0, or a negative error number.
    pub fn ftruncate(fd: i32, size: i64) -> i32;
    /// Returns once everything written to the file is safe.
    /// Returns 0, or a negative error number.
    pub fn fsync(fd: i32) -> i32;
    /// Gives an open file a second number, the lowest that is free.
    /// Returns the new number, or a negative error number.
    pub fn dup(fd: i32) -> i32;
    /// Makes new_fd refer to the same open file as fd, and closes what new_fd was before. Flag: O_CLOEXEC.
    /// Returns new_fd, or a negative error number.
    pub fn dup3(fd: i32, new_fd: i32, flags: u32) -> i32;
    /// Works on an open file: F_DUPFD and F_DUPFD_CLOEXEC copy it to a number that is at
    /// least the argument, F_GETFD and F_SETFD read and set FD_CLOEXEC, F_GETFL and
    /// F_SETFL read and set its flags. Of those, only O_APPEND and O_NONBLOCK change.
    /// Returns depends on the command, or a negative error number.
    pub fn fcntl(fd: i32, command: i32, argument: i32) -> i32;
    /// Creates a pipe. fds[0] is the reading end and fds[1] the writing end. Flags: O_CLOEXEC, O_NONBLOCK.
    /// Returns 0, or a negative error number.
    pub fn pipe2(fds: *mut [i32; 2], flags: u32) -> i32;
    /// Waits until one of several open files is ready. Without a timeout it waits
    /// forever. With a mask, exactly those signals are blocked while it waits. This is
    /// POSIX's ppoll. The C library builds poll, select and pselect on it.
    /// Returns how many files have something to report, or 0 when the time is up, or a negative error number.
    pub fn poll(fds: *mut Pollfd, count: u32, timeout: *const Timespec, mask: *const u64) -> i32;
    /// Describes an open file.
    /// Returns 0, or a negative error number.
    pub fn fstat(fd: i32, stat: *mut Stat) -> i32;
    /// Describes a file. Flag: AT_SYMLINK_NOFOLLOW.
    /// Returns 0, or a negative error number.
    pub fn fstatat(dirfd: i32, path: *const u8, path_len: u32, stat: *mut Stat, flags: u32) -> i32;
    /// Checks whether the caller may read (R_OK), write (W_OK) or run (X_OK) a file. Flags: AT_EACCESS, AT_SYMLINK_NOFOLLOW.
    /// Returns 0, or a negative error number.
    pub fn faccessat(dirfd: i32, path: *const u8, path_len: u32, access: i32, flags: u32) -> i32;
    /// Reads the next entries of an open directory, each one a directory_entry.
    /// Returns the number of bytes, or 0 at the end, or a negative error number.
    pub fn getdents(fd: i32, buf: *mut u8, len: u32) -> i32;
    /// Creates a directory with this mode, minus the umask.
    /// Returns 0, or a negative error number.
    pub fn mkdirat(dirfd: i32, path: *const u8, path_len: u32, mode: u32) -> i32;
    /// Removes a name of a file, or an empty directory with AT_REMOVEDIR. An open file can still be used.
    /// Returns 0, or a negative error number.
    pub fn unlinkat(dirfd: i32, path: *const u8, path_len: u32, flags: u32) -> i32;
    /// Gives a file another name, in the same file system. Replaces what had that name before, in one step.
    /// Returns 0, or a negative error number.
    pub fn renameat(from_dirfd: i32, from: *const u8, from_len: u32, to_dirfd: i32, to: *const u8, to_len: u32) -> i32;
    /// Gives a file one more name. Flag: AT_SYMLINK_FOLLOW, to link to the target of a symlink and not to the symlink.
    /// Returns 0, or a negative error number.
    pub fn linkat(from_dirfd: i32, from: *const u8, from_len: u32, to_dirfd: i32, to: *const u8, to_len: u32, flags: u32) -> i32;
    /// Creates a symlink. The target does not have to exist.
    /// Returns 0, or a negative error number.
    pub fn symlinkat(target: *const u8, target_len: u32, dirfd: i32, path: *const u8, path_len: u32) -> i32;
    /// Reads the target of a symlink. There is no zero byte at the end.
    /// Returns the number of bytes. If the target is longer, the rest is lost, or a negative error number.
    pub fn readlinkat(dirfd: i32, path: *const u8, path_len: u32, buf: *mut u8, len: u32) -> i32;
    /// Changes a file's permissions. Flags: AT_SYMLINK_NOFOLLOW, and AT_EMPTY_PATH for dirfd itself.
    /// Returns 0, or a negative error number.
    pub fn fchmodat(dirfd: i32, path: *const u8, path_len: u32, mode: u32, flags: u32) -> i32;
    /// Changes a file's owner and group. -1 leaves one as it is. Flags: AT_SYMLINK_NOFOLLOW, and AT_EMPTY_PATH for dirfd itself.
    /// Returns 0, or a negative error number.
    pub fn fchownat(dirfd: i32, path: *const u8, path_len: u32, uid: u32, gid: u32, flags: u32) -> i32;
    /// Sets when a file was last read and changed. Without times, both become the
    /// current time. nsec can be UTIME_NOW or UTIME_OMIT. Flags: AT_SYMLINK_NOFOLLOW, and
    /// AT_EMPTY_PATH for dirfd itself.
    /// Returns 0, or a negative error number.
    pub fn utimensat(dirfd: i32, path: *const u8, path_len: u32, times: *const [Timespec; 2], flags: u32) -> i32;
    /// Changes the current directory.
    /// Returns 0, or a negative error number.
    pub fn chdir(path: *const u8, path_len: u32) -> i32;
    /// Changes the current directory to an open directory.
    /// Returns 0, or a negative error number.
    pub fn fchdir(fd: i32) -> i32;
    /// Returns the path of the current directory. There is no zero byte at the end.
    /// Returns the length of the path, without a zero byte, or a negative error number.
    pub fn getcwd(buf: *mut u8, len: u32) -> i32;
    /// Creates a FIFO, a socket, a device or an empty file, depending on the file type in the mode. The umask applies.
    /// Returns 0, or a negative error number.
    pub fn mknodat(dirfd: i32, path: *const u8, path_len: u32, mode: u32, device: u64) -> i32;
    /// Describes the file system that a file is in. With AT_EMPTY_PATH and an empty path, that is the open file `dirfd`.
    /// Returns 0, or a negative error number.
    pub fn statvfsat(dirfd: i32, path: *const u8, path_len: u32, result: *mut Statvfs, flags: u32) -> i32;
    /// Sets which permissions new files do not get.
    /// Returns the previous mask.
    pub fn umask(mask: u32) -> i32;
    /// Reads the settings of a terminal.
    /// Returns 0, or a negative error number.
    pub fn tcgetattr(fd: i32, termios: *mut Termios) -> i32;
    /// Changes the settings of a terminal: TCSANOW, TCSADRAIN, or TCSAFLUSH to also drop input that nobody has read.
    /// Returns 0, or a negative error number.
    pub fn tcsetattr(fd: i32, action: i32, termios: *const Termios) -> i32;
    /// Returns the process group that Ctrl-C goes to.
    /// Returns the process group in the foreground, or a negative error number.
    pub fn tcgetpgrp(fd: i32) -> i32;
    /// Puts a process group of the caller's session in the foreground.
    /// Returns 0, or a negative error number.
    pub fn tcsetpgrp(fd: i32, group: i32) -> i32;
    /// Returns the size of a terminal. SIGWINCH reports a change.
    /// Returns 0, or a negative error number.
    pub fn tcgetwinsize(fd: i32, size: *mut Winsize) -> i32;
    /// Reads a clock: CLOCK_REALTIME or CLOCK_MONOTONIC.
    /// Returns 0, or a negative error number.
    pub fn clock_gettime(clock: i32, time: *mut Timespec) -> i32;
    /// Sleeps for a while, or with TIMER_ABSTIME until a moment. If a signal ends the
    /// sleep early, `left` says how much was left.
    /// Returns 0, or a negative error number.
    pub fn clock_nanosleep(clock: i32, flags: u32, time: *const Timespec, left: *mut Timespec) -> i32;
    /// Creates a socket. The families are AF_UNIX, AF_INET and AF_INET6. The kind is
    /// SOCK_STREAM and so on, with SOCK_CLOEXEC and SOCK_NONBLOCK. A protocol of 0 is
    /// the usual one. read, write, poll and close work on sockets too.
    /// Returns the number of the socket, or a negative error number.
    pub fn socket(family: i32, kind: u32, protocol: i32) -> i32;
    /// Creates two sockets that are connected to each other. The family has to be AF_UNIX.
    /// Returns 0, or a negative error number.
    pub fn socketpair(family: i32, kind: u32, protocol: i32, fds: *mut [i32; 2]) -> i32;
    /// Gives a socket an address of its own. Port 0 means any free one. For AF_UNIX, this creates a file.
    /// Returns 0, or a negative error number.
    pub fn bind(fd: i32, address: *const u8, len: u32) -> i32;
    /// Lets others connect to a socket. The backlog says how many can wait for accept4.
    /// Returns 0, or a negative error number.
    pub fn listen(fd: i32, backlog: i32) -> i32;
    /// Waits until somebody connects. `address` gets the address of the other side. At
    /// first, `len` says how much fits, and then how long the address is. Flags:
    /// SOCK_CLOEXEC, SOCK_NONBLOCK.
    /// Returns the number of a new socket, for this connection, or a negative error number.
    pub fn accept4(fd: i32, address: *mut u8, len: *mut u32, flags: u32) -> i32;
    /// Connects a socket to an address. With O_NONBLOCK, this can return EINPROGRESS. The
    /// socket is ready for writing once there is a result, and SO_ERROR has it. For
    /// SOCK_DGRAM, it only sets where messages go from now on.
    /// Returns 0, or a negative error number.
    pub fn connect(fd: i32, address: *const u8, len: u32) -> i32;
    /// Sends data over a socket. If nobody can receive it any more, the process also gets
    /// SIGPIPE, except with MSG_NOSIGNAL. The C library builds send and sendto on this.
    /// Returns the number of bytes, or a negative error number.
    pub fn sendmsg(fd: i32, message: *const Msghdr, flags: u32) -> i32;
    /// Receives data from a socket. The C library builds recv and recvfrom on this.
    /// Returns the number of bytes, or 0 at the end, or a negative error number.
    pub fn recvmsg(fd: i32, message: *mut Msghdr, flags: u32) -> i32;
    /// Ends one or both directions of a connection: SHUT_RD, SHUT_WR or SHUT_RDWR.
    /// Returns 0, or a negative error number.
    pub fn shutdown(fd: i32, how: i32) -> i32;
    /// Reads an option. Levels, options and values are those of Linux. Most values are an
    /// i32. SO_RCVTIMEO and SO_SNDTIMEO are two i64: seconds and microseconds.
    /// Returns 0, or a negative error number.
    pub fn getsockopt(fd: i32, level: i32, option: i32, value: *mut u8, len: *mut u32) -> i32;
    /// Changes an option. See getsockopt.
    /// Returns 0, or a negative error number.
    pub fn setsockopt(fd: i32, level: i32, option: i32, value: *const u8, len: u32) -> i32;
    /// Returns the socket's own address. At first, `len` says how much fits, and then how long the address is.
    /// Returns 0, or a negative error number.
    pub fn getsockname(fd: i32, address: *mut u8, len: *mut u32) -> i32;
    /// Returns the address of the other side of a connection. See getsockname.
    /// Returns 0, or a negative error number.
    pub fn getpeername(fd: i32, address: *mut u8, len: *mut u32) -> i32;
}
