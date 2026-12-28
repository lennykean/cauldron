// Far addresses at the edges of our memory: next to shared memory that is as large as possible, and where the places for
// the process's own memory end.
#include "test.h"
#include <setjmp.h>

#define KB ((size_t)1 << 10)
#define MB ((size_t)1 << 20)
#define GB ((size_t)1 << 30)
#define TB ((size_t)1 << 40)
#define RW (PROT_READ | PROT_WRITE)
#define ANY (MAP_PRIVATE | MAP_ANONYMOUS)

// Something far away, so that the process has a table.
static uint64_t *begin(void) { return MUST(mmap((void *)(5 * TB), MB, RW, ANY | MAP_FIXED_NOREPLACE, -1, 0)); }

// Maps a file `views` times that is as large as possible. We have less room for shared memory than Linux.
static size_t share(char *views[], int count) {
    for (size_t length = 1016 * MB; length > 800 * MB; length -= 8 * MB) {
        int fd = MUST(memfd_create("all", 0)), done = 0;
        MUST(ftruncate(fd, length));
        while (done < count && (views[done] = mmap(NULL, length, RW, MAP_SHARED, fd, 0)) != MAP_FAILED) done++;
        close(fd);
        if (done == count) return length;
        while (done > 0) munmap(views[--done], length);
    }
    say("no shared memory");
    exit(1);
}

TEST(two_views) {
    char *views[2];
    uint64_t *far = begin();
    size_t length = share(views, 2);
    int wrong = 0;
    for (int round = 0; round < 3000; round++) {
        for (size_t at = length - 70 * MB; at < length; at += 5 * MB + 8) {
            *(uint64_t *)(views[0] + at) = round + at;
            wrong += *(volatile uint64_t *)(views[1] + at) != round + at;
            far[at / 8 % 1000] = round;
            *(uint64_t *)(views[1] + at) = round;
            wrong += *(volatile uint64_t *)(views[0] + at) != (uint64_t)round;
        }
    }
    say("wrong: %d", wrong);
    for (int i = 0; i < 2; i++) munmap(views[i], length);
    munmap(far, MB);
}

static sigjmp_buf back;
static void jump(UNUSED int signal) { siglongjmp(back, 1); }
static void catch_all(void) {
    struct sigaction action = {.sa_handler = jump, .sa_flags = SA_NODEFER};
    sigaction(SIGSEGV, &action, NULL);
    sigaction(SIGBUS, &action, NULL);
}

__attribute__((noinline)) static uint64_t touch(volatile uint64_t *at, uint64_t value) { *at = value; return *at; }

// Nothing is at these addresses, so nothing may come of writing there, also when the code is translated.
TEST(wrong_addresses) {
    const uint64_t mark = 0x1234567890abcdef;
    char *shared;
    uint64_t *far = begin(), sum = 0;
    size_t length = share(&shared, 1);
    catch_all();
    for (int i = 0; i < 200000; i++) sum += touch(far + i % 1000, i);
    volatile int silent = 0;
    for (volatile size_t i = 0; i < 64; i++) {
        if (sigsetjmp(back, 1)) continue;
        touch((uint64_t *)(40 * TB + i * 64 * MB + i * 8), mark);
        silent++;
    }
    int spoiled = 0;
    for (size_t at = length - 64 * MB; at < length; at += 8) spoiled += *(uint64_t *)(shared + at) == mark;
    say("silent: %d, spoiled: %d, sum: %d", silent, spoiled, sum != 0);
    munmap(shared, length);
    munmap(far, MB);
}

// Three parts of a reservation. The first one lies so that ours for the second and third one begins right in front of the
// shared memory, and the third one has no room there. It can be refused, but it must not be open and trap.
TEST(where_the_places_end) {
    char *base = MAP_FAILED;
    // Here, the first wishes for a size like this are refused.
    for (int i = 0; i < 20 && base == MAP_FAILED; i++) base = mmap((void *)(6 * TB), 9 * GB, PROT_NONE, ANY | MAP_NORESERVE | MAP_FIXED_NOREPLACE, -1, 0);
    catch_all();
    int wrong = 0;
    // The place of the first part depends on what else there is.
    for (volatile size_t low = 0xF0000000; low < 0x100000000; low += 64 * KB) {
        char *first = base + low, *second = base + 4 * GB + 0xB0000000 - 64 * KB, *third = second + 64 * KB;
        MUST(mprotect(first, 64 * KB, RW));
        *(volatile char *)first = 1;
        if (mprotect(second, 64 * KB, RW) == 0 && mprotect(third, 128 * KB, RW) == 0) {
            if (sigsetjmp(back, 1)) wrong++;
            else for (size_t at = 0; at < 128 * KB; at += 4096) *(volatile char *)(third + at) = 1;
        }
        MUST(munmap(base, 9 * GB));
        MUST(mmap(base, 9 * GB, PROT_NONE, ANY | MAP_NORESERVE | MAP_FIXED, -1, 0));
    }
    say("wrong: %d", wrong);
    munmap(base, 9 * GB);
}
