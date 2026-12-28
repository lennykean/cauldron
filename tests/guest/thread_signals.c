// Signals in a program with several threads: which one gets them, and whose mask counts.
#include "signals.h"
#include "threads.h"
#include <semaphore.h>

static Gate ready, go;
static pthread_t receiver;
static volatile sig_atomic_t handled;

static void note(UNUSED int number) {
    receiver = pthread_self();
    handled++;
}

static const char *who(pthread_t other) {
    return pthread_equal(receiver, pthread_self()) ? "the first thread" : pthread_equal(receiver, other) ? "the other thread" : "nobody";
}

static void open_gates(void) {
    ready = gate();
    go = gate();
    handled = 0;
}

static void close_gates(void) {
    close_gate(ready);
    close_gate(go);
}

// Waits until it may go on. A signal can come meanwhile.
static void *wait_at_gate(void *unblocked) {
    if (unblocked) unblock((long)unblocked);
    give(ready);
    await(go);
    return NULL;
}

TEST(to_one_thread) {
    open_gates();
    signal(SIGUSR1, note);
    pthread_t thread = start(wait_at_gate, 0);
    await(ready);
    SHOW_ERROR(pthread_kill(thread, 0));
    SHOW_ERROR(pthread_kill(thread, SIGUSR1));
    say("handled: %d", SOON(handled == 1));
    say("by %s", who(thread));
    SHOW_ERROR(pthread_kill(pthread_self(), SIGUSR1));
    say("by %s", who(thread));
    SHOW_ERROR(pthread_kill(thread, 1000));
    give(go);
    join(thread);
    signal(SIGUSR1, SIG_DFL);
    close_gates();
}

static void *say_masks(UNUSED void *nothing) {
    say("the new thread: SIGUSR1 %d, SIGUSR2 %d", is_blocked(SIGUSR1), is_blocked(SIGUSR2));
    block(SIGHUP);
    unblock(SIGUSR1);
    return NULL;
}

TEST(masks) {
    block(SIGUSR1);
    join(start(say_masks, 0));
    say("it has not changed the mask of the first thread: SIGUSR1 %d, SIGHUP %d", is_blocked(SIGUSR1), is_blocked(SIGHUP));
    unblock(SIGUSR1);
}

// What kill() sends goes to any thread that does not block it, and to the first one if it can.
TEST(to_the_process) {
    open_gates();
    signal(SIGUSR1, note);
    pthread_t thread = start(wait_at_gate, 0);
    await(ready);
    kill(getpid(), SIGUSR1);
    say("nobody blocks it: %s", who(thread));
    block(SIGUSR1);
    handled = 0;
    kill(getpid(), SIGUSR1);
    say("handled although the first thread blocks it: %d", SOON(handled == 1));
    say("by %s", who(thread));
    unblock(SIGUSR1);
    give(go);
    join(thread);
    signal(SIGUSR1, SIG_DFL);
    close_gates();
}

static void *look_and_unblock(UNUSED void *nothing) {
    say("the other thread: it is pending %d", is_pending(SIGUSR1));
    unblock(SIGUSR1);
    say("the other thread, after it does not block it any more: pending %d, handled %d", is_pending(SIGUSR1), handled);
    return NULL;
}

TEST(pending_for_the_process) {
    handled = 0;
    signal(SIGUSR1, note);
    block(SIGUSR1);
    kill(getpid(), SIGUSR1);
    say("the first thread: it is pending %d", is_pending(SIGUSR1));
    join(start(look_and_unblock, 0));
    say("the first thread: it is pending %d", is_pending(SIGUSR1));
    unblock(SIGUSR1);
    signal(SIGUSR1, SIG_DFL);
}

static void *look_twice(UNUSED void *nothing) {
    give(ready);
    await(go);
    say("the other thread: it is pending %d", is_pending(SIGUSR1));
    unblock(SIGUSR1);
    say("the other thread has handled it: %d", handled);
    return NULL;
}

TEST(pending_for_a_thread) {
    open_gates();
    signal(SIGUSR1, note);
    block(SIGUSR1);
    pthread_t thread = start(look_twice, 0);
    await(ready);
    SHOW_ERROR(pthread_kill(thread, SIGUSR1));
    say("the first thread: it is pending %d", is_pending(SIGUSR1));
    unblock(SIGUSR1);
    say("the first thread does not get it: %d", handled);
    give(go);
    join(thread);
    signal(SIGUSR1, SIG_DFL);
    close_gates();
}

// A signal that waits for one thread disappears with it.
static void *send_to_itself(UNUSED void *nothing) {
    pthread_kill(pthread_self(), SIGUSR1);
    return (void *)(long)is_pending(SIGUSR1);
}

TEST(pending_when_the_thread_ends) {
    handled = 0;
    signal(SIGUSR1, note);
    block(SIGUSR1);
    say("pending in the thread: %ld", join(start(send_to_itself, 0)));
    say("pending in the first thread: %d", is_pending(SIGUSR1));
    unblock(SIGUSR1);
    say("handled: %d", handled);
    signal(SIGUSR1, SIG_DFL);
}

static void *take_signals(UNUSED void *nothing) {
    sigset_t set = only(SIGHUP);
    sigaddset(&set, SIGUSR1);
    sigaddset(&set, SIGTERM);
    for (;;) {
        int number = 0;
        int error = sigwait(&set, &number);
        if (error) say("sigwait: %s", error_name(error));
        say("  one thread takes %s", signal_name(number));
        give(ready);
        if (number == SIGTERM) return NULL;
    }
}

// Servers often do this: all threads block the signals, and one waits for them.
TEST(thread_that_takes_all) {
    open_gates();
    int numbers[] = {SIGHUP, SIGUSR1, SIGHUP, SIGTERM};
    for (int i = 0; i < COUNT(numbers); i++) block(numbers[i]);
    pthread_t thread = start(take_signals, 0);
    for (int i = 0; i < COUNT(numbers); i++) {
        kill(getpid(), numbers[i]);
        await(ready);
    }
    join(thread);
    for (int i = 0; i < COUNT(numbers); i++) unblock(numbers[i]);
    close_gates();
}

static void *take_one(UNUSED void *nothing) {
    sigset_t set = only(SIGUSR1);
    int number = 0;
    sigwait(&set, &number);
    give(ready);
    return (void *)(long)number;
}

TEST(several_threads_wait) {
    open_gates();
    block(SIGUSR1);
    pthread_t threads[3];
    for (int i = 0; i < 3; i++) threads[i] = start(take_one, 0);
    int right = 0;
    for (int i = 0; i < 3; i++) {
        kill(getpid(), SIGUSR1);
        await(ready);
    }
    for (int i = 0; i < 3; i++) right += join(threads[i]) == SIGUSR1;
    say("each signal has woken one thread: %d", right);
    say("nothing is left: %d", is_pending(SIGUSR1));
    unblock(SIGUSR1);
    close_gates();
}

static void *read_once(void *fd) {
    char byte;
    ssize_t got = read((long)fd, &byte, 1);
    return (void *)(long)(got == -1 ? errno : 0);
}

// Programs use a signal without SA_RESTART to get another thread out of a call.
TEST(interrupting_a_call) {
    handled = 0;
    struct sigaction action = {.sa_handler = note};
    sigaction(SIGUSR1, &action, NULL);
    Gate one = gate(), other = gate();
    pthread_t first = start(read_once, one.wait), second = start(read_once, other.wait);
    // It may not have started to read, so once is not enough.
    void *value;
    while (pthread_tryjoin_np(first, &value) == EBUSY) {
        pthread_kill(first, SIGUSR1);
        sleep_ms(5);
    }
    say("the first call: %s", error_name((long)value));
    say("the second one still waits: %s", error_name(pthread_tryjoin_np(second, &value)));
    give(other);
    say("the second call: %s", error_name(join(second)));
    close_gate(one);
    close_gate(other);
    signal(SIGUSR1, SIG_DFL);
}

static atomic_int counters[4];
static _Thread_local volatile int in_this_thread;
static void count_in_thread(UNUSED int number) { in_this_thread++; }

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static long protected_count;
static void *count_with_mutex(void *index) {
    while (in_this_thread < 300) {
        pthread_mutex_lock(&mutex);
        protected_count++;
        pthread_mutex_unlock(&mutex);
        counters[(long)index]++;
    }
    return (void *)(long)in_this_thread;
}

// Handlers run in all threads at the same time, while they use a mutex.
TEST(many_signals_for_many_threads) {
    signal(SIGUSR1, count_in_thread);
    protected_count = 0;
    pthread_t threads[4];
    for (int i = 0; i < 4; i++) {
        counters[i] = 0;
        threads[i] = start(count_with_mutex, i);
    }
    bool running = true;
    while (running) {
        running = false;
        for (int i = 0; i < 4; i++) {
            void *value;
            if (threads[i] && pthread_tryjoin_np(threads[i], &value) == EBUSY) {
                pthread_kill(threads[i], SIGUSR1);
                running = true;
            } else {
                threads[i] = 0;
            }
        }
        sched_yield();
    }
    long sum = 0;
    for (int i = 0; i < 4; i++) sum += counters[i];
    say("the counter behind the mutex is right: %d", sum == protected_count);
    signal(SIGUSR1, SIG_DFL);
}

static sem_t semaphore;
static void post(UNUSED int number) { sem_post(&semaphore); }
static void *wait_for_semaphore(UNUSED void *nothing) {
    int waits = 0;
    while (waits < 20) if (sem_wait(&semaphore) == 0) waits++;
    return (void *)(long)waits;
}

// sem_post is the way from a handler to a thread.
TEST(semaphore_from_a_handler) {
    sem_init(&semaphore, 0, 0);
    signal(SIGUSR1, post);
    pthread_t thread = start(wait_for_semaphore, 0);
    for (int i = 0; i < 20; i++) pthread_kill(pthread_self(), SIGUSR1);
    say("the thread woke up %ld times", join(thread));
    signal(SIGUSR1, SIG_DFL);
    sem_destroy(&semaphore);
}

static void *own_number(UNUSED void *nothing) { return (void *)(long)gettid(); }

TEST(thread_that_has_ended) {
    pid_t process = getpid(), thread = join(start(own_number, 0));
    say("its number is gone: %d", SOON(syscall(SYS_tgkill, process, thread, 0) == -1));
    SHOW(syscall(SYS_tgkill, process, thread, SIGUSR1));
    SHOW(syscall(SYS_tgkill, process, 0, SIGUSR1));
    SHOW(syscall(SYS_tgkill, 99999999, process, 0));
    SHOW(syscall(SYS_tgkill, process, process, 0));
}

static void *sleep_long(UNUSED void *nothing) {
    for (;;) pause();
    return NULL;
}

static void *send_term(void *thread) {
    pthread_kill((pthread_t)thread, SIGTERM);
    return sleep_long(NULL);
}

// Without a handler, a signal for one thread ends all of them.
TEST(default_action) {
    say("%s", outcome(FORK(pthread_kill(start(sleep_long, 0), SIGTERM); for (;;) pause())));
    say("%s", outcome(FORK(start(send_term, (long)pthread_self()); for (;;) pause())));
}

static atomic_long *progress;
static void *make_progress(UNUSED void *nothing) {
    for (;;) ++*progress;
    return NULL;
}

// SIGSTOP stops all threads, and SIGCONT lets all go on.
TEST(stopping_all_threads) {
    progress = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    pid_t child = FORK(for (int i = 0; i < 3; i++) start(make_progress, 0); for (;;) pause());
    say("they run: %d", SOON(*progress > 0));
    kill(child, SIGSTOP);
    int status;
    waitpid(child, &status, WUNTRACED);
    say("%s", describe(status));
    long before = *progress;
    sleep_ms(50);
    say("no progress: %d", *progress == before);
    kill(child, SIGCONT);
    waitpid(child, &status, WCONTINUED);
    say("%s", describe(status));
    say("they go on: %d", SOON(*progress > before));
    kill(child, SIGKILL);
    say("%s", outcome(child));
    munmap(progress, 4096);
}
