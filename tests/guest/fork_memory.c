// Whether a child gets a copy of the memory, and which parts it shares with its parent.
#include "test.h"
#include <pthread.h>
#include <stdatomic.h>

static atomic_bool stop;

static uint64_t pattern(size_t i) { return (i + 1) * 0x9E3779B97F4A7C15; }

static int count_wrong(const uint64_t *memory, size_t from, size_t to, uint64_t change) {
    int wrong = 0;
    for (size_t i = from; i < to; i++) wrong += memory[i] != (pattern(i) ^ change);
    return wrong;
}

TEST(large_memory) {
    size_t length = 64 << 20, count = length / sizeof(uint64_t), half = count / 2;
    uint64_t *memory = malloc(length);
    for (size_t i = 0; i < count; i++) memory[i] = pattern(i);
    pid_t child = FORK(
        say("child: %d wrong values in 64 MB", count_wrong(memory, 0, count, 0));
        for (size_t i = 0; i < half; i++) memory[i] ^= 1;
        say("child, after changing half of them: %d", count_wrong(memory, 0, half, 1) + count_wrong(memory, half, count, 0));
    );
    for (size_t i = half; i < count; i++) memory[i] ^= 2;
    say("%s", outcome(child));
    say("parent, after changing the other half: %d", count_wrong(memory, 0, half, 0) + count_wrong(memory, half, count, 2));
    free(memory);
}

// Two numbers that a thread changes one after the other. A copy of the memory from one
// moment has them equal, or the first one ahead by one.
static struct { _Alignas(64) atomic_long first, second; } pair;
static void *change_pair(UNUSED void *nothing) {
    while (!stop) {
        pair.first++;
        pair.second++;
    }
    return NULL;
}

TEST(while_a_thread_writes) {
    stop = false;
    pthread_t thread;
    pthread_create(&thread, NULL, change_pair, NULL);
    int right = 0;
    for (int i = 0; i < 20; i++) {
        pid_t child = FORK(
            long first = pair.first, second = pair.second;
            sleep_ms(1);
            _exit(first - second >= 0 && first - second <= 1 && pair.first == first);
        );
        right += !strcmp(outcome(child), "exit 1");
    }
    stop = true;
    pthread_join(thread, NULL);
    say("%d of 20 children had a copy from one moment, which stayed the same", right);
}

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static int table[50000];
static void *fill_table(UNUSED void *nothing) {
    for (int value = 0; !stop; value++) {
        pthread_mutex_lock(&mutex);
        for (int i = 0; i < COUNT(table); i++) table[i] = value;
        pthread_mutex_unlock(&mutex);
        sched_yield();
    }
    return NULL;
}

TEST(with_a_lock) {
    stop = false;
    pthread_t thread;
    pthread_create(&thread, NULL, fill_table, NULL);
    int right = 0;
    for (int i = 0; i < 10; i++) {
        pthread_mutex_lock(&mutex);
        pid_t child = FORK(
            pthread_mutex_unlock(&mutex);
            pthread_mutex_lock(&mutex);
            int wrong = 0;
            for (int j = 0; j < COUNT(table); j++) wrong += table[j] != table[0];
            _exit(wrong == 0);
        );
        pthread_mutex_unlock(&mutex);
        right += !strcmp(outcome(child), "exit 1");
    }
    stop = true;
    pthread_join(thread, NULL);
    say("%d of 10 children found the table complete", right);
}

static void *allocate(UNUSED void *nothing) {
    while (!stop) for (int size = 1; size < 100000; size *= 3) free(malloc(size));
    return NULL;
}

// The C library's own locks must not stay locked in the child.
TEST(while_threads_allocate) {
    stop = false;
    pthread_t threads[3];
    for (int i = 0; i < 3; i++) pthread_create(&threads[i], NULL, allocate, NULL);
    int right = 0;
    for (int i = 0; i < 20; i++) {
        pid_t child = FORK(
            char *blocks[100];
            for (int j = 0; j < 100; j++) blocks[j] = strdup("some text");
            for (int j = 0; j < 100; j++) free(blocks[j]);
            _exit(1);
        );
        right += !strcmp(outcome(child), "exit 1");
    }
    stop = true;
    for (int i = 0; i < 3; i++) pthread_join(threads[i], NULL);
    say("%d of 20 children could allocate memory", right);
}

// The same for places far from each other, which a copy reaches at different times.
static _Atomic long *early, *late;
static void *change_both(UNUSED void *nothing) {
    for (long value = 1; !stop; value++) *early = value, *late = value;
    return NULL;
}

TEST(from_one_moment) {
    const size_t distances[] = {4 << 10, 1 << 20, 16 << 20};
    for (int i = 0; i < COUNT(distances); i++) {
        char *memory = malloc(distances[i] + sizeof(long));
        memset(memory, 0, distances[i] + sizeof(long));
        early = (_Atomic long *)memory, late = (_Atomic long *)(memory + distances[i]);
        stop = false;
        pthread_t thread;
        pthread_create(&thread, NULL, change_both, NULL);
        int right = 0;
        for (int j = 0; j < 40; j++) {
            pid_t child = FORK(_exit(*early - *late == 0 || *early - *late == 1));
            right += !strcmp(outcome(child), "exit 1");
        }
        stop = true;
        pthread_join(thread, NULL);
        free(memory);
        say("%zu KB apart: right in %d of 40 children", distances[i] >> 10, right);
    }
}

// `outcome` is only for one thread at a time.
static bool ends_with_1(pid_t child) {
    int status;
    return waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 1;
}

static void *fork_again_and_again(void *right) {
    for (int i = 0; i < 20; i++) *(int *)right += ends_with_1(FORK(_exit(1)));
    return NULL;
}

static void *borrow_again_and_again(void *right) {
    for (int i = 0; i < 20; i++) {
        pid_t child = vfork();
        if (child == 0) _exit(1);
        *(int *)right += ends_with_1(child);
    }
    return NULL;
}

TEST(at_the_same_time) {
    pthread_t threads[6];
    int right[6] = {0};
    for (int i = 0; i < 6; i++) pthread_create(&threads[i], NULL, i < 4 ? fork_again_and_again : borrow_again_and_again, &right[i]);
    for (int i = 0; i < 6; i++) pthread_join(threads[i], NULL);
    for (int i = 0; i < 6; i++) say("thread %d: %d of 20 children", i, right[i]);
}

static int ends[2];
static pthread_cond_t condition = PTHREAD_COND_INITIALIZER;
static bool is_told;
static void *wait_for_condition(UNUSED void *nothing) {
    pthread_mutex_lock(&mutex);
    while (!is_told) pthread_cond_wait(&condition, &mutex);
    pthread_mutex_unlock(&mutex);
    return "was told";
}
static void *wait_for_pipe(UNUSED void *nothing) {
    char text[8] = "";
    return read(ends[0], text, sizeof(text)) == 3 && !strcmp(text, "yes") ? "got yes" : "got something else";
}
static void *wait_for_time(UNUSED void *nothing) {
    struct timespec begin, end, length = {.tv_nsec = 300000000};
    clock_gettime(CLOCK_MONOTONIC, &begin);
    int result = nanosleep(&length, NULL);
    clock_gettime(CLOCK_MONOTONIC, &end);
    long ms = (end.tv_sec - begin.tv_sec) * 1000 + (end.tv_nsec - begin.tv_nsec) / 1000000;
    return result == 0 && ms >= 300 ? "slept to the end" : "woke too early";
}

// Nothing that a thread waits for gets lost or interrupted because another one forks.
TEST(while_threads_wait) {
    void *(*const waits[])(void *) = {wait_for_condition, wait_for_pipe, wait_for_time};
    pthread_t threads[COUNT(waits)];
    MUST(pipe(ends));
    is_told = false;
    for (int i = 0; i < COUNT(waits); i++) pthread_create(&threads[i], NULL, waits[i], NULL);
    int right = 0;
    for (int i = 0; i < 100; i++) right += !strcmp(outcome(FORK(_exit(1))), "exit 1");
    say("%d of 100 children", right);
    pthread_mutex_lock(&mutex);
    is_told = true;
    pthread_cond_signal(&condition);
    pthread_mutex_unlock(&mutex);
    MUST(write(ends[1], "yes", 3));
    for (int i = 0; i < COUNT(waits); i++) {
        void *result;
        pthread_join(threads[i], &result);
        say("%s", (char *)result);
    }
    close(ends[0]), close(ends[1]);
}

// Whoever ends a process does not have to wait for a copy.
TEST(killed_while_it_forks) {
    int right = 0;
    for (int i = 0; i < 20; i++) {
        pid_t child = FORK(
            pthread_t threads[3];
            stop = false;
            for (int j = 0; j < 3; j++) pthread_create(&threads[j], NULL, j ? allocate : change_pair, NULL);
            for (;;) if (fork() == 0) _exit(0); else waitpid(-1, NULL, 0);
        );
        sleep_ms(5 + i);
        kill(child, SIGKILL);
        int status;
        right += waitpid(child, &status, 0) == child && WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL;
    }
    say("%d of 20 were killed", right);
}

static int *map(size_t length, int protection, int flags, int fd) {
    void *memory = mmap(NULL, length, protection, flags, fd, 0);
    if (memory == MAP_FAILED) say("mmap: %s", error_name(errno));
    return memory;
}

static int both_ends(int *memory, size_t length) {
    size_t last = length / sizeof(int) - 1;
    memory[0]++, memory[last]++;
    return memory[0] + memory[last];
}

// A child has all addresses of its parent, also those that nobody has written to, and it can get more.
TEST(after_a_large_mapping) {
    const size_t large = 600 << 20, size = 40 << 20;
    const int own = MAP_PRIVATE | MAP_ANONYMOUS;
    int *gone = map(large, PROT_READ | PROT_WRITE, own, -1);
    both_ends(gone, large);
    int *plain = map(size, PROT_READ | PROT_WRITE, own, -1), *reserved = map(size, PROT_NONE, own, -1);
    int *wiped = map(size, PROT_READ | PROT_WRITE, own, -1);
    both_ends(wiped, size);
    MUST(madvise(wiped, size, MADV_WIPEONFORK));
    munmap(gone, large);
    pid_t child = FORK(
        say("child: %d in what nobody has used, %d in what was wiped", both_ends(plain, size), both_ends(wiped, size));
        MUST(mprotect(reserved, size, PROT_READ | PROT_WRITE));
        say("child: %d in what was only reserved", both_ends(reserved, size));
        int *more = map(large, PROT_READ | PROT_WRITE, own, -1);
        say("child: %d in a new one", both_ends(more, large));
        pid_t grandchild = FORK(say("grandchild: %d %d", both_ends(plain, size), both_ends(more, large)));
        say("%s", outcome(grandchild));
    );
    say("%s", outcome(child));
    say("parent: %d %d", both_ends(plain, size), both_ends(wiped, size));
    munmap(plain, size), munmap(reserved, size), munmap(wiped, size);
}

// The parent uses memory and gives it back. A child only gets what is mapped, and its memory can end before those
// places. It reserves them, as each new thread does for its stack (8 MB) and for its heap (128 MB), and opens them.
static void reserve_in_child(size_t used, size_t reserved) {
    const int own = MAP_PRIVATE | MAP_ANONYMOUS;
    int *gone = map(used, PROT_READ | PROT_WRITE, own, -1);
    both_ends(gone, used);
    MUST(munmap(gone, used));
    pid_t child = FORK(
        int *memory = map(reserved, PROT_NONE, own | MAP_NORESERVE, -1);
        MUST(mprotect(memory, reserved, PROT_READ | PROT_WRITE));
        say("child: %d", both_ends(memory, reserved));
    );
    say("%s", outcome(child));
}
TEST(reserved_after_1) { reserve_in_child(1 << 20, 8 << 20); }
TEST(reserved_after_16) { reserve_in_child(16 << 20, 8 << 20); }
TEST(reserved_after_300) { reserve_in_child(300 << 20, 128 << 20); }

static void *use_heap(UNUSED void *nothing) {
    char *block = malloc(100);
    memset(block, 3, 100);
    say("a thread of the child: %d", block[99]);
    free(block);
    return NULL;
}

TEST(thread_after_free) {
    size_t size = 64 << 20;
    char *volatile block = malloc(size);
    memset(block, 7, size);
    free(block);
    pid_t child = FORK(
        pthread_t thread;
        if (pthread_create(&thread, NULL, use_heap, NULL)) say("no thread");
        else pthread_join(thread, NULL);
    );
    say("%s", outcome(child));
}

TEST(private_mapping) {
    int *memory = map(1 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1);
    memory[0] = 1;
    pid_t child = FORK(
        say("child: %d, and in a page that nobody has used: %d", memory[0], memory[100000]);
        memory[0] = memory[100000] = 2;
        munmap(memory, 4096);
    );
    say("%s", outcome(child));
    say("parent: %d %d", memory[0], memory[100000]);
    munmap(memory, 1 << 20);
}

TEST(shared_mapping) {
    int *memory = map(1 << 20, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1);
    memory[0] = 1;
    pid_t child = FORK(
        pid_t grandchild = FORK(memory[1] = memory[0] + 1);
        outcome(grandchild);
        memory[100000] = memory[1] + 1;
    );
    say("%s", outcome(child));
    say("1 from the parent, %d from the grandchild, %d from the child", memory[1], memory[100000]);
    pid_t children[2];
    for (int i = 0; i < 2; i++) children[i] = FORK(for (int j = 0; j < 100000; j++) __atomic_fetch_add(&memory[2], 1, __ATOMIC_SEQ_CST));
    for (int i = 0; i < 2; i++) outcome(children[i]);
    say("two children have added 100000 each: %d", memory[2]);
    child = FORK(munmap(memory, 1 << 20));
    outcome(child);
    say("a child has unmapped it: %d", memory[0]);
    munmap(memory, 1 << 20);
}

TEST(file_mapping) {
    write_file("file", "one two three");
    int fd = MUST(open("file", O_RDWR));
    char *shared = (char *)map(4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd);
    char *private = (char *)map(4096, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd);
    private[0] = 'O';
    pid_t child = FORK(
        say("child, private: %s", private);
        memcpy(private + 4, "TWO", 3);
        memcpy(shared + 8, "THREE", 5);
    );
    say("%s", outcome(child));
    say("parent, shared: %s", shared);
    say("parent, private, first part: %.7s", private);
    say("the file: %s", read_file("file"));
    munmap(shared, 4096);
    munmap(private, 4096);
    close(fd);
    unlink("file");
}

// Go and Java reserve addresses first, and use them step by step.
TEST(reserved_mapping) {
    int *memory = map(64 << 20, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1);
    MUST(mprotect(memory, 1 << 20, PROT_READ | PROT_WRITE));
    memory[0] = 1;
    pid_t child = FORK(
        MUST(mprotect(memory + (1 << 20), 1 << 20, PROT_READ | PROT_WRITE));
        memory[1 << 20] = memory[0] + 1;
        say("child: %d %d", memory[0], memory[1 << 20]);
    );
    say("%s", outcome(child));
    MUST(mprotect(memory + (1 << 20), 1 << 20, PROT_READ | PROT_WRITE));
    say("parent: %d %d", memory[0], memory[1 << 20]);
    munmap(memory, 64 << 20);
}

TEST(protection) {
    int *memory = map(1 << 20, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1);
    say("reading what is PROT_NONE: %s", outcome(FORK(_exit(*(volatile int *)memory))));
    MUST(mprotect(memory, 1 << 20, PROT_READ));
    say("reading what is PROT_READ: %s", outcome(FORK(_exit(*(volatile int *)memory))));
    say("writing to it: %s", outcome(FORK(*(volatile int *)memory = 1)));
    munmap(memory, 1 << 20);
}

// Random number generators use this, so that parent and child never give the same numbers.
TEST(wiped_mapping) {
    int *memory = map(4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1);
    memory[0] = 1;
    SHOW(madvise(memory, 4096, MADV_WIPEONFORK));
    pid_t child = FORK(say("child: %d", memory[0]));
    say("%s", outcome(child));
    say("parent: %d", memory[0]);
    munmap(memory, 4096);
}
