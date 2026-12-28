// prctl and personality: everything that a process can set about itself.
// wrong in qemu: numbers
#include "test.h"
#include <sys/prctl.h>
#include <sys/personality.h>
#include <pthread.h>

#define CALL(name, ...) syscall(SYS_##name __VA_OPT__(,) __VA_ARGS__)
#define IN_CHILD(...) do { pid_t child = fork(); if (child == 0) { __VA_ARGS__; _exit(0); } say("%s", outcome(child)); } while (0)

static const char *name(void) {
    static char text[32];
    memset(text, 'x', sizeof text);
    MUST(prctl(PR_GET_NAME, text));
    return text;
}

static void *other_thread(void *shared) {
    say("a new thread is called %s", name());
    MUST(prctl(PR_SET_NAME, "other"));
    say("now %s", name());
    return shared;
}

ROLE(name) {
    say("after exec: %s", name());
    return 0;
}

TEST(names) {
    char text[16];
    memset(text, 'x', 16);
    say("%s", name());
    SHOW(prctl(PR_SET_NAME, "short"));
    say("%s", name());
    SHOW(prctl(PR_SET_NAME, "longer than fifteen"));
    say("%s", name());
    pthread_t thread;
    pthread_create(&thread, NULL, other_thread, NULL);
    pthread_join(thread, NULL);
    say("still %s", name());
    SHOW(prctl(PR_SET_NAME, 8));
    SHOW(prctl(PR_GET_NAME, 8));
    SHOW(prctl(PR_SET_NAME, ""));
    say("[%s]", name());
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        execl(self, "anything", "@name", NULL);
        _exit(9);
    }
    outcome(child);
    MUST(prctl(PR_SET_NAME, "prctl"));
}

// All numbers with plain arguments, in a child each, so that they do not disturb each other.
static void try(int option, unsigned long a, unsigned long b, unsigned long c, unsigned long d) {
    pid_t child = fork();
    if (child == 0) {
        long value = CALL(prctl, option, a, b, c, d);
        say("prctl(%d, %ld, %ld, %ld, %ld) = %s", option, a, b, c, d, result(value));
        _exit(0);
    }
    outcome(child);
}

TEST(numbers) {
    // Some numbers are about the processor, so real PCs differ: 5, 6, 9 to 12, 19, 20, 25, 26,
    // 33, 34, 43 to 46, 50 to 56, 60 to 64.
    static const int options[] = {0, 1, 2, 3, 4, 7, 8, 13, 14, 17, 18, 21, 22, 23, 24, 27, 28, 29, 30, 31, 32, 35, 36, 37,
                                  38, 39, 41, 42, 47, 48, 49, 57, 58, 59, 65, 66, 67, 68, 69, 70, 100, -1};
    for (int i = 0; i < COUNT(options); i++) {
        // These two write to an address.
        bool writes = options[i] == 2 || options[i] == 37;
        if (!writes) try(options[i], 0, 0, 0, 0);
        try(options[i], 1, 0, 0, 0);
        if (options[i] != 22 && options[i] != 31 && options[i] != 32) try(options[i], 2, 0, 0, 0);
        try(options[i], 1, 1, 0, 0);
        try(options[i], -1, 0, 0, 0);
    }
}

TEST(no_new_privileges) {
    SHOW(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0));
    IN_CHILD(
        SHOW(prctl(PR_SET_NO_NEW_PRIVS, 0, 0, 0, 0));
        SHOW(prctl(PR_SET_NO_NEW_PRIVS, 1, 1, 0, 0));
        SHOW(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
        SHOW(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0));
        SHOW(prctl(PR_SET_NO_NEW_PRIVS, 0, 0, 0, 0));
        IN_CHILD(SHOW(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0))));
    SHOW(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0));
}

TEST(dumpable) {
    SHOW(prctl(PR_GET_DUMPABLE, 0, 0, 0, 0));
    IN_CHILD(
        SHOW(prctl(PR_SET_DUMPABLE, 0, 0, 0, 0));
        SHOW(prctl(PR_GET_DUMPABLE, 0, 0, 0, 0));
        SHOW(prctl(PR_SET_DUMPABLE, 1, 0, 0, 0));
        SHOW(prctl(PR_SET_DUMPABLE, 2, 0, 0, 0));
        // Another user makes the process private.
        SHOW(setresuid(5, 5, 5));
        SHOW(prctl(PR_GET_DUMPABLE, 0, 0, 0, 0)));
}

static volatile sig_atomic_t got;
static void take(int number) { got = number; }

TEST(parent_death) {
    int signal_number = 77;
    SHOW(prctl(PR_GET_PDEATHSIG, &signal_number));
    say("%d", signal_number);
    SHOW(prctl(PR_SET_PDEATHSIG, 65));
    SHOW(prctl(PR_SET_PDEATHSIG, -1));
    SHOW(prctl(PR_GET_PDEATHSIG, 8));
    Gate ready = gate();
    Gate done = gate();
    pid_t parent = fork();
    if (parent == 0) {
        if (fork() == 0) {
            signal(SIGUSR1, take);
            MUST(prctl(PR_SET_PDEATHSIG, SIGUSR1));
            MUST(prctl(PR_GET_PDEATHSIG, &signal_number));
            say("set to %s", signal_name(signal_number));
            if (fork() == 0) {
                MUST(prctl(PR_GET_PDEATHSIG, &signal_number));
                say("a child has %s", signal_name(signal_number));
                _exit(0);
            }
            wait(NULL);
            give(ready);
            CHECK(SOON(got == SIGUSR1));
            say("got %s", signal_name(got));
            give(done);
            _exit(0);
        }
        await(ready);
        _exit(0);
    }
    outcome(parent);
    await(done);
    // As process 1, this program is the parent of the orphan now.
    if (getpid() == 1) wait(NULL);
    close_gate(ready);
    close_gate(done);
}

TEST(subreaper) {
    int value = 77;
    SHOW(prctl(PR_GET_CHILD_SUBREAPER, &value));
    say("%d", value);
    SHOW(prctl(PR_SET_CHILD_SUBREAPER, 1));
    MUST(prctl(PR_GET_CHILD_SUBREAPER, &value));
    say("%d", value);
    Gate orphaned = gate();
    int told[2];
    MUST(pipe(told));
    pid_t middle = fork();
    if (middle == 0) {
        MUST(prctl(PR_GET_CHILD_SUBREAPER, &value));
        say("a child has %d", value);
        if (fork() == 0) {
            pid_t before = getppid();
            give(orphaned);
            SOON(getppid() != before);
            pid_t now = getppid();
            write(told[1], &now, sizeof now);
            _exit(7);
        }
        await(orphaned);
        _exit(0);
    }
    waitpid(middle, NULL, 0);
    pid_t adopted_by = 0;
    read(told[0], &adopted_by, sizeof adopted_by);
    say("the orphan's parent is %s", adopted_by == getpid() ? "this process" : adopted_by == 1 ? "process 1" : "somebody else");
    int status = 0;
    if (adopted_by == getpid()) {
        SHOW(wait(&status) > 0);
        say("%s", describe(status));
    }
    MUST(prctl(PR_SET_CHILD_SUBREAPER, 0));
    close(told[0]);
    close(told[1]);
    close_gate(orphaned);
}

TEST(timer_slack) {
    IN_CHILD(
        SHOW(prctl(PR_GET_TIMERSLACK));
        SHOW(prctl(PR_SET_TIMERSLACK, 1000));
        SHOW(prctl(PR_GET_TIMERSLACK));
        IN_CHILD(SHOW(prctl(PR_GET_TIMERSLACK)); SHOW(prctl(PR_SET_TIMERSLACK, 0)); SHOW(prctl(PR_GET_TIMERSLACK))));
}

TEST(personalities) {
    SHOW(personality(0xffffffff));
    // Docker only lets five values through. We also allow ADDR_NO_RANDOMIZE, see forbidden.c.
    static const unsigned long values[] = {0, 8, 0x20000, 0x20008, 1, 0x0020000 | 0x0400000, 0x1ffffffffL};
    for (int i = 0; i < COUNT(values); i++) {
#ifndef __aarch64__
        // This depends on the processor. The one that QEMU runs on has no 32-bit programs.
        if (values[i] & PER_LINUX32) continue;
#endif
        IN_CHILD(
            say("personality(%#lx) = %s", values[i], result(CALL(personality, values[i])));
            SHOW(personality(0xffffffff)));
    }
}

#include <sys/utsname.h>
TEST(linux32) {
    // Many processors for arm64 have no 32-bit programs, and refuse this.
    IN_CHILD(
        struct utsname names;
        bool is_possible = personality(PER_LINUX32) >= 0;
        MUST(uname(&names));
        CHECK(is_possible == (!strcmp(names.machine, "armv8l") || !strcmp(names.machine, "i686"))));
}
