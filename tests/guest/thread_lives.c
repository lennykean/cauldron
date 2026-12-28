// How threads begin and end, also together with their process: exit, exec and fork while
// other threads run.
#include "test.h"
#include <pthread.h>
#include <semaphore.h>
#include <stdatomic.h>

static void *give_back(void *value) {
    return (char *)value + 1;
}

TEST(join) {
    pthread_t threads[20];
    long sum = 0;
    for (long i = 0; i < COUNT(threads); i++) CHECK(pthread_create(&threads[i], NULL, give_back, (void *)i) == 0);
    for (int i = 0; i < COUNT(threads); i++) {
        void *value;
        pthread_join(threads[i], &value);
        sum += (long)value;
    }
    say("sum of what they returned: %ld", sum);
}

TEST(one_after_the_other) {
    // Their memory is used again and again.
    long sum = 0;
    for (long i = 0; i < 300; i++) {
        pthread_t thread;
        void *value;
        int error = pthread_create(&thread, NULL, give_back, (void *)i);
        if (error) say("thread %ld: %s", i, error_name(error));
        else if (!pthread_join(thread, &value)) sum += (long)value;
    }
    say("sum of what they returned: %ld", sum);
}

static _Thread_local int number = 5;
static _Thread_local char large[10000] = "own";
static _Thread_local int *zero;

static void *change_own(void *value) {
    char result[100];
    snprintf(result, sizeof result, "%d %.10s %d", number, large, zero != NULL);
    number = (int)(long)value;
    strcpy(large, "changed");
    sched_yield();
    return (void *)(long)(number == (int)(long)value && !strcmp(result, "5 own 0"));
}

TEST(variables_of_a_thread) {
    pthread_t threads[8];
    int right = 0;
    for (long i = 0; i < 8; i++) pthread_create(&threads[i], NULL, change_own, (void *)(i + 100));
    for (int i = 0; i < 8; i++) {
        void *value;
        pthread_join(threads[i], &value);
        right += (long)value;
    }
    say("right in %d threads, here %d %s", right, number, large);
}

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int turn;
static long counter;

static void *take_turns(void *own) {
    for (int i = 0; i < 200; i++) {
        pthread_mutex_lock(&mutex);
        while (turn != (long)own) pthread_cond_wait(&changed, &mutex);
        turn = (turn + 1) % 4;
        counter++;
        pthread_cond_broadcast(&changed);
        pthread_mutex_unlock(&mutex);
    }
    return NULL;
}

TEST(take_turns) {
    pthread_t threads[4];
    turn = 0;
    counter = 0;
    for (long i = 0; i < 4; i++) pthread_create(&threads[i], NULL, take_turns, (void *)i);
    for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
    say("turns: %ld", counter);
}

static void *add_with_lock(void *unused UNUSED) {
    for (int i = 0; i < 20000; i++) {
        pthread_mutex_lock(&mutex);
        counter++;
        pthread_mutex_unlock(&mutex);
    }
    return NULL;
}

TEST(all_at_once) {
    pthread_t threads[4];
    counter = 0;
    for (int i = 0; i < 4; i++) pthread_create(&threads[i], NULL, add_with_lock, NULL);
    for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
    say("counted to %ld", counter);
}

static sem_t steps;

static void *detached(void *unused UNUSED) {
    pthread_detach(pthread_self());
    sem_post(&steps);
    return NULL;
}

TEST(detached) {
    sem_init(&steps, 0, 0);
    int ended = 0;
    for (int i = 0; i < 50; i++) {
        pthread_t thread;
        if (pthread_create(&thread, NULL, detached, NULL)) continue;
        while (sem_wait(&steps) == -1 && errno == EINTR) {}
        ended++;
    }
    say("%d of them ended", ended);
    sem_destroy(&steps);
}

static void *run_long(void *unused UNUSED) {
    for (;;) atomic_signal_fence(memory_order_seq_cst);
    return NULL;
}

static void *wait_long(void *unused UNUSED) {
    for (;;) pause();
    return NULL;
}

static void start_busy_threads(void) {
    pthread_t thread;
    for (int i = 0; i < 3; i++) {
        pthread_create(&thread, NULL, run_long, NULL);
        pthread_create(&thread, NULL, wait_long, NULL);
    }
    sleep_ms(10);
}

static void *exit_all(void *status) {
    exit((int)(long)status);
}

TEST(exit_with_others) {
    say("the first thread calls exit: %s", outcome(FORK(start_busy_threads(); exit(3))));
    say("another one does: %s", outcome(FORK(
        start_busy_threads();
        pthread_t thread;
        pthread_create(&thread, NULL, exit_all, (void *)4);
        wait_long(NULL);)));
    say("killed: %s", outcome(FORK(start_busy_threads(); kill(getpid(), SIGKILL); wait_long(NULL))));
    say("killed by a signal for one thread: %s", outcome(FORK(start_busy_threads(); raise(SIGTERM); wait_long(NULL))));
}

static void *speak_later(void *unused UNUSED) {
    sleep_ms(50);
    say("the other thread is still here");
    return NULL;
}

TEST(first_thread_ends_first) {
    // The process goes on until the last thread ends, and then its status is 0.
    say("%s", outcome(FORK(
        pthread_t thread;
        pthread_create(&thread, NULL, speak_later, NULL);
        pthread_exit(NULL);)));
}

ROLE(threads) {
    // How many threads does this process have?
    int count = 0;
    DIR *folder = opendir("/proc/self/task");
    for (struct dirent *entry; folder && (entry = readdir(folder));) count += entry->d_name[0] != '.';
    say("the new program has %d thread, and is the same process: %d", count, atoi(argv[0]) == getpid());
    return 6;
}

static void *exec_from_thread(void *unused UNUSED) {
    char pid[20];
    snprintf(pid, sizeof pid, "%d", getpid());
    execl(self, self, "@threads", pid, NULL);
    say("exec: %s", error_name(errno));
    return NULL;
}

TEST(exec_with_others) {
    say("from the first thread: %s", outcome(FORK(start_busy_threads(); exec_from_thread(NULL))));
    say("from another one: %s", outcome(FORK(
        start_busy_threads();
        pthread_t thread;
        pthread_create(&thread, NULL, exec_from_thread, NULL);
        wait_long(NULL);)));
}

static void *fork_from_thread(void *unused UNUSED) {
    number = 77;
    pid_t child = FORK(
        // Only this thread is there, and it is the first one now.
        say("in the child: own variable %d, first thread: %d", number, getpid() == syscall(SYS_gettid));
        pthread_t thread;
        void *value;
        pthread_create(&thread, NULL, give_back, (void *)41);
        pthread_join(thread, &value);
        say("a new thread returned %ld", (long)value););
    say("child: %s", outcome(child));
    return NULL;
}

TEST(fork_from_a_thread) {
    pthread_t thread;
    pthread_create(&thread, NULL, fork_from_thread, NULL);
    pthread_join(thread, NULL);
}

static _Atomic int stop;

static void *change_memory(void *unused UNUSED) {
    // Other threads fork meanwhile. Nothing of this may be left half done in the child.
    while (!atomic_load(&stop)) {
        char *memory = mmap(NULL, 8 * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        memory[0] = memory[7 * 4096] = 1;
        munmap(memory + 4096, 4096);
        munmap(memory, 8 * 4096);
    }
    return NULL;
}

TEST(fork_while_others_map) {
    pthread_t threads[2];
    atomic_store(&stop, 0);
    for (int i = 0; i < 2; i++) pthread_create(&threads[i], NULL, change_memory, NULL);
    int right = 0;
    for (int i = 0; i < 10; i++) {
        pid_t child = fork();
        if (child == 0) {
            char *memory = mmap(NULL, 1 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
            int sum = 0;
            for (int j = 0; j < 1 << 20; j += 4096) sum += memory[j];
            _exit(sum == 0 ? 0 : 1);
        }
        right += !strcmp(outcome(child), "exit 0");
    }
    atomic_store(&stop, 1);
    for (int i = 0; i < 2; i++) pthread_join(threads[i], NULL);
    say("%d of 10 children had zeros in new memory", right);
}

static void *map_and_check(void *seed) {
    // Every thread fills its own memory. If two of them got the same, they notice.
    long wrong = 0;
    unsigned random = (unsigned)(long)seed;
    unsigned char *memory[16] = {0};
    size_t sizes[16] = {0};
    for (int i = 0; i < 1500; i++) {
        random = random * 1103515245 + 12345;
        int index = random >> 16 & 15;
        if (memory[index]) {
            for (size_t at = 0; at < sizes[index]; at += 4096) wrong += memory[index][at] != (unsigned char)(long)seed;
            munmap(memory[index], sizes[index]);
            memory[index] = NULL;
        } else {
            sizes[index] = ((random >> 20 & 15) + 1) * 4096;
            memory[index] = mmap(NULL, sizes[index], PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
            if (memory[index] == MAP_FAILED) { memory[index] = NULL; wrong++; continue; }
            for (size_t at = 0; at < sizes[index]; at += 4096) wrong += memory[index][at] != 0;
            memset(memory[index], (int)(long)seed, sizes[index]);
        }
    }
    for (int index = 0; index < 16; index++) if (memory[index]) munmap(memory[index], sizes[index]);
    return (void *)wrong;
}

TEST(map_at_the_same_time) {
    pthread_t threads[4];
    long wrong = 0;
    for (long i = 0; i < 4; i++) pthread_create(&threads[i], NULL, map_and_check, (void *)(i + 1));
    for (int i = 0; i < 4; i++) {
        void *value;
        pthread_join(threads[i], &value);
        wrong += (long)value;
    }
    say("wrong: %ld", wrong);
}

static void *large_stack(void *unused UNUSED) {
    volatile char used[3 << 20];
    int sum = 0;
    for (size_t i = 0; i < sizeof used; i += 4096) used[i] = 1;
    for (size_t i = 0; i < sizeof used; i += 4096) sum += used[i];
    return (void *)(long)sum;
}

TEST(stack_size) {
    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    pthread_attr_setstacksize(&attributes, 4 << 20);
    pthread_t thread;
    void *value;
    pthread_create(&thread, &attributes, large_stack, NULL);
    pthread_join(thread, &value);
    say("used %ld pages of the stack", (long)value);
}
