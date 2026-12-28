// Limits of processes, what they used, priorities and scheduling.
#include "test.h"
#include <pthread.h>
#include <sys/sysinfo.h>
#include <sys/times.h>
#include <linux/ioprio.h>

#define CALL(name, ...) syscall(SYS_##name __VA_OPT__(,) __VA_ARGS__)
#define IN_CHILD(...) do { pid_t child = fork(); if (child == 0) { __VA_ARGS__; _exit(0); } say("%s", outcome(child)); } while (0)

typedef struct { uint64_t soft, hard; } Limit;

static const char *amount(uint64_t value) {
    static char texts[8][24];
    static int next;
    char *text = texts[next++ % 8];
    if (value == UINT64_MAX) strcpy(text, "unlimited");
    else sprintf(text, "%" PRIu64, value);
    return text;
}

static void show_limit(const char *name, int number) {
    Limit limit = {1, 1};
    long value = CALL(prlimit64, 0, number, NULL, &limit);
    if (value) say("%s: %s", name, result(value));
    else say("%s: %s, at most %s", name, amount(limit.soft), amount(limit.hard));
}

TEST(defaults) {
    // SIGPENDING depends on the memory of the PC, and Docker's NOFILE on its version. AS is unlimited on
    // Linux, but our machine only has 3 GB of addresses and says so.
#define L(name) show_limit(#name, RLIMIT_##name)
    L(CPU); L(FSIZE); L(DATA); L(STACK); L(CORE); L(RSS); L(NPROC); L(MEMLOCK); L(LOCKS); L(MSGQUEUE);
    L(NICE); L(RTPRIO); L(RTTIME);
#undef L
    show_limit("16", 16);
    show_limit("-1", -1);
}

TEST(changing_limits) {
    IN_CHILD(
        Limit limit = {100, 200};
        SHOW(CALL(prlimit64, 0, RLIMIT_CORE, &limit, NULL));
        show_limit("CORE", RLIMIT_CORE);
        limit = (Limit){200, 100};
        SHOW(CALL(prlimit64, 0, RLIMIT_CORE, &limit, NULL));
        limit = (Limit){150, 200};
        Limit old = {0};
        SHOW(CALL(prlimit64, 0, RLIMIT_CORE, &limit, &old));
        say("before: %s, at most %s", amount(old.soft), amount(old.hard));
        // Docker's administrator may not raise the upper limit.
        limit = (Limit){150, 300};
        SHOW(CALL(prlimit64, 0, RLIMIT_CORE, &limit, NULL));
        limit = (Limit){UINT64_MAX, UINT64_MAX};
        SHOW(CALL(prlimit64, 0, RLIMIT_CORE, &limit, NULL));
        limit = (Limit){0, 0};
        SHOW(CALL(prlimit64, 0, RLIMIT_CORE, &limit, NULL));
        limit = (Limit){0, 1};
        SHOW(CALL(prlimit64, 0, RLIMIT_CORE, &limit, NULL));
        IN_CHILD(show_limit("a child's CORE", RLIMIT_CORE)));
    Limit limit;
    SHOW(CALL(prlimit64, 0, RLIMIT_CORE, 8, NULL));
    SHOW(CALL(prlimit64, 0, RLIMIT_CORE, NULL, 8));
    SHOW(CALL(prlimit64, 99999999, RLIMIT_CORE, NULL, &limit));
    SHOW(CALL(prlimit64, getpid(), RLIMIT_CORE, NULL, &limit));
    SHOW(CALL(prlimit64, getppid(), RLIMIT_CORE, NULL, &limit));
    SHOW(CALL(prlimit64, -1, RLIMIT_CORE, NULL, &limit));
    SHOW(CALL(prlimit64, 0, RLIMIT_CORE, NULL, NULL));
    SHOW(CALL(getrlimit, RLIMIT_CORE, &limit));
    SHOW(CALL(getrlimit, 16, &limit));
    SHOW(CALL(getrlimit, RLIMIT_CORE, 8));
    SHOW(CALL(setrlimit, RLIMIT_CORE, &limit));
    SHOW(CALL(setrlimit, 16, &limit));
    SHOW(CALL(setrlimit, RLIMIT_CORE, 8));
    IN_CHILD(
        MUST(setresuid(5, 5, 5));
        // Another user's process.
        SHOW(CALL(prlimit64, getppid(), RLIMIT_CORE, NULL, &limit)));
}

TEST(too_many_files) {
    IN_CHILD(
        Limit limit = {10, 20};
        MUST(CALL(prlimit64, 0, RLIMIT_NOFILE, &limit, NULL));
        int fd = -1;
        while ((fd = open("/dev/null", O_RDONLY)) != -1 && fd < 30) {}
        say("then %s", error_name(errno));
        SHOW(dup(0));
        SHOW(dup2(0, 9));
        SHOW(dup2(0, 10));
        SHOW(fcntl(0, F_DUPFD, 10));
        SHOW(sysconf(_SC_OPEN_MAX));
        // Docker's administrator has no right to more than the kernel's own limit.
        limit = (Limit){1L << 40, 1L << 40};
        SHOW(CALL(prlimit64, 0, RLIMIT_NOFILE, &limit, NULL)));
}

TEST(file_size) {
    IN_CHILD(
        Limit limit = {10, 20};
        MUST(CALL(prlimit64, 0, RLIMIT_FSIZE, &limit, NULL));
        signal(SIGXFSZ, SIG_IGN);
        int fd = MUST(open("small", O_RDWR | O_CREAT, 0644));
        SHOW(write(fd, "0123456", 7));
        SHOW(write(fd, "0123456", 7));
        SHOW(write(fd, "0123456", 7));
        SHOW(ftruncate(fd, 11));
        SHOW(ftruncate(fd, 5));
        signal(SIGXFSZ, SIG_DFL);
        lseek(fd, 10, SEEK_SET);
        write(fd, "x", 1);
        say("not reached"));
    unlink("small");
}

TEST(priorities) {
    errno = 0;
    SHOW(CALL(getpriority, PRIO_PROCESS, 0));
    IN_CHILD(
        SHOW(CALL(setpriority, PRIO_PROCESS, 0, 5));
        SHOW(CALL(getpriority, PRIO_PROCESS, 0));
        SHOW(CALL(setpriority, PRIO_PROCESS, 0, 4));
        SHOW(CALL(setpriority, PRIO_PROCESS, 0, 5));
        SHOW(CALL(setpriority, PRIO_PROCESS, 0, 100));
        SHOW(CALL(getpriority, PRIO_PROCESS, 0));
        SHOW(CALL(setpriority, PRIO_PROCESS, 0, -100));
        IN_CHILD(SHOW(CALL(getpriority, PRIO_PROCESS, 0))));
    IN_CHILD(
        setpgid(0, 0);
        SHOW(CALL(setpriority, PRIO_PGRP, 0, 3));
        SHOW(CALL(getpriority, PRIO_PGRP, 0));
        SHOW(CALL(getpriority, PRIO_USER, 12345));
        SHOW(CALL(getpriority, PRIO_USER, 0));
        SHOW(CALL(getpriority, 3, 0));
        SHOW(CALL(setpriority, 3, 0, 0));
        SHOW(CALL(getpriority, PRIO_PROCESS, 99999999));
        SHOW(CALL(setpriority, PRIO_PROCESS, 99999999, 0)));
    IN_CHILD(
        pid_t parent = getppid();
        MUST(setresuid(5, 5, 5));
        SHOW(CALL(setpriority, PRIO_PROCESS, parent, 0));
        SHOW(CALL(setpriority, PRIO_PROCESS, 0, -1)));
}

typedef struct { int priority; } Parameter;

TEST(scheduler) {
    Parameter parameter = {77};
    SHOW(CALL(sched_getscheduler, 0));
    SHOW(CALL(sched_getparam, 0, &parameter));
    say("%d", parameter.priority);
    for (int policy = -1; policy < 9; policy++) {
        say("policy %d: %s to %s", policy, result(CALL(sched_get_priority_min, policy)), result(CALL(sched_get_priority_max, policy)));
    }
    IN_CHILD(
        for (int policy = 0; policy < 8; policy++) {
            parameter.priority = 0;
            say("setscheduler(%d, 0) = %s", policy, result(CALL(sched_setscheduler, 0, policy, &parameter)));
            parameter.priority = 1;
            say("setscheduler(%d, 1) = %s", policy, result(CALL(sched_setscheduler, 0, policy, &parameter)));
            say("now %s", result(CALL(sched_getscheduler, 0)));
        });
    IN_CHILD(
        parameter.priority = 0;
        MUST(CALL(sched_setscheduler, 0, SCHED_BATCH, &parameter));
        SHOW(CALL(sched_getscheduler, 0));
        IN_CHILD(SHOW(CALL(sched_getscheduler, 0)));
        SHOW(CALL(sched_setscheduler, 0, SCHED_OTHER | 0x40000000, &parameter));
        SHOW(CALL(sched_getscheduler, 0));
        IN_CHILD(SHOW(CALL(sched_getscheduler, 0)));
        SHOW(CALL(sched_setparam, 0, &parameter));
        parameter.priority = 1;
        SHOW(CALL(sched_setparam, 0, &parameter));
        SHOW(CALL(sched_setparam, 0, 8));
        SHOW(CALL(sched_setparam, 0, 0));
        SHOW(CALL(sched_getparam, 0, 0));
        SHOW(CALL(sched_setscheduler, 0, 0, 0));
        SHOW(CALL(sched_setscheduler, 99999999, 0, &parameter));
        SHOW(CALL(sched_getscheduler, 99999999));
        SHOW(CALL(sched_getscheduler, -1));
        SHOW(CALL(sched_getparam, 99999999, &parameter)));
    struct timespec time = {9, 9};
    SHOW(CALL(sched_rr_get_interval, 99999999, &time));
    SHOW(CALL(sched_rr_get_interval, 0, 8));
    SHOW(CALL(sched_yield));
}

typedef struct {
    uint32_t size, policy;
    uint64_t flags;
    int32_t nice;
    uint32_t priority;
    uint64_t runtime, deadline, period;
    uint32_t minimum, maximum;
} Attributes;

TEST(scheduler_attributes) {
    Attributes a;
    memset(&a, 0x55, sizeof a);
    SHOW(CALL(sched_getattr, 0, &a, sizeof a, 0));
    say("size %u, policy %u, flags %" PRIu64 ", nice %d, priority %u, %" PRIu64 " %" PRIu64 " %" PRIu64, a.size, a.policy, a.flags,
        a.nice, a.priority, a.runtime, a.deadline, a.period);
    SHOW(CALL(sched_getattr, 0, &a, 47, 0));
    SHOW(CALL(sched_getattr, 0, &a, 48, 0));
    say("size %u", a.size);
    SHOW(CALL(sched_getattr, 0, &a, 5000, 0));
    SHOW(CALL(sched_getattr, 0, &a, 56, 1));
    SHOW(CALL(sched_getattr, 0, 0, 56, 0));
    SHOW(CALL(sched_getattr, 0, 8, 56, 0));
    SHOW(CALL(sched_getattr, -1, &a, 56, 0));
    SHOW(CALL(sched_getattr, 99999999, &a, 56, 0));
    IN_CHILD(
        a = (Attributes){.size = 48, .policy = SCHED_BATCH, .nice = 3};
        SHOW(CALL(sched_setattr, 0, &a, 0));
        SHOW(CALL(sched_getscheduler, 0));
        SHOW(CALL(getpriority, PRIO_PROCESS, 0));
        a = (Attributes){.size = 48, .policy = SCHED_FIFO, .priority = 5};
        SHOW(CALL(sched_setattr, 0, &a, 0));
        a = (Attributes){.size = 48, .policy = SCHED_OTHER, .nice = -5};
        SHOW(CALL(sched_setattr, 0, &a, 0));
        a = (Attributes){.size = 0, .policy = SCHED_OTHER, .nice = 5};
        SHOW(CALL(sched_setattr, 0, &a, 0));
        a = (Attributes){.size = 20, .policy = SCHED_OTHER, .nice = 5};
        SHOW(CALL(sched_setattr, 0, &a, 0));
        SHOW(CALL(sched_setattr, 0, &a, 1));
        SHOW(CALL(sched_setattr, 0, 0, 0));
        SHOW(CALL(sched_setattr, 0, 8, 0)));
}

TEST(processors) {
    unsigned long mask[16];
    memset(mask, 0, sizeof mask);
    SHOW(CALL(sched_getaffinity, 0, 7, mask));
    SHOW(CALL(sched_getaffinity, 0, 9, mask));
    SHOW(CALL(sched_getaffinity, 0, 0, mask));
    SHOW(CALL(sched_getaffinity, 0, 128, 8));
    SHOW(CALL(sched_getaffinity, 99999999, 128, mask));
    SHOW(CALL(sched_getaffinity, 0, 128, mask) >= 8);
    CHECK(mask[0] & 1);
    IN_CHILD(
        mask[0] = 2;
        SHOW(CALL(sched_setaffinity, 0, 8, mask));
        mask[0] = 0;
        MUST(CALL(sched_getaffinity, 0, 128, mask));
        say("%lx", mask[0]);
        unsigned cpu = 9;
        unsigned node = 9;
        SHOW(CALL(getcpu, &cpu, &node, 0));
        say("on %u, node %u", cpu, node);
        IN_CHILD(MUST(CALL(sched_getaffinity, 0, 128, mask)); say("a child: %lx", mask[0]));
        mask[0] = 0;
        SHOW(CALL(sched_setaffinity, 0, 8, mask));
        mask[0] = 1;
        SHOW(CALL(sched_setaffinity, 0, 1, mask));
        MUST(CALL(sched_getaffinity, 0, 128, mask));
        say("%lx", mask[0]);
        SHOW(CALL(sched_setaffinity, 0, 0, mask));
        SHOW(CALL(sched_setaffinity, 0, 8, 8));
        SHOW(CALL(sched_setaffinity, 99999999, 8, mask)));
    SHOW(CALL(getcpu, 0, 0, 0));
    SHOW(CALL(getcpu, 8, 0, 0));
}

TEST(io_priorities) {
    SHOW(CALL(ioprio_get, 1, 0));
    SHOW(CALL(ioprio_get, 1, 99999999));
    SHOW(CALL(ioprio_get, 9, 0));
    IN_CHILD(
        for (int class = 0; class < 5; class++) {
            say("class %d: %s", class, result(CALL(ioprio_set, 1, 0, class << 13)));
            say("class %d, 5: %s", class, result(CALL(ioprio_set, 1, 0, class << 13 | 5)));
            say("now %s", result(CALL(ioprio_get, 1, 0)));
        }
        SHOW(CALL(ioprio_set, 1, 0, 2 << 13 | 8));
        SHOW(CALL(ioprio_set, 9, 0, 0)));
}

// Uses the processor for this long. A busy PC may need much more time for that.
static void work(int milliseconds) {
    struct timespec from;
    struct timespec now;
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &from);
    do clock_gettime(CLOCK_THREAD_CPUTIME_ID, &now);
    while ((now.tv_sec - from.tv_sec) * 1000 + (now.tv_nsec - from.tv_nsec) / 1000000 < milliseconds);
}

static long milliseconds(struct timeval time) { return time.tv_sec * 1000 + time.tv_usec / 1000; }

static bool near(long value, long wanted) { return value >= wanted * 9 / 10 && value <= wanted * 2; }

TEST(usage) {
    struct rusage before, after;
    MUST(getrusage(RUSAGE_SELF, &before));
    work(100);
    sleep_ms(300);
    MUST(getrusage(RUSAGE_SELF, &after));
    long used = milliseconds(after.ru_utime) + milliseconds(after.ru_stime) - milliseconds(before.ru_utime) - milliseconds(before.ru_stime);
    if (!near(used, 100)) say("%ld ms instead of about 100", used);
    CHECK(after.ru_maxrss > 100);
    MUST(getrusage(RUSAGE_CHILDREN, &before));
    pid_t child = fork();
    if (child == 0) { work(100); _exit(0); }
    waitpid(child, NULL, 0);
    MUST(getrusage(RUSAGE_CHILDREN, &after));
    used = milliseconds(after.ru_utime) + milliseconds(after.ru_stime) - milliseconds(before.ru_utime) - milliseconds(before.ru_stime);
    if (!near(used, 100)) say("%ld ms in the child instead of about 100", used);
    struct rusage of_child;
    child = fork();
    if (child == 0) { work(100); _exit(0); }
    MUST(wait4(child, NULL, 0, &of_child));
    used = milliseconds(of_child.ru_utime) + milliseconds(of_child.ru_stime);
    if (!near(used, 100)) say("%ld ms from wait4 instead of about 100", used);
    SHOW(getrusage(RUSAGE_THREAD, &after));
    SHOW(getrusage(5, &after));
    SHOW(CALL(getrusage, RUSAGE_SELF, 8));
}

TEST(clock_ticks) {
    struct tms start, end;
    clock_t from = times(&start);
    work(200);
    clock_t to = times(&end);
    long ticks = sysconf(_SC_CLK_TCK);
    say("%ld ticks per second", ticks);
    if ((to - from) * 1000 / ticks < 180) say("%ld ticks went by", (long)(to - from));
    long used = (end.tms_utime + end.tms_stime - start.tms_utime - start.tms_stime) * 1000 / ticks;
    if (!near(used, 200)) say("%ld ms instead of about 200", used);
    SHOW(CALL(times, 0) != -1);
    SHOW(CALL(times, 8));
}
