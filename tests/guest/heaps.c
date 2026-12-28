// `malloc` in many threads, when most addresses are taken. glibc reserves 64 MB for each thread.
// Programs with a pool of threads for every processor, such as bundlers, need more of these
// heaps than a small memory has room for.
#include "test.h"
#include <malloc.h>
#include <pthread.h>
#include <stdatomic.h>

enum { MB = 1 << 20, THREADS = 40, BLOCKS = 200 };

static pthread_barrier_t all_are_here;
static atomic_int wrong, without_memory;

// In a real program, V8 and the allocators of other languages have this part of the addresses.
enum { PARTS = 20, PART = 63 * MB };
static void *taken[PARTS];

static void take_addresses(void) {
    // On our machine, the heaps of a test that ran before can be in the way. Then it gets less.
    for (int i = 0; i < PARTS; i++) taken[i] = mmap(NULL, PART, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
}

static void give_addresses_back(void) {
    for (int i = 0; i < PARTS; i++) {
        if (taken[i] != MAP_FAILED) munmap(taken[i], PART);
    }
}

struct work { int number, count, size; };

static char pattern(const struct work *work, int block) { return work->number * 31 + block * 7 + 1; }

// Allocates blocks, waits until all threads have done so, and looks whether they are still right.
static void use_blocks(const struct work *work) {
    char *blocks[BLOCKS];
    for (int i = 0; i < work->count; i++) {
        blocks[i] = malloc(work->size);
        if (blocks[i]) memset(blocks[i], pattern(work, i), work->size);
        else without_memory++;
    }
    pthread_barrier_wait(&all_are_here);
    for (int i = 0; i < work->count; i++) {
        for (int at = 0; blocks[i] && at < work->size; at += 64) wrong += blocks[i][at] != pattern(work, i);
    }
    pthread_barrier_wait(&all_are_here);
    for (int i = 0; i < work->count; i++) free(blocks[i]);
}

static void *work_twice(void *argument) {
    struct work work = *(struct work *)argument;
    use_blocks(&work);
    // Every eighth thread needs more than the others. Blocks of this size are still in the heap.
    if (work.number % 8 == 0) work.count = BLOCKS, work.size = 60000;
    use_blocks(&work);
    return NULL;
}

static void run_threads(const char *when) {
    pthread_t threads[THREADS];
    struct work works[THREADS];
    int started = 0;
    wrong = without_memory = 0;
    pthread_barrier_init(&all_are_here, NULL, THREADS);
    for (int i = 0; i < THREADS; i++) {
        works[i] = (struct work){.number = i, .count = 20, .size = 1000};
        int error = pthread_create(&threads[i], NULL, work_twice, &works[i]);
        if (error) say("thread %d: %s", i, error_name(error)), _exit(1);
        started++;
        // So that this thread has its heap before the stack of the next one needs a place.
        sleep_ms(2);
    }
    for (int i = 0; i < started; i++) pthread_join(threads[i], NULL);
    pthread_barrier_destroy(&all_are_here);
    say("%s: %d threads, %d wrong, %d without memory", when, started, wrong, without_memory);
}

TEST(more_heaps_than_addresses) {
#ifdef __GLIBC__
    // As on a PC with 12 processors.
    mallopt(M_ARENA_MAX, 96);
#endif
    take_addresses();
    run_threads("first");
    // These find the heaps of the others, and threads that begin at the same time.
    run_threads("again");
    char *large = MUST(mmap(NULL, 50 * MB, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    large[0] = large[50 * MB - 1] = 1;
    say("50 MB: %d %d %d", large[0], large[25 * MB], large[50 * MB - 1]);
    munmap(large, 50 * MB);
    give_addresses_back();
    run_threads("with room again");
}

// What belongs to somebody else must not change when a heap grows or ends.
TEST(neighbours_of_heaps) {
    enum { STACK = 8 * MB, MAPPINGS = 60 };
#ifdef __GLIBC__
    mallopt(M_ARENA_MAX, 96);
#endif
    take_addresses();
    run_threads("before");
    uint32_t *mappings[MAPPINGS];
    int count = 0;
    for (; count < MAPPINGS; count++) {
        mappings[count] = mmap(NULL, STACK, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_STACK, -1, 0);
        if (mappings[count] == MAP_FAILED) break;
        MUST(mprotect(mappings[count], STACK, PROT_READ | PROT_WRITE));
        mappings[count][0] = mappings[count][STACK / 4 - 1] = count + 1;
    }
    run_threads("between");
    int changed = 0;
    for (int i = 0; i < count; i++) {
        changed += mappings[i][0] != (uint32_t)i + 1 || mappings[i][STACK / 4 - 1] != (uint32_t)i + 1 || mappings[i][STACK / 8] != 0;
        munmap(mappings[i], STACK);
    }
    say("%d mappings, %d changed", count, changed);
    give_addresses_back();
}

