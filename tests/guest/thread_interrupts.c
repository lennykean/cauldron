// Signals in a process with several threads.
#include "test.h"
#include <pthread.h>
#include <semaphore.h>
#include <stdatomic.h>

static _Atomic int handled, right_thread, on_own_stack;
static _Atomic int stop;
static sem_t ready;
static _Thread_local pthread_t own;
static _Thread_local char *stack;
enum { STACK = 65536 };

static void note(int number UNUSED) {
    char here;
    if (pthread_equal(own, pthread_self())) right_thread++;
    if (stack && &here > stack && &here < stack + STACK) on_own_stack++;
    handled++;
}

static void set(int number, void (*handler)(int), int flags) {
    struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
    MUST(sigaction(number, &action, NULL));
}

static void reset(void) {
    atomic_store(&handled, 0);
    atomic_store(&right_thread, 0);
    atomic_store(&on_own_stack, 0);
    atomic_store(&stop, 0);
    sem_init(&ready, 0, 0);
}

static void *compute(void *unused UNUSED) {
    own = pthread_self();
    sem_post(&ready);
    unsigned long a = 1, b = 0;
    // No calls in here, so a signal has to interrupt the code itself.
    while (!atomic_load_explicit(&stop, memory_order_relaxed)) {
        a = a * 6364136223846793005 + 1;
        b ^= a >> 7;
    }
    return (void *)b;
}

static void *wait_in_kernel(void *unused UNUSED) {
    own = pthread_self();
    sem_post(&ready);
    while (!atomic_load(&stop)) pause();
    return NULL;
}

static void await_ready(int count) {
    while (count > 0) if (sem_wait(&ready) == 0) count--;
}

TEST(to_a_busy_thread) {
    reset();
    set(SIGUSR1, note, SA_RESTART);
    pthread_t threads[3];
    for (int i = 0; i < 3; i++) pthread_create(&threads[i], NULL, compute, NULL);
    await_ready(3);
    for (int round = 1; round <= 20; round++) {
        for (int i = 0; i < 3; i++) pthread_kill(threads[i], SIGUSR1);
        if (!SOON(atomic_load(&handled) == round * 3)) say("round %d: %d", round, atomic_load(&handled));
    }
    atomic_store(&stop, 1);
    for (int i = 0; i < 3; i++) pthread_join(threads[i], NULL);
    say("handled %d, in the right thread %d", atomic_load(&handled), atomic_load(&right_thread));
    signal(SIGUSR1, SIG_DFL);
}

TEST(to_a_waiting_thread) {
    reset();
    set(SIGUSR1, note, 0);
    pthread_t thread;
    pthread_create(&thread, NULL, wait_in_kernel, NULL);
    await_ready(1);
    sleep_ms(20);
    pthread_kill(thread, SIGUSR1);
    say("handled: %d", SOON(atomic_load(&handled) == 1));
    atomic_store(&stop, 1);
    pthread_kill(thread, SIGUSR1);
    pthread_join(thread, NULL);
    say("in the right thread: %d", atomic_load(&right_thread) == atomic_load(&handled));
    signal(SIGUSR1, SIG_DFL);
}

static void *with_blocked(void *unused UNUSED) {
    own = pthread_self();
    sigset_t mask;
    sigemptyset(&mask);
    pthread_sigmask(SIG_SETMASK, NULL, &mask);
    // A new thread has the mask of the one that started it.
    long inherited = sigismember(&mask, SIGUSR1);
    sigdelset(&mask, SIGUSR1);
    pthread_sigmask(SIG_SETMASK, &mask, NULL);
    sem_post(&ready);
    while (!atomic_load(&stop)) sleep_ms(1);
    return (void *)inherited;
}

TEST(to_the_process) {
    // One for the whole process goes to a thread that does not block it.
    reset();
    set(SIGUSR1, note, SA_RESTART);
    sigset_t mask, before;
    sigemptyset(&mask);
    sigaddset(&mask, SIGUSR1);
    pthread_sigmask(SIG_BLOCK, &mask, &before);
    pthread_t thread;
    pthread_create(&thread, NULL, with_blocked, NULL);
    await_ready(1);
    kill(getpid(), SIGUSR1);
    say("handled: %d", SOON(atomic_load(&handled) == 1));
    say("in the other thread: %d", atomic_load(&right_thread) == 1);
    atomic_store(&stop, 1);
    void *inherited;
    pthread_join(thread, &inherited);
    say("the mask was inherited: %ld", (long)inherited);
    // Now nobody can take it, until this thread does.
    kill(getpid(), SIGUSR1);
    say("handled %d", atomic_load(&handled));
    pthread_sigmask(SIG_SETMASK, &before, NULL);
    say("handled %d", atomic_load(&handled));
    signal(SIGUSR1, SIG_DFL);
}

static void *with_stack(void *unused UNUSED) {
    own = pthread_self();
    stack = MUST(mmap(NULL, STACK, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    stack_t before;
    MUST(sigaltstack(NULL, &before));
    long had_none = before.ss_flags == SS_DISABLE;
    MUST(sigaltstack(&(stack_t){.ss_sp = stack, .ss_size = STACK}, NULL));
    raise(SIGUSR1);
    raise(SIGUSR1);
    MUST(sigaltstack(&(stack_t){.ss_flags = SS_DISABLE}, NULL));
    munmap(stack, STACK);
    stack = NULL;
    return (void *)had_none;
}

TEST(own_signal_stacks) {
    reset();
    set(SIGUSR1, note, SA_ONSTACK);
    pthread_t threads[4];
    long had_none = 0;
    for (int i = 0; i < 4; i++) pthread_create(&threads[i], NULL, with_stack, NULL);
    for (int i = 0; i < 4; i++) {
        void *value;
        pthread_join(threads[i], &value);
        had_none += (long)value;
    }
    say("%ld threads began without one, handled %d, %d on the own stack", had_none, atomic_load(&handled), atomic_load(&on_own_stack));
    signal(SIGUSR1, SIG_DFL);
}

static void cleaned(void *what) {
    say("cleaned up %s", (const char *)what);
}

static void *cancel_in_a_call(void *unused UNUSED) {
    pthread_cleanup_push(cleaned, "after a call");
    sem_post(&ready);
    int ends[2];
    MUST(pipe(ends));
    char byte;
    for (;;) (void)!read(ends[0], &byte, 1);
    pthread_cleanup_pop(1);
    return NULL;
}

static void *cancel_anywhere(void *unused UNUSED) {
    pthread_setcanceltype(PTHREAD_CANCEL_ASYNCHRONOUS, NULL);
    pthread_cleanup_push(cleaned, "after computing");
    sem_post(&ready);
    while (!atomic_load_explicit(&stop, memory_order_relaxed)) {}
    pthread_cleanup_pop(1);
    return NULL;
}

TEST(cancel) {
    reset();
    void *(*kinds[])(void *) = {cancel_in_a_call, cancel_anywhere};
    for (int i = 0; i < 2; i++) {
        pthread_t thread;
        void *value;
        pthread_create(&thread, NULL, kinds[i], NULL);
        await_ready(1);
        sleep_ms(20);
        pthread_cancel(thread);
        pthread_join(thread, &value);
        say("cancelled: %d", value == PTHREAD_CANCELED);
    }
}

static void show_fault(int number, siginfo_t *info, void *context UNUSED) {
    say("%s for %p, in the thread that caused it: %d", signal_name(number), info->si_addr, pthread_equal(own, pthread_self()));
    pthread_exit((void *)7);
}

static void *read_nowhere(void *unused UNUSED) {
    own = pthread_self();
    // Nothing is mapped there. glibc's pthread_exit goes back through all functions, so this
    // must not be a jump: it would not know where it is.
    (void)*(volatile char *)0xBFFF0000;
    return NULL;
}

TEST(fault_in_a_thread) {
    struct sigaction action = {.sa_sigaction = show_fault, .sa_flags = SA_SIGINFO};
    MUST(sigaction(SIGSEGV, &action, NULL));
    pthread_t thread;
    void *value;
    pthread_create(&thread, NULL, read_nowhere, NULL);
    pthread_join(thread, &value);
    say("returned %ld", (long)value);
    signal(SIGSEGV, SIG_DFL);
    // Without a handler, all threads end.
    say("%s", outcome(FORK(
        pthread_create(&thread, NULL, read_nowhere, NULL);
        for (;;) pause();)));
}

static void *send_many(void *to) {
    for (int i = 0; i < 300; i++) {
        pthread_kill(*(pthread_t *)to, SIGUSR1);
        sched_yield();
    }
    return NULL;
}

TEST(calls_under_fire) {
    // Signals come all the time, and calls with SA_RESTART never notice.
    reset();
    set(SIGUSR1, note, SA_RESTART);
    int ends[2];
    MUST(pipe(ends));
    pthread_t self_thread = pthread_self(), sender;
    own = self_thread;
    pthread_create(&sender, NULL, send_many, &self_thread);
    int wrong = 0;
    for (int i = 0; i < 1000; i++) {
        int value = i, back = -1;
        wrong += write(ends[1], &value, sizeof value) != sizeof value;
        wrong += read(ends[0], &back, sizeof back) != sizeof back || back != i;
    }
    pthread_join(sender, NULL);
    say("wrong: %d, some were handled: %d", wrong, atomic_load(&handled) > 0);
    close(ends[0]);
    close(ends[1]);
    signal(SIGUSR1, SIG_DFL);
}
