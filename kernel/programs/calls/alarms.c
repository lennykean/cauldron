// Alarms: setitimer, getitimer, and the timers of timer_create. The signals are blocked and
// taken with signalfd, which tells everything about them.
#include "signals.h"

static i64 signals;

static void show_itimer(const char *what, const Itimer *timer) {
    // Nobody knows how many microseconds the calls before took.
    say("%s: every %lld.%06lld, then %s%lld", what, timer->interval, timer->interval_us,
        timer->value_us ? "a bit more than " : "", timer->value);
}

static void itimers(void) {
    say("--- setitimer");
    Itimer timer = {0, 0, 0, 2000}, old = {9, 9, 9, 9}, now;
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, &old));
    show_itimer("before", &old);
    await_signal(signals);
    show_signals("after 2 ms", signals, 4);
    show_signals("only once", signals, 4);
    SHOW(sys(NR_getitimer, ITIMER_REAL, &now));
    show_itimer("over", &now);

    SHOW(sys(NR_setitimer, 3, &timer, 0));
    SHOW(sys(NR_setitimer, -1, &timer, 0));
    SHOW(sys(NR_getitimer, 3, &now));
    SHOW(sys(NR_getitimer, ITIMER_REAL, BAD));
    SHOW(sys(NR_setitimer, ITIMER_REAL, BAD, 0));
    SHOW(sys(NR_setitimer, 9, BAD, 0));
    const Itimer wrong[] = {{0, 0, 0, 1000000}, {0, 0, 0, -1}, {0, 0, -1, 0}, {-1, 0, 1, 0}, {0, 1000000, 1, 0}, {0, -1, 0, 0}};
    for (size_t i = 0; i < COUNT(wrong); i++) SHOW(sys(NR_setitimer, ITIMER_REAL, &wrong[i], 0));

    timer = (Itimer){7, 5, 100, 0};
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, 0));
    SHOW(sys(NR_getitimer, ITIMER_REAL, &now));
    show_itimer("set", &now);
    say("the others are not");
    for (int which = 1; which < 3; which++) sys(NR_getitimer, which, &now), show_itimer("other", &now);
    // Linux takes no address for zeros.
    SHOW(sys(NR_setitimer, ITIMER_REAL, 0, &old));
    show_itimer("before", &old);
    SHOW(sys(NR_getitimer, ITIMER_REAL, &now));
    show_itimer("none", &now);
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, BAD));
    SHOW(sys(NR_getitimer, ITIMER_REAL, &now));
    show_itimer("set all the same", &now);
    timer = (Itimer){5, 0, 0, 0};
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, 0));
    SHOW(sys(NR_getitimer, ITIMER_REAL, &now));
    show_itimer("only an interval", &now);
    timer = (Itimer){0, 0, 1ll << 62, 0};
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, 0));
    SHOW(sys(NR_getitimer, ITIMER_REAL, &now));
    say("a long time: %d", now.value > 9000000000);

    say("--- again and again");
    timer = (Itimer){0, 1000, 0, 1000};
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, 0));
    sleep_ms(20);
    await_signal(signals);
    show_signals("many are one", signals, 4);
    await_signal(signals);
    show_signals("it goes on", signals, 4);
    timer = (Itimer){0, 0, 0, 0};
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, 0));
    sys(NR_read, signals, &(SignalInfo){0}, 128); // There can be a last one.
    sleep_ms(5);
    show_signals("over", signals, 4);

    say("--- nobody listens");
    set_action(SIGALRM, SIG_IGN, 0);
    mask(SIG_UNBLOCK, BIT(SIGALRM));
    timer = (Itimer){0, 2000, 0, 2000};
    SHOW(sys(NR_setitimer, ITIMER_REAL, &timer, 0));
    sleep_ms(100);
    SHOW(sys(NR_getitimer, ITIMER_REAL, &now));
    show_itimer("ignored", &now);
    mask(SIG_BLOCK, BIT(SIGALRM));
    sleep_ms(50);
    show_signals("blocked", signals, 4);
    SHOW(send(SIGALRM));
    SignalInfo info;
    say("sent: %s", result(read(signals, &info, 128)));
    await_signal(signals);
    show_signals("it goes on after any such signal", signals, 1);
    timer = (Itimer){0, 0, 0, 0};
    MUST(sys(NR_setitimer, ITIMER_REAL, &timer, 0));
    sys(NR_read, signals, &info, 128);
    set_action(SIGALRM, SIG_DFL, 0);
}

/// Alarms that count how long the program runs.
static void run_times(void) {
    say("--- run time");
    for (int which = ITIMER_VIRTUAL; which <= ITIMER_PROF; which++) {
        Itimer timer = {0, 0, 0, 30000}, now;
        SHOW(sys(NR_setitimer, which, &timer, 0));
        sleep_ms(60);
        show_signals("asleep", signals, 4);
        i64 begin = now_ms();
        while (!pending_now() && now_ms() - begin < 5000) {}
        show_signals("awake", signals, 4);
        SHOW(sys(NR_getitimer, which, &now));
        show_itimer("over", &now);
    }
}

static void creating(void) {
    say("--- timer_create");
    i32 id = -1;
    for (int clock = -8; clock < 14; clock++) {
        i64 made = timer_create(clock, SIGEV_NONE, 0, 0, 0, &id);
        say("clock %d: %s", clock, result(made));
        if (!made) MUST(sys(NR_timer_delete, id));
    }
    i32 me = (i32)sys(NR_gettid);
    for (int notify = 0; notify < 8; notify++)
        say("notify %d: %s", notify, result(timer_create(1, notify, SIGUSR1, notify & 4 ? me : 0, 0, &id)));
    const i32 numbers[] = {0, 1, 9, 19, 32, 33, 64, 65, -1};
    for (size_t i = 0; i < COUNT(numbers); i++)
        say("signal %d: %s", numbers[i], result(timer_create(1, SIGEV_SIGNAL, numbers[i], 0, 0, &id)));
    SHOW(timer_create(1, SIGEV_NONE, 65, 0, 0, &id));
    SHOW(timer_create(1, SIGEV_THREAD_ID, SIGUSR1, 1 << 20, 0, &id));
    SHOW(timer_create(1, SIGEV_THREAD_ID, SIGUSR1, 0, 0, &id));
    SHOW(timer_create(1, SIGEV_THREAD_ID, SIGUSR1, -1, 0, &id));
    SHOW(timer_create(1, SIGEV_SIGNAL, SIGUSR1, 0, 0, BAD));
    SHOW(sys(NR_timer_create, 1, BAD, &id));
    SHOW(timer_create(99, SIGEV_SIGNAL, SIGUSR1, 0, 0, BAD));
    i32 one, other;
    MUST(timer_create(1, SIGEV_NONE, 0, 0, 0, &one));
    MUST(sys(NR_timer_delete, one));
    MUST(timer_create(1, SIGEV_NONE, 0, 0, 0, &other));
    say("a number is not used again at once: %d", other == one + 1);
}

static void show_spec(const char *what, const TimerSpec *spec) {
    say("%s: every %lld.%09lld, then %s%lld", what, spec->interval.sec, spec->interval.nsec,
        spec->value.nsec ? "a bit more than " : "", spec->value.sec);
}

static void setting(void) {
    say("--- timer_settime");
    i32 id = -1;
    // Without details, it is SIGALRM with the number of the timer.
    SHOW(sys(NR_timer_create, 1, 0, &id));
    TimerSpec spec = {{0, 0}, {0, MS}}, old = {{9, 9}, {9, 9}}, left;
    SHOW(sys(NR_timer_settime, id, 0, &spec, &old));
    show_spec("before", &old);
    await_signal(signals);
    SignalInfo info = {0};
    say("%s", result(read(signals, &info, 128)));
    say("signal %u code %d, timer %s, value %s", info.signal, info.code, info.timer == (u32)id ? "right" : "wrong",
        info.value == (u32)id ? "right" : "wrong");
    MUST(sys(NR_timer_delete, id));

    // The first timers have numbers from 0 on, but it does not matter here.
    SHOW(timer_create(1, SIGEV_SIGNAL, SIGUSR2, 0, 0x1234567887654321, &id));
#define SET(first, interval) timer_set(id, first, interval)
#define SHOW_SIGNAL(what) do { \
        SignalInfo got; \
        i64 length = read(signals, &got, 128); \
        if (length < 0) say("%s: %s", what, result(length)); \
        else say("%s: signal %u code %d value %llx overrun %u%s", what, got.signal, got.code, got.value, got.overrun, \
            got.timer == (u32)id ? "" : ", another timer"); \
    } while (0)
    SHOW(SET(MS, 0));
    await_signal(signals);
    SHOW_SIGNAL("once");
    SHOW_SIGNAL("once");
    SHOW(sys(NR_timer_getoverrun, id));
    SHOW(sys(NR_timer_settime, id, 0, 0, 0));
    SHOW(sys(NR_timer_settime, id, 0, BAD, 0));
    SHOW(sys(NR_timer_settime, id, 0, &spec, BAD));
    await_signal(signals);
    SHOW_SIGNAL("set all the same");
    SHOW(sys(NR_timer_settime, 9999, 0, &spec, 0));
    SHOW(sys(NR_timer_settime, 9999, 0, 0, 0));
    SHOW(sys(NR_timer_gettime, 9999, &left));
    SHOW(sys(NR_timer_gettime, -1, &left));
    SHOW(sys(NR_timer_gettime, id, BAD));
    SHOW(sys(NR_timer_getoverrun, 9999));
    SHOW(sys(NR_timer_delete, 9999));
    const TimerSpec wrong[] = {{{0, 0}, {0, SECOND}}, {{0, 0}, {0, -1}}, {{0, 0}, {-1, 0}}, {{0, -1}, {0, 0}}, {{0, SECOND}, {1, 0}}, {{-1, 0}, {1, 0}}};
    for (size_t i = 0; i < COUNT(wrong); i++) SHOW(sys(NR_timer_settime, id, 0, &wrong[i], 0));
    SHOW(SET(50 * SECOND, 3 * SECOND + 4));
    SHOW(sys(NR_timer_gettime, id, &left));
    show_spec("set", &left);
    spec = (TimerSpec){{0, 0}, {0, 0}};
    SHOW(sys(NR_timer_settime, id, 0, &spec, &old));
    show_spec("before", &old);
    SHOW(sys(NR_timer_gettime, id, &left));
    show_spec("none", &left);
    SHOW(SET(0, 3 * SECOND));
    SHOW(sys(NR_timer_gettime, id, &left));
    show_spec("only an interval", &left);

    say("--- a moment");
    for (int clock = 0; clock < 2; clock++) {
        MUST(timer_create(clock, SIGEV_SIGNAL, SIGUSR2, 0, 1, &id));
        spec = (TimerSpec){{0, 0}, {5, 0}};
        SHOW(sys(NR_timer_settime, id, TIMER_ABSTIME, &spec, 0));
        await_signal(signals);
        SHOW_SIGNAL("long past");
        spec.value = time_of(now(clock) + 50 * MS);
        SHOW(sys(NR_timer_settime, id, TIMER_ABSTIME, &spec, 0));
        SHOW_SIGNAL("not yet");
        await_signal(signals);
        SHOW_SIGNAL("now");
        spec = (TimerSpec){{1000, 0}, {5, 0}};
        SHOW(sys(NR_timer_settime, id, TIMER_ABSTIME | 76, &spec, 0));
        await_signal(signals);
        SignalInfo got;
        MUST(read(signals, &got, 128));
        i64 missed = (now(clock) - 5 * SECOND) / (1000 * SECOND);
        say("missed ones count: %d %d", got.overrun == missed, sys(NR_timer_getoverrun, id) == missed);
        SHOW(sys(NR_timer_delete, id));
    }
}

static void repeating(void) {
    say("--- missed signals");
    i32 id;
    MUST(timer_create(1, SIGEV_SIGNAL, SIGUSR2, 0, 7, &id));
    SHOW(SET(2 * MS, 2 * MS));
    sleep_ms(60);
    SHOW(sys(NR_timer_getoverrun, id));
    SignalInfo got[4];
    say("only one: %lld", MUST(read(signals, got, sizeof got)) / 128);
    say("enough: %d, and the same: %d", got->overrun >= 25, sys(NR_timer_getoverrun, id) == got->overrun);
    sleep_ms(12);
    await_signal(signals);
    MUST(read(signals, got, 128));
    say("more than one: %d", got->overrun >= 2);
    await_signal(signals);
    SHOW(sys(NR_timer_delete, id));
    SHOW_SIGNAL("it was sent before the timer was deleted");
    SHOW_SIGNAL("over");
    SHOW(sys(NR_timer_delete, id));
    SHOW(sys(NR_timer_gettime, id, &(TimerSpec){0}));

    say("--- a timer without a signal");
    MUST(timer_create(1, SIGEV_NONE, 0, 0, 0, &id));
    SHOW(SET(MS, 0));
    sleep_ms(5);
    TimerSpec now;
    SHOW(sys(NR_timer_gettime, id, &now));
    show_spec("over", &now);
    SHOW_SIGNAL("none");
    SHOW(SET(MS, MS));
    sleep_ms(5);
    SHOW(sys(NR_timer_gettime, id, &now));
    say("at most an interval is left: %d", now.value.sec == 0 && now.value.nsec > 0 && now.value.nsec <= MS);
    SHOW(sys(NR_timer_getoverrun, id));

    say("--- two timers with the same signal");
    const i32 numbers[] = {SIGUSR1, SIG_REAL_TIME};
    for (size_t i = 0; i < COUNT(numbers); i++) {
        i32 one, other;
        MUST(timer_create(1, SIGEV_SIGNAL, numbers[i], 0, 1, &one));
        MUST(timer_create(1, SIGEV_SIGNAL, numbers[i], 0, 2, &other));
        MUST(timer_set(one, MS, 0));
        MUST(timer_set(other, 3 * MS, 0));
        // Not reading the first one until the second one is there as well.
        sleep_ms(50);
        await_signal(signals);
        id = one;
        SHOW_SIGNAL("the first");
        await_signal(signals);
        id = other;
        SHOW_SIGNAL("the second");
        SHOW_SIGNAL("over");
        id = one;
        MUST(SET(MS, 0));
        await_signal(signals);
        MUST(SET(100 * SECOND, 0));
        SHOW_SIGNAL("sent before the timer was set again");
        SHOW_SIGNAL("over");
    }

    say("--- to one thread");
    MUST(timer_create(1, SIGEV_THREAD_ID, SIGUSR1, (i32)sys(NR_gettid), 5, &id));
    MUST(SET(MS, 0));
    await_signal(signals);
    SHOW_SIGNAL("to me");

    say("--- run time");
    for (int clock = 2; clock < 4; clock++) {
        MUST(timer_create(clock, SIGEV_SIGNAL, SIGUSR1, 0, 5, &id));
        SHOW(SET(20 * MS, 0));
        sleep_ms(40);
        SHOW_SIGNAL("asleep");
        i64 begin = now_ms();
        while (!pending_now() && now_ms() - begin < 5000) {}
        SHOW_SIGNAL("awake");
    }
}

/// With handlers, and with nobody who wants the signal.
static void reactions(void) {
    say("--- handlers");
    i32 id;
    MUST(timer_create(1, SIGEV_SIGNAL, SIGUSR1, 0, 0, &id));
    handle(SIGUSR1, SA_SIGINFO);
    mask(SIG_UNBLOCK, BIT(SIGUSR1));
    MUST(SET(2 * MS, 0));
    Time length = {10, 0}, left = {0, 0};
    SHOW(sys(NR_nanosleep, &length, &left));
    say("caught %u, left %lld", caught[SIGUSR1], left.sec);
    MUST(SET(MS, MS));
    for (int i = 0; i < 20; i++) sys(NR_nanosleep, &length, 0);
    MUST(SET(0, 0));
    say("caught enough: %d", caught[SIGUSR1] >= 21);
    set_action(SIGUSR1, SIG_IGN, 0);
    MUST(SET(MS, MS));
    sleep_ms(10);
    mask(SIG_BLOCK, BIT(SIGUSR1));
    await_signal(signals);
    SignalInfo got;
    say("a timer goes on while its signal is ignored: %s", result(read(signals, &got, 128)));
    MUST(sys(NR_timer_delete, id));
    set_action(SIGUSR1, SIG_DFL, 0);
}

int main(int argc, char **argv) {
    (void)argc, (void)argv;
    mask(SIG_BLOCK, ALL_SIGNALS);
    signals = MUST(signalfd(ALL_SIGNALS, O_NONBLOCK));
    itimers();
    run_times();
    creating();
    setting();
    repeating();
    reactions();
    return 0;
}
