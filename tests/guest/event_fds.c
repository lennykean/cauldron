// Files that stand for something else: eventfd for a counter, timerfd for a clock and
// signalfd for signals. Processes as files are in pidfds.c.
#include "events.h"
#include <sys/eventfd.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>

static void show_flags(int fd) {
    say("non-blocking %d, close on exec %d", !!(fcntl(fd, F_GETFL) & O_NONBLOCK), fcntl(fd, F_GETFD));
}

static void show_counter(int fd) {
    uint64_t value = 0;
    ssize_t got = read(fd, &value, 8);
    if (got == 8) say("read %llu", (unsigned long long)value);
    else say("read: %s", result(got));
}

static void show_add(int fd, uint64_t value) {
    ssize_t written = write(fd, &value, 8);
    if (written == 8) say("added %llu", (unsigned long long)value);
    else say("add %llu: %s", (unsigned long long)value, result(written));
}

TEST(eventfd_counter) {
    int fd = MUST(eventfd(3, 0));
    show_flags(fd);
    say("%s", state(fd));
    show_counter(fd);
    say("%s", state(fd));
    show_add(fd, 5);
    show_add(fd, 7);
    say("%s", state(fd));
    show_counter(fd);
    close(fd);
    fd = MUST(eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC));
    show_flags(fd);
    show_counter(fd);
    close(fd);
    SHOW(eventfd(0, 0x100000));
}

TEST(eventfd_semaphore) {
    int fd = MUST(eventfd(2, EFD_SEMAPHORE | EFD_NONBLOCK));
    show_counter(fd);
    show_counter(fd);
    show_counter(fd);
    show_add(fd, 1);
    show_counter(fd);
    close(fd);
}

TEST(eventfd_limits) {
    int fd = MUST(eventfd(0, EFD_NONBLOCK));
    show_add(fd, UINT64_MAX);
    show_add(fd, UINT64_MAX - 1);
    say("%s", state(fd));
    show_add(fd, 1);
    show_add(fd, 0);
    show_counter(fd);
    show_add(fd, 0);
    say("%s", state(fd));
    uint64_t values[2] = {1, 1};
    SHOW(write(fd, values, 4));
    SHOW(read(fd, values, 4));
    // More room than needed is fine.
    SHOW(write(fd, values, 16));
    SHOW(read(fd, values, 16));
    close(fd);
}

TEST(eventfd_waits) {
    int fd = MUST(eventfd(0, EFD_CLOEXEC)), ready = MUST(eventfd(0, EFD_CLOEXEC));
    pid_t child = MUST(fork());
    if (child == 0) {
        eventfd_write(ready, 1);
        show_counter(fd);
        // Now there is no room, until the parent reads.
        MUST(eventfd_write(fd, UINT64_MAX - 1));
        eventfd_write(ready, 1);
        show_add(fd, 10);
        _exit(0);
    }
    uint64_t value;
    MUST(eventfd_read(ready, &value));
    until_asleep(child);
    say("adding");
    MUST(eventfd_write(fd, 4));
    MUST(eventfd_read(ready, &value));
    until_asleep(child);
    say("reading");
    MUST(eventfd_read(fd, &value));
    say("%s", outcome(child));
    show_counter(fd);
    close(fd), close(ready);
}

static int new_timer(int flags) {
    return MUST(timerfd_create(CLOCK_MONOTONIC, flags | TFD_CLOEXEC));
}

static int set_timer(int fd, int milliseconds, int interval) {
    struct itimerspec time = {
        .it_value = {milliseconds / 1000, milliseconds % 1000 * 1000000},
        .it_interval = {interval / 1000, interval % 1000 * 1000000},
    };
    return timerfd_settime(fd, 0, &time, NULL);
}

TEST(timer_once) {
    int fd = new_timer(0);
    say("not set: %s", state(fd));
    SHOW(set_timer(fd, 100000, 0));
    say("set: %s", state(fd));
    int64_t start = now_ms();
    SHOW(set_timer(fd, 30, 0));
    show_counter(fd);
    say("%s", waited(start, 30));
    // It has fired, and has nothing more to say.
    set_nonblocking(fd, true);
    show_counter(fd);
    struct itimerspec left = {{1, 1}, {1, 1}};
    SHOW(timerfd_gettime(fd, &left));
    say("left: %d %d, interval: %d %d", (int)left.it_value.tv_sec, (int)left.it_value.tv_nsec,
        (int)left.it_interval.tv_sec, (int)left.it_interval.tv_nsec);
    close(fd);
}

TEST(timer_with_poll) {
    int fd = new_timer(TFD_NONBLOCK), epoll = MUST(epoll_create1(EPOLL_CLOEXEC));
    struct epoll_event event = {.events = EPOLLIN | EPOLLET}, found;
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event));
    struct pollfd one = {fd, POLLIN, 0};
    say("poll before it is set: %d", poll(&one, 1, 0));
    int64_t start = now_ms();
    MUST(set_timer(fd, 30, 0));
    int count = poll(&one, 1, -1);
    say("poll: %d, %s, %s", count, events(one.revents), waited(start, 30));
    count = epoll_wait(epoll, &found, 1, -1);
    say("epoll: %d, %s", count, events(found.events));
    say("epoll, once more: %d", epoll_wait(epoll, &found, 1, 0));
    // Setting it again is a new event, although nobody has read. Netty and Go's tools do this.
    MUST(set_timer(fd, 1, 0));
    count = epoll_wait(epoll, &found, 1, -1);
    say("epoll after setting it again: %d, %s", count, events(found.events));
    show_counter(fd);
    say("%s", state(fd));
    close(epoll);
    close(fd);
}

TEST(timer_interval) {
    int fd = new_timer(0);
    int64_t start = now_ms();
    MUST(set_timer(fd, 10, 20));
    uint64_t total = 0, value;
    while (total < 4) {
        MUST(read(fd, &value, 8));
        total += value;
    }
    // 10, 30, 50 and 70 ms.
    say("after four times: %s", waited(start, 70));
    // One read counts everything since the last one.
    sleep_ms(60);
    MUST(read(fd, &value, 8));
    say("nobody read for 60 ms: %s", value >= 2 ? "at least 2" : "too few");
    struct itimerspec left;
    MUST(timerfd_gettime(fd, &left));
    say("interval: %d ms, left: %s", (int)left.it_interval.tv_nsec / 1000000,
        left.it_value.tv_sec == 0 && left.it_value.tv_nsec > 0 && left.it_value.tv_nsec <= 20000000 ? "at most that" : "wrong");
    close(fd);
}

TEST(timer_changed) {
    int fd = new_timer(TFD_NONBLOCK);
    struct itimerspec time = {.it_value = {100, 0}, .it_interval = {7, 0}}, old = {{9, 9}, {9, 9}};
    MUST(timerfd_settime(fd, 0, &time, &old));
    say("before: %d, interval %d", (int)old.it_value.tv_sec, (int)old.it_interval.tv_sec);
    time = (struct itimerspec){.it_value = {0, 1000000}};
    MUST(timerfd_settime(fd, 0, &time, &old));
    say("before: more than 90: %d, interval %d", old.it_value.tv_sec >= 90, (int)old.it_interval.tv_sec);
    struct pollfd one = {fd, POLLIN, 0};
    MUST(poll(&one, 1, -1));
    // What was not read is forgotten when the timer is set or stopped.
    MUST(set_timer(fd, 0, 0));
    say("stopped: %s", state(fd));
    show_counter(fd);
    MUST(set_timer(fd, 0, 5));
    sleep_ms(20);
    say("only an interval does not start it: %s", state(fd));
    close(fd);
}

TEST(timer_at_a_time) {
    for (int i = 0; i < 2; i++) {
        clockid_t clock = i ? CLOCK_REALTIME : CLOCK_MONOTONIC;
        int fd = MUST(timerfd_create(clock, 0));
        struct itimerspec time = {0};
        int64_t start = now_ms();
        MUST(clock_gettime(clock, &time.it_value));
        time.it_value.tv_nsec += 30000000;
        if (time.it_value.tv_nsec >= 1000000000) time.it_value.tv_nsec -= 1000000000, time.it_value.tv_sec++;
        MUST(timerfd_settime(fd, TFD_TIMER_ABSTIME, &time, NULL));
        show_counter(fd);
        say("%s", waited(start, 30));
        // A time that is over fires at once. With an interval, it counts all that were missed.
        // Just after the start of the clock, because a machine may have started a moment ago.
        time.it_value = (struct timespec){0, 1};
        MUST(timerfd_settime(fd, TFD_TIMER_ABSTIME, &time, NULL));
        show_counter(fd);
        time.it_interval.tv_nsec = 1000000;
        MUST(timerfd_settime(fd, TFD_TIMER_ABSTIME, &time, NULL));
        uint64_t value = 0;
        MUST(read(fd, &value, 8));
        say("missed: %s", value >= 10 ? "at least 10" : "too few");
        close(fd);
    }
}

TEST(timer_errors) {
    int fd = new_timer(TFD_NONBLOCK);
    show_flags(fd);
    struct itimerspec time = {.it_value = {0, 1000000000}};
    SHOW(timerfd_settime(fd, 0, &time, NULL));
    time.it_value = (struct timespec){-1, 0};
    SHOW(timerfd_settime(fd, 0, &time, NULL));
    time.it_value = (struct timespec){1, 0};
    SHOW(timerfd_settime(fd, 0x100, &time, NULL));
    SHOW(timerfd_settime(0, 0, &time, NULL));
    SHOW(timerfd_create(1000, 0));
    SHOW(timerfd_create(CLOCK_MONOTONIC, 1));
    SHOW(write(fd, "12345678", 8));
    uint64_t value;
    SHOW(read(fd, &value, 4));
    close(fd);
    // systemd watches for changes of the clock with this. Nobody changes it here.
    fd = MUST(timerfd_create(CLOCK_REALTIME, TFD_NONBLOCK));
    time.it_value = (struct timespec){0x7fffffff, 0};
    SHOW(timerfd_settime(fd, TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET, &time, NULL));
    say("%s", state(fd));
    close(fd);
    fd = MUST(timerfd_create(CLOCK_BOOTTIME, 0));
    SHOW(set_timer(fd, 1, 0));
    show_counter(fd);
    close(fd);
}

// Blocks these signals, so that they stay for signalfd.
static sigset_t block(int a, int b, int c) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, a);
    if (b) sigaddset(&set, b);
    if (c) sigaddset(&set, c);
    MUST(sigprocmask(SIG_BLOCK, &set, NULL));
    return set;
}

static void unblock(sigset_t set) {
    MUST(sigprocmask(SIG_UNBLOCK, &set, NULL));
}

static void show_signal(int fd) {
    struct signalfd_siginfo info;
    memset(&info, 0xaa, sizeof info);
    ssize_t got = read(fd, &info, sizeof info);
    if (got != sizeof info) {
        say("read: %s", result(got));
        return;
    }
    const char *code = info.ssi_code == SI_USER ? "SI_USER" : info.ssi_code == SI_QUEUE ? "SI_QUEUE"
        : info.ssi_code == SI_TKILL ? "SI_TKILL" : info.ssi_code == CLD_EXITED ? "CLD_EXITED"
        : info.ssi_code == CLD_KILLED ? "CLD_KILLED" : "another code";
    say("%s, %s, from this process: %d, user %d, value %d, status %d", signal_name(info.ssi_signo), code,
        info.ssi_pid == (uint32_t)getpid(), info.ssi_uid, info.ssi_int, info.ssi_status);
}

TEST(signalfd_reads) {
    sigset_t set = block(SIGUSR1, SIGUSR2, 0);
    int fd = MUST(signalfd(-1, &set, SFD_NONBLOCK | SFD_CLOEXEC));
    show_flags(fd);
    say("size of a message: %d", (int)sizeof(struct signalfd_siginfo));
    say("%s", state(fd));
    show_signal(fd);
    kill(getpid(), SIGUSR1);
    say("%s", state(fd));
    show_signal(fd);
    say("%s", state(fd));
    // An ordinary signal is only there once.
    raise(SIGUSR2);
    raise(SIGUSR2);
    show_signal(fd);
    show_signal(fd);
    sigqueue(getpid(), SIGUSR1, (union sigval){.sival_int = 10});
    show_signal(fd);
    close(fd);
    unblock(set);
}

TEST(signalfd_queue) {
    // Signals for real time are there as often as they were sent, after the ordinary ones.
    sigset_t set = block(SIGUSR1, SIGRTMIN + 1, SIGRTMIN + 2);
    int fd = MUST(signalfd(-1, &set, SFD_NONBLOCK));
    sigqueue(getpid(), SIGRTMIN + 2, (union sigval){.sival_int = 20});
    sigqueue(getpid(), SIGRTMIN + 1, (union sigval){.sival_int = 11});
    sigqueue(getpid(), SIGRTMIN + 1, (union sigval){.sival_int = 12});
    raise(SIGUSR1);
    for (int i = 0; i < 5; i++) show_signal(fd);
    close(fd);
    unblock(set);
}

TEST(signalfd_several_at_once) {
    sigset_t set = block(SIGUSR1, SIGUSR2, SIGHUP);
    int fd = MUST(signalfd(-1, &set, SFD_NONBLOCK));
    raise(SIGUSR2), raise(SIGHUP), raise(SIGUSR1);
    struct signalfd_siginfo info[4];
    ssize_t got = read(fd, info, sizeof info);
    say("%d messages:", (int)(got / sizeof *info));
    for (int i = 0; i < (int)(got / sizeof *info); i++) say("  %s", signal_name(info[i].ssi_signo));
    SHOW(read(fd, info, sizeof *info - 1));
    close(fd);
    unblock(set);
}

TEST(signalfd_changed) {
    sigset_t set = block(SIGUSR1, SIGUSR2, 0), other;
    sigemptyset(&other);
    sigaddset(&other, SIGUSR2);
    int fd = MUST(signalfd(-1, &set, SFD_NONBLOCK));
    SHOW(signalfd(fd, &other, 0) == fd);
    raise(SIGUSR1);
    say("%s", state(fd));
    show_signal(fd);
    raise(SIGUSR2);
    show_signal(fd);
    // The signal that nobody read is still waiting.
    sigset_t waiting;
    MUST(sigpending(&waiting));
    say("SIGUSR1 is waiting: %d", sigismember(&waiting, SIGUSR1));
    struct timespec none = {0, 0};
    say("sigtimedwait: %s", signal_name(sigtimedwait(&set, NULL, &none)));
    SHOW(signalfd(0, &other, 0));
    close(fd);
    unblock(set);
}

TEST(signalfd_children) {
    // How supervisors wait for the end of their children.
    sigset_t set = block(SIGCHLD, 0, 0);
    int fd = MUST(signalfd(-1, &set, SFD_NONBLOCK)), epoll = MUST(epoll_create1(0));
    struct epoll_event event = {.events = EPOLLIN}, found;
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event));
    pid_t child = MUST(fork());
    if (child == 0) _exit(3);
    int count = epoll_wait(epoll, &found, 1, -1);
    say("epoll: %d, %s", count, events(found.events));
    show_signal(fd);
    say("%s", outcome(child));
    child = MUST(fork());
    if (child == 0) {
        for (;;) pause();
    }
    kill(child, SIGKILL);
    MUST(epoll_wait(epoll, &found, 1, -1));
    show_signal(fd);
    say("%s", outcome(child));
    close(epoll), close(fd);
    unblock(set);
}

TEST(signalfd_waits) {
    sigset_t set = block(SIGTERM, 0, 0);
    int fd = MUST(signalfd(-1, &set, 0));
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        kill(parent, SIGTERM);
        _exit(0);
    }
    show_signal(fd);
    say("%s", outcome(child));
    close(fd);
    unblock(set);
}
