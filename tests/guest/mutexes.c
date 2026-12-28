// Mutexes and spin locks of all kinds, and what happens when their owner ends.
// QEMU does not tell anybody about owners that have ended.
// wrong in qemu: owner_thread_ends owner_process_ends owner_starts_another_program owner_is_killed_while_somebody_waits
#include "threads.h"

static pthread_mutex_t mutex;
static Gate ready, go;

static void create(int kind) {
    pthread_mutexattr_t attributes;
    pthread_mutexattr_init(&attributes);
    pthread_mutexattr_settype(&attributes, kind);
    pthread_mutex_init(&mutex, &attributes);
    pthread_mutexattr_destroy(&attributes);
}

static void *try_lock(UNUSED void *nothing) {
    int error = pthread_mutex_trylock(&mutex);
    if (!error) pthread_mutex_unlock(&mutex);
    return (void *)(long)error;
}

static const char *in_another_thread(void) { return error_name(join(start(try_lock, 0))); }

TEST(normal) {
    create(PTHREAD_MUTEX_NORMAL);
    SHOW_ERROR(pthread_mutex_lock(&mutex));
    SHOW_ERROR(pthread_mutex_trylock(&mutex));
    say("another thread: %s", in_another_thread());
    SHOW_ERROR(pthread_mutex_unlock(&mutex));
    say("another thread: %s", in_another_thread());
    SHOW_ERROR(pthread_mutex_destroy(&mutex));
}

TEST(recursive) {
    create(PTHREAD_MUTEX_RECURSIVE);
    SHOW_ERROR(pthread_mutex_lock(&mutex));
    SHOW_ERROR(pthread_mutex_lock(&mutex));
    SHOW_ERROR(pthread_mutex_trylock(&mutex));
    say("another thread: %s", in_another_thread());
    pthread_mutex_unlock(&mutex);
    pthread_mutex_unlock(&mutex);
    say("unlocked twice of three times: %s", in_another_thread());
    pthread_mutex_unlock(&mutex);
    say("unlocked: %s", in_another_thread());
    pthread_mutex_destroy(&mutex);
}

static void *unlock(UNUSED void *nothing) { return (void *)(long)pthread_mutex_unlock(&mutex); }

TEST(error_checking) {
    create(PTHREAD_MUTEX_ERRORCHECK);
    SHOW_ERROR(pthread_mutex_unlock(&mutex));
    SHOW_ERROR(pthread_mutex_lock(&mutex));
    SHOW_ERROR(pthread_mutex_lock(&mutex));
    SHOW_ERROR(pthread_mutex_trylock(&mutex));
    say("another thread wants to unlock it: %s", error_name(join(start(unlock, 0))));
    SHOW_ERROR(pthread_mutex_unlock(&mutex));
    pthread_mutex_destroy(&mutex);
}

static long count;
static void *add_many(UNUSED void *nothing) {
    for (int i = 0; i < 20000; i++) {
        pthread_mutex_lock(&mutex);
        count++;
        pthread_mutex_unlock(&mutex);
    }
    return NULL;
}

static void run_in_4_threads(ThreadFunction *function) {
    count = 0;
    pthread_t threads[4];
    for (int i = 0; i < 4; i++) threads[i] = start(function, 0);
    for (int i = 0; i < 4; i++) join(threads[i]);
    say("%ld", count);
}

TEST(four_threads_count) {
    create(PTHREAD_MUTEX_NORMAL);
    run_in_4_threads(add_many);
    pthread_mutex_destroy(&mutex);
}

// Leaves the processor while it has the lock, so that the others really have to wait.
static void *add_slowly(UNUSED void *nothing) {
    for (int i = 0; i < 200; i++) {
        pthread_mutex_lock(&mutex);
        long before = count;
        sched_yield();
        count = before + 1;
        pthread_mutex_unlock(&mutex);
    }
    return NULL;
}

TEST(four_threads_wait) {
    create(PTHREAD_MUTEX_NORMAL);
    run_in_4_threads(add_slowly);
    pthread_mutex_destroy(&mutex);
}

static void *add_atomically(UNUSED void *nothing) {
    for (int i = 0; i < 100000; i++) __atomic_fetch_add(&count, 1, __ATOMIC_RELAXED);
    return NULL;
}

static void *add_with_compare(UNUSED void *nothing) {
    for (int i = 0; i < 20000; i++) {
        long before = __atomic_load_n(&count, __ATOMIC_RELAXED);
        while (!__atomic_compare_exchange_n(&count, &before, before + 1, true, __ATOMIC_ACQ_REL, __ATOMIC_RELAXED)) {}
    }
    return NULL;
}

TEST(atomic_counters) {
    run_in_4_threads(add_atomically);
    run_in_4_threads(add_with_compare);
}

static pthread_spinlock_t spin;
static void *add_with_spin_lock(UNUSED void *nothing) {
    for (int i = 0; i < 5000; i++) {
        pthread_spin_lock(&spin);
        count++;
        pthread_spin_unlock(&spin);
    }
    return NULL;
}

TEST(spin_locks) {
    pthread_spin_init(&spin, PTHREAD_PROCESS_PRIVATE);
    SHOW_ERROR(pthread_spin_lock(&spin));
    SHOW_ERROR(pthread_spin_trylock(&spin));
    SHOW_ERROR(pthread_spin_unlock(&spin));
    run_in_4_threads(add_with_spin_lock);
    pthread_spin_destroy(&spin);
}

static void *hold(UNUSED void *nothing) {
    pthread_mutex_lock(&mutex);
    give(ready);
    await(go);
    return (void *)(long)pthread_mutex_unlock(&mutex);
}

TEST(waiting_with_a_limit) {
    create(PTHREAD_MUTEX_NORMAL);
    ready = gate();
    go = gate();
    pthread_t holder = start(hold, 0);
    await(ready);
    int64_t begin = now_ms();
    struct timespec limit = from_now(CLOCK_REALTIME, 50);
    SHOW_ERROR(pthread_mutex_timedlock(&mutex, &limit));
    say("it waited long enough: %d", now_ms() - begin >= 49);
    SHOW_ERROR(pthread_mutex_timedlock(&mutex, &limit));
    give(go);
    limit = from_now(CLOCK_REALTIME, 15000);
    SHOW_ERROR(pthread_mutex_timedlock(&mutex, &limit));
    pthread_mutex_unlock(&mutex);
    join(holder);
    pthread_mutex_destroy(&mutex);
    close_gate(ready);
    close_gate(go);
}

// A mutex of this kind says when its owner has ended without unlocking it.
static pthread_mutex_t *shared;
static void create_shared(int robust) {
    shared = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    pthread_mutexattr_t attributes;
    pthread_mutexattr_init(&attributes);
    pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED);
    pthread_mutexattr_setrobust(&attributes, robust);
    int error = pthread_mutex_init(shared, &attributes);
    if (error) say("pthread_mutex_init: %s", error_name(error));
    pthread_mutexattr_destroy(&attributes);
}

static void *lock_and_end(UNUSED void *nothing) { return (void *)(long)pthread_mutex_lock(shared); }

TEST(owner_thread_ends) {
    create_shared(PTHREAD_MUTEX_ROBUST);
    say("the owner: %s", error_name(join(start(lock_and_end, 0))));
    SHOW_ERROR(pthread_mutex_lock(shared));
    SHOW_ERROR(pthread_mutex_consistent(shared));
    SHOW_ERROR(pthread_mutex_unlock(shared));
    say("after the repair:");
    SHOW_ERROR(pthread_mutex_lock(shared));
    SHOW_ERROR(pthread_mutex_unlock(shared));
    say("the next owner: %s", error_name(join(start(lock_and_end, 0))));
    SHOW_ERROR(pthread_mutex_trylock(shared));
    say("without a repair:");
    SHOW_ERROR(pthread_mutex_unlock(shared));
    SHOW_ERROR(pthread_mutex_lock(shared));
    munmap(shared, 4096);
}

TEST(owner_process_ends) {
    create_shared(PTHREAD_MUTEX_ROBUST);
    say("exit: %s", outcome(FORK(pthread_mutex_lock(shared))));
    SHOW_ERROR(pthread_mutex_lock(shared));
    pthread_mutex_consistent(shared);
    pthread_mutex_unlock(shared);
    say("killed: %s", outcome(FORK(pthread_mutex_lock(shared); kill(getpid(), SIGKILL); pause())));
    SHOW_ERROR(pthread_mutex_lock(shared));
    pthread_mutex_consistent(shared);
    pthread_mutex_unlock(shared);
    munmap(shared, 4096);
}

ROLE(nothing) { return 6; }

TEST(owner_starts_another_program) {
    create_shared(PTHREAD_MUTEX_ROBUST);
    say("%s", outcome(FORK(pthread_mutex_lock(shared); execl(self, self, "@nothing", NULL))));
    SHOW_ERROR(pthread_mutex_lock(shared));
    pthread_mutex_consistent(shared);
    pthread_mutex_unlock(shared);
    munmap(shared, 4096);
}

// Another process already waits when the owner is killed.
TEST(owner_is_killed_while_somebody_waits) {
    create_shared(PTHREAD_MUTEX_ROBUST);
    ready = gate();
    pid_t owner = FORK(pthread_mutex_lock(shared); give(ready); for (;;) pause());
    await(ready);
    pid_t waiting = FORK(alarm(15); give(ready); _exit(pthread_mutex_lock(shared) == EOWNERDEAD ? 5 : 6));
    await(ready);
    sleep_ms(20);
    kill(owner, SIGKILL);
    say("the owner: %s", outcome(owner));
    say("the one that waits gets EOWNERDEAD: %d", !strcmp(outcome(waiting), "exit 5"));
    close_gate(ready);
    munmap(shared, 4096);
}

TEST(shared_between_processes) {
    create_shared(PTHREAD_MUTEX_STALLED);
    long *number = (long *)(shared + 1);
    pid_t children[3];
    for (int i = 0; i < COUNT(children); i++) {
        children[i] = FORK(
            for (int j = 0; j < 1000; j++) {
                pthread_mutex_lock(shared);
                long before = *number;
                if (j % 100 == 0) sched_yield();
                *number = before + 1;
                pthread_mutex_unlock(shared);
            }
        );
    }
    for (int i = 0; i < COUNT(children); i++) say("%s", outcome(children[i]));
    say("%ld", *number);
    munmap(shared, 4096);
}

TEST(priority_inheritance) {
    pthread_mutexattr_t attributes;
    pthread_mutexattr_init(&attributes);
    SHOW_ERROR(pthread_mutexattr_setprotocol(&attributes, PTHREAD_PRIO_INHERIT));
    pthread_mutex_init(&mutex, &attributes);
    pthread_mutexattr_destroy(&attributes);
    SHOW_ERROR(pthread_mutex_lock(&mutex));
    say("another thread: %s", in_another_thread());
    SHOW_ERROR(pthread_mutex_unlock(&mutex));
    run_in_4_threads(add_slowly);
    pthread_mutex_destroy(&mutex);
}
