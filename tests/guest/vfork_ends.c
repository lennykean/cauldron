// What can happen to the child of a vfork while it uses the memory of its parent.
// QEMU makes a fork of every vfork.
// wrong in qemu: killed_while_it_waits killed_in_a_computation killed_below_another_one stopped
#include "test.h"
#include <pthread.h>

// The child writes its number here, and another thread of the parent sees it.
static volatile pid_t inside;

static void *send_signal(void *signal) {
    while (!inside) sched_yield();
    sleep_ms(20);
    MUST(kill(inside, (int)(intptr_t)signal));
    return NULL;
}

static pthread_t send_to_child(int signal) {
    pthread_t sender;
    inside = 0;
    pthread_create(&sender, NULL, send_signal, (void *)(intptr_t)signal);
    return sender;
}

static void kill_child(int signal, bool computes) {
    pid_t parent = getpid();
    pthread_t sender = send_to_child(signal);
    pid_t child = vfork();
    if (child == 0) {
        inside = getpid();
        while (computes) {}
        for (;;) pause();
    }
    pthread_join(sender, NULL);
    say("%s, and the parent goes on: %d", outcome(child), child == inside && getpid() == parent);
}

TEST(killed_while_it_waits) {
    kill_child(SIGKILL, false);
    kill_child(SIGTERM, false);
}

TEST(killed_in_a_computation) {
    kill_child(SIGKILL, true);
    kill_child(SIGTERM, true);
}

TEST(killed_below_another_one) {
    static const char *volatile end;
    pthread_t sender = send_to_child(SIGKILL);
    pid_t child = vfork();
    if (child == 0) {
        pid_t grandchild = vfork();
        if (grandchild == 0) {
            inside = getpid();
            for (;;) pause();
        }
        end = outcome(grandchild);
        say("grandchild: %s", end);
        _exit(4);
    }
    pthread_join(sender, NULL);
    say("child: %s", outcome(child));
}

TEST(makes_a_mistake) {
    pid_t child = vfork();
    if (child == 0) {
        *(volatile int *)0x123456789000 = 1; // Nothing is there.
        _exit(0);
    }
    say("%s", outcome(child));
}

// The thread that called vfork waits, but another one can wait for the child.
static void *watch(UNUSED void *nothing) {
    int status;
    while (!inside) sched_yield();
    pid_t child = inside;
    MUST(kill(child, SIGSTOP));
    MUST(waitpid(child, &status, WUNTRACED));
    say("%s", describe(status));
    MUST(kill(child, SIGCONT));
    MUST(waitpid(child, &status, WCONTINUED));
    say("%s", describe(status));
    MUST(kill(child, SIGKILL));
    return NULL;
}

TEST(stopped) {
    pthread_t watcher;
    inside = 0;
    pthread_create(&watcher, NULL, watch, NULL);
    pid_t child = vfork();
    if (child == 0) {
        inside = getpid();
        for (;;) pause();
    }
    pthread_join(watcher, NULL);
    say("%s", outcome(child));
}

static volatile int handled;
static void handle(UNUSED int signal) { handled++; }

// The handler does not ask for it, but a call that creates a process always goes on.
TEST(never_interrupted) {
    struct sigaction action = {.sa_handler = handle};
    sigaction(SIGUSR1, &action, NULL);
    pid_t parent = getpid();
    pid_t sender = FORK(for (;;) kill(parent, SIGUSR1););
    CHECK(SOON(handled > 0));
    int failed = 0;
    for (int i = 0; i < 100; i++) {
        pid_t child = i % 2 ? vfork() : fork();
        if (child == 0) _exit(3);
        if (child == -1) failed++;
        else CHECK(!strcmp(outcome(child), "exit 3"));
    }
    kill(sender, SIGKILL);
    say("%s", outcome(sender));
    say("failed: %d, signals have arrived: %d", failed, handled > 10);
    signal(SIGUSR1, SIG_DFL);
}
