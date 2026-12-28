// The functions of the C library that socket tests use, on top of Linux's own calls.
//
// Wasm programs reach the kernel through wosix, which has no sockets. The kernel offers Linux's
// calls to emulated programs. This file lets a wasm program use them too, so that a test of sockets
// needs no emulator.
//
// Each function __wrap_NAME here takes the place of NAME: run.ts passes them to the linker, which
// also calls the function of musl __real_NAME. If the kernel does not have a Linux call yet
// (ENOSYS), the function of musl does the work, for example with wosix's `read`.
//
// The kernel expects the structures of arm64, where pointers and `size_t` have 64 bits. So those
// with pointers in them are converted. For control messages, see layouts.h.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <net/if.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/timerfd.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#ifdef __linux__
// For `run.ts --check`, which runs the tests on Linux through this file.
#define IS_LINUX 1
long __real_syscall(long, ...);
static int64_t linux_call(int number, int64_t a, int64_t b, int64_t c, int64_t d, int64_t e, int64_t f) {
    long result = __real_syscall(number, a, b, c, d, e, f);
    return result == -1 ? -errno : result;
}
#else
#define IS_LINUX 0
__attribute__((import_module("linux_1"), import_name("call")))
int64_t linux_call(int number, int64_t, int64_t, int64_t, int64_t, int64_t, int64_t);
#endif

// Linux's numbers on arm64.
enum {
    NR_eventfd2 = 19, NR_epoll_create1 = 20, NR_epoll_ctl = 21, NR_epoll_pwait = 22, NR_dup = 23, NR_dup3 = 24,
    NR_fcntl = 25, NR_ioctl = 29, NR_close = 57, NR_pipe2 = 59, NR_read = 63, NR_write = 64, NR_readv = 65,
    NR_writev = 66, NR_sendfile = 71, NR_pselect6 = 72, NR_ppoll = 73, NR_signalfd4 = 74, NR_splice = 76,
    NR_timerfd_create = 85, NR_timerfd_settime = 86, NR_timerfd_gettime = 87, NR_getitimer = 102,
    NR_setitimer = 103, NR_setregid = 143, NR_setgid = 144, NR_setreuid = 145, NR_setuid = 146,
    NR_setresuid = 147, NR_setresgid = 149, NR_setgroups = 159, NR_socket = 198, NR_socketpair = 199,
    NR_bind = 200, NR_listen = 201, NR_accept = 202, NR_connect = 203, NR_getsockname = 204,
    NR_getpeername = 205, NR_sendto = 206, NR_recvfrom = 207, NR_setsockopt = 208, NR_getsockopt = 209,
    NR_shutdown = 210, NR_sendmsg = 211, NR_recvmsg = 212, NR_accept4 = 242, NR_recvmmsg = 243,
    NR_sendmmsg = 269,
};

// --- Making calls ------------------------------------------------------------------

#define P(pointer) ((int64_t)(uintptr_t)(pointer))
// For pointers that Linux always uses. Nothing is in the first page there, so a null pointer gives
// EFAULT. In wasm, those are addresses like any other. This takes one outside of every memory instead.
#define USED(pointer) ((uintptr_t)(pointer) < 4096 ? NOWHERE : P(pointer))
#define NOWHERE (1ll << 37)

typedef struct {
    int number;
    const char *name;
    int count;
    int64_t arguments[6];
} Call;

ssize_t __real_write(int, const void *, size_t);

// With `run.ts --trace`: prints a line before a call and one after it. A call can take long, and
// other processes print in between.
static void trace(const Call *call, const int64_t *result) {
    static int is_on = -1;
    int error = errno;
    if (is_on == -1) is_on = getenv("TRACE") != 0;
    // The program's own output shows itself.
    if (!is_on || (call->number == NR_write && call->arguments[0] == 1)) return;
    char line[200];
    int at = snprintf(line, sizeof line, "~%d %s", getpid(), call->name);
    if (!result) {
        for (int i = 0; i < call->count; i++) {
            at += snprintf(line + at, sizeof line - at, "%s%lld", i ? ", " : "(", (long long)call->arguments[i]);
        }
        at += snprintf(line + at, sizeof line - at, ")");
    } else {
        at += snprintf(line + at, sizeof line - at, " = %lld%s%s", (long long)*result, *result < 0 ? ", " : "",
            *result < 0 ? strerror(-*result) : "");
    }
    line[at++] = '\n';
    __real_write(1, line, at);
    errno = error;
}

static int64_t once(const Call *call) {
    const int64_t *a = call->arguments;
    trace(call, 0);
    int64_t result = linux_call(call->number, a[0], a[1], a[2], a[3], a[4], a[5]);
    trace(call, &result);
    return result;
}

// How often a handler without SA_RESTART has run.
static volatile int interruptions;

// Makes a call again after a signal, unless a handler wants otherwise. For emulated programs, the
// emulator does this. It also gets to know when a call must not go on, as with SO_RCVTIMEO and
// SO_SNDTIMEO. This does not, so the test `interrupted_by_a_signal` needs the emulator.
static int64_t until_done(const Call *call) {
    for (;;) {
        int before = interruptions;
        int64_t result = once(call);
        if (result != -EINTR || interruptions != before || IS_LINUX) return result;
    }
}

// Returns a value, or minus an error. Linux never makes calls that wait for several files, or for a
// time, again. They use CALL_ONCE.
#define CALL(name, ...) until_done(&DESCRIBE(name, __VA_ARGS__))
#define CALL_ONCE(name, ...) once(&DESCRIBE(name, __VA_ARGS__))
#define DESCRIBE(name, ...) \
    (const Call){NR_##name, #name, sizeof (int64_t[]){__VA_ARGS__} / sizeof(int64_t), {__VA_ARGS__}}

static long finish(int64_t result) {
    if (result >= 0 || result < -4095) return result;
    errno = -result;
    return -1;
}

// --- Signals and processes ------------------------------------------------------------

static struct sigaction interrupting[_NSIG];

static void note_interruption(int number, siginfo_t *info, void *context) {
    interruptions++;
    struct sigaction *action = &interrupting[number];
    if (action->sa_flags & SA_SIGINFO) action->sa_sigaction(number, info, context);
    else action->sa_handler(number);
}

// Handlers without SA_RESTART run through `note_interruption`.
int __real_sigaction(int, const struct sigaction *, struct sigaction *);
int __wrap_sigaction(int number, const struct sigaction *new, struct sigaction *old) {
    struct sigaction before, ours;
    if (new && number > 0 && number < _NSIG && new->sa_handler != SIG_DFL && new->sa_handler != SIG_IGN
        && !(new->sa_flags & SA_RESTART)) {
        ours = *new;
        ours.sa_flags |= SA_SIGINFO;
        ours.sa_sigaction = note_interruption;
    } else if (new) {
        ours = *new;
    }
    if (__real_sigaction(number, new ? &ours : 0, &before)) return -1;
    if (before.sa_sigaction == note_interruption) before = interrupting[number];
    if (new) interrupting[number] = *new;
    if (old) *old = before;
    return 0;
}

// A program that imports wosix's `fork` does not even start.
static pid_t no_fork(void) {
    errno = ENOSYS;
    return -1;
}
pid_t __wrap_fork(void) { return no_fork(); }
pid_t __wrap_vfork(void) { return no_fork(); }
pid_t __wrap__Fork(void) { return no_fork(); }

// musl changes the user of all threads, in a way that needs every call that wosix has.
int __wrap_setuid(uid_t user) { return finish(CALL(setuid, user)); }
int __wrap_setgid(gid_t group) { return finish(CALL(setgid, group)); }
int __wrap_seteuid(uid_t user) { return finish(CALL(setresuid, -1, user, -1)); }
int __wrap_setegid(gid_t group) { return finish(CALL(setresgid, -1, group, -1)); }
int __wrap_setreuid(uid_t real, uid_t effective) { return finish(CALL(setreuid, real, effective)); }
int __wrap_setregid(gid_t real, gid_t effective) { return finish(CALL(setregid, real, effective)); }
int __wrap_setresuid(uid_t real, uid_t effective, uid_t saved) { return finish(CALL(setresuid, real, effective, saved)); }
int __wrap_setresgid(gid_t real, gid_t effective, gid_t saved) { return finish(CALL(setresgid, real, effective, saved)); }
int __wrap_setgroups(size_t count, const gid_t *groups) { return finish(CALL(setgroups, count, P(groups))); }

// The numbers in <sys/syscall.h> are not those of arm64.
long __wrap_syscall(long number, ...) {
    errno = ENOSYS;
    return -1;
}

int __wrap_setitimer(int which, const struct itimerval *restrict new, struct itimerval *restrict old) {
    return finish(CALL_ONCE(setitimer, which, P(new), P(old)));
}
int __wrap_getitimer(int which, struct itimerval *current) {
    return finish(CALL_ONCE(getitimer, which, P(current)));
}

// --- Structures with pointers ------------------------------------------------------------

typedef struct { uint64_t base, length; } Vector;

typedef struct {
    uint64_t name;
    uint32_t name_length, unused1;
    uint64_t vectors, vector_count, control, control_length;
    int32_t flags, unused2;
} Message;

typedef struct {
    Message message;
    uint32_t length, unused;
} OneOfMany;

_Static_assert(sizeof(Message) == 56 && sizeof(OneOfMany) == 64, "as on arm64");

// More than this is an error, and the kernel notices that before it looks at the vectors.
#define ROOM(count) ((count) > 0 && (count) <= IOV_MAX ? (count) : 1)

static void widen_vectors(const struct iovec *from, int count, Vector *to) {
    if (!from || count > IOV_MAX) return;
    for (int i = 0; i < count; i++) {
        size_t length = from[i].iov_len;
        to[i] = (Vector){length ? USED(from[i].iov_base) : 0, length};
    }
}

static Message widen(const struct msghdr *from, Vector *vectors) {
    widen_vectors(from->msg_iov, from->msg_iovlen, vectors);
    return (Message){
        .name = (uintptr_t)from->msg_name,
        .name_length = from->msg_namelen,
        .vectors = from->msg_iov || !from->msg_iovlen ? P(vectors) : NOWHERE,
        .vector_count = (int64_t)from->msg_iovlen,
        .control = (uintptr_t)from->msg_control,
        .control_length = from->msg_controllen,
        .flags = from->msg_flags,
    };
}

static void take_results(struct msghdr *to, const Message *from) {
    to->msg_namelen = from->name_length;
    to->msg_controllen = from->control_length;
    to->msg_flags = from->flags;
}

// musl only sets the lower half of `tv_nsec`.
static const struct timespec *clean(const struct timespec *from, struct timespec *to) {
    if (!from) return 0;
    memset(to, 0, sizeof *to);
    to->tv_sec = from->tv_sec;
    to->tv_nsec = from->tv_nsec;
    return to;
}

// --- Sockets ------------------------------------------------------------------------------

int __wrap_socket(int family, int type, int protocol) {
    return finish(CALL(socket, family, type, protocol));
}
int __wrap_socketpair(int family, int type, int protocol, int ends[2]) {
    return finish(CALL(socketpair, family, type, protocol, USED(ends)));
}
int __wrap_bind(int fd, const struct sockaddr *address, socklen_t size) {
    return finish(CALL(bind, fd, USED(address), size));
}
int __wrap_listen(int fd, int backlog) {
    return finish(CALL(listen, fd, backlog));
}
int __wrap_accept(int fd, struct sockaddr *restrict address, socklen_t *restrict size) {
    return finish(CALL(accept, fd, P(address), address ? USED(size) : 0));
}
int __wrap_accept4(int fd, struct sockaddr *restrict address, socklen_t *restrict size, int flags) {
    return finish(CALL(accept4, fd, P(address), address ? USED(size) : 0, flags));
}
int __wrap_connect(int fd, const struct sockaddr *address, socklen_t size) {
    return finish(CALL(connect, fd, USED(address), size));
}
int __wrap_getsockname(int fd, struct sockaddr *restrict address, socklen_t *restrict size) {
    return finish(CALL(getsockname, fd, USED(address), USED(size)));
}
int __wrap_getpeername(int fd, struct sockaddr *restrict address, socklen_t *restrict size) {
    return finish(CALL(getpeername, fd, USED(address), USED(size)));
}
int __wrap_shutdown(int fd, int how) {
    return finish(CALL(shutdown, fd, how));
}
int __wrap_getsockopt(int fd, int level, int name, void *restrict value, socklen_t *restrict size) {
    return finish(CALL(getsockopt, fd, level, name, USED(value), USED(size)));
}
int __wrap_setsockopt(int fd, int level, int name, const void *value, socklen_t size) {
    return finish(CALL(setsockopt, fd, level, name, USED(value), size));
}

ssize_t __wrap_sendto(int fd, const void *data, size_t length, int flags, const struct sockaddr *to, socklen_t size) {
    return finish(CALL(sendto, fd, length ? USED(data) : 0, length, flags, P(to), size));
}
ssize_t __wrap_send(int fd, const void *data, size_t length, int flags) {
    return __wrap_sendto(fd, data, length, flags, 0, 0);
}
ssize_t __wrap_recvfrom(int fd, void *restrict to, size_t length, int flags, struct sockaddr *restrict from,
                        socklen_t *restrict size) {
    // With MSG_TRUNC, TCP throws the data away.
    int64_t place = length && !(flags & MSG_TRUNC) ? USED(to) : P(to);
    return finish(CALL(recvfrom, fd, place, length, flags, P(from), from ? USED(size) : 0));
}
ssize_t __wrap_recv(int fd, void *to, size_t length, int flags) {
    return __wrap_recvfrom(fd, to, length, flags, 0, 0);
}

ssize_t __wrap_sendmsg(int fd, const struct msghdr *from, int flags) {
    if (!from) return finish(CALL(sendmsg, fd, NOWHERE, flags));
    Vector vectors[ROOM(from->msg_iovlen)];
    Message message = widen(from, vectors);
    return finish(CALL(sendmsg, fd, P(&message), flags));
}
ssize_t __wrap_recvmsg(int fd, struct msghdr *to, int flags) {
    if (!to) return finish(CALL(recvmsg, fd, NOWHERE, flags));
    Vector vectors[ROOM(to->msg_iovlen)];
    Message message = widen(to, vectors);
    int64_t result = CALL(recvmsg, fd, P(&message), flags);
    if (result >= 0) take_results(to, &message);
    return finish(result);
}

// Linux looks at no more than IOV_MAX messages. This looks at fewer, which it may do as well.
#define MOST_MESSAGES 64
#define MOST_VECTORS 16

int __wrap_sendmmsg(int fd, struct mmsghdr *messages, unsigned count, unsigned flags) {
    if (count > MOST_MESSAGES) count = MOST_MESSAGES;
    OneOfMany wide[count + 1];
    Vector vectors[count + 1][MOST_VECTORS];
    for (unsigned i = 0; i < count; i++) {
        if (messages[i].msg_hdr.msg_iovlen > MOST_VECTORS) return finish(-EMSGSIZE);
        wide[i] = (OneOfMany){.message = widen(&messages[i].msg_hdr, vectors[i])};
    }
    int64_t sent = CALL(sendmmsg, fd, P(wide), count, flags);
    for (int64_t i = 0; i < sent; i++) messages[i].msg_len = wide[i].length;
    return finish(sent);
}

int __wrap_recvmmsg(int fd, struct mmsghdr *messages, unsigned count, unsigned flags, struct timespec *timeout) {
    if (count > MOST_MESSAGES) count = MOST_MESSAGES;
    OneOfMany wide[count + 1];
    Vector vectors[count + 1][MOST_VECTORS];
    struct timespec time;
    for (unsigned i = 0; i < count; i++) {
        if (messages[i].msg_hdr.msg_iovlen > MOST_VECTORS) return finish(-EMSGSIZE);
        wide[i] = (OneOfMany){.message = widen(&messages[i].msg_hdr, vectors[i])};
    }
    int64_t received = CALL(recvmmsg, fd, P(wide), count, flags, P(clean(timeout, &time)));
    for (int64_t i = 0; i < received; i++) {
        take_results(&messages[i].msg_hdr, &wide[i].message);
        messages[i].msg_len = wide[i].length;
    }
    if (timeout && received >= 0) *timeout = time;
    return finish(received);
}

// --- Waiting for files -----------------------------------------------------------------------

// The kernel only wants the first 64 signals.
#define MASK_SIZE 8

int __wrap_epoll_create1(int flags) {
    return finish(CALL(epoll_create1, flags));
}
int __wrap_epoll_create(int size) {
    return size > 0 ? __wrap_epoll_create1(0) : finish(-EINVAL);
}
int __wrap_epoll_ctl(int fd, int operation, int file, struct epoll_event *event) {
    return finish(CALL(epoll_ctl, fd, operation, file, operation == EPOLL_CTL_DEL ? 0 : USED(event)));
}
int __wrap_epoll_pwait(int fd, struct epoll_event *events, int most, int timeout, const sigset_t *mask) {
    return finish(CALL_ONCE(epoll_pwait, fd, USED(events), most, timeout, P(mask), MASK_SIZE));
}
int __wrap_epoll_wait(int fd, struct epoll_event *events, int most, int timeout) {
    return __wrap_epoll_pwait(fd, events, most, timeout, 0);
}

int __real_ppoll(struct pollfd *, nfds_t, const struct timespec *, const sigset_t *);
int __wrap_ppoll(struct pollfd *files, nfds_t count, const struct timespec *timeout, const sigset_t *mask) {
    struct timespec time;
    int64_t ready = CALL_ONCE(ppoll, count ? USED(files) : 0, count, P(clean(timeout, &time)), P(mask), MASK_SIZE);
    return ready == -ENOSYS ? __real_ppoll(files, count, timeout, mask) : finish(ready);
}
int __wrap_poll(struct pollfd *files, nfds_t count, int milliseconds) {
    struct timespec time = {milliseconds / 1000, milliseconds % 1000 * 1000000L};
    return __wrap_ppoll(files, count, milliseconds < 0 ? 0 : &time, 0);
}

int __real_pselect(int, fd_set *restrict, fd_set *restrict, fd_set *restrict, const struct timespec *restrict,
                   const sigset_t *restrict);
int __wrap_pselect(int count, fd_set *restrict in, fd_set *restrict out, fd_set *restrict except,
                   const struct timespec *restrict timeout, const sigset_t *restrict mask) {
    struct timespec time;
    uint64_t signals[2] = {(uintptr_t)mask, MASK_SIZE};
    int64_t ready = CALL_ONCE(pselect6, count, P(in), P(out), P(except), P(clean(timeout, &time)), P(signals));
    return ready == -ENOSYS ? __real_pselect(count, in, out, except, timeout, mask) : finish(ready);
}
int __wrap_select(int count, fd_set *restrict in, fd_set *restrict out, fd_set *restrict except,
                  struct timeval *restrict timeout) {
    if (!timeout) return __wrap_pselect(count, in, out, except, 0, 0);
    if (timeout->tv_sec < 0 || timeout->tv_usec < 0) return finish(-EINVAL);
    struct timespec time = {timeout->tv_sec + timeout->tv_usec / 1000000, timeout->tv_usec % 1000000 * 1000};
    return __wrap_pselect(count, in, out, except, &time, 0);
}

int __wrap_eventfd(unsigned count, int flags) {
    return finish(CALL(eventfd2, count, flags));
}
int __wrap_signalfd(int fd, const sigset_t *signals, int flags) {
    return finish(CALL(signalfd4, fd, P(signals), MASK_SIZE, flags));
}
int __wrap_timerfd_create(int clock, int flags) {
    return finish(CALL(timerfd_create, clock, flags));
}
int __wrap_timerfd_settime(int fd, int flags, const struct itimerspec *new, struct itimerspec *old) {
    if (!new) return finish(CALL(timerfd_settime, fd, flags, NOWHERE, P(old)));
    struct itimerspec time;
    clean(&new->it_interval, &time.it_interval);
    clean(&new->it_value, &time.it_value);
    return finish(CALL(timerfd_settime, fd, flags, P(&time), P(old)));
}
int __wrap_timerfd_gettime(int fd, struct itimerspec *current) {
    return finish(CALL(timerfd_gettime, fd, USED(current)));
}

// --- Open files, which can be sockets ------------------------------------------------------------

ssize_t __real_read(int, void *, size_t);
ssize_t __wrap_read(int fd, void *to, size_t length) {
    int64_t got = CALL(read, fd, length ? USED(to) : 0, length);
    return got == -ENOSYS ? __real_read(fd, to, length) : finish(got);
}
ssize_t __wrap_write(int fd, const void *data, size_t length) {
    int64_t written = CALL(write, fd, length ? USED(data) : 0, length);
    return written == -ENOSYS ? __real_write(fd, data, length) : finish(written);
}
ssize_t __real_readv(int, const struct iovec *, int);
ssize_t __wrap_readv(int fd, const struct iovec *to, int count) {
    Vector vectors[ROOM(count)];
    widen_vectors(to, count, vectors);
    int64_t got = CALL(readv, fd, to ? P(vectors) : NOWHERE, count);
    return got == -ENOSYS ? __real_readv(fd, to, count) : finish(got);
}
ssize_t __real_writev(int, const struct iovec *, int);
ssize_t __wrap_writev(int fd, const struct iovec *data, int count) {
    Vector vectors[ROOM(count)];
    widen_vectors(data, count, vectors);
    int64_t written = CALL(writev, fd, data ? P(vectors) : NOWHERE, count);
    return written == -ENOSYS ? __real_writev(fd, data, count) : finish(written);
}
int __real_close(int);
int __wrap_close(int fd) {
    int64_t result = CALL(close, fd);
    return result == -ENOSYS ? __real_close(fd) : finish(result);
}
int __real_dup(int);
int __wrap_dup(int fd) {
    int64_t copy = CALL(dup, fd);
    return copy == -ENOSYS ? __real_dup(fd) : finish(copy);
}
int __real_dup3(int, int, int);
int __wrap_dup3(int fd, int to, int flags) {
    int64_t copy = CALL(dup3, fd, to, flags);
    return copy == -ENOSYS ? __real_dup3(fd, to, flags) : finish(copy);
}
int __real_dup2(int, int);
int __wrap_dup2(int fd, int to) {
    if (fd == to) return __real_dup2(fd, to);
    int64_t copy = CALL(dup3, fd, to, 0);
    return copy == -ENOSYS ? __real_dup2(fd, to) : finish(copy);
}
int __real_pipe(int *);
int __wrap_pipe(int ends[2]) {
    int64_t result = CALL(pipe2, USED(ends), 0);
    return result == -ENOSYS ? __real_pipe(ends) : finish(result);
}
int __real_pipe2(int *, int);
int __wrap_pipe2(int ends[2], int flags) {
    if (!flags) return __wrap_pipe(ends); // The function of musl does the same.
    int64_t result = CALL(pipe2, USED(ends), flags);
    return result == -ENOSYS ? __real_pipe2(ends, flags) : finish(result);
}
int __real_fcntl(int, int, ...);
int __wrap_fcntl(int fd, int command, ...) {
    va_list arguments;
    va_start(arguments, command);
    unsigned long argument = va_arg(arguments, unsigned long);
    va_end(arguments);
    // All that have a number want an `int`.
    int is_pointer = command == F_GETLK || command == F_SETLK || command == F_SETLKW || command == F_OFD_GETLK
        || command == F_OFD_SETLK || command == F_OFD_SETLKW || command == F_GETOWN_EX || command == F_SETOWN_EX;
    int64_t result = CALL(fcntl, fd, command, is_pointer ? (int64_t)argument : (int)argument);
    return result == -ENOSYS ? __real_fcntl(fd, command, argument) : finish(result);
}
ssize_t __wrap_sendfile(int to, int from, off_t *position, size_t count) {
    return finish(CALL(sendfile, to, from, P(position), count));
}
ssize_t __wrap_splice(int from, off_t *from_position, int to, off_t *to_position, size_t length, unsigned flags) {
    return finish(CALL(splice, from, P(from_position), to, P(to_position), length, flags));
}

// The names and addresses of all network interfaces.
static int64_t list_interfaces(int fd, struct ifconf *list) {
    struct { int32_t length, unused; uint64_t to; } wide = {list->ifc_len, 0, (uintptr_t)list->ifc_req};
    int64_t result = CALL(ioctl, fd, SIOCGIFCONF, P(&wide));
    if (result >= 0) list->ifc_len = wide.length;
    return result;
}

// One fact about one of them. The functions of musl, such as if_nametoindex, call this with a
// structure that is not as long as the one of Linux and of the tests, see layouts.h.
static int64_t ask_interface(int fd, int request, void *shared) {
    enum { SHARED = 32 };
    struct ifreq whole = {0};
    memcpy(&whole, shared, SHARED);
    int64_t result = CALL(ioctl, fd, request, P(&whole));
    if (result >= 0) memcpy(shared, &whole, SHARED);
    return result;
}

int __real_ioctl(int, int, ...);
int __wrap_ioctl(int fd, int request, ...) {
    va_list arguments;
    va_start(arguments, request);
    void *argument = va_arg(arguments, void *);
    va_end(arguments);
    // Among them are all those with "SIOC" in their name.
    int is_for_sockets = request >> 8 == 0x89 || request == FIONREAD || request == TIOCOUTQ || request == FIONBIO;
    int64_t result;
    if (request == SIOCGIFCONF && argument) {
        result = list_interfaces(fd, argument);
    } else if (request >= SIOCGIFNAME && request <= SIOCSIFTXQLEN && argument) {
        result = ask_interface(fd, request, argument);
    } else {
        result = CALL(ioctl, fd, (unsigned)request, is_for_sockets ? USED(argument) : P(argument));
    }
    return result == -ENOSYS ? __real_ioctl(fd, request, argument) : finish(result);
}
