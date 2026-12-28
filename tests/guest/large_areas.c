// Large areas that a program reserves first, makes writable, and gives back. V8, Go and Java
// have their heaps in such areas. Usually they do not touch most of what they have opened, and
// a new area only has zeros, whatever was there before.
#include "test.h"
#include <pthread.h>
#include <stdatomic.h>

enum { PAGE = 4096, LENGTH = 20 << 20, RW = PROT_READ | PROT_WRITE };

static char *reserve(void) {
    return MUST(mmap(NULL, LENGTH, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
}

static int pages_with_something(const char *memory) {
    int count = 0;
    for (int page = 0; page < LENGTH / PAGE; page++) {
        bool is_empty = true;
        for (int i = 0; i < PAGE; i += 8) is_empty &= *(const uint64_t *)(memory + page * PAGE + i) == 0;
        count += !is_empty;
    }
    return count;
}

// Most tests only write there, and to read everything takes long.
static int pages_that_begin_with_something(const char *memory) {
    int count = 0;
    for (int page = 0; page < LENGTH / PAGE; page++) count += *(const uint64_t *)(memory + page * PAGE) != 0;
    return count;
}

static uint32_t pattern(int page) { return page * 0x9E3779B9u | 1; }

static void write_all(char *memory) {
    for (int page = 0; page < LENGTH / PAGE; page++) *(uint32_t *)(memory + page * PAGE) = pattern(page);
}

static int wrong_pages(const char *memory) {
    int count = 0;
    for (int page = 0; page < LENGTH / PAGE; page++) count += *(const uint32_t *)(memory + page * PAGE) != pattern(page);
    return count;
}

TEST(given_back_at_once) {
    char *memory = reserve();
    // This is what V8 does with the area for its code.
    int opened = mprotect(memory, LENGTH, RW | PROT_EXEC), given_back = madvise(memory, LENGTH, MADV_DONTNEED);
    say("%d %d, pages with something: %d", opened, given_back, pages_with_something(memory));
    write_all(memory);
    say("wrong pages: %d", wrong_pages(memory));
    MUST(madvise(memory, LENGTH, MADV_DONTNEED));
    say("pages with something: %d", pages_with_something(memory));
    munmap(memory, LENGTH);
}

// Opens an area, writes to it in some way, and gives it back, without any other call in between.
#define WRITE_AND_GIVE_BACK(...) do { \
    char *memory = reserve(), *middle = memory + LENGTH / 2 + 123 * PAGE; \
    int opened = mprotect(memory, LENGTH, RW); \
    __VA_ARGS__; \
    int given_back = madvise(memory, LENGTH, MADV_DONTNEED); \
    say("%s: %d %d, pages with something: %d", #__VA_ARGS__, opened, given_back, pages_with_something(memory)); \
    munmap(memory, LENGTH); } while (0)

// The compiler must not know which bytes, or it leaves out what nobody reads.
static volatile int one = 1;

TEST(written_in_between) {
    WRITE_AND_GIVE_BACK(*(volatile char *)middle = one);
    WRITE_AND_GIVE_BACK(*(volatile char *)memory = one);
    WRITE_AND_GIVE_BACK(((volatile char *)memory)[LENGTH - 1] = one);
    WRITE_AND_GIVE_BACK(*(volatile uint64_t *)(middle - 4) = one);
    WRITE_AND_GIVE_BACK(*(volatile double *)(middle + 8) = one);
    WRITE_AND_GIVE_BACK(__atomic_fetch_add((int *)middle, one, __ATOMIC_SEQ_CST));
    WRITE_AND_GIVE_BACK(__atomic_exchange_n((long *)middle, one, __ATOMIC_SEQ_CST));
    WRITE_AND_GIVE_BACK(memset(middle, one, 3));
    WRITE_AND_GIVE_BACK(memset(middle + 100, one, 5 * PAGE));
    WRITE_AND_GIVE_BACK(memcpy(middle, "0123456789abcdef0123456789abcdef", 32));
    WRITE_AND_GIVE_BACK(write_all(memory));
}

TEST(only_a_part_is_given_back) {
    char *memory = reserve(), *middle = memory + LENGTH / 2;
    mprotect(memory, LENGTH, RW);
    madvise(middle, LENGTH / 2, MADV_DONTNEED);
    write_all(memory);
    say("wrong pages: %d", wrong_pages(memory));
    MUST(madvise(middle, LENGTH / 2, MADV_DONTNEED));
    say("wrong pages: %d", wrong_pages(memory));
    munmap(memory, LENGTH);
}

TEST(stays_after_other_calls) {
    int ends[2];
    MUST(pipe(ends));
    MUST(write(ends[1], "from the kernel", 16));
    char *memory = reserve();
    mprotect(memory, LENGTH, RW);
    memory[5 * PAGE] = one;
    getpid();
    say("%d, pages with something: %d", memory[5 * PAGE], pages_with_something(memory));
    char *second = reserve();
    mprotect(second, LENGTH, RW);
    ssize_t got = read(ends[0], second + LENGTH / 2, 16);
    say("%zd bytes: %s", got, second + LENGTH / 2);
    MUST(madvise(second, LENGTH, MADV_DONTNEED));
    say("pages with something: %d", pages_with_something(second));
    // What is written long after the last call belongs to the area too.
    char *third = reserve();
    mprotect(third, LENGTH, RW);
    write_all(third);
    MUST(munmap(third, LENGTH));
    char *again = MUST(mmap(third, LENGTH, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    say("pages with something in new memory: %d", pages_with_something(again));
    munmap(again, LENGTH);
    munmap(memory, LENGTH);
    munmap(second, LENGTH);
    close(ends[0]);
    close(ends[1]);
}

TEST(a_child_has_a_copy) {
    char *memory = reserve();
    mprotect(memory, LENGTH, RW);
    memory[LENGTH / 2] = one;
    pid_t child = fork();
    if (child == 0) {
        memory[LENGTH / 2 + 1] = 2;
        memory[LENGTH - 1] = 3;
        say("child: %d %d %d, pages with something: %d", memory[LENGTH / 2], memory[LENGTH / 2 + 1], memory[LENGTH - 1],
            pages_with_something(memory));
        _exit(0);
    }
    say("%s", outcome(child));
    say("parent: %d %d, pages with something: %d", memory[LENGTH / 2], memory[LENGTH / 2 + 1], pages_with_something(memory));
    munmap(memory, LENGTH);
}

static _Atomic(char *) area;
static atomic_int turn;

static void *write_when_told(UNUSED void *nothing) {
    while (atomic_load(&turn) != 1) {}
    write_all(area);
    atomic_store(&turn, 2);
    return NULL;
}

TEST(another_thread_writes) {
    pthread_t thread;
    turn = 0;
    area = reserve();
    pthread_create(&thread, NULL, write_when_told, NULL);
    // So that the thread has begun to wait.
    sleep_ms(20);
    mprotect(area, LENGTH, RW);
    atomic_store(&turn, 1);
    while (atomic_load(&turn) != 2) {}
    say("wrong pages: %d", wrong_pages(area));
    pid_t child = FORK(say("child, wrong pages: %d", wrong_pages(area)));
    say("%s", outcome(child));
    pthread_join(thread, NULL);
    munmap(area, LENGTH);
}

static atomic_int problems;

static void *open_and_use(UNUSED void *nothing) {
    for (int i = 0; i < 4; i++) {
        char *memory = reserve();
        mprotect(memory, LENGTH, RW);
        if (i % 2) madvise(memory, LENGTH, MADV_DONTNEED);
        write_all(memory);
        problems += wrong_pages(memory);
        madvise(memory, LENGTH, MADV_DONTNEED);
        problems += pages_that_begin_with_something(memory);
        munmap(memory, LENGTH);
    }
    return NULL;
}

TEST(several_threads_at_once) {
    pthread_t threads[3];
    problems = 0;
    for (int i = 0; i < COUNT(threads); i++) pthread_create(&threads[i], NULL, open_and_use, NULL);
    for (int i = 0; i < COUNT(threads); i++) pthread_join(threads[i], NULL);
    say("wrong pages: %d", problems);
}

static sigjmp_buf back;
static volatile int fault_code;
static void *volatile fault_address;

static void note(int UNUSED number, siginfo_t *info, void UNUSED *context) {
    fault_code = info->si_code;
    fault_address = info->si_addr;
    siglongjmp(back, 1);
}

TEST(closed_again) {
    struct sigaction action = {.sa_sigaction = note, .sa_flags = SA_SIGINFO};
    MUST(sigaction(SIGSEGV, &action, NULL));
    char *memory = reserve(), *middle = memory + LENGTH / 2;
    for (int i = 0; i < 4; i++) {
        mprotect(memory, LENGTH, RW);
        if (i & 1) *(volatile char *)middle = one;
        mprotect(memory, LENGTH, i & 2 ? PROT_READ : PROT_NONE);
        if (sigsetjmp(back, 1) == 0) {
            *(volatile char *)(middle + 77) = one;
            say("nothing happened");
        } else {
            say("%s at %td", fault_code == SEGV_ACCERR ? "SEGV_ACCERR" : "another reason", (char *)fault_address - middle);
        }
    }
    say("still there: %d", *middle);
    munmap(memory, LENGTH);
    signal(SIGSEGV, SIG_DFL);
}

static atomic_int beats;
static char *volatile beaten;

static void beat(UNUSED int number) {
    beaten[beats++ * PAGE % LENGTH] = 7;
}

TEST(signals_in_between) {
    signal(SIGUSR1, beat);
    int lost = 0;
    for (int i = 0; i < 5; i++) {
        char *memory = beaten = reserve();
        sigset_t signals, before;
        sigemptyset(&signals);
        sigaddset(&signals, SIGUSR1);
        sigprocmask(SIG_BLOCK, &signals, &before);
        beats = 0;
        raise(SIGUSR1);
        // The handler runs as soon as this call ends, and writes to the area.
        mprotect(memory, LENGTH, RW);
        sigprocmask(SIG_SETMASK, &before, NULL);
        lost += beats != 1 || memory[0] != 7 || pages_that_begin_with_something(memory) != 1;
        MUST(madvise(memory, LENGTH, MADV_DONTNEED));
        lost += pages_that_begin_with_something(memory);
        munmap(memory, LENGTH);
    }
    say("lost: %d", lost);
    signal(SIGUSR1, SIG_DFL);
}

static atomic_bool is_over;

static void *make_calls(void *page) {
    while (!is_over) mprotect(page, PAGE, RW);
    return NULL;
}

// The same instruction writes to the same address each time, and the area behind it is a new one.
TEST(opened_again_and_again) {
    char *page = MUST(mmap(NULL, PAGE, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    pthread_t thread;
    is_over = false;
    pthread_create(&thread, NULL, make_calls, page);
    int written = 0;
    for (int i = 0; i < 100; i++) {
        char *memory = reserve();
        mprotect(memory, LENGTH, RW);
        *(volatile char *)memory = 1;
        written += memory[0] == 1 && memory[LENGTH - 1] == 0;
        munmap(memory, LENGTH);
    }
    is_over = true;
    pthread_join(thread, NULL);
    munmap(page, PAGE);
    say("written: %d", written);
}
