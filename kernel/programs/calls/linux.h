// What the programs in this folder share: Linux's own calls, without a C library.
//
// Each program is built twice: for Linux on arm64, and as wasm that calls our
// kernel with `linux_1.call`. Both must print the same. Structures have the layout
// of arm64 in both, so a pointer inside one is 64 bits wide. See test/calls.mjs.
#pragma once

typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned long long u64;
typedef short i16;
typedef int i32;
typedef long long i64;
typedef __SIZE_TYPE__ size_t;

#define UNUSED __attribute__((unused))
#define COUNT(array) (sizeof(array) / sizeof *(array))
/// An address, as a structure holds it.
#define PTR(address) ((u64)(size_t)(address))
/// An address where no program here has any memory.
#define BAD ((void *)0x7ffff000)

// --- Calls ------------------------------------------------------------------

#ifdef __wasm__
__attribute__((import_module("linux_1"), import_name("call")))
i64 linux_call(u32 number, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5);
#else
static i64 linux_call(u32 number, i64 a0, i64 a1, i64 a2, i64 a3, i64 a4, i64 a5) {
    register i64 x8 __asm__("x8") = number;
    register i64 x0 __asm__("x0") = a0;
    register i64 x1 __asm__("x1") = a1;
    register i64 x2 __asm__("x2") = a2;
    register i64 x3 __asm__("x3") = a3;
    register i64 x4 __asm__("x4") = a4;
    register i64 x5 __asm__("x5") = a5;
    __asm__ volatile("svc #0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory", "cc");
    return x0;
}
#endif

#define CALL6(n, a, b, c, d, e, f, ...) \
    linux_call(n, (i64)(a), (i64)(b), (i64)(c), (i64)(d), (i64)(e), (i64)(f))
/// `sys(NR_read, fd, buffer, size)` returns a value or minus an error number.
#define sys(...) CALL6(__VA_ARGS__, 0, 0, 0, 0, 0, 0)

enum {
    NR_setxattr = 5, NR_lsetxattr = 6, NR_fsetxattr = 7, NR_getxattr = 8, NR_lgetxattr = 9, NR_fgetxattr = 10,
    NR_listxattr = 11, NR_llistxattr = 12, NR_flistxattr = 13, NR_removexattr = 14, NR_lremovexattr = 15,
    NR_fremovexattr = 16, NR_getcwd = 17, NR_dup = 23, NR_dup3 = 24, NR_fcntl = 25, NR_ioctl = 29,
    NR_flock = 32, NR_mknodat = 33, NR_mkdirat = 34, NR_unlinkat = 35, NR_symlinkat = 36, NR_linkat = 37,
    NR_renameat = 38, NR_umount2 = 39, NR_mount = 40, NR_statfs = 43, NR_fstatfs = 44, NR_truncate = 45,
    NR_ftruncate = 46, NR_fallocate = 47, NR_faccessat = 48, NR_chdir = 49, NR_fchdir = 50, NR_chroot = 51,
    NR_fchmod = 52, NR_fchmodat = 53, NR_fchownat = 54, NR_fchown = 55, NR_openat = 56, NR_close = 57,
    NR_pipe2 = 59, NR_getdents64 = 61, NR_lseek = 62, NR_read = 63, NR_write = 64, NR_readv = 65,
    NR_writev = 66, NR_pread64 = 67, NR_pwrite64 = 68, NR_preadv = 69, NR_pwritev = 70, NR_sendfile = 71,
    NR_ppoll = 73, NR_vmsplice = 75, NR_splice = 76, NR_tee = 77, NR_readlinkat = 78, NR_newfstatat = 79,
    NR_fstat = 80, NR_sync = 81, NR_fsync = 82, NR_fdatasync = 83, NR_sync_file_range = 84,
    NR_utimensat = 88, NR_exit_group = 94, NR_nanosleep = 101, NR_clock_gettime = 113, NR_kill = 129,
    NR_rt_sigaction = 134, NR_rt_sigprocmask = 135, NR_setgid = 144, NR_setuid = 146, NR_setgroups = 159,
    NR_umask = 166, NR_prctl = 167, NR_getpid = 172, NR_clone = 220, NR_execve = 221, NR_fadvise64 = 223,
    NR_wait4 = 260, NR_syncfs = 267, NR_renameat2 = 276, NR_memfd_create = 279, NR_copy_file_range = 285,
    NR_preadv2 = 286, NR_pwritev2 = 287, NR_statx = 291, NR_close_range = 436, NR_openat2 = 437,
    NR_faccessat2 = 439, NR_fchmodat2 = 452,
};

// --- Constants, with the values of arm64 ------------------------------------

enum {
    O_RDONLY = 0, O_WRONLY = 1, O_RDWR = 2, O_ACCMODE = 3, O_CREAT = 0100, O_EXCL = 0200, O_NOCTTY = 0400,
    O_TRUNC = 01000, O_APPEND = 02000, O_NONBLOCK = 04000, O_DSYNC = 010000, O_ASYNC = 020000,
    O_DIRECTORY = 040000, O_NOFOLLOW = 0100000, O_DIRECT = 0200000, O_LARGEFILE = 0400000,
    O_NOATIME = 01000000, O_CLOEXEC = 02000000, O_SYNC = 04010000, O_PATH = 010000000, O_TMPFILE = 020040000,
};
enum { AT_FDCWD = -100 };
enum {
    AT_SYMLINK_NOFOLLOW = 0x100, AT_REMOVEDIR = 0x200, AT_EACCESS = 0x200, AT_SYMLINK_FOLLOW = 0x400,
    AT_NO_AUTOMOUNT = 0x800, AT_EMPTY_PATH = 0x1000,
};
enum {
    S_IFMT = 0170000, S_IFIFO = 010000, S_IFCHR = 020000, S_IFDIR = 040000, S_IFBLK = 060000,
    S_IFREG = 0100000, S_IFLNK = 0120000, S_IFSOCK = 0140000,
};
enum { SEEK_SET, SEEK_CUR, SEEK_END, SEEK_DATA, SEEK_HOLE };
enum { F_OK = 0, X_OK = 1, W_OK = 2, R_OK = 4 };
enum {
    F_DUPFD, F_GETFD, F_SETFD, F_GETFL, F_SETFL, F_GETLK, F_SETLK, F_SETLKW, F_SETOWN, F_GETOWN, F_SETSIG,
    F_GETSIG, F_SETOWN_EX = 15, F_GETOWN_EX = 16, F_OFD_GETLK = 36, F_OFD_SETLK = 37, F_OFD_SETLKW = 38,
    F_SETLEASE = 1024, F_GETLEASE, F_NOTIFY, F_DUPFD_QUERY, F_DUPFD_CLOEXEC = 1030, F_SETPIPE_SZ, F_GETPIPE_SZ,
    F_ADD_SEALS, F_GET_SEALS, F_GET_RW_HINT = 1035, F_SET_RW_HINT,
};
enum { F_RDLCK, F_WRLCK, F_UNLCK };
enum { LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8 };
enum { POLLIN = 1, POLLPRI = 2, POLLOUT = 4, POLLERR = 8, POLLHUP = 16, POLLNVAL = 32, POLLRDHUP = 0x2000 };

// --- Structures ---------------------------------------------------------------

typedef struct { i64 sec, nsec; } Time;
typedef struct {
    u64 dev, ino;
    u32 mode, nlink, uid, gid;
    u64 rdev, reserved1;
    i64 size;
    i32 blksize, reserved2;
    i64 blocks;
    Time atime, mtime, ctime;
    u32 unused[2];
} Stat;
_Static_assert(sizeof(Stat) == 128, "stat");
typedef struct { i64 sec; u32 nsec, reserved; } StatxTime;
typedef struct {
    u32 mask, blksize;
    u64 attributes;
    u32 nlink, uid, gid;
    u16 mode, reserved;
    u64 ino, size, blocks, attributes_mask;
    StatxTime atime, btime, ctime, mtime;
    u32 rdev_major, rdev_minor, dev_major, dev_minor;
    u64 mnt_id, more[13];
} Statx;
_Static_assert(sizeof(Statx) == 256, "statx");
typedef struct {
    i64 type, bsize;
    u64 blocks, bfree, bavail, files, ffree;
    i32 fsid[2];
    i64 namelen, frsize, flags, spare[4];
} Statfs;
_Static_assert(sizeof(Statfs) == 120, "statfs");
typedef struct { u64 base, len; } Iovec;
#define IOV(address, size) ((Iovec){PTR(address), size})
typedef struct { i16 type, whence; u32 pad; i64 start, len; i32 pid; u32 pad2; } Flock;
typedef struct { u64 ino; i64 off; u16 reclen; u8 type; char name[]; } Dirent;
typedef struct { i32 fd; i16 events, revents; } Pollfd;
typedef struct { u64 flags, mode, resolve; } OpenHow;

// --- Memory and text ------------------------------------------------------------

UNUSED void *memset(void *to, int value, size_t size) {
    for (size_t i = 0; i < size; i++) ((volatile u8 *)to)[i] = value;
    return to;
}
UNUSED void *memcpy(void *restrict to, const void *restrict from, size_t size) {
    for (size_t i = 0; i < size; i++) ((volatile u8 *)to)[i] = ((const u8 *)from)[i];
    return to;
}
UNUSED static int memcmp(const void *a, const void *b, size_t size) {
    for (size_t i = 0; i < size; i++) if (((u8 *)a)[i] != ((u8 *)b)[i]) return ((u8 *)a)[i] - ((u8 *)b)[i];
    return 0;
}
UNUSED static size_t strlen(const char *text) {
    size_t length = 0;
    while (text[length]) length++;
    return length;
}
UNUSED static int strcmp(const char *a, const char *b) {
    while (*a && *a == *b) a++, b++;
    return (u8)*a - (u8)*b;
}
UNUSED static bool starts_with(const char *text, const char *start) {
    while (*start) if (*text++ != *start++) return false;
    return true;
}

typedef __builtin_va_list va_list;

/// Like vsnprintf, but knows only %d %u %x %o (32 bits), the same with `l` (64
/// bits), %s, %c, %*s and %0Nx. Returns the length.
static size_t format_to(char *to, size_t size, const char *format, va_list arguments) {
    size_t at = 0;
#define PUT(byte) do { if (at < size - 1) to[at++] = (byte); } while (0)
    for (; *format; format++) {
        if (*format != '%') { PUT(*format); continue; }
        format++;
        bool zeros = *format == '0';
        int width = 0;
        while (*format >= '0' && *format <= '9') width = width * 10 + *format++ - '0';
        bool is_long = false;
        while (*format == 'l') is_long = true, format++;
        if (*format == '%') { PUT('%'); continue; }
        if (*format == 'c') { PUT((char)__builtin_va_arg(arguments, int)); continue; }
        if (*format == 's') {
            const char *text = __builtin_va_arg(arguments, const char *);
            if (!text) text = "(null)";
            for (int left = width - (int)strlen(text); left > 0; left--) PUT(' ');
            while (*text) PUT(*text++);
            continue;
        }
        u64 value;
        bool negative = false;
        if (*format == 'd') {
            i64 number = is_long ? __builtin_va_arg(arguments, i64) : __builtin_va_arg(arguments, int);
            negative = number < 0;
            value = negative ? -(u64)number : (u64)number;
        } else {
            value = is_long ? __builtin_va_arg(arguments, u64) : __builtin_va_arg(arguments, u32);
        }
        u32 radix = *format == 'x' ? 16 : *format == 'o' ? 8 : 10;
        char digits[24];
        int count = 0;
        do digits[count++] = "0123456789abcdef"[value % radix];
        while (value /= radix);
        if (negative) digits[count++] = '-';
        for (int left = width - count; left > 0; left--) PUT(zeros ? '0' : ' ');
        while (count) PUT(digits[--count]);
    }
#undef PUT
    to[at] = 0;
    return at;
}

static size_t format(char *to, size_t size, const char *format, ...) {
    va_list arguments;
    __builtin_va_start(arguments, format);
    size_t length = format_to(to, size, format, arguments);
    __builtin_va_end(arguments);
    return length;
}

/// Prints one line, with one call.
__attribute__((format(printf, 1, 2))) static void say(const char *format, ...) {
    static char line[4096];
    va_list arguments;
    __builtin_va_start(arguments, format);
    size_t length = format_to(line, sizeof line - 1, format, arguments);
    __builtin_va_end(arguments);
    line[length++] = '\n';
    sys(NR_write, 1, line, length);
}

/// The name of an error.
static const char *error_name(i64 error) {
    static const struct { int number; const char *name; } names[] = {
        {1, "EPERM"}, {2, "ENOENT"}, {3, "ESRCH"}, {4, "EINTR"}, {5, "EIO"}, {6, "ENXIO"}, {7, "E2BIG"},
        {8, "ENOEXEC"}, {9, "EBADF"}, {10, "ECHILD"}, {11, "EAGAIN"}, {12, "ENOMEM"}, {13, "EACCES"},
        {14, "EFAULT"}, {15, "ENOTBLK"}, {16, "EBUSY"}, {17, "EEXIST"}, {18, "EXDEV"}, {19, "ENODEV"},
        {20, "ENOTDIR"}, {21, "EISDIR"}, {22, "EINVAL"}, {23, "ENFILE"}, {24, "EMFILE"}, {25, "ENOTTY"},
        {26, "ETXTBSY"}, {27, "EFBIG"}, {28, "ENOSPC"}, {29, "ESPIPE"}, {30, "EROFS"}, {31, "EMLINK"},
        {32, "EPIPE"}, {33, "EDOM"}, {34, "ERANGE"}, {35, "EDEADLK"}, {36, "ENAMETOOLONG"}, {37, "ENOLCK"},
        {38, "ENOSYS"}, {39, "ENOTEMPTY"}, {40, "ELOOP"}, {61, "ENODATA"}, {75, "EOVERFLOW"}, {88, "ENOTSOCK"},
        {95, "EOPNOTSUPP"}, {110, "ETIMEDOUT"}, {116, "ESTALE"},
    };
    static char text[4][16];
    static unsigned next;
    for (size_t i = 0; i < COUNT(names); i++) if (names[i].number == error) return names[i].name;
    char *to = text[next++ % 4];
    format(to, sizeof text[0], "error %ld", error);
    return to;
}

/// The result of a call: a number, or the error.
UNUSED static const char *result(i64 value) {
    static char texts[16][24];
    static unsigned next;
    if (value < 0 && value >= -4095) return error_name(-value);
    char *text = texts[next++ % 16];
    format(text, sizeof texts[0], "%ld", value);
    return text;
}

/// Makes a call, and prints it with its result.
#define SHOW(call) ({ i64 shown = (i64)(call); say("%s = %s", #call, result(shown)); shown; })
/// For what has to work before the actual test can start. Prints only problems.
#define MUST(call) ({ i64 must = (i64)(call); \
    if (must < 0) say("line %d: %s: %s", __LINE__, #call, error_name(-must)); must; })

// --- Common calls -----------------------------------------------------------------

UNUSED static i64 open(const char *path, u32 flags, u32 mode) { return sys(NR_openat, AT_FDCWD, path, flags, mode); }
UNUSED static i64 close(i64 fd) { return sys(NR_close, fd); }
UNUSED static i64 write(i64 fd, const void *data, u64 size) { return sys(NR_write, fd, data, size); }
UNUSED static i64 read(i64 fd, void *data, u64 size) { return sys(NR_read, fd, data, size); }
UNUSED static i64 lseek(i64 fd, i64 offset, int whence) { return sys(NR_lseek, fd, offset, whence); }
UNUSED static i64 fcntl(i64 fd, int command, i64 argument) { return sys(NR_fcntl, fd, command, argument); }
UNUSED static i64 mkdir(const char *path, u32 mode) { return sys(NR_mkdirat, AT_FDCWD, path, mode); }
UNUSED static i64 unlink(const char *path) { return sys(NR_unlinkat, AT_FDCWD, path, 0); }
UNUSED static i64 rmdir(const char *path) { return sys(NR_unlinkat, AT_FDCWD, path, AT_REMOVEDIR); }
UNUSED static i64 symlink(const char *target, const char *path) { return sys(NR_symlinkat, target, AT_FDCWD, path); }
UNUSED static i64 link(const char *from, const char *to) { return sys(NR_linkat, AT_FDCWD, from, AT_FDCWD, to, 0); }
UNUSED static i64 rename(const char *from, const char *to) { return sys(NR_renameat, AT_FDCWD, from, AT_FDCWD, to); }
UNUSED static i64 lstat(const char *path, Stat *to) {
    return sys(NR_newfstatat, AT_FDCWD, path, to, AT_SYMLINK_NOFOLLOW);
}
UNUSED static i64 stat(const char *path, Stat *to) { return sys(NR_newfstatat, AT_FDCWD, path, to, 0); }
UNUSED static i64 fstat(i64 fd, Stat *to) { return sys(NR_fstat, fd, to); }
UNUSED static i64 chmod(const char *path, u32 mode) { return sys(NR_fchmodat, AT_FDCWD, path, mode); }
UNUSED static i64 pipe2(i32 *ends, u32 flags) { return sys(NR_pipe2, ends, flags); }

UNUSED static void write_file(const char *path, const char *text) {
    i64 fd = MUST(open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, text, strlen(text)));
    close(fd);
}

/// The start of a file as text, or the error.
UNUSED static const char *read_file(const char *path) {
    static char text[4096];
    i64 fd = open(path, O_RDONLY, 0);
    if (fd < 0) return error_name(-fd);
    i64 length = read(fd, text, sizeof text - 1);
    close(fd);
    if (length < 0) return error_name(-length);
    text[length] = 0;
    return text;
}

UNUSED static void sleep_ms(i64 ms) {
    Time time = {ms / 1000, ms % 1000 * 1000000};
#ifdef __wasm__
    __attribute__((import_module("wosix_1"), import_name("clock_nanosleep")))
    i32 wosix_sleep(i32 clock, u32 flags, const Time *time, Time *left);
    wosix_sleep(1, 0, &time, 0);
#else
    sys(NR_nanosleep, &time, 0);
#endif
}

UNUSED static i64 now_ms(void) {
    Time time;
#ifdef __wasm__
    __attribute__((import_module("wosix_1"), import_name("clock_gettime"))) i32 wosix_time(i32 clock, Time *time);
    wosix_time(1, &time);
#else
    sys(NR_clock_gettime, 1, &time);
#endif
    return time.sec * 1000 + time.nsec / 1000000;
}

/// Shows what `poll` finds.
UNUSED static const char *poll_now(i64 fd, int events) {
    static char texts[4][32];
    static unsigned next;
    char *text = texts[next++ % 4];
    Pollfd item = {(i32)fd, (i16)events, 0};
    Time none = {0, 0};
#ifdef __wasm__
    __attribute__((import_module("wosix_1"), import_name("poll")))
    i32 wosix_poll(Pollfd *items, u32 count, const Time *timeout, const u64 *mask);
    i64 count = wosix_poll(&item, 1, &none, 0);
#else
    i64 count = sys(NR_ppoll, &item, 1, &none, 0, 8);
#endif
    if (count < 0) return error_name(-count);
    int found = item.revents;
    format(text, 32, "%s%s%s%s%s", found & POLLIN ? " IN" : "", found & POLLOUT ? " OUT" : "",
        found & POLLERR ? " ERR" : "", found & POLLHUP ? " HUP" : "", found & POLLNVAL ? " NVAL" : "");
    return text;
}

// --- Processes ----------------------------------------------------------------------

static char **program_args;

/// Starts this program once more, with these arguments. It gets the same open files.
UNUSED static i64 run(const char *role, const char *argument) {
    char *args[] = {program_args[0], (char *)role, (char *)argument, 0};
#ifdef __wasm__
    struct { const char *text; u32 length; } strings[3];
    u32 count = 0;
    for (; args[count]; count++) strings[count].text = args[count], strings[count].length = strlen(args[count]);
    struct {
        const char *path; u32 path_length; void *args; u32 args_count; void *env; u32 env_count;
        void *actions; u32 actions_count, flags; i32 group; u64 more[2];
    } options = {args[0], strings[0].length, strings, count, 0, 0, 0, 0, 0, 0, {0, 0}};
    __attribute__((import_module("wosix_1"), import_name("spawn"))) i32 wosix_spawn(void *options, u32 size);
    return wosix_spawn(&options, 40);
#else
    u64 list[4] = {PTR(args[0]), PTR(args[1]), PTR(args[2]), 0};
    u64 env[1] = {0};
    i64 pid = sys(NR_clone, 17, 0, 0, 0, 0);
    if (pid == 0) {
        i64 error = sys(NR_execve, "/proc/self/exe", list, env);
        say("execve: %s", error_name(-error));
        sys(NR_exit_group, 127);
    }
    return pid;
#endif
}

/// Waits for a child, and says how it ended.
UNUSED static const char *outcome(i64 pid) {
    static char text[32];
    i32 status = 0;
#ifdef __wasm__
    __attribute__((import_module("wosix_1"), import_name("wait"))) i32 wosix_wait(i32 pid, i32 *status, u32 options);
    i64 ended = wosix_wait((i32)pid, &status, 0);
#else
    i64 ended = sys(NR_wait4, pid, &status, 0, 0);
#endif
    if (ended < 0) return error_name(-ended);
    if (status & 0x7f) format(text, sizeof text, "signal %d", status & 0x7f);
    else format(text, sizeof text, "exit %d", status >> 8);
    return text;
}

UNUSED static u64 parse(const char *text) {
    u64 value = 0;
    while (*text >= '0' && *text <= '9') value = value * 10 + *text++ - '0';
    return value;
}

int main(int argc, char **argv);

/// The first argument can be the folder to work in.
static int begin_main(int argc, char **argv) {
    if (argc > 1 && argv[1][0] == '/') {
        MUST(sys(NR_chdir, argv[1]));
        argv[1] = argv[0];
        argc--, argv++;
    }
    return main(argc, argv);
}

#ifdef __wasm__
__attribute__((import_module("wosix_1"), import_name("exit"), noreturn)) void wosix_exit(i32 status);
__attribute__((export_name("_start"))) void start(void) {
    __attribute__((import_module("wosix_1"), import_name("getargs"))) i32 wosix_getargs(void *to, u32 size);
    static char block[8192];
    static char *args[32];
    wosix_getargs(block, sizeof block);
    int count = *(int *)block;
    char *at = block + 8;
    for (int i = 0; i < count && i < 31; i++) args[i] = at, at += strlen(at) + 1;
    program_args = args;
    wosix_exit(begin_main(count, args));
}
#define exit(status) wosix_exit(status)
#else
__attribute__((noreturn, unused)) static void exit(int status) {
    for (;;) sys(NR_exit_group, status);
}
__attribute__((used)) static void begin(u64 *stack) {
    program_args = (char **)(stack + 1);
    exit(begin_main((int)stack[0], program_args));
}
__attribute__((naked, noreturn)) void _start(void) {
    __asm__("mov x0, sp\n and sp, x0, #-16\n b begin");
}
#endif
