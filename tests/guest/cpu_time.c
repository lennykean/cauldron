// How much time of the CPU a process, a thread and its children have used. Profilers, `time`,
// Postgres and Go's runtime read it. The usual clocks are in clocks.c.
#include "events.h"
#include <sys/times.h>

enum { MILLISECOND = 1000000 };

static int64_t read_clock(clockid_t clock) {
    struct timespec time = {0};
    MUST(clock_gettime(clock, &time));
    return time.tv_sec * 1000000000LL + time.tv_nsec;
}

// Keeps the CPU busy until a clock has gone on by this much. Returns whether it did.
static bool work(clockid_t clock, int milliseconds) {
    int64_t start = read_clock(clock), give_up = now_ms() + 10000;
    while (read_clock(clock) - start < milliseconds * (int64_t)MILLISECOND) {
        if (now_ms() > give_up) return false;
    }
    return true;
}

TEST(process_and_thread) {
    int64_t thread = read_clock(CLOCK_THREAD_CPUTIME_ID);
    say("it goes on while we work: %d", work(CLOCK_PROCESS_CPUTIME_ID, 100));
    say("for the thread as well: %d", read_clock(CLOCK_THREAD_CPUTIME_ID) - thread >= 50 * MILLISECOND);
    int64_t before = read_clock(CLOCK_PROCESS_CPUTIME_ID);
    sleep_ms(300);
    say("it stands still while we sleep: %d", read_clock(CLOCK_PROCESS_CPUTIME_ID) - before < 100 * MILLISECOND);
}

TEST(libc_clock) {
    clock_t start = clock();
    CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 100));
    say("clock: %d", clock() - start >= CLOCKS_PER_SEC / 20);
}

static Gate worked, done;

static void *work_and_wait(void *) {
    CHECK(work(CLOCK_THREAD_CPUTIME_ID, 200));
    give(worked);
    await(done);
    return NULL;
}

TEST(other_threads) {
    worked = gate(), done = gate();
    pthread_t thread;
    int64_t process = read_clock(CLOCK_PROCESS_CPUTIME_ID), own = read_clock(CLOCK_THREAD_CPUTIME_ID);
    CHECK(pthread_create(&thread, NULL, work_and_wait, NULL) == 0);
    clockid_t clock;
    int failed = pthread_getcpuclockid(thread, &clock);
    say("pthread_getcpuclockid: %s", error_name(failed));
    await(worked);
    if (!failed) say("we can see its time: %d", read_clock(clock) >= 200 * MILLISECOND);
    say("the process has worked: %d", read_clock(CLOCK_PROCESS_CPUTIME_ID) - process >= 200 * MILLISECOND);
    say("this thread has not: %d", read_clock(CLOCK_THREAD_CPUTIME_ID) - own < 100 * MILLISECOND);
    give(done);
    pthread_join(thread, NULL);
    close_gate(worked), close_gate(done);
}

TEST(other_processes) {
    clockid_t clock;
    say("own: %s", error_name(clock_getcpuclockid(0, &clock)));
    int64_t other = read_clock(clock);
    say("the same as ours: %d", other <= read_clock(CLOCK_PROCESS_CPUTIME_ID));
    say("missing: %s", error_name(clock_getcpuclockid(4000000, &clock)));
    worked = gate(), done = gate();
    pid_t child = FORK(CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 100)); give(worked); await(done));
    await(worked);
    say("a child: %s", error_name(clock_getcpuclockid(child, &clock)));
    say("it has worked: %d", read_clock(clock) >= 100 * MILLISECOND);
    give(done);
    say("%s", outcome(child));
    struct timespec time;
    say("after its end: %s", result(clock_gettime(clock, &time)));
    close_gate(worked), close_gate(done);
}

static int64_t used(const struct rusage *usage) {
    return (usage->ru_utime.tv_sec + usage->ru_stime.tv_sec) * 1000LL + (usage->ru_utime.tv_usec + usage->ru_stime.tv_usec) / 1000;
}

TEST(rusage_of_ourselves) {
    struct rusage before, after, thread;
    MUST(getrusage(RUSAGE_SELF, &before));
    CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 100));
    MUST(getrusage(RUSAGE_SELF, &after));
    MUST(getrusage(RUSAGE_THREAD, &thread));
    say("the process: %d, this thread: %d", used(&after) - used(&before) >= 50, used(&thread) >= 50);
    say("some memory was used: %d", after.ru_maxrss > 100);
    SHOW(getrusage(5, &after));
}

TEST(rusage_of_children) {
    // What `time` in a shell shows. A child only counts once somebody has waited for it.
    struct rusage before, after, own;
    worked = gate(), done = gate();
    MUST(getrusage(RUSAGE_CHILDREN, &before));
    pid_t child = MUST(fork());
    if (child == 0) {
        // What a grandchild uses counts as well.
        pid_t grandchild = FORK(CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 100)));
        MUST(waitpid(grandchild, NULL, 0));
        give(worked);
        await(done);
        _exit(3);
    }
    await(worked);
    MUST(getrusage(RUSAGE_CHILDREN, &after));
    say("nothing from a child that runs: %d", used(&after) == used(&before));
    give(done);
    int status = -1;
    MUST(wait4(child, &status, 0, &own));
    MUST(getrusage(RUSAGE_CHILDREN, &after));
    say("%s, wait4: %d, all children: %d", describe(status), used(&own) >= 50, used(&after) - used(&before) >= 50);
    close_gate(worked), close_gate(done);
}

TEST(times) {
    say("%ld ticks per second", sysconf(_SC_CLK_TCK));
    struct tms before, after;
    clock_t start = times(&before);
    CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 200));
    clock_t end = times(&after);
    say("times goes on: %d", end - start >= 19);
    say("we have worked: %d", after.tms_utime + after.tms_stime - before.tms_utime - before.tms_stime >= 10);
    pid_t child = FORK(CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 200)));
    say("%s", outcome(child));
    before = after;
    times(&after);
    say("the child has worked: %d", after.tms_cutime + after.tms_cstime - before.tms_cutime - before.tms_cstime >= 10);
}

TEST(in_proc) {
    // What ps and top read: the 14th to 17th number of the line.
    pid_t child = FORK(CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 200)));
    CHECK(!strcmp(outcome(child), "exit 0"));
    CHECK(work(CLOCK_PROCESS_CPUTIME_ID, 200));
    const char *text = strrchr(read_file("/proc/self/stat"), ')');
    long user = 0, system = 0, children_user = 0, children_system = 0;
    int found = text ? sscanf(text, ") %*c %*d %*d %*d %*d %*d %*u %*u %*u %*u %*u %ld %ld %ld %ld",
        &user, &system, &children_user, &children_system) : 0;
    say("numbers: %d, own: %d, of children: %d", found, user + system >= 10, children_user + children_system >= 10);
}

static _Atomic bool enough;

static void *work_until_enough(void *) {
    int64_t give_up = now_ms() + 10000;
    while (!enough && now_ms() < give_up) {}
    return NULL;
}

TEST(sleep_by_cpu_time) {
    // Sleeps until the process has used this much, here through another thread.
    pthread_t thread;
    enough = false;
    int64_t before = read_clock(CLOCK_PROCESS_CPUTIME_ID);
    CHECK(pthread_create(&thread, NULL, work_until_enough, NULL) == 0);
    int failed = clock_nanosleep(CLOCK_PROCESS_CPUTIME_ID, 0, &(struct timespec){0, 50 * MILLISECOND}, NULL);
    int64_t used = read_clock(CLOCK_PROCESS_CPUTIME_ID) - before;
    enough = true;
    pthread_join(thread, NULL);
    say("clock_nanosleep: %s, used by then: %d", error_name(failed), used >= 50 * MILLISECOND);
}
