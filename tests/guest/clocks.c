// Clocks, and sleeping. How much time of the CPU a program has used is in cpu_time.c.
#include "events.h"
#include <semaphore.h>
#include <sys/sysinfo.h>
#include <sys/timex.h>

enum { MILLISECOND = 1000000 };

static int64_t read_clock(clockid_t clock) {
    struct timespec time = {0};
    MUST(clock_gettime(clock, &time));
    return time.tv_sec * 1000000000LL + time.tv_nsec;
}

static struct timespec later(clockid_t clock, int milliseconds) {
    int64_t time = read_clock(clock) + milliseconds * (int64_t)MILLISECOND;
    return (struct timespec){time / 1000000000, time % 1000000000};
}

// --- What clocks say ------------------------------------------------------------------

TEST(which_clocks) {
    static const struct { clockid_t clock; const char *name; } clocks[] = {
        {CLOCK_REALTIME, "REALTIME"}, {CLOCK_MONOTONIC, "MONOTONIC"}, {CLOCK_BOOTTIME, "BOOTTIME"},
        {CLOCK_MONOTONIC_RAW, "MONOTONIC_RAW"}, {CLOCK_TAI, "TAI"}, {CLOCK_PROCESS_CPUTIME_ID, "PROCESS_CPUTIME_ID"},
        {CLOCK_THREAD_CPUTIME_ID, "THREAD_CPUTIME_ID"}, {CLOCK_REALTIME_COARSE, "REALTIME_COARSE"},
        {CLOCK_MONOTONIC_COARSE, "MONOTONIC_COARSE"}, {10, "number 10"}, {1000, "number 1000"},
    };
    for (int i = 0; i < COUNT(clocks); i++) {
        struct timespec time, step = {0};
        if (clock_gettime(clocks[i].clock, &time) || clock_getres(clocks[i].clock, &step)) {
            say("%s: %s", clocks[i].name, error_name(errno));
        } else {
            // The coarse ones go on with every tick of the kernel, which is a setting of it.
            say("%s: %s", clocks[i].name, step.tv_nsec == 1 ? "in nanoseconds" : step.tv_nsec >= MILLISECOND ? "in milliseconds" : "?");
        }
    }
    say("clock_getres(1000, NULL) = %s", result(clock_getres(1000, NULL)));
}

TEST(they_fit_together) {
    int64_t before = read_clock(CLOCK_REALTIME);
    struct timeval day;
    MUST(gettimeofday(&day, NULL));
    time_t seconds = time(NULL);
    int64_t after = read_clock(CLOCK_REALTIME), microseconds = day.tv_sec * 1000000LL + day.tv_usec;
    say("after 2024: %d, before 2100: %d", before > 1704067200000000000, before < 4102444800000000000);
    say("gettimeofday: %d", microseconds >= before / 1000 && microseconds <= after / 1000);
    say("time: %d", seconds >= before / 1000000000 - 1 && seconds <= after / 1000000000);
    before = read_clock(CLOCK_MONOTONIC);
    int64_t since_boot = read_clock(CLOCK_BOOTTIME);
    say("BOOTTIME is not less than MONOTONIC: %d", since_boot >= before);
    // A coarse clock is always a little late, and never early.
    before = read_clock(CLOCK_REALTIME);
    int64_t coarse = read_clock(CLOCK_REALTIME_COARSE);
    after = read_clock(CLOCK_REALTIME);
    say("REALTIME_COARSE: not early %d, not a second late %d", coarse <= after, coarse > before - 1000000000);
    before = read_clock(CLOCK_MONOTONIC);
    coarse = read_clock(CLOCK_MONOTONIC_COARSE);
    after = read_clock(CLOCK_MONOTONIC);
    say("MONOTONIC_COARSE: not early %d, not a second late %d", coarse <= after, coarse > before - 1000000000);
}

TEST(uptime) {
    int64_t before = read_clock(CLOCK_BOOTTIME) / 10000000;
    long seconds = 0, hundredths = 0;
    say("two numbers: %d", sscanf(read_file("/proc/uptime"), "%ld.%ld", &seconds, &hundredths) == 2);
    int64_t after = read_clock(CLOCK_BOOTTIME) / 10000000, both = seconds * 100 + hundredths;
    say("/proc/uptime is BOOTTIME: %d", both >= before && both <= after);
    struct sysinfo info;
    MUST(sysinfo(&info));
    say("sysinfo too: %d", (long)info.uptime >= seconds && (long)info.uptime <= read_clock(CLOCK_BOOTTIME) / 1000000000 + 1);
}

TEST(not_just_started) {
    // No container ever sees the first moments of a computer. Some programs go wrong then: they
    // begin with 0 for "the last time", or go back a minute from now.
    say("MONOTONIC is more than a minute: %d", read_clock(CLOCK_MONOTONIC) > 60000000000);
    say("BOOTTIME: %d", read_clock(CLOCK_BOOTTIME) > 60000000000);
    say("/proc/uptime: %d", atol(read_file("/proc/uptime")) > 60);
}

TEST(never_back) {
    static const clockid_t clocks[] = {CLOCK_MONOTONIC, CLOCK_BOOTTIME, CLOCK_MONOTONIC_RAW, CLOCK_MONOTONIC_COARSE,
        CLOCK_PROCESS_CPUTIME_ID, CLOCK_THREAD_CPUTIME_ID};
    for (int i = 0; i < COUNT(clocks); i++) {
        int back = 0;
        int64_t last = read_clock(clocks[i]);
        for (int j = 0; j < 5000; j++) {
            int64_t now = read_clock(clocks[i]);
            back += now < last;
            last = now;
        }
        say("went back: %d times", back);
    }
}

static _Atomic int64_t latest;

static void *compare_with_latest(void *wrong) {
    for (int i = 0; i < 20000; i++) {
        int64_t seen = latest, now = read_clock(CLOCK_MONOTONIC);
        if (now < seen) ++*(int *)wrong;
        else latest = now;
    }
    return NULL;
}

TEST(the_same_for_all_threads) {
    // No thread may read an earlier time than what another one has read before.
    pthread_t threads[3];
    int wrong[3] = {0};
    latest = 0;
    for (int i = 0; i < 3; i++) CHECK(pthread_create(&threads[i], NULL, compare_with_latest, &wrong[i]) == 0);
    for (int i = 0; i < 3; i++) pthread_join(threads[i], NULL);
    say("too early: %d times", wrong[0] + wrong[1] + wrong[2]);
}

TEST(times_of_files) {
    // make and Git compare the time of a file with a clock. Files get the coarse time.
    int64_t before = read_clock(CLOCK_REALTIME_COARSE);
    write_file("file", "x");
    int64_t after = read_clock(CLOCK_REALTIME);
    struct stat about;
    MUST(stat("file", &about));
    int64_t written = about.st_mtim.tv_sec * 1000000000LL + about.st_mtim.tv_nsec;
    say("not before the clock: %d, not after it: %d", written >= before, written <= after);
    before = read_clock(CLOCK_REALTIME_COARSE);
    MUST(utimensat(AT_FDCWD, "file", NULL, 0));
    after = read_clock(CLOCK_REALTIME);
    MUST(stat("file", &about));
    written = about.st_mtim.tv_sec * 1000000000LL + about.st_mtim.tv_nsec;
    say("with utimensat: %d, %d", written >= before, written <= after);
    unlink("file");
}

TEST(setting_the_clock) {
    struct timespec now = later(CLOCK_REALTIME, 0);
    SHOW(clock_settime(CLOCK_REALTIME, &now));
    struct timeval day = {now.tv_sec, 0};
    SHOW(settimeofday(&day, NULL));
    struct timex about = {.modes = 0};
    say("adjtimex can be read: %d", adjtimex(&about) >= 0);
    about.modes = ADJ_OFFSET;
    SHOW(adjtimex(&about));
}

// --- Sleeping -------------------------------------------------------------------------

TEST(sleep_for) {
    static const clockid_t clocks[] = {CLOCK_REALTIME, CLOCK_MONOTONIC, CLOCK_BOOTTIME};
    int64_t start = now_ms();
    SHOW(nanosleep(&(struct timespec){0, 30 * MILLISECOND}, NULL));
    say("%s", waited(start, 30));
    for (int i = 0; i < COUNT(clocks); i++) {
        start = now_ms();
        SHOW(clock_nanosleep(clocks[i], 0, &(struct timespec){0, 30 * MILLISECOND}, NULL));
        say("%s", waited(start, 30));
    }
    SHOW(nanosleep(&(struct timespec){0, 0}, NULL));
    SHOW(nanosleep(&(struct timespec){0, 1}, NULL));
    start = now_ms();
    SHOW(usleep(30000));
    say("%s", waited(start, 30));
}

TEST(sleep_until) {
    static const clockid_t clocks[] = {CLOCK_MONOTONIC, CLOCK_BOOTTIME, CLOCK_REALTIME, CLOCK_TAI};
    for (int i = 0; i < COUNT(clocks); i++) {
        int64_t start = now_ms();
        struct timespec moment = later(clocks[i], 30);
        SHOW(clock_nanosleep(clocks[i], TIMER_ABSTIME, &moment, NULL));
        // Somebody can set the date a little while we sleep, so this is not exact.
        say("%s", waited(start, i < 2 ? 30 : 25));
        // It is over now.
        SHOW(clock_nanosleep(clocks[i], TIMER_ABSTIME, &moment, NULL));
        SHOW(clock_nanosleep(clocks[i], TIMER_ABSTIME, &(struct timespec){0, 0}, NULL));
    }
}

TEST(sleep_errors) {
    // clock_nanosleep returns the error and leaves errno alone.
    struct timespec time = {0, 1000000000}, zero = {0, 0};
    SHOW(nanosleep(&time, NULL));
    say("%s", error_name(clock_nanosleep(CLOCK_MONOTONIC, 0, &time, NULL)));
    time = (struct timespec){0, -1};
    SHOW(nanosleep(&time, NULL));
    time = (struct timespec){-1, 0};
    SHOW(nanosleep(&time, NULL));
    say("%s", error_name(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &time, NULL)));
    say("the time of a thread: %s", error_name(clock_nanosleep(CLOCK_THREAD_CPUTIME_ID, 0, &zero, NULL)));
    say("MONOTONIC_RAW: %s", error_name(clock_nanosleep(CLOCK_MONOTONIC_RAW, 0, &zero, NULL)));
    say("REALTIME_COARSE: %s", error_name(clock_nanosleep(CLOCK_REALTIME_COARSE, 0, &zero, NULL)));
    say("number 1000: %s", error_name(clock_nanosleep(1000, 0, &zero, NULL)));
}

// --- Signals while a program sleeps -----------------------------------------------------

static volatile sig_atomic_t alarms;
static int most_alarms;

static void set_alarm(int first, int interval) {
    struct itimerval times = {{interval / 1000, interval % 1000 * 1000}, {first / 1000, first % 1000 * 1000}};
    MUST(setitimer(ITIMER_REAL, &times, NULL));
}

static void on_alarm(int) {
    if (++alarms == most_alarms) set_alarm(0, 0);
}

// From now on, SIGALRM comes every 10 ms. A single one could come before the call that it should
// interrupt has begun, and then that call would never end.
static void start_alarms(int flags) {
    struct sigaction action = {.sa_handler = on_alarm, .sa_flags = flags};
    MUST(sigaction(SIGALRM, &action, NULL));
    alarms = most_alarms = 0;
    set_alarm(10, 10);
}

static void end_alarms(void) {
    set_alarm(0, 0);
    signal(SIGALRM, SIG_DFL);
}

TEST(interrupted) {
    for (int i = 0; i < 2; i++) {
        // SA_RESTART changes nothing for these calls.
        start_alarms(i ? SA_RESTART : 0);
        struct timespec left = {0, 0};
        int failed = nanosleep(&(struct timespec){100, 0}, &left);
        end_alarms();
        say("nanosleep: %s", result(failed));
        say("at most 100 s are left: %d, more than 50 s: %d", left.tv_sec < 100 || left.tv_nsec == 0, left.tv_sec > 50);
    }
    struct timespec left = {7, 7}, moment = later(CLOCK_MONOTONIC, 100000);
    start_alarms(0);
    int failed = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &moment, &left);
    end_alarms();
    say("until a moment: %s, and what is left is not written: %d", error_name(failed), left.tv_sec == 7 && left.tv_nsec == 7);
    start_alarms(0);
    unsigned seconds = sleep(100);
    end_alarms();
    say("sleep: more than 50 s are left: %d", seconds > 50);
}

TEST(sleep_the_rest) {
    // The usual loop. No time gets lost, however many signals come.
    start_alarms(0);
    most_alarms = 5;
    int64_t start = now_ms();
    int interruptions = 0;
    struct timespec time = {0, 200 * MILLISECOND};
    while (nanosleep(&time, &time) == -1 && errno == EINTR) interruptions++;
    say("%s, not more interruptions than signals: %d", waited(start, 200), interruptions <= 5);
    end_alarms();
}

TEST(signals_that_do_not_wake) {
    signal(SIGALRM, SIG_IGN);
    set_alarm(5, 5);
    int64_t start = now_ms();
    SHOW(nanosleep(&(struct timespec){0, 50 * MILLISECOND}, NULL));
    say("ignored: %s", waited(start, 50));
    end_alarms();
    sigset_t set, old, waiting;
    sigemptyset(&set);
    sigaddset(&set, SIGALRM);
    MUST(sigprocmask(SIG_BLOCK, &set, &old));
    start_alarms(0);
    most_alarms = 1;
    start = now_ms();
    SHOW(nanosleep(&(struct timespec){0, 50 * MILLISECOND}, NULL));
    say("blocked: %s, handled %d", waited(start, 50), alarms);
    // It may be late on a slow PC.
    say("it is waiting: %d", SOON(({ sigpending(&waiting); sigismember(&waiting, SIGALRM) == 1; })));
    MUST(sigprocmask(SIG_SETMASK, &old, NULL));
    say("handled %d", alarms);
    end_alarms();
}

TEST(forever) {
    // `sleep infinity` and others pass the largest number that there is.
    struct timespec most = {INT64_MAX, 999999999}, left = {0};
    struct epoll_event found;
    int epoll = MUST(epoll_create1(0));
    sem_t semaphore;
    MUST(sem_init(&semaphore, 0, 0));
    start_alarms(0);
    int failed = nanosleep(&most, &left);
    say("nanosleep: %s, more than 100 years are left: %d", result(failed), left.tv_sec > 100LL * 365 * 86400);
    say("until the end of time: %s", error_name(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &most, NULL)));
    say("the date: %s", error_name(clock_nanosleep(CLOCK_REALTIME, TIMER_ABSTIME, &most, NULL)));
    SHOW(poll(NULL, 0, INT_MAX));
    SHOW(epoll_wait(epoll, &found, 1, INT_MAX));
    SHOW(select(0, NULL, NULL, NULL, &(struct timeval){INT_MAX, 999999}));
    SHOW(ppoll(NULL, 0, &most, NULL));
    SHOW(sem_timedwait(&semaphore, &most));
    end_alarms();
    sem_destroy(&semaphore);
    close(epoll);
}

// --- Stopped with ^Z and continued with fg --------------------------------------------------

static int stopped_epoll;

static const char *by_nanosleep(int) { return result(nanosleep(&(struct timespec){0, 200 * MILLISECOND}, NULL)); }
static const char *by_clock_nanosleep(int) {
    struct timespec moment = later(CLOCK_MONOTONIC, 200);
    return error_name(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &moment, NULL));
}
static const char *by_poll_with_time(int) { return result(poll(NULL, 0, 200)); }
static const char *by_poll(int fd) { return result(poll(&(struct pollfd){fd, POLLIN, 0}, 1, -1)); }
static const char *by_select(int fd) {
    fd_set set;
    FD_ZERO(&set);
    FD_SET(fd, &set);
    return result(select(fd + 1, &set, NULL, NULL, NULL));
}
static const char *by_read(int fd) { char byte; return result(read(fd, &byte, 1)); }
static const char *by_epoll(int) { struct epoll_event found; return result(epoll_wait(stopped_epoll, &found, 1, -1)); }
static const char *by_sigwait(int) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    // Not sigwaitinfo, because that one waits again in musl.
    return result(syscall(SYS_rt_sigtimedwait, &set, NULL, NULL, 8));
}

// Stops a child while it waits in a call, continues it, and shows how the call ends.
static void stop_and_continue(const char *name, const char *(*wait)(int fd), bool has_time) {
    int ends[2];
    MUST(pipe(ends));
    stopped_epoll = MUST(epoll_create1(0));
    struct epoll_event event = {.events = EPOLLIN};
    MUST(epoll_ctl(stopped_epoll, EPOLL_CTL_ADD, ends[0], &event));
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        sigset_t set;
        sigemptyset(&set);
        sigaddset(&set, SIGUSR1);
        MUST(sigprocmask(SIG_BLOCK, &set, NULL));
        int64_t start = now_ms();
        give(ready);
        const char *got = wait(ends[0]);
        say("%s: %s%s", name, got, !has_time ? "" : now_ms() - start >= 200 ? ", waited long enough" : ", too short");
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    kill(child, SIGSTOP);
    int status = 0;
    MUST(waitpid(child, &status, WUNTRACED));
    if (WIFSTOPPED(status)) {
        kill(child, SIGCONT);
        // Those that go on need something to happen. For the others, this comes too late.
        until_asleep(child);
        MUST(write(ends[1], "x", 1));
        kill(child, SIGUSR1);
        const char *end = outcome(child);
        if (strcmp(end, "exit 0")) say("%s", end);
    } else {
        // On a slow PC, the time can be over before anybody stops the child.
        CHECK(has_time && status == 0);
    }
    close(ends[0]), close(ends[1]), close(stopped_epoll);
    close_gate(ready);
}

TEST(stopped_and_continued) {
    // Without any handler, these calls go on as if nothing had happened.
    stop_and_continue("nanosleep", by_nanosleep, true);
    stop_and_continue("clock_nanosleep", by_clock_nanosleep, true);
    stop_and_continue("poll with a time", by_poll_with_time, true);
    stop_and_continue("poll", by_poll, false);
    stop_and_continue("select", by_select, false);
    stop_and_continue("read", by_read, false);
}

TEST(stopped_and_interrupted) {
    // These end, also without any handler. An event loop sees that after ^Z and fg.
    stop_and_continue("epoll_wait", by_epoll, false);
    stop_and_continue("rt_sigtimedwait", by_sigwait, false);
}
