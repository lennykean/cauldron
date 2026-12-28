// fork from everywhere, and what a child inherits. For its memory, see fork_memory.c.
#include "registers.h"
#include <pthread.h>
#include <stdatomic.h>

// Every level has values on the stack, which have to be there when it returns.
__attribute__((noinline)) static int dig(int depth, volatile pid_t *forked) {
    volatile int values[64];
    for (int i = 0; i < COUNT(values); i++) values[i] = depth * i;
    int wrong = 0;
    if (depth == 0) *forked = MUST(fork());
    else wrong = dig(depth - 1, forked);
    for (int i = 0; i < COUNT(values); i++) wrong += values[i] != depth * i;
    return wrong;
}

TEST(deep_recursion) {
    volatile pid_t child = -1;
    int wrong = dig(2000, &child);
    if (child == 0) {
        say("child: back from 2000 levels, %d wrong values", wrong);
        _exit(3);
    }
    say("%s", outcome(child));
    say("parent: back from 2000 levels, %d wrong values", wrong);
}

static atomic_bool stop;
static atomic_long counter;
static void *count(UNUSED void *nothing) { while (!stop) counter++; return NULL; }
static void *add_seven(UNUSED void *nothing) { counter += 7; return NULL; }

static _Thread_local int own_value = 1;

static void *fork_in_thread(UNUSED void *nothing) {
    int on_stack = 6;
    own_value = 5;
    pid_t child = FORK(
        say("it has its thread-local value %d and its stack %d", own_value, on_stack);
        say("it is the main thread now: %d", gettid() == getpid());
        long before = counter;
        sleep_ms(30);
        say("the thread that was counting is gone: %d", counter == before);
        pthread_t thread;
        MUST(-pthread_create(&thread, NULL, add_seven, NULL));
        pthread_join(thread, NULL);
        say("it can start new threads: %ld", counter - before);
        _exit(4);
    );
    say("%s", outcome(child));
    return NULL;
}

TEST(from_thread) {
    stop = false;
    pthread_t counting, forking;
    pthread_create(&counting, NULL, count, NULL);
    pthread_create(&forking, NULL, fork_in_thread, NULL);
    pthread_join(forking, NULL);
    long before = counter;
    say("in the parent, the other thread goes on: %d", SOON(counter != before));
    stop = true;
    pthread_join(counting, NULL);
}

static void *fork_and_return(void *child) {
    *(pid_t *)child = fork();
    return NULL;
}

TEST(thread_returns) {
    pid_t child;
    pthread_t thread;
    pthread_create(&thread, NULL, fork_and_return, &child);
    pthread_join(thread, NULL);
    say("a child whose only thread returns: %s", outcome(child));
}

static void *fork_often(void *number) {
    long right = 0;
    for (int i = 0; i < 10; i++) {
        int code = 100 + (long)number * 10 + i, status = 0;
        pid_t child = FORK(_exit(code));
        if (waitpid(child, &status, 0) == child && WEXITSTATUS(status) == code) right++;
    }
    return (void *)right;
}

TEST(from_many_threads) {
    pthread_t threads[4];
    long right = 0;
    for (long i = 0; i < 4; i++) pthread_create(&threads[i], NULL, fork_often, (void *)i);
    for (int i = 0; i < 4; i++) {
        void *result;
        pthread_join(threads[i], &result);
        right += (long)result;
    }
    say("4 threads started 10 children each: %ld are right", right);
}

static volatile pid_t forked;
static void fork_in_handler(UNUSED int number) { forked = fork(); }

static bool is_blocked(int number) {
    sigset_t blocked;
    sigprocmask(SIG_BLOCK, NULL, &blocked);
    return sigismember(&blocked, number);
}

TEST(from_handler) {
    forked = -1;
    signal(SIGUSR1, fork_in_handler);
    kill(getpid(), SIGUSR1);
    if (forked == 0) {
        say("child: back from the handler, the signal is blocked %d", is_blocked(SIGUSR1));
        kill(getpid(), SIGUSR1);
        if (forked == 0) _exit(6);
        say("the child can do the same: %s", outcome(forked));
        _exit(5);
    }
    say("%s", outcome(forked));
    say("parent: back from the handler, the signal is blocked %d", is_blocked(SIGUSR1));
    signal(SIGUSR1, SIG_DFL);
}

static volatile uint64_t seed = 1;

// Mixes numbers for a while. The result is always the same.
__attribute__((noinline)) static uint64_t compute(void) {
    uint64_t a = seed, b = 2, c = 3;
    double d = 1;
    for (int i = 0; i < 200000; i++) {
        a = a * 6364136223846793005 + b;
        b ^= a >> 13;
        c += b << 7 | b >> 57;
        d = d * 0.75 + (double)(c & 1023);
    }
    return a ^ c ^ (uint64_t)(d * 1000);
}

TEST(from_handler_in_a_computation) {
    uint64_t right = compute();
    int wrong = 0;
    signal(SIGALRM, fork_in_handler);
    for (int round = 0; round < 5; round++) {
        forked = -1;
        struct itimerval soon = {.it_value.tv_usec = 1000};
        setitimer(ITIMER_REAL, &soon, NULL);
        bool same = true;
        do same &= compute() == right;
        while (forked == -1);
        if (forked == 0) _exit(same ? 1 : 2);
        const char *ended = outcome(forked);
        if (strcmp(ended, "exit 1") || !same) wrong++;
    }
    say("a timer forked 5 times during a computation, wrong results: %d", wrong);
    signal(SIGALRM, SIG_DFL);
}

TEST(registers) {
    int general, vector;
#ifdef __aarch64__
    pid_t child = call_and_compare(SYS_clone, SIGCHLD, 0, &general, &vector);
#else
    pid_t child = call_and_compare(SYS_fork, 0, 0, &general, &vector);
#endif
    if (child > 0) say("%s", outcome(child));
    say("%s: %d general registers and %d vector registers have changed", child ? "parent" : "child", general, vector);
    if (child == 0) _exit(0);
}

static void first_prepare(void) { say("prepare 1"); }
static void first_parent(void) { say("parent 1"); }
static void first_child(void) { say("child 1"); }
static void second_prepare(void) { say("prepare 2"); }
static void second_parent(void) { say("parent 2"); }
static void second_child(void) { say("child 2"); }

TEST(atfork) {
    // The handlers cannot be removed, so they belong to a child.
    pid_t child = FORK(
        pthread_atfork(first_prepare, NULL, first_child);
        pthread_atfork(second_prepare, NULL, second_child);
        say("%s", outcome(FORK(say("child"))));
    );
    say("%s", outcome(child));
    child = FORK(
        pthread_atfork(NULL, first_parent, NULL);
        pthread_atfork(NULL, second_parent, NULL);
        Gate go = gate();
        pid_t grandchild = FORK(await(go); say("child"));
        give(go);
        say("%s", outcome(grandchild));
    );
    say("%s", outcome(child));
}

struct Value { struct Value *next; int number; };

TEST(generations) {
    struct Value *values = NULL;
    for (int generation = 0; generation < 30; generation++) {
        struct Value *value = malloc(sizeof *value);
        *value = (struct Value){values, generation};
        values = value;
        pid_t child = MUST(fork());
        if (child != 0) {
            // Everybody but the first one passes on what the next one says.
            int status = 0;
            MUST(waitpid(child, &status, 0));
            if (generation > 0) _exit(WEXITSTATUS(status));
            say("the last of 30 generations got a list with the sum %d", WEXITSTATUS(status));
            free(value);
            return;
        }
    }
    int sum = 0;
    for (struct Value *value = values; value; value = value->next) sum += value->number;
    _exit(sum == 29 * 30 / 2 ? 30 : 0);
}

TEST(one_after_another) {
    int right = 0;
    for (int i = 0; i < 100; i++) {
        int status = 0;
        pid_t child = FORK(_exit(i));
        right += waitpid(child, &status, 0) == child && WEXITSTATUS(status) == i;
    }
    say("%d of 100 children are right", right);
}

static void say_signal(int number) { say("got %s", signal_name(number)); }

TEST(signals) {
    signal(SIGUSR1, say_signal);
    signal(SIGUSR2, SIG_IGN);
    sigset_t set, before, pending;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    sigprocmask(SIG_BLOCK, &set, &before);
    kill(getpid(), SIGUSR1);
    alarm(15);
    pid_t child = FORK(
        sigpending(&pending);
        say("child: blocked %d, pending %d, alarm %u", is_blocked(SIGUSR1), sigismember(&pending, SIGUSR1), alarm(0));
        kill(getpid(), SIGUSR2);
        kill(getpid(), SIGUSR1);
        say("unblocking");
        sigprocmask(SIG_SETMASK, &before, NULL);
    );
    say("%s", outcome(child));
    sigpending(&pending);
    say("parent: blocked %d, pending %d, alarm %d", is_blocked(SIGUSR1), sigismember(&pending, SIGUSR1), alarm(20) > 0);
    sigprocmask(SIG_SETMASK, &before, NULL);
    signal(SIGUSR1, SIG_DFL);
    signal(SIGUSR2, SIG_DFL);
}
