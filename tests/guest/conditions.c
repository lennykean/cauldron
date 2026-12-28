// How threads wait for each other: condition variables, locks for readers and writers,
// barriers and semaphores.
#include "threads.h"
#include <semaphore.h>

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t condition = PTHREAD_COND_INITIALIZER;
static int turn;

static void *play(UNUSED void *nothing) {
    int waits = 0;
    pthread_mutex_lock(&mutex);
    for (int i = 0; i < 1000; i++) {
        while (turn != 1) {
            pthread_cond_wait(&condition, &mutex);
            waits++;
        }
        turn = 0;
        pthread_cond_signal(&condition);
    }
    pthread_mutex_unlock(&mutex);
    return (void *)(long)(waits > 0);
}

TEST(ping_pong) {
    turn = 0;
    pthread_t thread = start(play, 0);
    pthread_mutex_lock(&mutex);
    int rounds = 0;
    for (; rounds < 1000; rounds++) {
        while (turn != 0) pthread_cond_wait(&condition, &mutex);
        turn = 1;
        pthread_cond_signal(&condition);
    }
    pthread_mutex_unlock(&mutex);
    say("%d rounds, the other thread had to wait: %ld", rounds, join(thread));
}

static int waiting, awake;
static bool open_door;
static void *wait_at_door(UNUSED void *nothing) {
    pthread_mutex_lock(&mutex);
    waiting++;
    while (!open_door) pthread_cond_wait(&condition, &mutex);
    awake++;
    pthread_mutex_unlock(&mutex);
    return NULL;
}

static int read_locked(int *number) {
    pthread_mutex_lock(&mutex);
    int value = *number;
    pthread_mutex_unlock(&mutex);
    return value;
}

TEST(broadcast) {
    waiting = awake = 0;
    open_door = false;
    pthread_t threads[20];
    for (int i = 0; i < 20; i++) threads[i] = start(wait_at_door, 0);
    say("all wait: %d", SOON(read_locked(&waiting) == 20));
    SHOW_ERROR(pthread_cond_broadcast(&condition));
    sleep_ms(10);
    say("the door is closed, and so they go on waiting: %d", read_locked(&awake) == 0);
    pthread_mutex_lock(&mutex);
    open_door = true;
    pthread_cond_broadcast(&condition);
    pthread_mutex_unlock(&mutex);
    for (int i = 0; i < 20; i++) join(threads[i]);
    say("%d are awake", awake);
}

static void wait_with_limit(pthread_cond_t *which, clockid_t clock) {
    pthread_mutex_lock(&mutex);
    int64_t begin = now_ms();
    struct timespec limit = from_now(clock, 50);
    int error;
    do error = pthread_cond_timedwait(which, &mutex, &limit);
    while (error == 0);
    say("%s, it waited long enough: %d", error_name(error), now_ms() - begin >= 49);
    say("again, although the time has passed: %s", error_name(pthread_cond_timedwait(which, &mutex, &limit)));
    say("the mutex is locked: %s", error_name(pthread_mutex_trylock(&mutex)));
    pthread_mutex_unlock(&mutex);
}

TEST(waiting_with_a_limit) {
    wait_with_limit(&condition, CLOCK_REALTIME);
    pthread_condattr_t attributes;
    pthread_condattr_init(&attributes);
    SHOW_ERROR(pthread_condattr_setclock(&attributes, CLOCK_MONOTONIC));
    pthread_cond_t monotonic;
    pthread_cond_init(&monotonic, &attributes);
    pthread_condattr_destroy(&attributes);
    wait_with_limit(&monotonic, CLOCK_MONOTONIC);
    pthread_cond_destroy(&monotonic);
}

// Three threads put numbers into a small queue, and three take them out.
enum { ROOM = 5, NUMBERS = 1000 };
static int queue[ROOM], first, length;
static pthread_cond_t not_full = PTHREAD_COND_INITIALIZER, not_empty = PTHREAD_COND_INITIALIZER;

static void *produce(void *start_at) {
    for (long i = 0; i < NUMBERS; i++) {
        pthread_mutex_lock(&mutex);
        while (length == ROOM) pthread_cond_wait(&not_full, &mutex);
        queue[(first + length++) % ROOM] = (long)start_at + i;
        pthread_cond_signal(&not_empty);
        pthread_mutex_unlock(&mutex);
    }
    return NULL;
}

static void *consume(UNUSED void *nothing) {
    long sum = 0;
    for (;;) {
        pthread_mutex_lock(&mutex);
        while (length == 0) pthread_cond_wait(&not_empty, &mutex);
        int number = queue[first];
        first = (first + 1) % ROOM;
        length--;
        pthread_cond_signal(&not_full);
        pthread_mutex_unlock(&mutex);
        if (number == -1) return (void *)sum;
        sum += number;
    }
}

TEST(producers_and_consumers) {
    first = length = 0;
    pthread_t producers[3], consumers[3];
    for (int i = 0; i < 3; i++) consumers[i] = start(consume, 0);
    for (int i = 0; i < 3; i++) producers[i] = start(produce, i * NUMBERS);
    for (int i = 0; i < 3; i++) join(producers[i]);
    for (int i = 0; i < 3; i++) {
        pthread_mutex_lock(&mutex);
        while (length == ROOM) pthread_cond_wait(&not_full, &mutex);
        queue[(first + length++) % ROOM] = -1;
        pthread_cond_signal(&not_empty);
        pthread_mutex_unlock(&mutex);
    }
    long sum = 0;
    for (int i = 0; i < 3; i++) sum += join(consumers[i]);
    say("the sum of all numbers is %ld", sum);
}

static pthread_rwlock_t lock = PTHREAD_RWLOCK_INITIALIZER;
static pthread_barrier_t barrier;

static void *read_together(UNUSED void *nothing) {
    pthread_rwlock_rdlock(&lock);
    // Nobody gets behind this before all have the lock.
    pthread_barrier_wait(&barrier);
    pthread_rwlock_unlock(&lock);
    return NULL;
}

static void *try_to_write(UNUSED void *nothing) {
    int error = pthread_rwlock_trywrlock(&lock);
    if (!error) pthread_rwlock_unlock(&lock);
    return (void *)(long)error;
}

static void *try_to_read(UNUSED void *nothing) {
    int error = pthread_rwlock_tryrdlock(&lock);
    if (!error) pthread_rwlock_unlock(&lock);
    return (void *)(long)error;
}

TEST(readers_and_writers) {
    pthread_barrier_init(&barrier, NULL, 5);
    pthread_t readers[5];
    for (int i = 0; i < 5; i++) readers[i] = start(read_together, 0);
    for (int i = 0; i < 5; i++) join(readers[i]);
    say("five readers had the lock at the same time");
    pthread_barrier_destroy(&barrier);
    pthread_rwlock_rdlock(&lock);
    say("one reads, another one wants to read: %s", error_name(join(start(try_to_read, 0))));
    say("one reads, another one wants to write: %s", error_name(join(start(try_to_write, 0))));
    pthread_rwlock_unlock(&lock);
    pthread_rwlock_wrlock(&lock);
    say("one writes, another one wants to read: %s", error_name(join(start(try_to_read, 0))));
    say("one writes, another one wants to write: %s", error_name(join(start(try_to_write, 0))));
    struct timespec limit = from_now(CLOCK_REALTIME, 20);
    pthread_rwlock_unlock(&lock);
    pthread_rwlock_rdlock(&lock);
    SHOW_ERROR(pthread_rwlock_timedwrlock(&lock, &limit));
    pthread_rwlock_unlock(&lock);
}

static long number, copy;
static void *change_both(UNUSED void *nothing) {
    for (int i = 0; i < 1000; i++) {
        pthread_rwlock_wrlock(&lock);
        number++;
        if (i % 50 == 0) sched_yield();
        copy++;
        pthread_rwlock_unlock(&lock);
    }
    return NULL;
}

static void *compare_both(UNUSED void *nothing) {
    long different = 0;
    for (int i = 0; i < 2000; i++) {
        pthread_rwlock_rdlock(&lock);
        different += number != copy;
        pthread_rwlock_unlock(&lock);
    }
    return (void *)different;
}

TEST(readers_never_see_half_a_change) {
    number = copy = 0;
    pthread_t writers[2], readers[3];
    for (int i = 0; i < 2; i++) writers[i] = start(change_both, 0);
    for (int i = 0; i < 3; i++) readers[i] = start(compare_both, 0);
    long different = 0;
    for (int i = 0; i < 2; i++) join(writers[i]);
    for (int i = 0; i < 3; i++) different += join(readers[i]);
    say("%ld changes, readers saw %ld halves", number, different);
}

static atomic_int inside;
static void *go_through_barrier(UNUSED void *nothing) {
    long wrong = 0, chosen = 0;
    for (int i = 1; i <= 50; i++) {
        inside++;
        int answer = pthread_barrier_wait(&barrier);
        chosen += answer == PTHREAD_BARRIER_SERIAL_THREAD;
        // All four have come here, and nobody can be more than one round ahead.
        int now = inside;
        wrong += now < 4 * i || now > 4 * i + 4;
    }
    return (void *)(wrong * 1000 + chosen);
}

TEST(barriers) {
    inside = 0;
    pthread_barrier_init(&barrier, NULL, 4);
    pthread_t threads[4];
    for (int i = 0; i < 4; i++) threads[i] = start(go_through_barrier, 0);
    long sum = 0;
    for (int i = 0; i < 4; i++) sum += join(threads[i]);
    say("50 rounds, somebody was too early %ld times, one thread was chosen in %ld rounds", sum / 1000, sum % 1000);
    SHOW_ERROR(pthread_barrier_destroy(&barrier));
}

static sem_t semaphore;
static void *take_and_give(void *next) {
    for (int i = 0; i < 100; i++) sem_wait(&semaphore);
    sem_post(next);
    return NULL;
}

TEST(semaphores) {
    int value;
    sem_t done;
    sem_init(&semaphore, 0, 2);
    sem_init(&done, 0, 0);
    SHOW(sem_wait(&semaphore));
    SHOW(sem_trywait(&semaphore));
    SHOW(sem_trywait(&semaphore));
    struct timespec limit = from_now(CLOCK_REALTIME, 20);
    SHOW(sem_timedwait(&semaphore, &limit));
    SHOW(sem_post(&semaphore));
    sem_getvalue(&semaphore, &value);
    say("the value is %d", value);
    SHOW(sem_timedwait(&semaphore, &limit));
    pthread_t thread = start(take_and_give, (long)&done);
    for (int i = 0; i < 100; i++) sem_post(&semaphore);
    SHOW(sem_wait(&done));
    join(thread);
    sem_getvalue(&semaphore, &value);
    say("the value is %d", value);
    sem_destroy(&semaphore);
    sem_destroy(&done);
}

TEST(semaphore_between_processes) {
    sem_t *both = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    sem_init(&both[0], 1, 0);
    sem_init(&both[1], 1, 0);
    pid_t child = FORK(for (int i = 0; i < 200; i++) { sem_wait(&both[0]); sem_post(&both[1]); });
    int rounds = 0;
    for (; rounds < 200; rounds++) {
        sem_post(&both[0]);
        while (sem_wait(&both[1]) == -1) {}
    }
    say("%d rounds, %s", rounds, outcome(child));
    munmap(both, 4096);
}

TEST(named_semaphores) {
    say("%s", sem_open("/cauldron", 0) == SEM_FAILED ? error_name(errno) : "found one");
    sem_t *mine = sem_open("/cauldron", O_CREAT | O_EXCL, 0600, 0);
    say("created: %d", mine != SEM_FAILED);
    say("%s", sem_open("/cauldron", O_CREAT | O_EXCL, 0600, 0) == SEM_FAILED ? error_name(errno) : "created another one");
    pid_t child = FORK(
        sem_t *same = sem_open("/cauldron", 0);
        if (same == SEM_FAILED) say("sem_open: %s", error_name(errno));
        sem_post(same);
    );
    SHOW(sem_wait(mine));
    say("%s", outcome(child));
    SHOW(sem_unlink("/cauldron"));
    SHOW(sem_unlink("/cauldron"));
    SHOW(sem_close(mine));
}
