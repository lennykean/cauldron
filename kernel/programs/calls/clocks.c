// Clocks, and calls that only wait for time to pass.
#include "events.h"

static const char *nanoseconds(Time time) {
    static char text[32];
    format(text, sizeof text, "%lld.%09lld", time.sec, time.nsec);
    return text;
}

static void clocks(void) {
    say("-- clocks");
    for (int clock = -10; clock < 14; clock++) {
        Time time = {-1, -1}, step = {-1, -1};
        i64 got = sys(NR_clock_gettime, clock, &time);
        // Another container may use a clock that this one cannot have: 9 and -5 are odd.
        say("%d: %s %s, step %s %s", clock, result(got), got ? "" : time.sec >= 0 && time.nsec < SECOND ? "fine" : "wrong",
            result(sys(NR_clock_getres, clock, &step)), nanoseconds(step));
    }
    SHOW(sys(NR_clock_getres, 1, 0));
    SHOW(sys(NR_clock_getres, 10, 0));
    SHOW(sys(NR_clock_gettime, 1, BAD));
    SHOW(sys(NR_clock_gettime, 10, BAD));
    SHOW(sys(NR_clock_getres, 1, BAD));
    Time time = {1, 0}, wrong = {0, SECOND};
    SHOW(sys(NR_clock_settime, 0, &time));
    SHOW(sys(NR_clock_settime, 1, &time));
    SHOW(sys(NR_clock_settime, 0, &wrong));
    SHOW(sys(NR_clock_settime, 0, BAD));
    SHOW(sys(NR_clock_settime, 77, &time));

    say("-- they go on");
    i64 before = now(1), date = now(0);
    for (int i = 0; i < 20000; i++) {
        i64 later = now(1), later_date = now(0);
        if (later < before || later_date < date) { say("a clock went back"); break; }
        before = later, date = later_date;
    }
    say("the date and the coarse date agree: %d", now(0) - now(5) < 20 * MS && now(5) - now(0) < 20 * MS);
    say("so do the others: %d", now(1) - now(6) < 20 * MS && now(4) - now(1) < 60 * SECOND);
    say("this year is over 2024: %d", now(0) / SECOND > 1735689600);
    i64 cpu = now(3), all = now(2);
    for (volatile int i = 0; i < 3000000; i++) {}
    say("work takes time: %d %d", now(3) > cpu, now(2) > all);
    cpu = now(3);
    sleep_ms(50);
    say("sleep does not: %d", now(3) - cpu < 20 * MS);

    say("-- older calls");
    struct { i64 sec, usec; } old = {0, 0};
    struct { i32 west, dst; } zone = {7, 7};
    SHOW(sys(NR_gettimeofday, &old, &zone));
    say("%d %d %d", old.sec - now(0) / SECOND < 2, zone.west, zone.dst);
    SHOW(sys(NR_gettimeofday, 0, 0));
    SHOW(sys(NR_gettimeofday, BAD, 0));
    SHOW(sys(NR_settimeofday, &old, 0));
    static u32 timex[52];
    // Linux says here whether it knows the right time.
    say("adjtimex: %d", sys(NR_adjtimex, timex) >= 0);
    timex[0] = 1;
    SHOW(sys(NR_adjtimex, timex));
    SHOW(sys(NR_clock_adjtime, 0, timex));
    timex[0] = 0;
    say("clock_adjtime: %d", sys(NR_clock_adjtime, 0, timex) >= 0);
    SHOW(sys(NR_clock_adjtime, 1, timex));
}

static void sleeps(void) {
    say("-- sleeping");
    Time time = {0, 20 * MS}, left = {7, 7}, wrong = {0, SECOND}, negative = {-1, 0}, zero = {0, 0};
    WAITS(20, sys(NR_nanosleep, &time, 0));
    WAITS(20, sys(NR_nanosleep, &time, &left));
    say("left %s", nanoseconds(left));
    SHOW(sys(NR_nanosleep, &wrong, 0));
    SHOW(sys(NR_nanosleep, &negative, 0));
    SHOW(sys(NR_nanosleep, BAD, 0));
    SHOW(sys(NR_nanosleep, &zero, 0));
    for (int clock = -8; clock < 13; clock++) {
        if (clock == -1) continue; // No clock at all. Linux still reads the time first.
        // A moment that has passed. A thread that sleeps uses no processor, so any other
        // time on such a clock would never come.
        time = time_of(1);
        say("%d: %s, wrong time %s, bad address %s", clock, result(sys(NR_clock_nanosleep, clock, TIMER_ABSTIME, &time, 0)),
            result(sys(NR_clock_nanosleep, clock, 0, &wrong, 0)), result(sys(NR_clock_nanosleep, clock, 0, BAD, 0)));
    }
    time = time_of(now(1) + 20 * MS);
    WAITS(10, sys(NR_clock_nanosleep, 1, TIMER_ABSTIME, &time, &left));
    say("left %s", nanoseconds(left));
    time = time_of(now(0) + 20 * MS);
    WAITS(10, sys(NR_clock_nanosleep, 0, TIMER_ABSTIME, &time, 0));
    SHOW(sys(NR_clock_nanosleep, 0, TIMER_ABSTIME, &time, 0));
    time = time_of(20 * MS);
    WAITS(20, sys(NR_clock_nanosleep, 7, 0, &time, 0));
    WAITS(20, sys(NR_clock_nanosleep, 1, 0xfffe, &time, 0));
}

int main(int argc, char **argv) {
    (void)argc, (void)argv;
    clocks();
    sleeps();
    return 0;
}
