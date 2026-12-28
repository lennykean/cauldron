// The same part of a file, mapped more than once. Each mapping has addresses of its own, and all
// show the same memory. .NET writes code through one of them and runs it in another one. Buffers
// that go round are mapped twice, one behind the other.
// QEMU does not notice what is changed through another mapping.
// wrong in qemu: in_a_child write_here_and_run_there change_hot_code
#include "tools.h"
#include <linux/futex.h>
#include <pthread.h>
#include <sys/ipc.h>
#include <sys/shm.h>
#include <sys/syscall.h>

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE, RX = PROT_READ | PROT_EXEC };

typedef int Function(void);

// Writes a function that returns a number. Returns its length.
#ifdef __aarch64__
static int put_function(void *to, unsigned number) {
    uint32_t code[] = {0x52800000 | (number & 0xffff) << 5, 0xd65f03c0}; // mov w0, #number; ret
    memcpy(to, code, sizeof code);
    return sizeof code;
}
#else
static int put_function(void *to, unsigned number) {
    uint8_t code[] = {0xb8, number, number >> 8, 0, 0, 0xc3}; // mov eax, number; ret
    memcpy(to, code, sizeof code);
    return sizeof code;
}
#endif

static int new_file(long pages) {
    int fd = MUST(memfd_create("twice", MFD_CLOEXEC));
    MUST(ftruncate(fd, pages * PAGE));
    return fd;
}

static char *map(int fd, long page, long count, int protection) {
    return MUST(mmap(NULL, count * PAGE, protection, MAP_SHARED, fd, page * PAGE));
}

static int overlap(char *a, long a_pages, char *b, long b_pages) {
    return a < b + b_pages * PAGE && b < a + a_pages * PAGE;
}

TEST(addresses_of_their_own) {
    int fd = new_file(4);
    char *one = map(fd, 0, 1, RW), *two = map(fd, 0, 2, RW), *all = map(fd, 0, 4, PROT_READ), *last = map(fd, 1, 3, RW);
    say("overlaps: %d %d %d %d %d %d", overlap(one, 1, two, 2), overlap(one, 1, all, 4), overlap(one, 1, last, 3),
        overlap(two, 2, all, 4), overlap(two, 2, last, 3), overlap(all, 4, last, 3));
    strcpy(one, "from one");
    strcpy(two + PAGE, "from two");
    strcpy(last + 2 * PAGE, "from last");
    say("%s, %s, %s", two, last, all + 3 * PAGE);
    say("%s, %s", all, all + PAGE);
    // One ends, and the others stay.
    MUST(munmap(two, 2 * PAGE));
    strcpy(last, "still there");
    say("%s, %s", one, all + PAGE);
    MUST(munmap(one, PAGE));
    say("%s", all);
    char *again = map(fd, 0, 2, RW);
    say("overlaps: %d %d", overlap(again, 2, all, 4), overlap(again, 2, last, 3));
    say("%s, %s", again, again + PAGE);
    munmap(again, 2 * PAGE);
    munmap(all, 4 * PAGE);
    munmap(last, 3 * PAGE);
    close(fd);
}

TEST(many_times) {
    enum { MANY = 200 };
    static char *places[MANY];
    int fd = new_file(1), same = 0, wrong = 0;
    for (int i = 0; i < MANY; i++) places[i] = map(fd, 0, 1, RW);
    for (int i = 0; i < MANY; i++) {
        for (int j = 0; j < i; j++) same += places[i] == places[j];
    }
    for (int i = 0; i < MANY; i++) {
        *(volatile int *)places[i] = i;
        wrong += *(volatile int *)places[(i * 7) % MANY] != i;
    }
    for (int i = 0; i < MANY; i += 2) MUST(munmap(places[i], PAGE));
    *places[1] = 77;
    for (int i = 1; i < MANY; i += 2) wrong += *places[i] != 77;
    for (int i = 1; i < MANY; i += 2) MUST(munmap(places[i], PAGE));
    say("same: %d, wrong: %d", same, wrong);
    close(fd);
}

// Often enough to be worth translating.
TEST(in_hot_code) {
    int fd = new_file(1);
    volatile uint64_t *one = (uint64_t *)map(fd, 0, 1, RW), *two = (uint64_t *)map(fd, 0, 1, RW);
    uint64_t sum = 0;
    for (int i = 0; i < 300000; i++) {
        one[i % 512] = i;
        two[(i + 1) % 512] += 3;
        sum += two[i % 512] ^ one[(i + 1) % 512];
        __atomic_fetch_add(&two[7], 1, __ATOMIC_SEQ_CST);
        __atomic_fetch_add(&one[7], 1, __ATOMIC_SEQ_CST);
    }
    say("sum %lu", (unsigned long)sum);
    memmove((char *)two + 100, (char *)one, 1000);
    say("moved: %d", memcmp((char *)one + 100, (char *)two + 100, 1000));
    munmap((void *)one, PAGE);
    munmap((void *)two, PAGE);
    close(fd);
}

TEST(parts) {
    int fd = new_file(4);
    char *first = map(fd, 0, 4, RW), *second = map(fd, 0, 4, RW);
    MUST(munmap(second + PAGE, PAGE));
    strcpy(second + 2 * PAGE, "behind the gap");
    say("%s", first + 2 * PAGE);
    SHOW(mprotect(second + 3 * PAGE, PAGE, PROT_READ));
    SHOW(mprotect(second, 4 * PAGE, PROT_READ));
    SHOW(msync(second, PAGE, MS_SYNC));
    SHOW(msync(second, 4 * PAGE, MS_SYNC));
    SHOW(madvise(second + 2 * PAGE, PAGE, MADV_DONTNEED));
    say("%s", second + 2 * PAGE);
    SHOW(syscall(SYS_mprotect, second + 100, PAGE, RW)); // musl would round the address.
    SHOW(munmap(second + 100, PAGE));
    say("shorter: %d", mremap(second + 2 * PAGE, 2 * PAGE, PAGE, 0) == second + 2 * PAGE);
    munmap(second, 4 * PAGE);
    munmap(first, 4 * PAGE);
    close(fd);
}

// In the order of their addresses, which is not the same everywhere, so this only counts them.
TEST(in_the_list) {
    int fd = new_file(2);
    char *first = map(fd, 0, 2, RW), *second = map(fd, 1, 1, PROT_READ), *third = map(fd, 0, 1, RW);
    char line[512];
    int found = 0;
    FILE *maps = fopen("/proc/self/maps", "r");
    CHECK(maps);
    while (fgets(line, sizeof line, maps)) {
        unsigned long start, end, offset;
        char rights[5];
        if (!strstr(line, "memfd:twice")) continue;
        CHECK(sscanf(line, "%lx-%lx %4s %lx", &start, &end, rights, &offset) == 4);
        char *address = (char *)start;
        int number = address == first ? 1 : address == second ? 2 : address == third ? 3 : 0;
        found |= 1 << number;
        if (number == 2) say("%s %lx, %lu bytes", rights, offset, end - start);
    }
    fclose(maps);
    say("found: %x", found);
    munmap(first, 2 * PAGE);
    munmap(second, PAGE);
    munmap(third, PAGE);
    close(fd);
}

// The kernel gets addresses of all of them.
TEST(in_calls) {
    int fd = new_file(1), ends[2];
    char *one = map(fd, 0, 1, RW), *two = map(fd, 0, 1, RW);
    MUST(pipe(ends));
    strcpy(one, "through a pipe");
    SHOW(write(ends[1], two, 15));
    SHOW(read(ends[0], two + 100, 15));
    say("%s", one + 100);
    struct iovec pieces[] = {{two, 7}, {one + 7, 8}};
    memcpy(two + 200, pieces, sizeof pieces);
    SHOW(writev(ends[1], (struct iovec *)(two + 200), 2));
    SHOW(read(ends[0], one + 300, 15));
    say("%s", two + 300);
    munmap(one, PAGE);
    munmap(two, PAGE);
    close(ends[0]);
    close(ends[1]);
    close(fd);
}

static sigjmp_buf back;

static void go_back(int signal) {
    siglongjmp(back, signal);
}

// Reads there once, or so often that it is worth translating. Returns the signal, or 0.
static int touch(volatile char *at, int is_write, int count) {
    int signal = sigsetjmp(back, 1);
    if (signal) return signal;
    for (int i = 0; i < count; i++) {
        if (is_write) at[i % 64] = 1;
        else (void)at[i % 64];
    }
    return 0;
}

static void attack(const char *name, char *at, int file) {
    int ends[2];
    MUST(pipe(ends));
    MUST(write(ends[1], "text", 4));
    say("%s: reads %d %d, writes %d %d", name, touch(at, 0, 1), touch(at, 0, 100000), touch(at, 1, 1), touch(at, 1, 100000));
    SHOW(write(file, at, 4));
    SHOW(read(ends[0], at, 4));
    struct timespec moment = {0, 1};
    SHOW(syscall(SYS_futex, at, FUTEX_WAIT, 77, &moment));
    close(ends[0]);
    close(ends[1]);
}

// The memory that another process shares is not there for this one, by no name, and neither is
// what this process has unmapped.
TEST(memory_of_others) {
    struct sigaction action = {.sa_handler = go_back}, before;
    sigaction(SIGSEGV, &action, &before);
    int fd = new_file(1), other = new_file(1), file = new_file(1), told[2], over[2];
    MUST(pipe(told));
    MUST(pipe(over));
    char *one = map(fd, 0, 1, RW), *two = map(fd, 0, 1, RW), *secret, byte;
    int child = MUST(fork());
    if (child == 0) {
        secret = map(other, 0, 1, RW);
        strcpy(secret, "secret");
        MUST(write(told[1], &secret, sizeof secret));
        MUST(read(over[0], &byte, 1));
        _exit(strcmp(secret, "secret") != 0);
    }
    MUST(read(told[0], &secret, sizeof secret));
    attack("another process", secret, file);
    // With one machine, this is another name of the same place. With others, it is any address.
    char *by_name = secret + (two - one);
    if (by_name != one && by_name != two) attack("by name", by_name, file);
    else attack("by name", secret, file);
    MUST(write(over[1], "", 1));
    int status;
    MUST(waitpid(child, &status, 0));
    say("the child still has its secret: %d", status == 0);
    MUST(munmap(two, PAGE));
    MUST(mprotect(one, PAGE, PROT_READ));
    say("only to read: reads %d %d, writes %d %d", touch(one, 0, 1), touch(one, 0, 100000), touch(one, 1, 1), touch(one, 1, 100000));
    MUST(mprotect(one, PAGE, PROT_NONE));
    attack("without access", one, file);
    MUST(munmap(one, PAGE));
    attack("unmapped", one, file);
    attack("the other name of it", two, file);
    sigaction(SIGSEGV, &before, NULL);
    int all[] = {fd, other, file, told[0], told[1], over[0], over[1]};
    for (int i = 0; i < COUNT(all); i++) close(all[i]);
}

static int *waits_here;

static void *wait_there(void *unused) {
    while (__atomic_load_n(waits_here, __ATOMIC_SEQ_CST) == 0) syscall(SYS_futex, waits_here, FUTEX_WAIT, 0, NULL);
    return unused;
}

TEST(wait_for_each_other) {
    int fd = new_file(1);
    int *one = (int *)map(fd, 0, 1, RW), *two = (int *)map(fd, 0, 1, RW);
    waits_here = one;
    pthread_t thread;
    MUST(pthread_create(&thread, NULL, wait_there, NULL));
    usleep(20000);
    __atomic_store_n(two, 1, __ATOMIC_SEQ_CST);
    syscall(SYS_futex, two, FUTEX_WAKE, 1);
    pthread_join(thread, NULL);
    say("woke up");
    munmap(one, PAGE);
    munmap(two, PAGE);
    close(fd);
}

TEST(in_a_child) {
    int fd = new_file(1);
    char *one = map(fd, 0, 1, RW), *two = map(fd, 0, 1, RW), *own = map(fd, 0, 1, RW);
    MUST(madvise(own, PAGE, MADV_DONTFORK));
    int child = MUST(fork());
    if (child == 0) {
        strcpy(two, "from the child");
        munmap(one, PAGE);
        strcat(two, ", twice");
        errno = 0;
        int is_there = msync(own, PAGE, MS_ASYNC) == 0;
        _exit(is_there);
    }
    int status;
    MUST(waitpid(child, &status, 0));
    say("%s, %d", one, WEXITSTATUS(status));
    munmap(one, PAGE);
    munmap(two, PAGE);
    munmap(own, PAGE);
    close(fd);
}

TEST(blocks) {
    int id = MUST(shmget(IPC_PRIVATE, 2 * PAGE, IPC_CREAT | 0600));
    char *one = MUST(shmat(id, NULL, 0)), *two = MUST(shmat(id, NULL, 0));
    MUST(shmctl(id, IPC_RMID, NULL));
    say("overlaps: %d", overlap(one, 2, two, 2));
    strcpy(one + PAGE, "in a block");
    say("%s", two + PAGE);
    SHOW(shmdt(two + PAGE));
    SHOW(shmdt(one));
    strcpy(two, "still there");
    say("%s", two);
    SHOW(shmdt(two));
}

// --- What .NET does ------------------------------------------------------------------------
//
// The code is in one large mapping that nobody can write to. Whoever wants to write maps that part
// a second time. The list of those is as in .NET, where `forget_writable` takes the first one that
// contains the address. That is only right if no two of them overlap.

enum { CODE_PAGES = 64, THREADS = 4, ROUNDS = 400, SLOTS_PER_PAGE = 16, SLOT = PAGE / SLOTS_PER_PAGE };

typedef struct Block {
    struct Block *next;
    char *writable, *code;
    size_t size;
    int uses;
} Block;

static Block *blocks;
static pthread_mutex_t blocks_lock = PTHREAD_MUTEX_INITIALIZER;
static char *code;
static int code_file, not_found, maps_made;

static char *make_writable(char *at, size_t size) {
    size_t from = (at - code) & -PAGE, end = (at - code + size + PAGE - 1) & -PAGE;
    pthread_mutex_lock(&blocks_lock);
    Block *block = blocks;
    while (block && (block->code > at || at + size > block->code + block->size)) block = block->next;
    if (!block) {
        block = malloc(sizeof *block);
        *block = (Block){blocks, map(code_file, from / PAGE, (end - from) / PAGE, RW), code + from, end - from, 0};
        blocks = block;
        maps_made++;
    }
    block->uses++;
    pthread_mutex_unlock(&blocks_lock);
    return block->writable + (at - block->code);
}

static void forget_writable(char *at) {
    pthread_mutex_lock(&blocks_lock);
    Block **place = &blocks;
    while (*place && (at < (*place)->writable || at >= (*place)->writable + (*place)->size)) place = &(*place)->next;
    Block *block = *place;
    if (!block) {
        not_found++; // ".NET: The RW block to unmap was not found"
    } else if (--block->uses == 0) {
        *place = block->next;
        MUST(munmap(block->writable, block->size));
        free(block);
    }
    pthread_mutex_unlock(&blocks_lock);
}

// Every thread has some slots in all pages. So the parts that they map overlap in many ways.
static void *write_and_run(void *argument) {
    long own = (long)argument, wrong = 0;
    unsigned random = 1 + own;
    for (int round = 0; round < ROUNDS; round++) {
        random = random * 1103515245 + 12345;
        int page = (random >> 16) % (CODE_PAGES - 4), pages = (random >> 8) % 4;
        int slot = own + THREADS * ((random >> 24) % (SLOTS_PER_PAGE / THREADS));
        char *first = code + page * PAGE + slot * SLOT, *last = first + pages * PAGE;
        char *inner = make_writable(last, 32);
        put_function(inner + 32, round + 1);
        // Usually a larger part, which comes while the small one is there and ends after it.
        char *writable = make_writable(first, last - first + 32);
        put_function(writable, round);
        put_function(inner + 64, round + 3);
        forget_writable(inner);
        put_function(writable + (last - first), round + 2);
        forget_writable(writable);
        __builtin___clear_cache(first, first + SLOT);
        __builtin___clear_cache(last, last + SLOT);
        wrong += ((Function *)first)() != (pages ? round : round + 2);
        wrong += ((Function *)last)() != round + 2;
        wrong += ((Function *)(last + 32))() != round + 1;
        wrong += ((Function *)(last + 64))() != round + 3;
    }
    return (void *)wrong;
}

TEST(write_here_and_run_there) {
    code_file = new_file(CODE_PAGES);
    code = map(code_file, 0, CODE_PAGES, PROT_NONE);
    for (int i = 0; i < CODE_PAGES; i++) MUST(mprotect(code + i * PAGE, PAGE, RX));
    pthread_t threads[THREADS];
    long wrong = 0;
    for (long i = 0; i < THREADS; i++) MUST(pthread_create(&threads[i], NULL, write_and_run, (void *)i));
    for (int i = 0; i < THREADS; i++) {
        void *result;
        pthread_join(threads[i], &result);
        wrong += (long)result;
    }
    int left = 0;
    for (Block *block = blocks; block; block = block->next) left++;
    say("wrong: %ld, not found: %d, left: %d, mapped: %s", wrong, not_found, left, maps_made > 100 ? "often" : "rarely");
    // The end of the code: it becomes writable where it is, for zeros.
    char *writable = MUST(mmap(code, CODE_PAGES * PAGE, RW, MAP_SHARED | MAP_FIXED, code_file, 0));
    say("same place: %d", writable == code);
    memset(code, 0, CODE_PAGES * PAGE);
    MUST(munmap(code, CODE_PAGES * PAGE));
    close(code_file);
}

// Hot code changes through the other mapping.
TEST(change_hot_code) {
    int fd = new_file(1);
    char *run = map(fd, 0, 1, PROT_NONE), *write = map(fd, 0, 1, RW);
    MUST(mprotect(run, PAGE, RX));
    for (int i = 1; i <= 3; i++) {
        __builtin___clear_cache(run, run + put_function(write, i));
        long sum = 0;
        for (int j = 0; j < 200000; j++) sum += ((Function *)run)();
        say("sum %ld", sum);
    }
    munmap(write, PAGE);
    say("%d", ((Function *)run)());
    munmap(run, PAGE);
    close(fd);
}
