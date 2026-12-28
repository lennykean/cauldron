// Programs that write machine code and run it: Node, Java, PCRE, LuaJIT, .NET and libffi.
// QEMU does not notice what is changed through another mapping, and only reads the code.
// wrong in qemu: mapped_twice not_allowed
#include "tools.h"
#include <pthread.h>

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE, RX = PROT_READ | PROT_EXEC, MEMORY = MAP_PRIVATE | MAP_ANONYMOUS };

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

static int call(void *code) {
    return ((Function *)code)();
}

// What a program has to do before it runs code that it has written.
static void announce(void *code, int length) {
    __builtin___clear_cache((char *)code, (char *)code + length);
}

static char *get(size_t length, int protection) {
    return MUST(mmap(NULL, length, protection, MEMORY, -1, 0));
}

TEST(write_then_run) {
    char *code = get(PAGE, RW);
    int length = put_function(code, 42);
    SHOW(mprotect(code, PAGE, RX));
    announce(code, length);
    SHOW(call(code));
    SHOW(call(code));
    munmap(code, PAGE);
}

TEST(change_protection_and_code) {
    char *code = get(PAGE, RW);
    for (int i = 1; i <= 3; i++) {
        MUST(mprotect(code, PAGE, RW));
        int length = put_function(code, i * 111);
        MUST(mprotect(code, PAGE, RX));
        announce(code, length);
        SHOW(call(code));
    }
    munmap(code, PAGE);
}

TEST(writable_and_executable) {
    char *code = get(PAGE, RW | PROT_EXEC);
    int wrong = 0;
    for (int i = 0; i < 2000; i++) {
        announce(code, put_function(code, i));
        wrong += call(code) != i;
    }
    say("wrong: %d", wrong);
    munmap(code, PAGE);
}

// First so often that it is worth translating, and then changed.
TEST(change_hot_code) {
    char *code = get(PAGE, RW | PROT_EXEC);
    announce(code, put_function(code, 1));
    long sum = 0;
    for (int i = 0; i < 300000; i++) sum += call(code);
    say("sum %ld", sum);
    announce(code, put_function(code, 2));
    sum = 0;
    for (int i = 0; i < 300000; i++) sum += call(code);
    say("sum %ld", sum);
    munmap(code, PAGE);
}

// The one that calls stays the same. Only the one that is called changes.
TEST(change_what_is_called) {
    char *code = get(PAGE, RW | PROT_EXEC);
    char *called = code + 256;
#ifdef __aarch64__
    // stp x29, x30, [sp, #-16]!; bl called; add w0, w0, #1; ldp x29, x30, [sp], #16; ret
    uint32_t caller[] = {0xa9bf7bfd, 0x94000000 | (256 - 4) / 4, 0x11000400, 0xa8c17bfd, 0xd65f03c0};
#else
    // sub rsp, 8; call called; add eax, 1; add rsp, 8; ret
    uint8_t caller[] = {0x48, 0x83, 0xec, 8, 0xe8, 256 - 9, 0, 0, 0, 0x83, 0xc0, 1, 0x48, 0x83, 0xc4, 8, 0xc3};
#endif
    memcpy(code, caller, sizeof caller);
    announce(code, sizeof caller);
    for (int i = 1; i <= 3; i++) {
        announce(called, put_function(called, i * 10));
        long sum = 0;
        for (int j = 0; j < 100000; j++) sum += call(code);
        say("%ld", sum / 100000);
    }
    munmap(code, PAGE);
}

// A function in three places that jump to each other, as compilers like Java's make them. The translation
// has all three, and has to notice a change in any of them.
enum { PLACES = 3, FAR = 300 << 10, FAR_AREA = PLACES * FAR };

// Adds a number to the result, and jumps to the next place, or returns.
static void put_place(char *code, int place, unsigned number) {
    char *to = code + place * FAR;
#ifdef __aarch64__
    uint32_t next = place + 1 < PLACES ? 0x14000000 | (FAR - 4) / 4 : 0xd65f03c0; // b next, or ret
    uint32_t bytes[] = {0x11000000 | (number & 0xfff) << 10, next};               // add w0, w0, #number
#else
    uint8_t bytes[] = {0x05, number, number >> 8, 0, 0, 0xc3, 0, 0, 0, 0}; // add eax, number; ret
    if (place + 1 < PLACES) {
        int32_t distance = FAR - 10;
        bytes[5] = 0xe9; // jmp next
        memcpy(bytes + 6, &distance, sizeof distance);
    }
#endif
    memcpy(to, bytes, sizeof bytes);
    announce(to, sizeof bytes);
}

// Returns how many of many calls had a wrong result.
static int wrong_calls(char *code, int expected, int count) {
    int wrong = 0;
    for (int i = 0; i < count; i++) {
        // The first argument and the result are in the same register on arm64, but not on x86-64.
#ifdef __aarch64__
        wrong += ((int (*)(int))code)(0) != expected;
#else
        int result = 0;
        // Below the stack pointer are 128 bytes that belong to this function.
        __asm__ volatile("lea -128(%%rsp), %%rsp; call *%1; lea 128(%%rsp), %%rsp"
                         : "+a"(result) : "r"(code) : "cc", "memory");
        wrong += result != expected;
#endif
    }
    return wrong;
}

TEST(change_code_in_several_places) {
    char *code = get(FAR_AREA, RW | PROT_EXEC);
    int numbers[PLACES] = {1, 20, 300}, wrong = 0;
    for (int i = 0; i < PLACES; i++) put_place(code, i, numbers[i]);
    for (int round = 0; round < 60; round++) {
        wrong += wrong_calls(code, numbers[0] + numbers[1] + numbers[2], 3000);
        // This one is between them, and is not a part of the function.
        put_function(code + FAR / 2, round);
        announce(code + FAR / 2, 8);
        wrong += wrong_calls(code, numbers[0] + numbers[1] + numbers[2], 3000);
        put_place(code, round % PLACES, numbers[round % PLACES] = round * 7);
    }
    say("wrong: %d", wrong);
    munmap(code, FAR_AREA);
}

static _Atomic int is_over;

static void *change_what_is_between(void *code) {
    // Each thread has a page of its own.
    for (int i = 0; !is_over; i++) announce((char *)code + i % 64 * 64, put_function((char *)code + i % 64 * 64, i));
    return NULL;
}

TEST(change_code_while_others_do) {
    char *code = get(FAR_AREA, RW | PROT_EXEC);
    int numbers[PLACES] = {1, 20, 300}, wrong = 0;
    for (int i = 0; i < PLACES; i++) put_place(code, i, numbers[i]);
    pthread_t threads[2];
    is_over = 0;
    for (int i = 0; i < 2; i++) pthread_create(&threads[i], NULL, change_what_is_between, code + FAR / 2 / PAGE * PAGE + i * FAR);
    for (int round = 0; round < 300; round++) {
        put_place(code, round % PLACES, numbers[round % PLACES] = round * 7);
        wrong += wrong_calls(code, numbers[0] + numbers[1] + numbers[2], 2000);
    }
    is_over = 1;
    for (int i = 0; i < 2; i++) pthread_join(threads[i], NULL);
    say("wrong: %d", wrong);
    munmap(code, FAR_AREA);
}

// The same memory at two addresses: one to write, one to run. .NET does this.
TEST(mapped_twice) {
    int fd = MUST(memfd_create("code", MFD_CLOEXEC));
    MUST(ftruncate(fd, PAGE));
    char *write = MUST(mmap(NULL, PAGE, RW, MAP_SHARED, fd, 0));
    char *run = MUST(mmap(NULL, PAGE, RX, MAP_SHARED, fd, 0));
    for (int i = 1; i <= 3; i++) {
        int length = put_function(write + 64, i * 7);
        announce(write + 64, length);
        announce(run + 64, length);
        SHOW(call(run + 64));
    }
    munmap(write, PAGE);
    SHOW(call(run + 64));
    munmap(run, PAGE);
    close(fd);
}

TEST(other_code_at_the_same_address) {
    char *code = get(PAGE, RW);
    announce(code, put_function(code, 5));
    MUST(mprotect(code, PAGE, RX));
    SHOW(call(code));
    MUST(munmap(code, PAGE));
    char *again = MUST(mmap(code, PAGE, RW, MEMORY | MAP_FIXED, -1, 0));
    announce(again, put_function(again, 6));
    MUST(mprotect(again, PAGE, RX));
    SHOW(call(again));
    munmap(again, PAGE);
}

// Libraries come and go like this with dlopen and dlclose.
TEST(from_files) {
    char bytes[16];
    char *place = get(PAGE, PROT_NONE);
    for (int i = 1; i <= 2; i++) {
        char name[] = {'0' + i, 0};
        int fd = MUST(open(name, O_RDWR | O_CREAT | O_TRUNC, 0755));
        MUST(write(fd, bytes, put_function(bytes, i * 1000)));
        close(fd);
    }
    for (int i = 0; i < 4; i++) {
        char name[] = {'1' + i % 2, 0};
        int fd = MUST(open(name, O_RDONLY));
        MUST(mmap(place, PAGE, RX, MAP_PRIVATE | MAP_FIXED, fd, 0));
        close(fd);
        SHOW(call(place));
    }
    munmap(place, PAGE);
    unlink("1");
    unlink("2");
}

TEST(much_code) {
    enum { FUNCTIONS = 20000, STEP = 16 };
    char *code = get(FUNCTIONS * STEP, RW);
    for (int i = 0; i < FUNCTIONS; i++) put_function(code + i * STEP, i);
    MUST(mprotect(code, FUNCTIONS * STEP, RX));
    announce(code, FUNCTIONS * STEP);
    int wrong = 0;
    for (int round = 0; round < 3; round++) {
        for (int i = 0; i < FUNCTIONS; i++) wrong += call(code + i * STEP) != i;
    }
    say("wrong: %d", wrong);
    munmap(code, FUNCTIONS * STEP);
}

// The functions of libffi and of nested functions in C are on the stack.
TEST(on_the_stack) {
    _Alignas(16) char code[16];
    char *page = (char *)((uintptr_t)code & -PAGE);
    size_t length = ((uintptr_t)code + sizeof code - (uintptr_t)page + PAGE - 1) & -PAGE;
    SHOW(mprotect(page, length, RW | PROT_EXEC));
    announce(code, put_function(code, 99));
    SHOW(call(code));
    MUST(mprotect(page, length, RW));
}

// Docker mounts /dev/shm with `noexec`.
TEST(not_allowed) {
    int fd = MUST(open("/dev/shm/code", O_RDWR | O_CREAT | O_TRUNC, 0755));
    MUST(ftruncate(fd, PAGE));
    void *memory = mmap(NULL, PAGE, RX, MAP_SHARED, fd, 0);
    say("mmap: %s", memory == MAP_FAILED ? error_name(errno) : "allowed");
    memory = MUST(mmap(NULL, PAGE, PROT_READ, MAP_SHARED, fd, 0));
    SHOW(mprotect(memory, PAGE, RX));
    munmap(memory, PAGE);
    close(fd);
    unlink("/dev/shm/code");
}

static char *shared_code;
static Gate written, called;

static void *runs(UNUSED void *argument) {
    for (int i = 0; i < 3 && await(written); i++) {
        long sum = 0;
        for (int j = 0; j < 100000; j++) sum += call(shared_code);
        say("the other thread: %ld", sum / 100000);
        give(called);
    }
    return NULL;
}

TEST(for_another_thread) {
    pthread_t thread;
    shared_code = get(PAGE, RW | PROT_EXEC);
    written = gate();
    called = gate();
    MUST(pthread_create(&thread, NULL, runs, NULL) ? -1 : 0);
    for (int i = 1; i <= 3; i++) {
        announce(shared_code, put_function(shared_code, i * 100));
        give(written);
        await(called);
    }
    pthread_join(thread, NULL);
    close_gate(written);
    close_gate(called);
    munmap(shared_code, PAGE);
}

TEST(after_fork) {
    char *code = get(PAGE, RW | PROT_EXEC);
    announce(code, put_function(code, 1));
    SHOW(call(code));
    say("%s", outcome(CHILD(
        say("child: %d", call(code));
        announce(code, put_function(code, 2));
        say("child: %d", call(code)))));
    // The child has changed its own copy.
    SHOW(call(code));
    munmap(code, PAGE);
}

// On x86-64, a program does not have to say that it has changed code.
TEST(change_without_notice) {
    char *code = get(PAGE, RW | PROT_EXEC);
    int wrong = 0;
    for (int i = 0; i < 2000; i++) {
        UNUSED int length = put_function(code, i);
#ifdef __aarch64__
        announce(code, length);
#endif
        wrong += call(code) != i;
    }
    say("wrong: %d", wrong);
    munmap(code, PAGE);
}

enum { FUNCTIONS = 120000, SPACE = 16, MANY = 40 };

static pthread_barrier_t all_are_there;

static void *call_together(void *code) {
    pthread_barrier_wait(&all_are_there);
    return (void *)(long)call(code);
}

// The emulator remembers all code that it has seen, and forgets it when some of it is not
// executable any more. That memory goes to the threads that start next.
TEST(threads_after_much_code) {
    char *code = get(FUNCTIONS * SPACE, RW);
    for (int round = 1; round <= 3; round++) {
        long wrong = 0;
        for (int i = 0; i < FUNCTIONS; i++) announce(code + i * SPACE, put_function(code + i * SPACE, i));
        MUST(mprotect(code, FUNCTIONS * SPACE, RX));
        for (int i = 0; i < FUNCTIONS; i++) wrong += call(code + i * SPACE) != (i & 0xffff);
        MUST(mprotect(code, FUNCTIONS * SPACE, RW));
        MUST(mprotect(code, FUNCTIONS * SPACE, RX));
        int count = MANY * round;
        pthread_t threads[MANY * 3];
        pthread_barrier_init(&all_are_there, NULL, count);
        for (int i = 0; i < count; i++) MUST(pthread_create(&threads[i], NULL, call_together, code + i * SPACE));
        for (int i = 0; i < count; i++) {
            void *result;
            pthread_join(threads[i], &result);
            wrong += (long)result != i;
        }
        say("%d threads, wrong: %ld", count, wrong);
        MUST(mprotect(code, FUNCTIONS * SPACE, RW));
    }
    munmap(code, FUNCTIONS * SPACE);
}
