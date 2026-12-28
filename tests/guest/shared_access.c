// Memory that several processes share, used in every way that a CPU and the kernel can use
// memory. On our machine it is not in the same place as the rest of a program's memory, so
// each kind of access has to work there too.
#include "test.h"
#include <linux/futex.h>
#include <pthread.h>
#include <stdatomic.h>

enum { PAGE = 4096, SIZE = 64 * PAGE };

static void *share(size_t size) {
    return MUST(mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
}

typedef struct __attribute__((packed)) { char before; uint16_t two; uint32_t four; uint64_t eight; unsigned __int128 sixteen; } Unaligned;

TEST(both_ways) {
    int *numbers = share(SIZE);
    say("it begins with %d %d", numbers[0], numbers[SIZE / 4 - 1]);
    numbers[0] = 1;
    numbers[SIZE / 4 - 1] = 2;
    pid_t child = FORK(
        say("the child sees %d %d", numbers[0], numbers[SIZE / 4 - 1]);
        numbers[0] = 3;
        numbers[1000] = 4;);
    say("child: %s", outcome(child));
    say("the parent sees %d %d %d", numbers[0], numbers[1000], numbers[SIZE / 4 - 1]);
    SHOW(munmap(numbers, SIZE));
}

TEST(every_size) {
    volatile uint8_t *bytes = share(PAGE);
    *(volatile uint64_t *)bytes = 0x8877665544332211;
    say("1: %x, 2: %x, 4: %x, 8: %lx", bytes[7], *(volatile uint16_t *)(bytes + 6), *(volatile uint32_t *)(bytes + 4),
        (unsigned long)*(volatile uint64_t *)bytes);
    // With a sign, they are made longer in another way.
    say("1: %d, 2: %d, 4: %ld", *(volatile int8_t *)(bytes + 7), *(volatile int16_t *)(bytes + 6), (long)*(volatile int32_t *)(bytes + 4));
    bytes[0] = 0xaa;
    *(volatile uint16_t *)(bytes + 2) = 0xbbbb;
    *(volatile uint32_t *)(bytes + 4) = 0xcccccccc;
    say("after writing: %lx", (unsigned long)*(volatile uint64_t *)bytes);
    volatile Unaligned *odd = (Unaligned *)(bytes + 101);
    odd->two = 0x1234;
    odd->four = 0x56789abc;
    odd->eight = 0xdef0123456789abc;
    odd->sixteen = (unsigned __int128)0x1122334455667788 << 64 | 0x99aabbccddeeff00;
    say("not aligned: %x %x %lx %lx %lx", odd->two, odd->four, (unsigned long)odd->eight, (unsigned long)(odd->sixteen >> 64), (unsigned long)odd->sixteen);
    volatile float *f = (float *)(bytes + 200);
    volatile double *d = (double *)(bytes + 208);
    *f = 1.5f;
    *d = -2.25;
    say("numbers: %g %g", *f, *d);
    munmap((void *)bytes, PAGE);
}

TEST(copies) {
    char *shared = share(SIZE);
    static char own[SIZE];
    for (int i = 0; i < SIZE; i++) own[i] = i * 7 + i / 256;
    int wrong = 0;
    // From the program to there, inside of it, and back, at places that fit nothing.
    for (int size = 1; size < SIZE / 3; size = size * 3 + 1) {
        memset(shared, 0, SIZE);
        memcpy(shared + 3, own + 1, size);
        wrong += memcmp(shared + 3, own + 1, size) != 0;
        memmove(shared + 8, shared + 3, size);
        wrong += memcmp(shared + 8, own + 1, size) != 0;
        static char back[SIZE];
        memcpy(back, shared + 8, size);
        wrong += memcmp(back, own + 1, size) != 0 || shared[8 + size] != 0;
    }
    say("wrong: %d", wrong);
    memset(shared, 'x', SIZE);
    shared[SIZE - 1] = 0;
    say("strlen %zu, the first z: %s", strlen(shared), strchr(shared, 'z') ? "found" : "none");
    munmap(shared, SIZE);
}

#define COUNT_WITH(type) do { \
    _Atomic type *number = (_Atomic type *)memory; \
    atomic_store(number, 0); \
    int before = 0; \
    pid_t child = FORK(for (int i = 0; i < 20000; i++) atomic_fetch_add(number, 1);); \
    for (int i = 0; i < 20000; i++) { \
        type old = atomic_load(number); \
        while (!atomic_compare_exchange_weak(number, &old, (type)(old + 1))) before++; \
    } \
    outcome(child); \
    say("%s: %lu, as expected: %d", #type, (unsigned long)atomic_load(number), atomic_load(number) == (type)40000); \
} while (0)

TEST(atomic_counters) {
    void *memory = share(PAGE);
    COUNT_WITH(uint8_t);
    COUNT_WITH(uint16_t);
    COUNT_WITH(uint32_t);
    COUNT_WITH(uint64_t);
    munmap(memory, PAGE);
}

TEST(atomic_changes) {
    _Atomic uint32_t *number = share(PAGE);
    atomic_store(number, 0xf0f0);
    say("add %x", atomic_fetch_add(number, 0x10));
    say("sub %x", atomic_fetch_sub(number, 1));
    say("or %x", atomic_fetch_or(number, 0xf));
    say("and %x", atomic_fetch_and(number, 0xff));
    say("xor %x", atomic_fetch_xor(number, 0xffffffff));
    say("exchange %x", atomic_exchange(number, 5));
    uint32_t expected = 6;
    bool changed = atomic_compare_exchange_strong(number, &expected, 7);
    say("compare %d %x", changed, expected);
    changed = atomic_compare_exchange_strong(number, &expected, 7);
    say("compare %d %x", changed, atomic_load(number));
    munmap((void *)number, PAGE);
}

TEST(calls_with_it) {
    // The kernel reads and writes it, and finds names and structures there.
    char *memory = share(SIZE);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0600));
    strcpy(memory, "written from there");
    SHOW(write(fd, memory, strlen(memory)));
    SHOW(pread(fd, memory + 5000, 100, 8));
    say("<%s>", memory + 5000);
    strcpy(memory + 200, "file");
    SHOW(access(memory + 200, R_OK));
    struct stat *stat_there = (struct stat *)(memory + 1024);
    SHOW(stat(memory + 200, stat_there));
    say("size %ld", (long)stat_there->st_size);
    struct iovec *parts = (struct iovec *)(memory + 2048);
    parts[0] = (struct iovec){memory, 7};
    parts[1] = (struct iovec){memory + 12, 6};
    SHOW(pwritev(fd, parts, 2, 0));
    memset(memory + 6000, 0, 100);
    SHOW(pread(fd, memory + 6000, 13, 0));
    say("<%s>", memory + 6000);
    close(fd);
    unlink("file");
    munmap(memory, SIZE);
}

TEST(wait_for_each_other) {
    _Atomic uint32_t *word = share(PAGE);
    pid_t child = FORK(
        for (int i = 0; i < 200; i++) {
            while (atomic_load(word) != 1) syscall(SYS_futex, word, FUTEX_WAIT, 0, NULL, NULL, 0);
            atomic_store(word, 0);
            syscall(SYS_futex, word, FUTEX_WAKE, 1, NULL, NULL, 0);
        });
    for (int i = 0; i < 200; i++) {
        atomic_store(word, 1);
        syscall(SYS_futex, word, FUTEX_WAKE, 1, NULL, NULL, 0);
        while (atomic_load(word) != 0) syscall(SYS_futex, word, FUTEX_WAIT, 1, NULL, NULL, 0);
    }
    say("child: %s", outcome(child));
    munmap((void *)word, PAGE);
}

typedef struct { pthread_mutex_t mutex; pthread_cond_t changed; int turn, sum; } Shared;

TEST(mutex_between_processes) {
    Shared *shared = share(sizeof(Shared));
    pthread_mutexattr_t for_mutex;
    pthread_mutexattr_init(&for_mutex);
    pthread_mutexattr_setpshared(&for_mutex, PTHREAD_PROCESS_SHARED);
    pthread_mutex_init(&shared->mutex, &for_mutex);
    pthread_condattr_t for_condition;
    pthread_condattr_init(&for_condition);
    pthread_condattr_setpshared(&for_condition, PTHREAD_PROCESS_SHARED);
    pthread_cond_init(&shared->changed, &for_condition);
    pid_t children[3];
    for (int number = 0; number < 3; number++) {
        children[number] = FORK(
            for (int i = 0; i < 100; i++) {
                pthread_mutex_lock(&shared->mutex);
                while (shared->turn != number) pthread_cond_wait(&shared->changed, &shared->mutex);
                shared->turn = (number + 1) % 3;
                shared->sum += number + 1;
                pthread_cond_broadcast(&shared->changed);
                pthread_mutex_unlock(&shared->mutex);
            });
    }
    for (int number = 0; number < 3; number++) say("%s", outcome(children[number]));
    say("turn %d, sum %d", shared->turn, shared->sum);
    munmap(shared, sizeof(Shared));
}

TEST(file_in_memory) {
    int fd = MUST(syscall(SYS_memfd_create, "shared", 0));
    MUST(ftruncate(fd, 3 * PAGE));
    char *one = MUST(mmap(NULL, 3 * PAGE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0));
    char *two = MUST(mmap(NULL, PAGE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, PAGE));
    strcpy(one + PAGE, "from the first");
    say("the second mapping has <%s>", two);
    MUST(pwrite(fd, "through the file", 17, PAGE));
    say("both have <%s> <%s>", one + PAGE, two);
    strcpy(two, "from the second");
    char text[20] = "";
    SHOW(pread(fd, text, 16, PAGE));
    say("the file has <%s>", text);
    pid_t child = FORK(strcpy(two + 100, "child"));
    outcome(child);
    say("the child wrote <%s>", one + PAGE + 100);
    SHOW(munmap(two, PAGE));
    say("still there: <%s>", one + PAGE);
    SHOW(munmap(one, 3 * PAGE));
    close(fd);
}

TEST(ordinary_file) {
    write_file("file", "0123456789");
    int fd = MUST(open("file", O_RDWR));
    char *shared = MUST(mmap(NULL, PAGE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0));
    memcpy(shared + 3, "abc", 3);
    SHOW(msync(shared, PAGE, MS_SYNC));
    say("the file has %s", read_file("file"));
    // What is behind the end of the file never gets there.
    say("behind the end: %d", shared[10]);
    strcpy(shared + 8, "too long");
    SHOW(munmap(shared, PAGE));
    say("the file has %s", read_file("file"));
    close(fd);
    unlink("file");
}

TEST(in_part) {
    char *memory = share(4 * PAGE);
    for (int i = 0; i < 4; i++) memory[i * PAGE] = 'a' + i;
    SHOW(munmap(memory + PAGE, PAGE));
    say("%c %c %c", memory[0], memory[2 * PAGE], memory[3 * PAGE]);
    SHOW(msync(memory, 4 * PAGE, MS_SYNC));
    SHOW(munmap(memory, 4 * PAGE));
    SHOW(munmap(memory, 4 * PAGE));
}

static void *compute(void *stop) {
    long sum = 0;
    do sum++;
    while (!atomic_load((_Atomic int *)stop));
    return (void *)sum;
}

TEST(while_a_thread_runs) {
    // The first shared memory of a program changes how all of its threads run.
    pid_t child = FORK(
        static _Atomic int stop;
        pthread_t threads[3];
        for (int i = 0; i < 3; i++) pthread_create(&threads[i], NULL, compute, (void *)&stop);
        sleep_ms(20);
        _Atomic int *shared = share(PAGE);
        atomic_store(shared, 0);
        pthread_t waits;
        pthread_create(&waits, NULL, compute, (void *)shared);
        sleep_ms(20);
        atomic_store(shared, 1);
        void *worked;
        pthread_join(waits, &worked);
        say("a new thread sees it: %d", worked != NULL);
        atomic_store(&stop, 1);
        int others = 0;
        for (int i = 0; i < 3; i++) {
            pthread_join(threads[i], &worked);
            others += worked != NULL;
        }
        say("the others go on: %d", others););
    say("child: %s", outcome(child));
}
