// For the programs here that wait: epoll, event files, timers, futexes.
#pragma once
#include "linux.h"

enum {
    NR_eventfd2 = 19, NR_epoll_create1 = 20, NR_epoll_ctl = 21, NR_epoll_pwait = 22, NR_inotify_init1 = 26, NR_inotify_add_watch = 27, NR_inotify_rm_watch = 28, NR_pselect6 = 72,
    NR_signalfd4 = 74, NR_timerfd_create = 85, NR_timerfd_settime = 86, NR_timerfd_gettime = 87, NR_futex = 98,
    NR_getitimer = 102, NR_setitimer = 103, NR_timer_create = 107, NR_timer_gettime = 108,
    NR_timer_getoverrun = 109, NR_timer_settime = 110, NR_timer_delete = 111, NR_clock_settime = 112,
    NR_clock_getres = 114, NR_clock_nanosleep = 115, NR_tkill = 130, NR_tgkill = 131, NR_rt_sigsuspend = 133,
    NR_rt_sigpending = 136, NR_rt_sigtimedwait = 137, NR_rt_sigqueueinfo = 138, NR_gettimeofday = 169,
    NR_settimeofday = 170, NR_adjtimex = 171, NR_gettid = 178, NR_socketpair = 199, NR_rt_tgsigqueueinfo = 240,
    NR_clock_adjtime = 266, NR_epoll_pwait2 = 441, NR_futex_waitv = 449,
};

// --- epoll ------------------------------------------------------------------------

enum { EPOLL_CTL_ADD = 1, EPOLL_CTL_DEL, EPOLL_CTL_MOD };
#define EPOLLIN 0x1u
#define EPOLLPRI 0x2u
#define EPOLLOUT 0x4u
#define EPOLLERR 0x8u
#define EPOLLHUP 0x10u
#define EPOLLRDHUP 0x2000u
#define EPOLLEXCLUSIVE (1u << 28)
#define EPOLLONESHOT (1u << 30)
#define EPOLLET (1u << 31)

typedef struct { u32 events; u64 data; } EpollEvent;
_Static_assert(sizeof(EpollEvent) == 16, "epoll_event");

enum { POLLRDNORM = 0x40, POLLRDBAND = 0x80, POLLWRNORM = 0x100, POLLWRBAND = 0x200 };

UNUSED static i64 epoll_create(void) { return sys(NR_epoll_create1, 0); }
/// Each file comes back under its own number.
UNUSED static i64 epoll_ctl(i64 set, int operation, i64 fd, u32 events) {
    EpollEvent event = {events, (u64)fd};
    return sys(NR_epoll_ctl, set, operation, fd, &event);
}
UNUSED static i64 epoll_wait(i64 set, EpollEvent *events, int most, int timeout) {
    return sys(NR_epoll_pwait, set, events, most, timeout, 0, 8);
}

/// Prints what an epoll set reports at the moment.
UNUSED static void show_events(const char *what, i64 set, int most, int timeout) {
    EpollEvent events[64];
    char line[1024];
    i64 count = epoll_wait(set, events, most, timeout);
    size_t length = format(line, sizeof line, "%s: %s", what, result(count));
    for (i64 i = 0; i < count; i++)
        length += format(line + length, sizeof line - length, " [%lld %x]", events[i].data, events[i].events);
    say("%s", line);
}

// --- Files ------------------------------------------------------------------------

enum { EFD_SEMAPHORE = 1 };
UNUSED static i64 eventfd(u32 count, u32 flags) { return sys(NR_eventfd2, count, flags); }
UNUSED static i64 add(i64 fd, u64 value) { return write(fd, &value, 8); }
/// The number that a read of eight bytes gives, or the error.
UNUSED static const char *take(i64 fd) {
    u64 value = 0;
    i64 length = read(fd, &value, 8);
    return length == 8 ? result((i64)value) : error_name(-length);
}
UNUSED static i64 dup(i64 fd) { return sys(NR_dup, fd); }

// --- Time -------------------------------------------------------------------------

enum { CLOCK_REALTIME, CLOCK_MONOTONIC, CLOCK_PROCESS_CPUTIME_ID, CLOCK_THREAD_CPUTIME_ID, CLOCK_BOOTTIME = 7 };
enum { TIMER_ABSTIME = 1 };
typedef struct { Time interval, value; } TimerSpec;
#define SECOND 1000000000ll
#define MS 1000000ll

UNUSED static Time time_of(i64 ns) { return (Time){ns / SECOND, ns % SECOND}; }
UNUSED static i64 now(int clock) {
    Time time = {0, 0};
    sys(NR_clock_gettime, clock, &time);
    return time.sec * SECOND + time.nsec;
}
/// Makes a call that should wait for this long, and says whether it did. It can take
/// longer on a busy computer, so nothing here looks for that.
#define WAITS(ms, call) ({ i64 begun = now(CLOCK_MONOTONIC); i64 waited = (i64)(call); \
    bool is_early = now(CLOCK_MONOTONIC) - begun < (ms) * MS; \
    say("%s = %s%s", #call, result(waited), is_early ? ", too early" : ""); waited; })

// --- futex ------------------------------------------------------------------------

enum {
    FUTEX_WAIT, FUTEX_WAKE, FUTEX_FD, FUTEX_REQUEUE, FUTEX_CMP_REQUEUE, FUTEX_WAKE_OP, FUTEX_LOCK_PI,
    FUTEX_UNLOCK_PI, FUTEX_TRYLOCK_PI, FUTEX_WAIT_BITSET, FUTEX_WAKE_BITSET, FUTEX_WAIT_REQUEUE_PI,
    FUTEX_CMP_REQUEUE_PI, FUTEX_LOCK_PI2, FUTEX_PRIVATE = 128, FUTEX_CLOCK_REALTIME = 256,
};
#define futex(...) sys(NR_futex, __VA_ARGS__)
#define FUTEX_OP(op, arg, cmp, with) \
    ((u32)(op) << 28 | (u32)(cmp) << 24 | ((u32)(arg) & 0xfff) << 12 | ((u32)(with) & 0xfff))
