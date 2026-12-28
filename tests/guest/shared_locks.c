// What processes use to wait for each other in shared memory: the mutexes, conditions,
// barriers and semaphores of the C library, and the futex behind them.
// In QEMU, nobody hears that the owner of a robust mutex has ended.
// wrong in qemu: robust_mutex
#include "events.h"
#include "tools.h"
#include <linux/futex.h>
#include <pthread.h>
#include <semaphore.h>

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE, PROCESSES = 4 };

static void *share(int fd) {
    return MUST(mmap(NULL, PAGE, RW, MAP_SHARED | (fd == -1 ? MAP_ANONYMOUS : 0), fd, 0));
}

static struct timespec in_ms(clockid_t clock, int milliseconds) {
    struct timespec time;
    clock_gettime(clock, &time);
    time.tv_nsec += milliseconds % 1000 * 1000000L;
    time.tv_sec += milliseconds / 1000 + time.tv_nsec / 1000000000;
    time.tv_nsec %= 1000000000;
    return time;
}

static void make_mutex(pthread_mutex_t *mutex, bool robust) {
    pthread_mutexattr_t attributes;
    pthread_mutexattr_init(&attributes);
    pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED);
    if (robust) pthread_mutexattr_setrobust(&attributes, PTHREAD_MUTEX_ROBUST);
    int error = pthread_mutex_init(mutex, &attributes);
    if (error) say("pthread_mutex_init: %s", error_name(error));
}

static void make_condition(pthread_cond_t *condition) {
    pthread_condattr_t attributes;
    pthread_condattr_init(&attributes);
    pthread_condattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED);
    int error = pthread_cond_init(condition, &attributes);
    if (error) say("pthread_cond_init: %s", error_name(error));
}

TEST(semaphore) {
    struct { sem_t first, second; int data; } *shared = share(-1);
    int value = -1;
    SHOW(sem_init(&shared->first, 1, 1));
    MUST(sem_init(&shared->second, 1, 0));
    SHOW(sem_wait(&shared->first));
    SHOW(sem_trywait(&shared->first));
    pid_t child = CHILD(
        MUST(sem_wait(&shared->first));
        say("child: %d", shared->data);
        shared->data = 2;
        MUST(sem_post(&shared->second)));
    shared->data = 1;
    MUST(sem_post(&shared->first));
    MUST(sem_wait(&shared->second));
    say("parent: %d", shared->data);
    say("%s", outcome(child));
    MUST(sem_getvalue(&shared->first, &value));
    say("value %d", value);
    struct timespec soon = in_ms(CLOCK_REALTIME, 30);
    SHOW(sem_timedwait(&shared->first, &soon));
    munmap(shared, PAGE);
}

// Python's `multiprocessing` makes all its locks like this.
TEST(named_semaphore) {
    say("%s", sem_open("/none", 0) == SEM_FAILED ? error_name(errno) : "opened");
    sem_t *semaphore = sem_open("/lock", O_CREAT | O_EXCL, 0600, 1);
    if (semaphore == SEM_FAILED) return say("sem_open: %s", error_name(errno));
    say("%s", sem_open("/lock", O_CREAT | O_EXCL, 0600, 1) == SEM_FAILED ? error_name(errno) : "opened");
    // glibc and musl have different names for it.
    say("a file: %d", access("/dev/shm/sem.lock", F_OK) == 0 || access("/dev/shm/lock", F_OK) == 0);
    SHOW(sem_wait(semaphore));
    Gate opened = gate();
    pid_t child = CHILD(
        sem_t *own = sem_open("/lock", 0);
        say("child opened it: %d", own != SEM_FAILED);
        give(opened);
        MUST(sem_wait(own));
        say("child has it"));
    await(opened);
    SHOW(sem_unlink("/lock"));
    SHOW(sem_unlink("/lock"));
    // Both still have the same one.
    say("parent gives it back");
    MUST(sem_post(semaphore));
    say("%s", outcome(child));
    SHOW(sem_trywait(semaphore));
    SHOW(sem_close(semaphore));
    close_gate(opened);
}

TEST(mutex) {
    enum { ROUNDS = 20000 };
    struct { pthread_mutex_t mutex; long count; } *shared = share(-1);
    pid_t children[PROCESSES];
    make_mutex(&shared->mutex, false);
    for (int i = 0; i < PROCESSES; i++) {
        children[i] = CHILD(for (int j = 0; j < ROUNDS; j++) {
            pthread_mutex_lock(&shared->mutex);
            shared->count++;
            pthread_mutex_unlock(&shared->mutex);
        });
    }
    for (int i = 0; i < PROCESSES; i++) say("%s", outcome(children[i]));
    say("%ld", shared->count);
    pthread_mutex_lock(&shared->mutex);
    say("%s", outcome(CHILD(say("while the parent has it: %s", error_name(pthread_mutex_trylock(&shared->mutex))))));
    munmap(shared, PAGE);
}

TEST(condition) {
    struct { pthread_mutex_t mutex; pthread_cond_t changed; int turn; } *shared = share(-1);
    make_mutex(&shared->mutex, false);
    make_condition(&shared->changed);
    pid_t child = CHILD(for (int i = 0; i < 3; i++) {
        pthread_mutex_lock(&shared->mutex);
        while (shared->turn != 2 * i + 1) pthread_cond_wait(&shared->changed, &shared->mutex);
        say("child %d", i);
        shared->turn++;
        pthread_cond_signal(&shared->changed);
        pthread_mutex_unlock(&shared->mutex);
    });
    for (int i = 0; i < 3; i++) {
        pthread_mutex_lock(&shared->mutex);
        while (shared->turn != 2 * i) pthread_cond_wait(&shared->changed, &shared->mutex);
        say("parent %d", i);
        shared->turn++;
        pthread_cond_signal(&shared->changed);
        pthread_mutex_unlock(&shared->mutex);
    }
    say("%s", outcome(child));
    // Nobody changes anything now.
    struct timespec soon = in_ms(CLOCK_REALTIME, 30);
    pthread_mutex_lock(&shared->mutex);
    say("%s", error_name(pthread_cond_timedwait(&shared->changed, &shared->mutex, &soon)));
    pthread_mutex_unlock(&shared->mutex);
    munmap(shared, PAGE);
}

TEST(broadcast) {
    struct { pthread_mutex_t mutex; pthread_cond_t start, waits; int waiting; bool started; } *shared = share(-1);
    pid_t children[PROCESSES];
    make_mutex(&shared->mutex, false);
    make_condition(&shared->start);
    make_condition(&shared->waits);
    for (int i = 0; i < PROCESSES; i++) {
        children[i] = CHILD(
            pthread_mutex_lock(&shared->mutex);
            shared->waiting++;
            pthread_cond_signal(&shared->waits);
            while (!shared->started) pthread_cond_wait(&shared->start, &shared->mutex);
            shared->waiting--;
            pthread_mutex_unlock(&shared->mutex));
    }
    pthread_mutex_lock(&shared->mutex);
    while (shared->waiting < PROCESSES) pthread_cond_wait(&shared->waits, &shared->mutex);
    say("waiting: %d", shared->waiting);
    shared->started = true;
    pthread_cond_broadcast(&shared->start);
    pthread_mutex_unlock(&shared->mutex);
    for (int i = 0; i < PROCESSES; i++) say("%s", outcome(children[i]));
    say("waiting: %d", shared->waiting);
    munmap(shared, PAGE);
}

TEST(barrier) {
    struct { pthread_barrier_t barrier; _Atomic int before, first, early; } *shared = share(-1);
    pthread_barrierattr_t attributes;
    pid_t children[PROCESSES];
    pthread_barrierattr_init(&attributes);
    pthread_barrierattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED);
    say("%s", error_name(pthread_barrier_init(&shared->barrier, &attributes, PROCESSES)));
    for (int i = 0; i < PROCESSES; i++) {
        children[i] = CHILD(for (int round = 1; round <= 100; round++) {
            shared->before++;
            shared->first += pthread_barrier_wait(&shared->barrier) == PTHREAD_BARRIER_SERIAL_THREAD;
            shared->early += shared->before < round * PROCESSES;
        });
    }
    for (int i = 0; i < PROCESSES; i++) say("%s", outcome(children[i]));
    say("one of them in each round: %d, too early: %d", shared->first, shared->early);
    munmap(shared, PAGE);
}

TEST(read_write_lock) {
    struct { pthread_rwlock_t lock; } *shared = share(-1);
    pthread_rwlockattr_t attributes;
    pthread_rwlockattr_init(&attributes);
    pthread_rwlockattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED);
    say("%s", error_name(pthread_rwlock_init(&shared->lock, &attributes)));
    pthread_rwlock_rdlock(&shared->lock);
    say("%s", outcome(CHILD(
        say("while the parent reads: write %s", error_name(pthread_rwlock_trywrlock(&shared->lock)));
        say("read %s", error_name(pthread_rwlock_tryrdlock(&shared->lock)));
        pthread_rwlock_unlock(&shared->lock))));
    Gate tries = gate();
    pid_t child = CHILD(
        give(tries);
        pthread_rwlock_wrlock(&shared->lock);
        say("child writes");
        pthread_rwlock_unlock(&shared->lock));
    await(tries);
    say("parent stops reading");
    pthread_rwlock_unlock(&shared->lock);
    say("%s", outcome(child));
    close_gate(tries);
    munmap(shared, PAGE);
}

// Somebody ends while they have the lock.
TEST(robust_mutex) {
    struct { pthread_mutex_t mutex; } *shared = share(-1);
    make_mutex(&shared->mutex, true);
    say("%s", outcome(CHILD(pthread_mutex_lock(&shared->mutex))));
    say("lock: %s", error_name(pthread_mutex_lock(&shared->mutex)));
    say("consistent: %s", error_name(pthread_mutex_consistent(&shared->mutex)));
    pthread_mutex_unlock(&shared->mutex);
    say("lock: %s", error_name(pthread_mutex_lock(&shared->mutex)));
    pthread_mutex_unlock(&shared->mutex);
    // This one is already waiting when the other one is killed.
    Gate locked = gate(), waits = gate();
    pid_t child = CHILD(pthread_mutex_lock(&shared->mutex); give(locked); pause());
    await(locked);
    pid_t waiter = CHILD(give(waits); say("waiter: lock: %s", error_name(pthread_mutex_lock(&shared->mutex))));
    await(waits);
    until_asleep(waiter);
    kill(child, SIGKILL);
    say("waiter: %s", outcome(waiter));
    say("%s", outcome(child));
    close_gate(locked);
    close_gate(waits);
    munmap(shared, PAGE);
}

static long futex(void *word, int operation, int value, struct timespec *timeout) {
    return syscall(SYS_futex, word, operation, value, timeout, NULL, 0);
}

// Two processes map the same file, at different addresses.
TEST(futex) {
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(ftruncate(fd, PAGE));
    pid_t child = CHILD(
        share(-1);
        _Atomic int *words = share(fd);
        while (words[0] == 0) futex((void *)&words[0], FUTEX_WAIT, 0, NULL);
        say("child sees %d", words[0]));
    _Atomic int *words = share(fd);
    struct timespec soon = {0, 30000000};
    SHOW(futex((void *)&words[0], FUTEX_WAIT, 5, NULL));
    SHOW(futex((void *)&words[2], FUTEX_WAIT, 0, &soon));
    SHOW(futex((void *)&words[3], FUTEX_WAKE, 10, NULL));
    // The child sleeps when a wake finds it.
    int woken = 0;
    for (int64_t until = now_ms() + 5000; !woken && now_ms() < until; sleep_ms(1)) {
        woken = futex((void *)&words[0], FUTEX_WAKE, 10, NULL);
    }
    say("woken: %d", woken);
    words[0] = 7;
    futex((void *)&words[0], FUTEX_WAKE, 10, NULL);
    say("%s", outcome(child));
    munmap(words, PAGE);
    close(fd);
    unlink("file");
}

TEST(ping_pong) {
    enum { ROUNDS = 2000 };
    struct { sem_t ping, pong; int count, wrong; } *shared = share(-1);
    MUST(sem_init(&shared->ping, 1, 0));
    MUST(sem_init(&shared->pong, 1, 0));
    pid_t child = CHILD(for (int i = 0; i < ROUNDS; i++) {
        while (sem_wait(&shared->ping)) {}
        shared->wrong += shared->count != 2 * i + 1;
        shared->count++;
        sem_post(&shared->pong);
    });
    for (int i = 0; i < ROUNDS; i++) {
        shared->count++;
        sem_post(&shared->ping);
        while (sem_wait(&shared->pong)) {}
        shared->wrong += shared->count != 2 * i + 2;
    }
    say("%s, count %d, wrong %d", outcome(child), shared->count, shared->wrong);
    munmap(shared, PAGE);
}
