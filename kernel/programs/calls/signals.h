// For the programs here that send signals to themselves, by alarms or otherwise.
#pragma once
#include "events.h"

// --- Signals ----------------------------------------------------------------------

enum {
    SIGHUP = 1, SIGKILL = 9, SIGUSR1 = 10, SIGUSR2 = 12, SIGALRM = 14, SIGTERM = 15, SIGCHLD = 17, SIGSTOP = 19,
    SIGVTALRM = 26, SIGPROF = 27, SIGWINCH = 28, SIG_REAL_TIME = 40,
};
enum { SIG_BLOCK, SIG_UNBLOCK, SIG_SETMASK };
#define SIG_DFL 0ull
#define SIG_IGN 1ull
#define SA_SIGINFO 4ull
#define SA_RESTART 0x10000000ull
#define ALL_SIGNALS (~0ull)
#define BIT(signal) (1ull << ((signal) - 1))

typedef struct { u64 handler, flags, restorer, mask; } Action;

/// How often each signal has reached its handler, and all of them in their order.
static u32 caught[65];
static i32 caught_last[8], caught_count;

UNUSED static void catch(i32 signal) {
    caught[signal]++;
    caught_last[caught_count++ % 8] = signal;
}
#ifdef __wasm__
__attribute__((export_name("cauldron.run_handler")))
void run_handler(u32 handler, i32 signal, u32 flags, i32 code, i32 pid, u32 uid, i32 status) {
    (void)handler, (void)flags, (void)code, (void)pid, (void)uid, (void)status;
    catch(signal);
}
#endif
UNUSED static i64 set_action(i32 signal, u64 handler, u64 flags) {
    Action action = {handler, flags, 0, 0};
    return sys(NR_rt_sigaction, signal, &action, 0, 8);
}
/// Counts a signal from now on.
UNUSED static i64 handle(i32 signal, u64 flags) { return set_action(signal, PTR(catch), flags); }
/// Changes what is blocked, and returns what was blocked before.
UNUSED static u64 mask(int how, u64 signals) {
    u64 before = 0;
    sys(NR_rt_sigprocmask, how, &signals, &before, 8);
    return before;
}
UNUSED static u64 blocked_now(void) { return mask(SIG_BLOCK, 0); }
UNUSED static u64 pending_now(void) {
    u64 pending = 0;
    sys(NR_rt_sigpending, &pending, 8);
    return pending;
}
UNUSED static i64 send(i32 signal) { return sys(NR_kill, sys(NR_getpid), signal); }
UNUSED static i64 send_to_me(i32 signal) { return sys(NR_tgkill, sys(NR_getpid), sys(NR_gettid), signal); }

/// `struct signalfd_siginfo`.
typedef struct {
    u32 signal;
    i32 error, code;
    u32 pid, uid;
    i32 fd;
    u32 timer, band, overrun, trap;
    i32 status, number;
    u64 value, user_time, system_time, address;
    u16 address_bits, reserved;
    i32 call;
    u64 call_address;
    u32 machine;
    u8 rest[28];
} SignalInfo;
_Static_assert(sizeof(SignalInfo) == 128, "signalfd_siginfo");

UNUSED static i64 signalfd(u64 signals, u32 flags) { return sys(NR_signalfd4, -1, &signals, 8, flags); }
/// `siginfo`, as far as the programs here use it.
typedef struct { i32 signal, error, code, padding, pid; u32 uid; u64 value, rest[12]; } Info;
_Static_assert(sizeof(Info) == 128, "siginfo");
/// Sends a signal with a value to this process, or only to this thread.
UNUSED static i64 queue(i32 signal, u64 value) {
    Info info = {signal, 0, -1, 0, (i32)sys(NR_getpid), 0, value, {0}};
    return sys(NR_rt_sigqueueinfo, info.pid, signal, &info);
}
UNUSED static i64 queue_to_me(i32 signal, u64 value) {
    Info info = {signal, 0, -1, 0, (i32)sys(NR_getpid), 0, value, {0}};
    return sys(NR_rt_tgsigqueueinfo, info.pid, sys(NR_gettid), signal, &info);
}

/// Waits until there is a signal to read, but not forever. An alarm can be late on a busy PC.
UNUSED static void await_signal(i64 fd) {
    Pollfd file = {(i32)fd, POLLIN, 0};
    Time limit = {5, 0};
    sys(NR_ppoll, &file, 1, &limit, 0, 8);
}
/// Prints what a read of up to `most` signals gives.
UNUSED static void show_signals(const char *what, i64 fd, int most) {
    SignalInfo infos[8];
    for (size_t i = 0; i < sizeof infos; i++) ((u8 *)infos)[i] = 0xee;
    i64 length = read(fd, infos, (u64)most * sizeof *infos);
    if (length <= 0) say("%s: %s", what, result(length));
    u32 me = (u32)sys(NR_getpid);
    for (i64 i = 0; i < length / 128; i++) {
        SignalInfo *info = &infos[i];
        u8 rest = 0;
        for (size_t k = 0; k < sizeof info->rest; k++) rest |= info->rest[k];
        say("%s: signal %u code %d from %s %u, timer %u overrun %u status %d number %d value %llx, others %llx %x",
            what, info->signal, info->code, info->pid == me ? "me" : info->pid ? "somebody" : "nobody", info->uid,
            info->timer, info->overrun, info->status, info->number, info->value,
            (u64)(u32)(info->error | info->fd) | info->band | info->trap | info->user_time | info->system_time | info->address
                | info->address_bits | info->call_address | info->machine, rest);
    }
}

// --- Alarms -----------------------------------------------------------------------

enum { ITIMER_REAL, ITIMER_VIRTUAL, ITIMER_PROF };
/// Times in seconds and microseconds: the interval, and the first one.
typedef struct { i64 interval, interval_us, value, value_us; } Itimer;
enum { SIGEV_SIGNAL, SIGEV_NONE, SIGEV_THREAD, SIGEV_THREAD_ID = 4 };
typedef struct { u64 value; i32 signal, notify, thread, unused[11]; } SignalEvent;
_Static_assert(sizeof(SignalEvent) == 64, "sigevent");

UNUSED static i64 timer_create(int clock, int notify, i32 signal, i32 thread, u64 value, i32 *id) {
    SignalEvent event = {value, signal, notify, thread, {0}};
    return sys(NR_timer_create, clock, &event, id);
}
/// Sets a timer to go off after `first` nanoseconds, then every `interval`.
UNUSED static i64 timer_set(i32 id, i64 first, i64 interval) {
    TimerSpec spec = {time_of(interval), time_of(first)};
    return sys(NR_timer_settime, id, 0, &spec, 0);
}
/// Sends any signal after some milliseconds, once.
UNUSED static void later(i32 signal, i64 ms) {
    static i32 timers[65], is_made[65];
    if (!is_made[signal]) MUST(timer_create(1, SIGEV_SIGNAL, signal, 0, (u64)signal, &timers[signal])), is_made[signal] = 1;
    MUST(timer_set(timers[signal], ms * MS, 0));
}
/// Sends SIGALRM after some milliseconds, once.
UNUSED static void alarm_after(i64 ms) {
    Itimer timer = {0, 0, ms / 1000, ms % 1000 * 1000};
    sys(NR_setitimer, ITIMER_REAL, &timer, 0);
}
