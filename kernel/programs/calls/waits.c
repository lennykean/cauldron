// Signals that come in while a call waits: which calls end, which go on, and which signals
// they wait for. And the calls that send signals to threads or with a value.
// arm64 only: calls go on after a handler with SA_RESTART.
#include "signals.h"

static i32 ends[2];

/// Waits for so many milliseconds in a call that a signal interrupts before that.
#define INTERRUPTED(call) do { \
        u32 before = caught[SIGUSR1]; \
        i64 begun = now(CLOCK_MONOTONIC); \
        later(SIGUSR1, 60); \
        i64 got = (i64)(call); \
        bool is_early = now(CLOCK_MONOTONIC) - begun < 59 * MS; \
        say("%s = %s, caught %u%s", #call, result(got), caught[SIGUSR1] - before, is_early ? ", too early" : ""); \
    } while (0)

/// Every call that waits, with and without SA_RESTART. Those that go on wait for `event`,
/// which SIGUSR2 adds to.
static void interrupted(u64 flags) {
    say("--- interrupted, with SA_RESTART: %d", flags != 0);
    handle(SIGUSR1, flags);
    Time second = {1, 0}, left = {5, 5};
    INTERRUPTED(sys(NR_nanosleep, &second, &left));
    say("left: %d", left.sec == 0 && left.nsec > 500 * MS && left.nsec < SECOND);
    left = (Time){5, 5};
    INTERRUPTED(sys(NR_clock_nanosleep, CLOCK_MONOTONIC, 0, &second, &left));
    say("left: %d", left.sec == 0 && left.nsec > 500 * MS && left.nsec < SECOND);
    left = (Time){5, 5};
    Time moment = time_of(now(CLOCK_MONOTONIC) + 500 * MS);
    INTERRUPTED(sys(NR_clock_nanosleep, CLOCK_MONOTONIC, TIMER_ABSTIME, &moment, &left));
    say("left: %lld %lld", left.sec, left.nsec);
    INTERRUPTED(sys(NR_ppoll, 0, 0, 0, 0, 0));
    left = second;
    INTERRUPTED(sys(NR_ppoll, 0, 0, &left, 0, 0));
    say("left: %d", left.sec == 0 && left.nsec > 500 * MS && left.nsec < SECOND);
    left = second;
    INTERRUPTED(sys(NR_pselect6, 0, 0, 0, 0, &left, 0));
    say("left: %d", left.sec == 0 && left.nsec > 500 * MS && left.nsec < SECOND);
    i64 set = MUST(epoll_create());
    EpollEvent event;
    INTERRUPTED(epoll_wait(set, &event, 1, -1));
    INTERRUPTED(epoll_wait(set, &event, 1, 1000));
    INTERRUPTED(sys(NR_epoll_pwait2, set, &event, 1, &second, 0, 8));
    MUST(close(set));
    static i32 word;
    INTERRUPTED(futex(&word, FUTEX_WAIT, 0, &second));
    moment = time_of(now(CLOCK_MONOTONIC) + 500 * MS);
    INTERRUPTED(futex(&word, FUTEX_WAIT_BITSET, 0, &moment, 0, ~0u));
    u64 other = BIT(SIGHUP);
    INTERRUPTED(sys(NR_rt_sigtimedwait, &other, 0, 0, 8));
    INTERRUPTED(sys(NR_rt_sigtimedwait, &other, 0, &second, 8));
    u64 none = 0;
    INTERRUPTED(sys(NR_rt_sigsuspend, &none, 8));
    u64 value;
    i64 number = MUST(eventfd(0, 0)), timer = MUST(sys(NR_timerfd_create, CLOCK_MONOTONIC, 0));
    TimerSpec spec = {{0, 0}, {0, 400 * MS}};
    // These go on after SA_RESTART, until the timer goes off or the other end is closed.
    MUST(sys(NR_timerfd_settime, timer, 0, &spec, 0));
    INTERRUPTED(read(timer, &value, 8));
    if (!flags) {
        INTERRUPTED(read(number, &value, 8));
        INTERRUPTED(read(ends[0], &value, 8));
        INTERRUPTED(futex(&word, FUTEX_WAIT, 0, 0));
    }
    MUST(close(number)), MUST(close(timer));
}

static void masks(void) {
    say("--- other signals during the call");
    handle(SIGUSR1, 0), handle(SIGUSR2, 0);
    u64 before = mask(SIG_BLOCK, BIT(SIGUSR1) | BIT(SIGUSR2));
    u64 only_two = BIT(SIGUSR2), both = BIT(SIGUSR1) | BIT(SIGUSR2);
    Time none = {0, 0}, second = {1, 0};
    Pollfd file = {(i32)ends[0], POLLIN, 0};
    struct { const u64 *mask; u64 size; } with = {&only_two, 8};
    i64 set = MUST(epoll_create());
    MUST(epoll_ctl(set, EPOLL_CTL_ADD, ends[0], EPOLLIN));
    EpollEvent event;
#define CAUGHT(call) do { \
        u32 one = caught[SIGUSR1], two = caught[SIGUSR2]; \
        i64 got = (i64)(call); \
        say("%s = %s, caught %u %u, blocked %s, left %llx", #call, result(got), caught[SIGUSR1] - one, caught[SIGUSR2] - two, \
            blocked_now() == both ? "as before" : "others", pending_now()); \
    } while (0)
    for (int is_ready = 0; is_ready < 2; is_ready++) {
        say("a file is ready: %d", is_ready);
        if (is_ready) MUST(write(ends[1], "x", 1));
        send(SIGUSR1), send(SIGUSR2);
        CAUGHT(sys(NR_ppoll, &file, 1, &second, &only_two, 8));
        send(SIGUSR1);
        CAUGHT(sys(NR_ppoll, &file, 1, &none, &only_two, 8));
        send(SIGUSR1);
        CAUGHT(sys(NR_ppoll, &file, 1, 0, &both, is_ready ? 8 : 9));
        CAUGHT(sys(NR_ppoll, &file, 1, &none, 0, 9));
        u64 files = 1ull << ends[0];
        CAUGHT(sys(NR_pselect6, 64, &files, 0, 0, &second, &with));
        send(SIGUSR1), files = 1ull << ends[0], second = (Time){1, 0};
        CAUGHT(sys(NR_pselect6, 64, &files, 0, 0, &none, &with));
        send(SIGUSR1);
        CAUGHT(sys(NR_epoll_pwait, set, &event, 1, 1000, &only_two, 8));
        send(SIGUSR1);
        CAUGHT(sys(NR_epoll_pwait, set, &event, 1, 0, &only_two, 8));
        send(SIGUSR1);
        CAUGHT(sys(NR_epoll_pwait2, set, &event, 1, &second, &only_two, 8));
        send(SIGUSR1);
        CAUGHT(sys(NR_epoll_pwait2, set, &event, 1, &none, &only_two, 8));
        send(SIGUSR1);
        CAUGHT(sys(NR_rt_sigsuspend, &only_two, 8));
    }
    char byte;
    MUST(read(ends[0], &byte, 1));
    later(SIGUSR1, 20);
    CAUGHT(sys(NR_ppoll, &file, 1, 0, &only_two, 8));
    CAUGHT(sys(NR_rt_sigsuspend, BAD, 8));
    CAUGHT(sys(NR_rt_sigsuspend, &only_two, 4));
    CAUGHT(sys(NR_ppoll, &file, 1, 0, BAD, 8));
    MUST(close(set));
    // The handler runs with what the call has blocked, and the signal itself.
    mask(SIG_SETMASK, ALL_SIGNALS);
    say("pending %llx", pending_now());
    sys(NR_rt_sigtimedwait, &both, 0, &none, 8), sys(NR_rt_sigtimedwait, &both, 0, &none, 8);
    mask(SIG_SETMASK, before);
}

static void show_info(const char *what, i64 found, const Info *info) {
    if (found < 0) return say("%s: %s", what, result(found));
    say("%s: %s, signal %d error %d code %d from %s %u value %llx", what, result(found), info->signal, info->error, info->code,
        info->pid == sys(NR_getpid) ? "me" : info->pid ? "somebody" : "nobody", info->uid, info->value);
}

static void taking(void) {
    say("--- rt_sigtimedwait");
    u64 before = mask(SIG_BLOCK, ALL_SIGNALS), all = ALL_SIGNALS, one = BIT(SIGUSR1);
    Info info = {0};
    Time none = {0, 0}, soon = {0, 20 * MS}, negative = {-1, 0}, wrong = {0, SECOND};
#define TAKE(signals, timeout) sys(NR_rt_sigtimedwait, signals, &info, timeout, 8)
    SHOW(TAKE(&all, &none));
    WAITS(20, TAKE(&all, &soon));
    SHOW(TAKE(&all, &negative));
    SHOW(TAKE(&all, &wrong));
    SHOW(TAKE(BAD, &none));
    SHOW(TAKE(&all, BAD));
    SHOW(sys(NR_rt_sigtimedwait, &all, &info, &none, 4));
    send(SIGUSR1);
    show_info("kill", TAKE(&all, 0), &info);
    send_to_me(SIGUSR1);
    show_info("tgkill", TAKE(&all, 0), &info);
    queue(SIGUSR1, 0x1234567812345678);
    show_info("sigqueue", TAKE(&all, 0), &info);
    alarm_after(5);
    show_info("setitimer", TAKE(&all, 0), &info);
    later(SIGUSR2, 5);
    i64 found = TAKE(&all, 0);
    say("timer_create: %s, signal %d code %d value %llx", result(found), info.signal, info.code, info.value);
    send(SIGUSR2), send(SIGHUP), send_to_me(SIGTERM);
    show_info("in this order", TAKE(&all, 0), &info);
    show_info("in this order", TAKE(&all, 0), &info);
    show_info("in this order", TAKE(&all, 0), &info);
    send(SIGUSR2);
    WAITS(20, TAKE(&one, &soon));
    SHOW(sys(NR_rt_sigtimedwait, &all, BAD, &none, 8));
    say("it is lost: %s", result(TAKE(&all, &none)));
    send(SIGUSR2);
    SHOW(sys(NR_rt_sigtimedwait, &all, 0, &none, 8));

    say("a signal that is not blocked");
    handle(SIGUSR1, 0), handle(SIGUSR2, 0);
    mask(SIG_UNBLOCK, BIT(SIGUSR1) | BIT(SIGUSR2));
    u32 one_before = caught[SIGUSR1], two_before = caught[SIGUSR2];
    later(SIGUSR1, 20);
    show_info("it is taken", TAKE(&one, 0), &(Info){.signal = SIGUSR1});
    say("and not caught: %u", caught[SIGUSR1] - one_before);
    later(SIGUSR2, 20);
    show_info("another one", TAKE(&one, 0), &info);
    say("is caught: %u", caught[SIGUSR2] - two_before);
    mask(SIG_SETMASK, before);
}

static void sending(void) {
    say("--- sending to threads, and with a value");
    u64 before = mask(SIG_BLOCK, ALL_SIGNALS);
    i64 me = sys(NR_getpid), thread = sys(NR_gettid);
    SHOW(sys(NR_tgkill, me, thread, 0));
    SHOW(sys(NR_tgkill, me, thread, 65));
    SHOW(sys(NR_tgkill, me, thread, -1));
    SHOW(sys(NR_tgkill, me, 99999, 0));
    SHOW(sys(NR_tgkill, me, 99999, 65));
    SHOW(sys(NR_tgkill, 99999, thread, 0));
    SHOW(sys(NR_tgkill, 0, thread, 0));
    SHOW(sys(NR_tgkill, me, 0, 0));
    SHOW(sys(NR_tgkill, -1, thread, 0));
    SHOW(sys(NR_tkill, thread, 0));
    SHOW(sys(NR_tkill, 0, 0));
    SHOW(sys(NR_tkill, -1, 0));
    SHOW(sys(NR_tkill, 99999, 0));
    SHOW(sys(NR_kill, 99999, 65));
    SHOW(sys(NR_kill, me, 65));
    Info info = {SIGUSR1, 0, -1, 0, 77, 88, 99, {0}};
    const i32 codes[] = {-1, -2, -3, -6, -60, 0, 1, 128};
    for (size_t i = 0; i < COUNT(codes); i++) {
        info.code = codes[i];
        say("code %d: %s", codes[i], result(sys(NR_rt_sigqueueinfo, me, SIGUSR1, &info)));
        Info got = {0};
        Time none = {0, 0};
        u64 all = ALL_SIGNALS;
        i64 found = sys(NR_rt_sigtimedwait, &all, &got, &none, 8);
        say("  %s: code %d, %d %u %llx", result(found), got.code, got.pid, got.uid, got.value);
    }
    info.code = -1;
    SHOW(sys(NR_rt_sigqueueinfo, me, 0, &info));
    SHOW(sys(NR_rt_sigqueueinfo, me, 65, &info));
    SHOW(sys(NR_rt_sigqueueinfo, 99999, SIGUSR1, &info));
    SHOW(sys(NR_rt_sigqueueinfo, -1, SIGUSR1, &info));
    SHOW(sys(NR_rt_sigqueueinfo, 0, SIGUSR1, &info));
    SHOW(sys(NR_rt_sigqueueinfo, me, SIGUSR1, BAD));
    SHOW(sys(NR_rt_tgsigqueueinfo, me, thread, SIGUSR1, &info));
    SHOW(sys(NR_rt_tgsigqueueinfo, me, 99999, SIGUSR1, &info));
    SHOW(sys(NR_rt_tgsigqueueinfo, 0, thread, SIGUSR1, &info));
    info.code = 0;
    SHOW(sys(NR_rt_sigqueueinfo, 99999, SIGUSR1, &info));

    say("--- rt_sigpending");
    send(SIGHUP), send_to_me(SIGTERM);
    say("%llx", pending_now());
    mask(SIG_SETMASK, BIT(SIGHUP));
    u64 waiting = ~0ull;
    SHOW(sys(NR_rt_sigpending, &waiting, 8));
    say("%llx", waiting);
    waiting = ~0ull;
    SHOW(sys(NR_rt_sigpending, &waiting, 4));
    say("%llx", waiting);
    SHOW(sys(NR_rt_sigpending, &waiting, 0));
    SHOW(sys(NR_rt_sigpending, &waiting, 9));
    SHOW(sys(NR_rt_sigpending, &waiting, -1));
    SHOW(sys(NR_rt_sigpending, BAD, 8));
    set_action(SIGHUP, SIG_IGN, 0);
    say("%llx", pending_now());
    mask(SIG_SETMASK, before);
}

/// The signal of a child comes together with its end, and the parent learns about both.
static void children(void) {
    say("--- a child ends while its parent waits for it");
    for (u64 flags = 0; flags <= SA_RESTART; flags += SA_RESTART) {
        handle(SIGCHLD, flags);
        for (int round = 0; round < 3; round++) {
            u32 before = caught[SIGCHLD];
            const char *end = outcome(run("child", ""));
            say("%s, caught %u", end, caught[SIGCHLD] - before);
        }
    }
}

int main(int argc, char **argv) {
    if (argc > 1 && argv[1][0] == 'c') {
        Time soon = {0, 30 * MS};
        sys(NR_nanosleep, &soon, 0);
        return 3;
    }
    MUST(pipe2(ends, 0));
    children();
    handle(SIGTERM, 0);
    interrupted(0);
    interrupted(SA_RESTART);
    masks();
    taking();
    sending();
    return 0;
}
