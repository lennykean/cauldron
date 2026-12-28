/* Generated from wosix.toml by generate.mjs. Do not edit. */
#ifndef WOSIX_H
#define WOSIX_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Open flags */
#define WOSIX_O_RDONLY    0
#define WOSIX_O_WRONLY    01
#define WOSIX_O_RDWR      02
#define WOSIX_O_ACCMODE   03 /* The bits that hold the three above */
#define WOSIX_O_CREAT     0100 /* Create the file if it does not exist */
#define WOSIX_O_EXCL      0200 /* With O_CREAT: fail if the file exists */
#define WOSIX_O_NOCTTY    0400
#define WOSIX_O_TRUNC     01000 /* Empty the file */
#define WOSIX_O_APPEND    02000 /* Every write goes to the end of the file */
#define WOSIX_O_NONBLOCK  04000 /* Fail with EAGAIN instead of waiting */
#define WOSIX_O_DIRECTORY 0200000 /* Fail if it is not a directory */
#define WOSIX_O_NOFOLLOW  0400000
#define WOSIX_O_CLOEXEC   02000000 /* A program that this process starts does not get the file */

/* Families of sockets */
#define WOSIX_AF_UNSPEC 0 /* In connect: ends the connection */
#define WOSIX_AF_UNIX   1 /* In the same container. An address is a path */
#define WOSIX_AF_INET   2 /* IPv4 */
#define WOSIX_AF_INET6  10 /* IPv6 */

/* Kinds of sockets */
#define WOSIX_SOCK_STREAM    01 /* A connection for bytes */
#define WOSIX_SOCK_DGRAM     02 /* Messages without a connection */
#define WOSIX_SOCK_RAW       03 /* Only for ICMP, and only for root */
#define WOSIX_SOCK_SEQPACKET 05 /* A connection for messages */
#define WOSIX_SOCK_NONBLOCK  04000 /* Set O_NONBLOCK */
#define WOSIX_SOCK_CLOEXEC   02000000 /* Close it when another program starts */

/* Directions of a connection */
#define WOSIX_SHUT_RD   0
#define WOSIX_SHUT_WR   1 /* The other side reads the end once it has read everything else */
#define WOSIX_SHUT_RDWR 2

/* Flags for messages */
#define WOSIX_MSG_OOB          0x1 /* Urgent data. Not supported */
#define WOSIX_MSG_PEEK         0x2 /* Leave the data where it is */
#define WOSIX_MSG_CTRUNC       0x8 /* Filled in: there was not enough room for `control` */
#define WOSIX_MSG_TRUNC        0x20 /* Filled in: the message was longer. In the flags of recvmsg: return its real length */
#define WOSIX_MSG_DONTWAIT     0x40 /* As with O_NONBLOCK, for this call */
#define WOSIX_MSG_EOR          0x80 /* The end of a record */
#define WOSIX_MSG_WAITALL      0x100 /* Wait until all of the room is filled */
#define WOSIX_MSG_NOSIGNAL     0x4000 /* No SIGPIPE */
#define WOSIX_MSG_CMSG_CLOEXEC 0x40000000 /* Close the files that come with the message when another program starts */

/* Options of sockets */
#define WOSIX_SOL_SOCKET    1 /* The level of all options below */
#define WOSIX_SO_REUSEADDR  2
#define WOSIX_SO_TYPE       3
#define WOSIX_SO_ERROR      4 /* Returns the error that waits, and forgets it */
#define WOSIX_SO_BROADCAST  6
#define WOSIX_SO_SNDBUF     7
#define WOSIX_SO_RCVBUF     8
#define WOSIX_SO_KEEPALIVE  9
#define WOSIX_SO_LINGER     13
#define WOSIX_SO_REUSEPORT  15
#define WOSIX_SO_PASSCRED   16
#define WOSIX_SO_PEERCRED   17 /* Who connected: the process, its user and its group, as three i32 */
#define WOSIX_SO_RCVLOWAT   18
#define WOSIX_SO_RCVTIMEO   20 /* 66 means the same, for C libraries with a `long` of 32 bits */
#define WOSIX_SO_SNDTIMEO   21 /* The same as 67 */
#define WOSIX_SO_ACCEPTCONN 30

/* Kinds of what goes along with a message */
#define WOSIX_SCM_RIGHTS      1 /* Open files */
#define WOSIX_SCM_CREDENTIALS 2 /* Who sent it: the process, its user and its group, as three i32 */

/* Limits */
#define WOSIX_PIPE_BUF 4096 /* A write to a pipe of up to this size is never split */
#define WOSIX_PATH_MAX 4096 /* The longest path, plus one */
#define WOSIX_NAME_MAX 255 /* The longest name of one file */

/* Paths */
#define WOSIX_AT_FDCWD (-100) /* As dirfd: the current directory */

/* Flags for paths */
#define WOSIX_AT_SYMLINK_NOFOLLOW 0x100 /* If the path is a symlink, use the symlink itself */
#define WOSIX_AT_REMOVEDIR        0x200 /* unlinkat: remove a directory */
#define WOSIX_AT_EACCESS          0x200 /* faccessat: check the effective user */
#define WOSIX_AT_SYMLINK_FOLLOW   0x400 /* linkat: if the path is a symlink, use its target */
#define WOSIX_AT_EMPTY_PATH       0x1000 /* With an empty path: use dirfd itself */

/* File types */
#define WOSIX_S_IFMT   0170000 /* The bits of a mode that hold the type */
#define WOSIX_S_IFIFO  010000 /* Pipe */
#define WOSIX_S_IFCHR  020000 /* Character device */
#define WOSIX_S_IFDIR  040000 /* Directory */
#define WOSIX_S_IFBLK  060000 /* Block device */
#define WOSIX_S_IFREG  0100000 /* Ordinary file */
#define WOSIX_S_IFLNK  0120000 /* Symlink */
#define WOSIX_S_IFSOCK 0140000 /* Socket */

/* Types in directory entries */
#define WOSIX_DT_UNKNOWN 0
#define WOSIX_DT_FIFO    1
#define WOSIX_DT_CHR     2
#define WOSIX_DT_DIR     4
#define WOSIX_DT_BLK     6
#define WOSIX_DT_REG     8
#define WOSIX_DT_LNK     10
#define WOSIX_DT_SOCK    12

/* Access */
#define WOSIX_F_OK 0 /* Does it exist? */
#define WOSIX_X_OK 1
#define WOSIX_W_OK 2
#define WOSIX_R_OK 4

/* Positions */
#define WOSIX_SEEK_SET 0 /* From the start */
#define WOSIX_SEEK_CUR 1 /* From the current position */
#define WOSIX_SEEK_END 2 /* From the end */

/* Commands for fcntl */
#define WOSIX_F_DUPFD         0
#define WOSIX_F_GETFD         1
#define WOSIX_F_SETFD         2
#define WOSIX_F_GETFL         3
#define WOSIX_F_SETFL         4
#define WOSIX_F_DUPFD_CLOEXEC 1030
#define WOSIX_FD_CLOEXEC      1 /* The flag for F_GETFD and F_SETFD */

/* Events for poll */
#define WOSIX_POLLIN   0x1 /* There is something to read, or the end was reached */
#define WOSIX_POLLPRI  0x2
#define WOSIX_POLLOUT  0x4 /* There is room to write */
#define WOSIX_POLLERR  0x8 /* Only reported: nobody can read from the pipe */
#define WOSIX_POLLHUP  0x10 /* Only reported: nobody can write to the pipe any more */
#define WOSIX_POLLNVAL 0x20 /* Only reported: not an open file number */

/* Clocks */
#define WOSIX_CLOCK_REALTIME  0 /* Since 1970 */
#define WOSIX_CLOCK_MONOTONIC 1 /* Since the container started */

/* Flags for clock_nanosleep */
#define WOSIX_TIMER_ABSTIME 1 /* The time is a moment, not a duration */

/* Special times for utimensat */
#define WOSIX_UTIME_NOW  0x3fffffff /* As nsec: use the current time */
#define WOSIX_UTIME_OMIT 0x3ffffffe /* As nsec: do not change this one */

/* Options for wait */
#define WOSIX_WNOHANG    1 /* Do not wait */
#define WOSIX_WUNTRACED  2 /* Also report stopped children */
#define WOSIX_WCONTINUED 8 /* Also report continued children */

/* Options for spawn */
#define WOSIX_SPAWN_SETPGROUP  2 /* Use the group from the options */
#define WOSIX_SPAWN_SETSIGDEF  4 /* Use default_signals */
#define WOSIX_SPAWN_SETSIGMASK 8 /* Use blocked_signals */
#define WOSIX_SPAWN_SETSID     128 /* Start a new session */

/* Actions for spawn */
#define WOSIX_SPAWN_CLOSE      1 /* Close fd */
#define WOSIX_SPAWN_DUP        2 /* Make fd refer to the same open file as source */
#define WOSIX_SPAWN_OPEN       3 /* Open a file as fd */
#define WOSIX_SPAWN_CHDIR      4 /* Change the current directory to the path */
#define WOSIX_SPAWN_FCHDIR     5 /* Change the current directory to the directory that is open as fd */
#define WOSIX_SPAWN_FOREGROUND 6 /* Put the new process's group in the foreground of the terminal that is open as fd */

/* Handlers */
#define WOSIX_SIG_DFL 0 /* The default action */
#define WOSIX_SIG_IGN 1 /* Ignore the signal */

/* Flags for sigaction */
#define WOSIX_SA_NOCLDSTOP 0x1 /* No SIGCHLD when children stop or continue */
#define WOSIX_SA_NOCLDWAIT 0x2 /* SIGCHLD: do not keep the status of children */
#define WOSIX_SA_SIGINFO   0x4 /* The handler takes three arguments */
#define WOSIX_SA_ONSTACK   0x8000000 /* Accepted, but there is only one stack */
#define WOSIX_SA_RESTART   0x10000000 /* Continue an interrupted call */
#define WOSIX_SA_NODEFER   0x40000000 /* Do not block the signal while its handler runs */
#define WOSIX_SA_RESETHAND 0x80000000 /* Go back to the default when the handler starts */

/* What sigprocmask does */
#define WOSIX_SIG_BLOCK   0 /* Block these too */
#define WOSIX_SIG_UNBLOCK 1 /* Stop blocking these */
#define WOSIX_SIG_SETMASK 2 /* Block exactly these */

/* When tcsetattr takes effect */
#define WOSIX_TCSANOW   0 /* At once */
#define WOSIX_TCSADRAIN 1 /* After all output */
#define WOSIX_TCSAFLUSH 2 /* After all output, and drop unread input */

/* Terminal input */
#define WOSIX_ISTRIP 040 /* Clear the eighth bit */
#define WOSIX_INLCR  0100 /* Turn \n into \r */
#define WOSIX_IGNCR  0200 /* Drop \r */
#define WOSIX_ICRNL  0400 /* Turn \r into \n */
#define WOSIX_IXON   02000 /* Ctrl-S and Ctrl-Q stop and resume output */
#define WOSIX_IUTF8  040000 /* Characters can be several bytes */

/* Terminal output */
#define WOSIX_OPOST 01 /* Process output at all */
#define WOSIX_ONLCR 04 /* Turn \n into \r\n */

/* Terminal control */
#define WOSIX_B38400 017
#define WOSIX_CS8    060
#define WOSIX_CREAD  0200

/* Terminal behavior */
#define WOSIX_ISIG    01 /* Ctrl-C, Ctrl-\ and Ctrl-Z send signals */
#define WOSIX_ICANON  02 /* Handle input line by line */
#define WOSIX_ECHO    010 /* Show input */
#define WOSIX_ECHOE   020 /* Erase characters on the screen */
#define WOSIX_ECHOK   040 /* Show that a line was dropped */
#define WOSIX_ECHONL  0100 /* Show line ends even without ECHO */
#define WOSIX_NOFLSH  0200 /* Keep input when a signal is sent */
#define WOSIX_TOSTOP  0400 /* Check background writes for SIGTTOU */
#define WOSIX_ECHOCTL 01000 /* Show control characters as ^X */
#define WOSIX_ECHOKE  04000 /* Erase a dropped line on the screen */
#define WOSIX_IEXTEN  0100000 /* Ctrl-W and Ctrl-V work */

/* Special characters of the terminal */
#define WOSIX_VINTR   0 /* Ctrl-C */
#define WOSIX_VQUIT   1 /* Ctrl-\ */
#define WOSIX_VERASE  2 /* Backspace */
#define WOSIX_VKILL   3 /* Ctrl-U */
#define WOSIX_VEOF    4 /* Ctrl-D */
#define WOSIX_VTIME   5 /* Without ICANON: how long to wait for more, in tenths of a second */
#define WOSIX_VMIN    6 /* Without ICANON: how many bytes to wait for */
#define WOSIX_VSTART  8 /* Ctrl-Q */
#define WOSIX_VSTOP   9 /* Ctrl-S */
#define WOSIX_VSUSP   10 /* Ctrl-Z */
#define WOSIX_VEOL    11 /* One more character that ends a line */
#define WOSIX_VWERASE 14 /* Ctrl-W */
#define WOSIX_VLNEXT  15 /* Ctrl-V */
#define WOSIX_VEOL2   16 /* One more character that ends a line */

/* Signals */
#define WOSIX_SIGHUP    1
#define WOSIX_SIGINT    2 /* Ctrl-C */
#define WOSIX_SIGQUIT   3 /* Ctrl-\ */
#define WOSIX_SIGILL    4
#define WOSIX_SIGTRAP   5
#define WOSIX_SIGABRT   6
#define WOSIX_SIGBUS    7
#define WOSIX_SIGFPE    8
#define WOSIX_SIGKILL   9 /* Cannot be handled */
#define WOSIX_SIGUSR1   10
#define WOSIX_SIGSEGV   11
#define WOSIX_SIGUSR2   12
#define WOSIX_SIGPIPE   13
#define WOSIX_SIGALRM   14
#define WOSIX_SIGTERM   15
#define WOSIX_SIGCHLD   17
#define WOSIX_SIGCONT   18
#define WOSIX_SIGSTOP   19 /* Cannot be handled */
#define WOSIX_SIGTSTP   20 /* Ctrl-Z */
#define WOSIX_SIGTTIN   21
#define WOSIX_SIGTTOU   22
#define WOSIX_SIGURG    23
#define WOSIX_SIGXCPU   24
#define WOSIX_SIGXFSZ   25
#define WOSIX_SIGVTALRM 26
#define WOSIX_SIGPROF   27
#define WOSIX_SIGWINCH  28
#define WOSIX_SIGPOLL   29
#define WOSIX_SIGSYS    31

/* Error numbers */
#define WOSIX_EPERM           1 /* Not permitted */
#define WOSIX_ENOENT          2 /* No such file or directory */
#define WOSIX_ESRCH           3 /* No such process */
#define WOSIX_EINTR           4 /* Interrupted by a signal */
#define WOSIX_EIO             5 /* Input or output error */
#define WOSIX_ENXIO           6 /* No such device or address */
#define WOSIX_E2BIG           7 /* Arguments too long */
#define WOSIX_ENOEXEC         8 /* Not a program */
#define WOSIX_EBADF           9 /* Not an open file number */
#define WOSIX_ECHILD          10 /* No child process */
#define WOSIX_EAGAIN          11 /* Would have to wait, or out of processes */
#define WOSIX_ENOMEM          12 /* Out of memory */
#define WOSIX_EACCES          13 /* Permission denied */
#define WOSIX_EFAULT          14 /* Address outside the program's memory */
#define WOSIX_EBUSY           16 /* In use */
#define WOSIX_EEXIST          17 /* File exists */
#define WOSIX_EXDEV           18 /* Link to another file system */
#define WOSIX_ENODEV          19 /* No such device */
#define WOSIX_ENOTDIR         20 /* Not a directory */
#define WOSIX_EISDIR          21 /* Is a directory */
#define WOSIX_EINVAL          22 /* Invalid argument */
#define WOSIX_ENFILE          23 /* Too many open files in the container */
#define WOSIX_EMFILE          24 /* Too many open files in the process */
#define WOSIX_ENOTTY          25 /* Not a terminal */
#define WOSIX_ETXTBSY         26 /* The program file is in use */
#define WOSIX_EFBIG           27 /* File too large */
#define WOSIX_ENOSPC          28 /* No space left */
#define WOSIX_ESPIPE          29 /* Has no position to move */
#define WOSIX_EROFS           30 /* Read-only file system */
#define WOSIX_EMLINK          31 /* Too many links */
#define WOSIX_EPIPE           32 /* Nobody can read from the pipe */
#define WOSIX_EDOM            33 /* Argument outside the domain of the function */
#define WOSIX_ERANGE          34 /* Result too large */
#define WOSIX_EDEADLK         35 /* Would wait forever */
#define WOSIX_ENAMETOOLONG    36 /* Name too long */
#define WOSIX_ENOLCK          37 /* No locks available */
#define WOSIX_ENOSYS          38 /* Call not supported */
#define WOSIX_ENOTEMPTY       39 /* Directory not empty */
#define WOSIX_ELOOP           40 /* Too many symbolic links */
#define WOSIX_ENOMSG          42 /* No message of that type */
#define WOSIX_EIDRM           43 /* Identifier removed */
#define WOSIX_ENOLINK         67 /* Link was cut */
#define WOSIX_EPROTO          71 /* Protocol error */
#define WOSIX_EMULTIHOP       72 /* Reserved */
#define WOSIX_EBADMSG         74 /* Bad message */
#define WOSIX_EOVERFLOW       75 /* Value too large for its type */
#define WOSIX_EILSEQ          84 /* Invalid byte sequence */
#define WOSIX_ENOTSOCK        88 /* Not a socket */
#define WOSIX_EDESTADDRREQ    89 /* Destination address needed */
#define WOSIX_EMSGSIZE        90 /* Message too long */
#define WOSIX_EPROTOTYPE      91 /* Wrong protocol type for the socket */
#define WOSIX_ENOPROTOOPT     92 /* Protocol option not available */
#define WOSIX_EPROTONOSUPPORT 93 /* Protocol not supported */
#define WOSIX_EOPNOTSUPP      95 /* Not supported on this socket or file */
#define WOSIX_ENOTSUP         95 /* Not supported. The same number as EOPNOTSUPP */
#define WOSIX_EAFNOSUPPORT    97 /* Address family not supported */
#define WOSIX_EADDRINUSE      98 /* Address in use */
#define WOSIX_EADDRNOTAVAIL   99 /* Address not available */
#define WOSIX_ENETDOWN        100 /* Network is down */
#define WOSIX_ENETUNREACH     101 /* Network cannot be reached */
#define WOSIX_ENETRESET       102 /* Connection dropped by the network */
#define WOSIX_ECONNABORTED    103 /* Connection aborted */
#define WOSIX_ECONNRESET      104 /* Connection reset */
#define WOSIX_ENOBUFS         105 /* No buffer space */
#define WOSIX_EISCONN         106 /* Already connected */
#define WOSIX_ENOTCONN        107 /* Not connected */
#define WOSIX_ETIMEDOUT       110 /* Timed out */
#define WOSIX_ECONNREFUSED    111 /* Connection refused */
#define WOSIX_EHOSTUNREACH    113 /* Host cannot be reached */
#define WOSIX_EALREADY        114 /* Already in progress */
#define WOSIX_EINPROGRESS     115 /* In progress */
#define WOSIX_ESTALE          116 /* Reserved */
#define WOSIX_EUCLEAN         117 /* The files of a container or an image are damaged */
#define WOSIX_EDQUOT          122 /* Reserved */
#define WOSIX_ECANCELED       125 /* Canceled */
#define WOSIX_EOWNERDEAD      130 /* The previous owner died */
#define WOSIX_ENOTRECOVERABLE 131 /* State cannot be recovered */

struct wosix_string;
struct wosix_timespec;
struct wosix_spawn_options;
struct wosix_spawn_action;
struct wosix_range;
struct wosix_args_header;
struct wosix_sigaction;
struct wosix_stat;
struct wosix_statvfs;
struct wosix_directory_entry;
struct wosix_pollfd;
struct wosix_iovec;
struct wosix_msghdr;
struct wosix_cmsghdr;
struct wosix_termios;
struct wosix_winsize;

/* Text inside the program's memory. There is no zero byte at the end. */
struct wosix_string {
    const void *ptr;
    uint32_t len;
};
_Static_assert(sizeof(struct wosix_string) == 8, "size of wosix_string");
_Static_assert(__builtin_offsetof(struct wosix_string, ptr) == 0, "wosix_string.ptr");
_Static_assert(__builtin_offsetof(struct wosix_string, len) == 4, "wosix_string.len");

/* A point in time, or a duration. */
struct wosix_timespec {
    int64_t sec;
    int64_t nsec;
};
_Static_assert(sizeof(struct wosix_timespec) == 16, "size of wosix_timespec");
_Static_assert(__builtin_offsetof(struct wosix_timespec, sec) == 0, "wosix_timespec.sec");
_Static_assert(__builtin_offsetof(struct wosix_timespec, nsec) == 8, "wosix_timespec.nsec");

/* What to start. New fields can be added at the end, because the program passes
 * the size it knows about. Missing fields count as zero. */
struct wosix_spawn_options {
    struct wosix_string path; /* The program file */
    const struct wosix_string *args; /* The arguments, starting with the program's name */
    uint32_t args_count;
    const struct wosix_string *env; /* The environment, as NAME=value */
    uint32_t env_count;
    const struct wosix_spawn_action *actions; /* What the new process does before the program starts, in order */
    uint32_t actions_count;
    uint32_t flags; /* Which of the fields below to use, and SPAWN_SETSID */
    int32_t group; /* With SPAWN_SETPGROUP: the process group to join, or 0 for a new one */
    uint64_t default_signals; /* With SPAWN_SETSIGDEF: signals that are no longer ignored */
    uint64_t blocked_signals; /* With SPAWN_SETSIGMASK: signals that start out blocked */
};
_Static_assert(sizeof(struct wosix_spawn_options) == 56, "size of wosix_spawn_options");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, path) == 0, "wosix_spawn_options.path");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, args) == 8, "wosix_spawn_options.args");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, args_count) == 12, "wosix_spawn_options.args_count");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, env) == 16, "wosix_spawn_options.env");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, env_count) == 20, "wosix_spawn_options.env_count");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, actions) == 24, "wosix_spawn_options.actions");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, actions_count) == 28, "wosix_spawn_options.actions_count");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, flags) == 32, "wosix_spawn_options.flags");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, group) == 36, "wosix_spawn_options.group");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, default_signals) == 40, "wosix_spawn_options.default_signals");
_Static_assert(__builtin_offsetof(struct wosix_spawn_options, blocked_signals) == 48, "wosix_spawn_options.blocked_signals");

/* One thing that a new process does before its program starts. */
struct wosix_spawn_action {
    uint32_t kind; /* SPAWN_CLOSE and so on */
    int32_t fd; /* The open file number to change or use */
    int32_t source; /* SPAWN_DUP: the number to copy */
    uint32_t flags; /* SPAWN_OPEN: as in openat */
    uint32_t mode; /* SPAWN_OPEN: as in openat */
    struct wosix_string path; /* SPAWN_OPEN: the file to open. SPAWN_CHDIR: the directory */
};
_Static_assert(sizeof(struct wosix_spawn_action) == 28, "size of wosix_spawn_action");
_Static_assert(__builtin_offsetof(struct wosix_spawn_action, kind) == 0, "wosix_spawn_action.kind");
_Static_assert(__builtin_offsetof(struct wosix_spawn_action, fd) == 4, "wosix_spawn_action.fd");
_Static_assert(__builtin_offsetof(struct wosix_spawn_action, source) == 8, "wosix_spawn_action.source");
_Static_assert(__builtin_offsetof(struct wosix_spawn_action, flags) == 12, "wosix_spawn_action.flags");
_Static_assert(__builtin_offsetof(struct wosix_spawn_action, mode) == 16, "wosix_spawn_action.mode");
_Static_assert(__builtin_offsetof(struct wosix_spawn_action, path) == 20, "wosix_spawn_action.path");

/* A part of the program's memory. */
struct wosix_range {
    uint32_t start;
    uint32_t length;
};
_Static_assert(sizeof(struct wosix_range) == 8, "size of wosix_range");
_Static_assert(__builtin_offsetof(struct wosix_range, start) == 0, "wosix_range.start");
_Static_assert(__builtin_offsetof(struct wosix_range, length) == 4, "wosix_range.length");

/* The start of what getargs returns. The arguments follow, then the environment.
 * Each one ends with a zero byte, because that is what C programs need. */
struct wosix_args_header {
    uint32_t args_count;
    uint32_t env_count;
};
_Static_assert(sizeof(struct wosix_args_header) == 8, "size of wosix_args_header");
_Static_assert(__builtin_offsetof(struct wosix_args_header, args_count) == 0, "wosix_args_header.args_count");
_Static_assert(__builtin_offsetof(struct wosix_args_header, env_count) == 4, "wosix_args_header.env_count");

/* What a program does with a signal. */
struct wosix_sigaction {
    uint32_t handler; /* SIG_DFL, SIG_IGN, or a function pointer of the program */
    uint32_t flags; /* SA_RESTART and so on */
    uint64_t mask; /* Signals that are also blocked while the handler runs */
};
_Static_assert(sizeof(struct wosix_sigaction) == 16, "size of wosix_sigaction");
_Static_assert(__builtin_offsetof(struct wosix_sigaction, handler) == 0, "wosix_sigaction.handler");
_Static_assert(__builtin_offsetof(struct wosix_sigaction, flags) == 4, "wosix_sigaction.flags");
_Static_assert(__builtin_offsetof(struct wosix_sigaction, mask) == 8, "wosix_sigaction.mask");

/* Everything about a file except its name and contents. */
struct wosix_stat {
    uint64_t dev; /* The file system */
    uint64_t ino; /* The file's number in it */
    uint32_t mode;
    uint32_t nlink; /* How many names the file has */
    uint32_t uid;
    uint32_t gid;
    uint64_t rdev; /* For a device: which one */
    int64_t size;
    int64_t blocks; /* Space in use, in units of 512 bytes */
    uint32_t block_size; /* A good size for reads and writes */
    uint32_t reserved;
    struct wosix_timespec atim; /* Last read */
    struct wosix_timespec mtim; /* Last change of the contents */
    struct wosix_timespec ctim; /* Last change of anything */
};
_Static_assert(sizeof(struct wosix_stat) == 112, "size of wosix_stat");
_Static_assert(__builtin_offsetof(struct wosix_stat, dev) == 0, "wosix_stat.dev");
_Static_assert(__builtin_offsetof(struct wosix_stat, ino) == 8, "wosix_stat.ino");
_Static_assert(__builtin_offsetof(struct wosix_stat, mode) == 16, "wosix_stat.mode");
_Static_assert(__builtin_offsetof(struct wosix_stat, nlink) == 20, "wosix_stat.nlink");
_Static_assert(__builtin_offsetof(struct wosix_stat, uid) == 24, "wosix_stat.uid");
_Static_assert(__builtin_offsetof(struct wosix_stat, gid) == 28, "wosix_stat.gid");
_Static_assert(__builtin_offsetof(struct wosix_stat, rdev) == 32, "wosix_stat.rdev");
_Static_assert(__builtin_offsetof(struct wosix_stat, size) == 40, "wosix_stat.size");
_Static_assert(__builtin_offsetof(struct wosix_stat, blocks) == 48, "wosix_stat.blocks");
_Static_assert(__builtin_offsetof(struct wosix_stat, block_size) == 56, "wosix_stat.block_size");
_Static_assert(__builtin_offsetof(struct wosix_stat, reserved) == 60, "wosix_stat.reserved");
_Static_assert(__builtin_offsetof(struct wosix_stat, atim) == 64, "wosix_stat.atim");
_Static_assert(__builtin_offsetof(struct wosix_stat, mtim) == 80, "wosix_stat.mtim");
_Static_assert(__builtin_offsetof(struct wosix_stat, ctim) == 96, "wosix_stat.ctim");

/* How large a file system is, and how much of it is free. This is the layout of Linux on 32-bit CPUs. */
struct wosix_statvfs {
    uint32_t type; /* Linux's number for this kind of file system */
    uint32_t block_size;
    uint64_t blocks;
    uint64_t free; /* Free blocks */
    uint64_t available; /* Free blocks for everybody but the administrator */
    uint64_t files;
    uint64_t free_files; /* How many files can be created */
    uint64_t id;
    uint32_t longest_name;
    uint32_t fragment_size; /* The unit of the numbers of blocks */
    uint32_t flags; /* ST_RDONLY and so on */
    uint32_t reserved[5];
};
_Static_assert(sizeof(struct wosix_statvfs) == 88, "size of wosix_statvfs");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, type) == 0, "wosix_statvfs.type");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, block_size) == 4, "wosix_statvfs.block_size");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, blocks) == 8, "wosix_statvfs.blocks");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, free) == 16, "wosix_statvfs.free");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, available) == 24, "wosix_statvfs.available");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, files) == 32, "wosix_statvfs.files");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, free_files) == 40, "wosix_statvfs.free_files");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, id) == 48, "wosix_statvfs.id");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, longest_name) == 56, "wosix_statvfs.longest_name");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, fragment_size) == 60, "wosix_statvfs.fragment_size");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, flags) == 64, "wosix_statvfs.flags");
_Static_assert(__builtin_offsetof(struct wosix_statvfs, reserved) == 68, "wosix_statvfs.reserved");

/* One entry of getdents. The name follows and ends with a zero byte. The next entry
 * starts `size` bytes after this one. This is Linux's layout. */
struct wosix_directory_entry {
    uint64_t ino;
    int64_t next; /* The position after this entry, for lseek */
    uint16_t size; /* A multiple of 8 */
    uint8_t type; /* DT_REG and so on */
    uint8_t name[];
};
_Static_assert(sizeof(struct wosix_directory_entry) == 24, "size of wosix_directory_entry");
_Static_assert(__builtin_offsetof(struct wosix_directory_entry, ino) == 0, "wosix_directory_entry.ino");
_Static_assert(__builtin_offsetof(struct wosix_directory_entry, next) == 8, "wosix_directory_entry.next");
_Static_assert(__builtin_offsetof(struct wosix_directory_entry, size) == 16, "wosix_directory_entry.size");
_Static_assert(__builtin_offsetof(struct wosix_directory_entry, type) == 18, "wosix_directory_entry.type");
_Static_assert(__builtin_offsetof(struct wosix_directory_entry, name) == 19, "wosix_directory_entry.name");

/* One open file to wait for. */
struct wosix_pollfd {
    int32_t fd; /* A negative number is skipped */
    int16_t events; /* What to wait for: POLLIN and POLLOUT */
    int16_t revents; /* Filled in: what is the case */
};
_Static_assert(sizeof(struct wosix_pollfd) == 8, "size of wosix_pollfd");
_Static_assert(__builtin_offsetof(struct wosix_pollfd, fd) == 0, "wosix_pollfd.fd");
_Static_assert(__builtin_offsetof(struct wosix_pollfd, events) == 4, "wosix_pollfd.events");
_Static_assert(__builtin_offsetof(struct wosix_pollfd, revents) == 6, "wosix_pollfd.revents");

/* One piece of the data of a message. */
struct wosix_iovec {
    void *base; /* recvmsg writes there */
    uint32_t len;
};
_Static_assert(sizeof(struct wosix_iovec) == 8, "size of wosix_iovec");
_Static_assert(__builtin_offsetof(struct wosix_iovec, base) == 0, "wosix_iovec.base");
_Static_assert(__builtin_offsetof(struct wosix_iovec, len) == 4, "wosix_iovec.len");

/* A message, for sendmsg and recvmsg. recvmsg changes the lengths to what it filled in. */
struct wosix_msghdr {
    void *name; /* The address of the other side, or null */
    uint32_t name_len;
    const struct wosix_iovec *iov; /* The pieces of the data */
    uint32_t iov_count;
    void *control; /* What goes along with the data: several cmsghdr, or null */
    uint32_t control_len;
    uint32_t flags; /* Filled in by recvmsg: MSG_TRUNC and so on */
};
_Static_assert(sizeof(struct wosix_msghdr) == 28, "size of wosix_msghdr");
_Static_assert(__builtin_offsetof(struct wosix_msghdr, name) == 0, "wosix_msghdr.name");
_Static_assert(__builtin_offsetof(struct wosix_msghdr, name_len) == 4, "wosix_msghdr.name_len");
_Static_assert(__builtin_offsetof(struct wosix_msghdr, iov) == 8, "wosix_msghdr.iov");
_Static_assert(__builtin_offsetof(struct wosix_msghdr, iov_count) == 12, "wosix_msghdr.iov_count");
_Static_assert(__builtin_offsetof(struct wosix_msghdr, control) == 16, "wosix_msghdr.control");
_Static_assert(__builtin_offsetof(struct wosix_msghdr, control_len) == 20, "wosix_msghdr.control_len");
_Static_assert(__builtin_offsetof(struct wosix_msghdr, flags) == 24, "wosix_msghdr.flags");

/* The start of something that goes along with a message. Its data follows at once,
 * and the next one begins at a multiple of 4. */
struct wosix_cmsghdr {
    uint32_t len; /* With this header */
    int32_t level; /* SOL_SOCKET */
    int32_t kind; /* SCM_RIGHTS: numbers of open files, which the receiver gets */
};
_Static_assert(sizeof(struct wosix_cmsghdr) == 12, "size of wosix_cmsghdr");
_Static_assert(__builtin_offsetof(struct wosix_cmsghdr, len) == 0, "wosix_cmsghdr.len");
_Static_assert(__builtin_offsetof(struct wosix_cmsghdr, level) == 4, "wosix_cmsghdr.level");
_Static_assert(__builtin_offsetof(struct wosix_cmsghdr, kind) == 8, "wosix_cmsghdr.kind");

/* Terminal settings. This is the layout of Linux's own call, not that of a C library. */
struct wosix_termios {
    uint32_t iflag; /* Input: ICRNL and so on */
    uint32_t oflag; /* Output: OPOST, ONLCR */
    uint32_t cflag; /* Control. Kept, but without effect */
    uint32_t lflag; /* Local: ICANON, ECHO, ISIG and so on */
    uint8_t line;
    uint8_t cc[19]; /* Special characters, by VINTR and so on */
};
_Static_assert(sizeof(struct wosix_termios) == 36, "size of wosix_termios");
_Static_assert(__builtin_offsetof(struct wosix_termios, iflag) == 0, "wosix_termios.iflag");
_Static_assert(__builtin_offsetof(struct wosix_termios, oflag) == 4, "wosix_termios.oflag");
_Static_assert(__builtin_offsetof(struct wosix_termios, cflag) == 8, "wosix_termios.cflag");
_Static_assert(__builtin_offsetof(struct wosix_termios, lflag) == 12, "wosix_termios.lflag");
_Static_assert(__builtin_offsetof(struct wosix_termios, line) == 16, "wosix_termios.line");
_Static_assert(__builtin_offsetof(struct wosix_termios, cc) == 17, "wosix_termios.cc");

/* The size of a terminal. */
struct wosix_winsize {
    uint16_t row;
    uint16_t col;
    uint16_t xpixel;
    uint16_t ypixel;
};
_Static_assert(sizeof(struct wosix_winsize) == 8, "size of wosix_winsize");
_Static_assert(__builtin_offsetof(struct wosix_winsize, row) == 0, "wosix_winsize.row");
_Static_assert(__builtin_offsetof(struct wosix_winsize, col) == 2, "wosix_winsize.col");
_Static_assert(__builtin_offsetof(struct wosix_winsize, xpixel) == 4, "wosix_winsize.xpixel");
_Static_assert(__builtin_offsetof(struct wosix_winsize, ypixel) == 6, "wosix_winsize.ypixel");

/* Starts a program in a new process. The new process gets copies of the caller's
 * open files, except those marked O_CLOEXEC, and its current directory, umask,
 * blocked and ignored signals. Then the actions are applied. If the program turns
 * out to be broken after spawn has returned, the new process exits with status 127.
 * Returns the new process, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("spawn")))
int32_t wosix_spawn(const struct wosix_spawn_options *options, uint32_t options_size);

/* Replaces the program of this process. Takes the same options as spawn, but only
 * the path, the arguments and the environment may be used. Files marked O_CLOEXEC
 * are closed, and signals with a handler go back to their default. After `vfork`,
 * it also returns if it succeeds, see there.
 * Only returns if it fails, with a negative error number. */
__attribute__((import_module("wosix_1"), import_name("exec")))
int32_t wosix_exec(const struct wosix_spawn_options *options, uint32_t options_size);

/* Ends the process. The parent sees the lowest 8 bits of the status. Only returns after `vfork`. */
__attribute__((import_module("wosix_1"), import_name("exit"), noreturn))
void wosix_exit(int32_t status);

/* Creates a new process with copies of the same things as `spawn`, and with the same
 * signal handlers. The calling thread goes on as this new process, in the same memory,
 * until it calls `exec` or `exit`. Then the program runs elsewhere, or the new process
 * has ended, and the thread belongs to the caller of `vfork` again: `exec` returns the
 * number of the new process, and `exit` returns as well. Until then, the new process
 * gets no signals. It can call `vfork` itself.
 * Returns 0, as the new process, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("vfork")))
int32_t wosix_vfork(void);

/* Copies the process. The new process starts with a new instance of the program. Then
 * it gets a copy of these ranges of the memory, and calls the export `wosix_forked`
 * with `state` instead of `_start`. A program that wants to go on where it was has to
 * save its stack in memory before, because wasm hides the real one. The C library does
 * that, see libc/port/src/process/wasm32/wosix_fork.c.
 * Returns the new process, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fork")))
int32_t wosix_fork(const void *state, const struct wosix_range *ranges, uint32_t count);

/* Waits for a child to end. pid is a process, -1 for any child, 0 for any child in
 * the caller's process group, or minus a group number. The status has Linux's
 * layout: the exit status in bits 8 to 15, or the signal that ended the process in
 * bits 0 to 6.
 * Returns the process that ended, or 0 with WNOHANG if none has, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("wait")))
int32_t wosix_wait(int32_t pid, int32_t *status, uint32_t options);

/* Copies the program's arguments and environment, in the layout that starts with
 * args_header. If the buffer is too small, nothing is copied. Call it with a
 * length of 0 to learn the size. POSIX has no such call: there, exec puts the
 * arguments in the new program's memory, which a wasm kernel cannot do because
 * only the program knows where it has room.
 * Returns the size of the whole block, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getargs")))
int32_t wosix_getargs(void *buf, uint32_t len);

/* Cannot fail.
 * Returns the caller's process number. */
__attribute__((import_module("wosix_1"), import_name("getpid")))
int32_t wosix_getpid(void);

/* Cannot fail.
 * Returns the parent's process number, or 0 for process 1. */
__attribute__((import_module("wosix_1"), import_name("getppid")))
int32_t wosix_getppid(void);

/* Returns the group of a process, or of the caller with 0.
 * Returns the process group, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getpgid")))
int32_t wosix_getpgid(int32_t pid);

/* Moves the caller (pid 0) or one of its children to a process group in the same
 * session. Group 0 stands for a new group with the number of that process.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("setpgid")))
int32_t wosix_setpgid(int32_t pid, int32_t group);

/* Starts a new session without a terminal. Fails if the caller already leads a process group.
 * Returns the new session, which is also the new process group, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("setsid")))
int32_t wosix_setsid(void);

/* Cannot fail.
 * Returns the user. */
__attribute__((import_module("wosix_1"), import_name("getuid")))
int32_t wosix_getuid(void);

/* Cannot fail.
 * Returns the user whose permissions count. */
__attribute__((import_module("wosix_1"), import_name("geteuid")))
int32_t wosix_geteuid(void);

/* Cannot fail.
 * Returns the group. */
__attribute__((import_module("wosix_1"), import_name("getgid")))
int32_t wosix_getgid(void);

/* Cannot fail.
 * Returns the group whose permissions count. */
__attribute__((import_module("wosix_1"), import_name("getegid")))
int32_t wosix_getegid(void);

/* Lists the groups of the user besides the main one. With a count of 0, it only returns the number.
 * Returns how many other groups the user is in, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getgroups")))
int32_t wosix_getgroups(uint32_t count, uint32_t *groups);

/* Sends a signal to a process, to the caller's process group (pid 0), to every
 * process except process 1 and the caller (-1), or to a process group (minus the
 * group number). Signal 0 only checks that the target exists. Process 1 only
 * receives signals that it has a handler for, as in a Linux container.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("kill")))
int32_t wosix_kill(int32_t pid, int32_t sig);

/* Changes what the program does with a signal, and reports what it did before. A
 * handler runs at the end of a call, or at a check-in. The kernel then calls the
 * program's export `wosix_signal` with the handler, the signal, its flags, and four
 * numbers for siginfo_t: code, process, user and status.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("sigaction")))
int32_t wosix_sigaction(int32_t sig, const struct wosix_sigaction *action, struct wosix_sigaction *old);

/* Changes which signals are blocked. A blocked signal waits until it is no longer blocked.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("sigprocmask")))
int32_t wosix_sigprocmask(int32_t how, const uint64_t *set, uint64_t *old);

/* Blocks exactly these signals, waits until a handler has run, and then blocks the same signals as before.
 * Returns only an error, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("sigsuspend")))
int32_t wosix_sigsuspend(uint64_t mask);

/* Sends SIGALRM to the process after this many nanoseconds. If `every` is not 0, the
 * signal comes again each time after that many more. A process has one alarm: a new one
 * takes the place of the old one, and 0 turns it off.
 * Returns how many nanoseconds the previous alarm had left, or 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("alarm")))
int64_t wosix_alarm(int64_t after, int64_t every);

/* Opens a file. With O_CREAT it is created with this mode, minus the umask.
 * Returns the open file number, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("openat")))
int32_t wosix_openat(int32_t dirfd, const void *path, uint32_t path_len, uint32_t flags, uint32_t mode);

/* Closes an open file number.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("close")))
int32_t wosix_close(int32_t fd);

/* Reads from an open file. Waits until there is something to read, unless the file has O_NONBLOCK.
 * Returns the number of bytes, or 0 at the end, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("read")))
int32_t wosix_read(int32_t fd, void *buf, uint32_t len);

/* Writes to an open file. A pipe takes up to PIPE_BUF bytes in one piece. Writing
 * to a pipe that nobody can read from fails with EPIPE and sends SIGPIPE.
 * Returns the number of bytes, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("write")))
int32_t wosix_write(int32_t fd, const void *buf, uint32_t len);

/* Reads from a position in a file, and does not move the file's own position.
 * Returns the number of bytes, or 0 at the end, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("pread")))
int32_t wosix_pread(int32_t fd, void *buf, uint32_t len, int64_t position);

/* Writes to a position in a file, and does not move the file's own position.
 * Returns the number of bytes, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("pwrite")))
int32_t wosix_pwrite(int32_t fd, const void *buf, uint32_t len, int64_t position);

/* Moves the position of an open file: SEEK_SET, SEEK_CUR or SEEK_END. In a directory, only to 0 or to a `next` from getdents.
 * Returns the new position, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("lseek")))
int64_t wosix_lseek(int32_t fd, int64_t offset, int32_t whence);

/* Makes a file shorter or longer. New space is filled with zeros.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("ftruncate")))
int32_t wosix_ftruncate(int32_t fd, int64_t size);

/* Returns once everything written to the file is safe.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fsync")))
int32_t wosix_fsync(int32_t fd);

/* Gives an open file a second number, the lowest that is free.
 * Returns the new number, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("dup")))
int32_t wosix_dup(int32_t fd);

/* Makes new_fd refer to the same open file as fd, and closes what new_fd was before. Flag: O_CLOEXEC.
 * Returns new_fd, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("dup3")))
int32_t wosix_dup3(int32_t fd, int32_t new_fd, uint32_t flags);

/* Works on an open file: F_DUPFD and F_DUPFD_CLOEXEC copy it to a number that is at
 * least the argument, F_GETFD and F_SETFD read and set FD_CLOEXEC, F_GETFL and
 * F_SETFL read and set its flags. Of those, only O_APPEND and O_NONBLOCK change.
 * Returns depends on the command, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fcntl")))
int32_t wosix_fcntl(int32_t fd, int32_t command, int32_t argument);

/* Creates a pipe. fds[0] is the reading end and fds[1] the writing end. Flags: O_CLOEXEC, O_NONBLOCK.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("pipe2")))
int32_t wosix_pipe2(int32_t fds[2], uint32_t flags);

/* Waits until one of several open files is ready. Without a timeout it waits
 * forever. With a mask, exactly those signals are blocked while it waits. This is
 * POSIX's ppoll. The C library builds poll, select and pselect on it.
 * Returns how many files have something to report, or 0 when the time is up, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("poll")))
int32_t wosix_poll(struct wosix_pollfd *fds, uint32_t count, const struct wosix_timespec *timeout, const uint64_t *mask);

/* Describes an open file.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fstat")))
int32_t wosix_fstat(int32_t fd, struct wosix_stat *stat);

/* Describes a file. Flag: AT_SYMLINK_NOFOLLOW.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fstatat")))
int32_t wosix_fstatat(int32_t dirfd, const void *path, uint32_t path_len, struct wosix_stat *stat, uint32_t flags);

/* Checks whether the caller may read (R_OK), write (W_OK) or run (X_OK) a file. Flags: AT_EACCESS, AT_SYMLINK_NOFOLLOW.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("faccessat")))
int32_t wosix_faccessat(int32_t dirfd, const void *path, uint32_t path_len, int32_t access, uint32_t flags);

/* Reads the next entries of an open directory, each one a directory_entry.
 * Returns the number of bytes, or 0 at the end, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getdents")))
int32_t wosix_getdents(int32_t fd, void *buf, uint32_t len);

/* Creates a directory with this mode, minus the umask.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("mkdirat")))
int32_t wosix_mkdirat(int32_t dirfd, const void *path, uint32_t path_len, uint32_t mode);

/* Removes a name of a file, or an empty directory with AT_REMOVEDIR. An open file can still be used.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("unlinkat")))
int32_t wosix_unlinkat(int32_t dirfd, const void *path, uint32_t path_len, uint32_t flags);

/* Gives a file another name, in the same file system. Replaces what had that name before, in one step.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("renameat")))
int32_t wosix_renameat(int32_t from_dirfd, const void *from, uint32_t from_len, int32_t to_dirfd, const void *to, uint32_t to_len);

/* Gives a file one more name. Flag: AT_SYMLINK_FOLLOW, to link to the target of a symlink and not to the symlink.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("linkat")))
int32_t wosix_linkat(int32_t from_dirfd, const void *from, uint32_t from_len, int32_t to_dirfd, const void *to, uint32_t to_len, uint32_t flags);

/* Creates a symlink. The target does not have to exist.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("symlinkat")))
int32_t wosix_symlinkat(const void *target, uint32_t target_len, int32_t dirfd, const void *path, uint32_t path_len);

/* Reads the target of a symlink. There is no zero byte at the end.
 * Returns the number of bytes. If the target is longer, the rest is lost, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("readlinkat")))
int32_t wosix_readlinkat(int32_t dirfd, const void *path, uint32_t path_len, void *buf, uint32_t len);

/* Changes a file's permissions. Flags: AT_SYMLINK_NOFOLLOW, and AT_EMPTY_PATH for dirfd itself.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fchmodat")))
int32_t wosix_fchmodat(int32_t dirfd, const void *path, uint32_t path_len, uint32_t mode, uint32_t flags);

/* Changes a file's owner and group. -1 leaves one as it is. Flags: AT_SYMLINK_NOFOLLOW, and AT_EMPTY_PATH for dirfd itself.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fchownat")))
int32_t wosix_fchownat(int32_t dirfd, const void *path, uint32_t path_len, uint32_t uid, uint32_t gid, uint32_t flags);

/* Sets when a file was last read and changed. Without times, both become the
 * current time. nsec can be UTIME_NOW or UTIME_OMIT. Flags: AT_SYMLINK_NOFOLLOW, and
 * AT_EMPTY_PATH for dirfd itself.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("utimensat")))
int32_t wosix_utimensat(int32_t dirfd, const void *path, uint32_t path_len, const struct wosix_timespec times[2], uint32_t flags);

/* Changes the current directory.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("chdir")))
int32_t wosix_chdir(const void *path, uint32_t path_len);

/* Changes the current directory to an open directory.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("fchdir")))
int32_t wosix_fchdir(int32_t fd);

/* Returns the path of the current directory. There is no zero byte at the end.
 * Returns the length of the path, without a zero byte, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getcwd")))
int32_t wosix_getcwd(void *buf, uint32_t len);

/* Creates a FIFO, a socket, a device or an empty file, depending on the file type in the mode. The umask applies.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("mknodat")))
int32_t wosix_mknodat(int32_t dirfd, const void *path, uint32_t path_len, uint32_t mode, uint64_t device);

/* Describes the file system that a file is in. With AT_EMPTY_PATH and an empty path, that is the open file `dirfd`.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("statvfsat")))
int32_t wosix_statvfsat(int32_t dirfd, const void *path, uint32_t path_len, struct wosix_statvfs *result, uint32_t flags);

/* Sets which permissions new files do not get.
 * Returns the previous mask. */
__attribute__((import_module("wosix_1"), import_name("umask")))
int32_t wosix_umask(uint32_t mask);

/* Reads the settings of a terminal.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("tcgetattr")))
int32_t wosix_tcgetattr(int32_t fd, struct wosix_termios *termios);

/* Changes the settings of a terminal: TCSANOW, TCSADRAIN, or TCSAFLUSH to also drop input that nobody has read.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("tcsetattr")))
int32_t wosix_tcsetattr(int32_t fd, int32_t action, const struct wosix_termios *termios);

/* Returns the process group that Ctrl-C goes to.
 * Returns the process group in the foreground, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("tcgetpgrp")))
int32_t wosix_tcgetpgrp(int32_t fd);

/* Puts a process group of the caller's session in the foreground.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("tcsetpgrp")))
int32_t wosix_tcsetpgrp(int32_t fd, int32_t group);

/* Returns the size of a terminal. SIGWINCH reports a change.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("tcgetwinsize")))
int32_t wosix_tcgetwinsize(int32_t fd, struct wosix_winsize *size);

/* Reads a clock: CLOCK_REALTIME or CLOCK_MONOTONIC.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("clock_gettime")))
int32_t wosix_clock_gettime(int32_t clock, struct wosix_timespec *time);

/* Sleeps for a while, or with TIMER_ABSTIME until a moment. If a signal ends the
 * sleep early, `left` says how much was left.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("clock_nanosleep")))
int32_t wosix_clock_nanosleep(int32_t clock, uint32_t flags, const struct wosix_timespec *time, struct wosix_timespec *left);

/* Creates a socket. The families are AF_UNIX, AF_INET and AF_INET6. The kind is
 * SOCK_STREAM and so on, with SOCK_CLOEXEC and SOCK_NONBLOCK. A protocol of 0 is
 * the usual one. read, write, poll and close work on sockets too.
 * Returns the number of the socket, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("socket")))
int32_t wosix_socket(int32_t family, uint32_t kind, int32_t protocol);

/* Creates two sockets that are connected to each other. The family has to be AF_UNIX.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("socketpair")))
int32_t wosix_socketpair(int32_t family, uint32_t kind, int32_t protocol, int32_t fds[2]);

/* Gives a socket an address of its own. Port 0 means any free one. For AF_UNIX, this creates a file.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("bind")))
int32_t wosix_bind(int32_t fd, const void *address, uint32_t len);

/* Lets others connect to a socket. The backlog says how many can wait for accept4.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("listen")))
int32_t wosix_listen(int32_t fd, int32_t backlog);

/* Waits until somebody connects. `address` gets the address of the other side. At
 * first, `len` says how much fits, and then how long the address is. Flags:
 * SOCK_CLOEXEC, SOCK_NONBLOCK.
 * Returns the number of a new socket, for this connection, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("accept4")))
int32_t wosix_accept4(int32_t fd, void *address, uint32_t *len, uint32_t flags);

/* Connects a socket to an address. With O_NONBLOCK, this can return EINPROGRESS. The
 * socket is ready for writing once there is a result, and SO_ERROR has it. For
 * SOCK_DGRAM, it only sets where messages go from now on.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("connect")))
int32_t wosix_connect(int32_t fd, const void *address, uint32_t len);

/* Sends data over a socket. If nobody can receive it any more, the process also gets
 * SIGPIPE, except with MSG_NOSIGNAL. The C library builds send and sendto on this.
 * Returns the number of bytes, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("sendmsg")))
int32_t wosix_sendmsg(int32_t fd, const struct wosix_msghdr *message, uint32_t flags);

/* Receives data from a socket. The C library builds recv and recvfrom on this.
 * Returns the number of bytes, or 0 at the end, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("recvmsg")))
int32_t wosix_recvmsg(int32_t fd, struct wosix_msghdr *message, uint32_t flags);

/* Ends one or both directions of a connection: SHUT_RD, SHUT_WR or SHUT_RDWR.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("shutdown")))
int32_t wosix_shutdown(int32_t fd, int32_t how);

/* Reads an option. Levels, options and values are those of Linux. Most values are an
 * i32. SO_RCVTIMEO and SO_SNDTIMEO are two i64: seconds and microseconds.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getsockopt")))
int32_t wosix_getsockopt(int32_t fd, int32_t level, int32_t option, void *value, uint32_t *len);

/* Changes an option. See getsockopt.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("setsockopt")))
int32_t wosix_setsockopt(int32_t fd, int32_t level, int32_t option, const void *value, uint32_t len);

/* Returns the socket's own address. At first, `len` says how much fits, and then how long the address is.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getsockname")))
int32_t wosix_getsockname(int32_t fd, void *address, uint32_t *len);

/* Returns the address of the other side of a connection. See getsockname.
 * Returns 0, or a negative error number. */
__attribute__((import_module("wosix_1"), import_name("getpeername")))
int32_t wosix_getpeername(int32_t fd, void *address, uint32_t *len);

#ifdef __cplusplus
}
#endif

#endif
