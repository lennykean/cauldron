// Timer files: `timerfd_create`, `timerfd_settime`, `timerfd_gettime`.
#include "events.h"

enum { CANCEL_ON_SET = 2 };
static i64 set_timer(i64 fd, u32 flags, i64 first, i64 interval) {
    TimerSpec spec = {time_of(interval), time_of(first)};
    return sys(NR_timerfd_settime, fd, flags, &spec, 0);
}

/// The time until it goes off, only as "none", "some" or "all of it".
static void show_timer(i64 fd, i64 whole) {
    TimerSpec spec = {{7, 7}, {7, 7}};
    i64 got = sys(NR_timerfd_gettime, fd, &spec);
    i64 left = spec.value.sec * SECOND + spec.value.nsec;
    say("%s: interval %lld.%09lld, %s left", result(got), spec.interval.sec, spec.interval.nsec,
        !left ? "none" : left > whole ? "too much" : "some");
}

int main(int argc, char **argv) {
    (void)argc, (void)argv;
    say("-- creating");
    for (int clock = -3; clock < 13; clock++) say("clock %d: %s", clock, result(sys(NR_timerfd_create, clock, 0) > 0));
    SHOW(sys(NR_timerfd_create, 10, 0));
    SHOW(sys(NR_timerfd_create, CLOCK_PROCESS_CPUTIME_ID, 0));
    SHOW(sys(NR_timerfd_create, 1, 1));
    SHOW(sys(NR_timerfd_create, 8, 0));
    i64 fd = MUST(sys(NR_timerfd_create, CLOCK_MONOTONIC, O_NONBLOCK));

    say("-- errors");
    TimerSpec wrong = {{0, 0}, {0, SECOND}}, negative = {{-1, 0}, {1, 0}}, zero = {{0, 0}, {0, 0}};
    SHOW(sys(NR_timerfd_settime, fd, 0, &wrong, 0));
    SHOW(sys(NR_timerfd_settime, fd, 0, &negative, 0));
    SHOW(sys(NR_timerfd_settime, fd, 4, &zero, 0));
    SHOW(sys(NR_timerfd_settime, fd, 0, BAD, 0));
    SHOW(sys(NR_timerfd_settime, 99, 0, &zero, 0));
    SHOW(sys(NR_timerfd_settime, 99, 0, &wrong, 0));
    SHOW(sys(NR_timerfd_settime, 1, 0, &zero, 0));
    SHOW(sys(NR_timerfd_settime, fd, 0, &zero, BAD));
    SHOW(sys(NR_timerfd_gettime, 99, &zero));
    SHOW(sys(NR_timerfd_gettime, 1, &zero));
    SHOW(sys(NR_timerfd_gettime, fd, BAD));
    SHOW(add(fd, 1));

    say("-- once");
    u64 count = 0;
    say("%s", take(fd));
    show_timer(fd, 0);
    SHOW(set_timer(fd, 0, 100 * SECOND, 0));
    show_timer(fd, 100 * SECOND);
    say("%s", poll_now(fd, POLLIN | POLLOUT));
    SHOW(set_timer(fd, 0, 1, 0));
    sleep_ms(5);
    say("%s", poll_now(fd, POLLIN | POLLOUT));
    show_timer(fd, 0);
    SHOW(read(fd, &count, 7));
    say("%s", take(fd));
    say("%s", take(fd));
    SHOW(set_timer(fd, 0, 1, 0));
    sleep_ms(5);
    SHOW(set_timer(fd, 0, 0, 5 * SECOND));
    say("%s", take(fd));
    show_timer(fd, 0);

    say("-- a moment");
    SHOW(set_timer(fd, TIMER_ABSTIME, 1, 0));
    sleep_ms(5);
    say("%s", take(fd));
    SHOW(set_timer(fd, TIMER_ABSTIME, 1, 1000 * SECOND));
    sleep_ms(5);
    say("more than 0: %d", read(fd, &count, 8) == 8 && count > 0);
    show_timer(fd, 1000 * SECOND);
    SHOW(set_timer(fd, TIMER_ABSTIME, now(CLOCK_MONOTONIC) + 100 * SECOND, 0));
    show_timer(fd, 100 * SECOND);

    say("-- waiting");
    i64 waits = MUST(sys(NR_timerfd_create, CLOCK_REALTIME, 0));
    SHOW(set_timer(waits, 0, 20 * MS, 0));
    WAITS(20, read(waits, &count, 8));
    SHOW(set_timer(waits, TIMER_ABSTIME, now(CLOCK_REALTIME) + 20 * MS, 20 * MS));
    WAITS(10, read(waits, &count, 8));
    SHOW(read(waits, &count, 8));
    SHOW(set_timer(waits, TIMER_ABSTIME | CANCEL_ON_SET, now(CLOCK_REALTIME) + 20 * MS, 0));
    WAITS(10, read(waits, &count, 8));

    say("-- an epoll set");
    i64 set = MUST(epoll_create());
    epoll_ctl(set, EPOLL_CTL_ADD, waits, EPOLLIN | EPOLLET);
    SHOW(set_timer(waits, 0, 10 * MS, 10 * MS));
    show_events("first", set, 8, -1);
    sleep_ms(50);
    show_events("no second edge", set, 8, 0);
    SHOW(read(waits, &count, 8));
    say("more than 3: %d", count > 3);
    show_events("next", set, 8, -1);
    epoll_ctl(set, EPOLL_CTL_MOD, waits, EPOLLIN);
    show_events("level", set, 8, -1);
    show_events("level", set, 8, -1);
    SHOW(set_timer(waits, 0, 0, 0));
    show_events("stopped", set, 8, 30);
    TimerSpec old = {{0, 0}, {0, 0}}, next = {{0, 0}, {3, 0}};
    SHOW(set_timer(waits, 0, 50 * SECOND, 2 * SECOND));
    SHOW(sys(NR_timerfd_settime, waits, 0, &next, &old));
    say("old: every %lld, more than 40 left: %d", old.interval.sec, old.value.sec > 40);
    close(waits), close(set), close(fd);
    return 0;
}
