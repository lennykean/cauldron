// Many heaps that stay small, in a program with an address above 4 GB. glibc's heaps begin at multiples of
// 64 MB. So here there is soon no such piece left for anybody else, although most of the addresses are free. This
// is what neo4j does: 50 threads, and then Java wants the next 64 MB for its classes.
#include "threads.h"
#ifdef __GLIBC__
#include <malloc.h>
#endif
#include <sys/mman.h>
#include <sys/wait.h>

enum { THREADS = 60, PIECES = 6, BLOCKS = 100, BLOCK = 20000 };
#define MB ((size_t)1 << 20)
#define PIECE (64 * MB)

static pthread_barrier_t all_are_here;
static char *pieces[PIECES];

static void choose_address(void) {
    char *classes = MAP_FAILED;
    int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED_NOREPLACE;
    for (size_t at = 16; at < 80 && classes == MAP_FAILED; at++) {
        classes = mmap((void *)(at << 32), 1024 * MB, PROT_NONE, flags, -1, 0);
    }
    MUST(mprotect(classes, 4 * MB, PROT_READ | PROT_WRITE));
    classes[4 * MB - 1] = 7;
}

// A third of the threads needs more than the first part of a heap.
static void *use_heap(void *argument) {
    long number = (long)argument, wrong = 0;
    int size = number % 3 ? 200 : BLOCK;
    unsigned char *blocks[BLOCKS];
    for (int round = 0; round < 2; round++) {
        for (int i = 0; i < BLOCKS; i++) memset(blocks[i] = malloc(size), (int)(number + i), size);
        pthread_barrier_wait(&all_are_here);
        pthread_barrier_wait(&all_are_here);
        for (int i = 0; i < BLOCKS; i++) {
            unsigned char expected = (unsigned char)(number + i);
            wrong += blocks[i][0] != expected || blocks[i][size - 1] != expected;
            free(blocks[i]);
        }
    }
    return (void *)wrong;
}

static char mark(int piece, size_t at) { return (char)(piece * 37 + at / 4096 + 1); }

static void fill(int piece, size_t from, size_t to) {
    MUST(mprotect(pieces[piece] + from, to - from, PROT_READ | PROT_WRITE));
    for (size_t at = from; at < to; at += 4096) pieces[piece][at] = mark(piece, at);
}

static int count_wrong(int piece, size_t to) {
    int wrong = 0;
    for (size_t at = 0; at < to; at += 4096) wrong += pieces[piece][at] != mark(piece, at);
    return wrong;
}

static void reserve_pieces(void) {
    int refused = 0;
    for (int i = 0; i < PIECES; i++) {
        pieces[i] = mmap(NULL, PIECE, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
        refused += pieces[i] == MAP_FAILED;
    }
    say("%d of %d are refused", refused, PIECES);
    if (refused) exit(1);
}

static void use_pieces(void) {
    // One of them to its end, in steps, and the others a little.
    for (size_t at = 0; at < PIECE; at += 4 * MB) fill(0, at, at + 4 * MB);
    for (int i = 1; i < PIECES; i++) fill(i, 0, 5 * MB);
    int wrong = count_wrong(0, PIECE);
    for (int i = 1; i < PIECES; i++) wrong += count_wrong(i, 5 * MB);
    say("%d pages are wrong", wrong);
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        wrong = count_wrong(0, PIECE) + count_wrong(3, 5 * MB);
        memset(pieces[3], 0, 5 * MB);
        _exit(wrong != 0);
    }
    int status;
    waitpid(child, &status, 0);
    say("in the child: %d, afterwards: %d", status, count_wrong(3, 5 * MB));
    // Java gives a part back like this, and takes it again.
    void *part = pieces[1] + MB;
    int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED;
    CHECK(mmap(part, MB, PROT_NONE, flags, -1, 0) == part);
    MUST(mprotect(part, MB, PROT_READ | PROT_WRITE));
    say("again: %d %d", pieces[1][MB + 5], pieces[1][2 * MB] == mark(1, 2 * MB));
}

TEST(room_between_heaps) {
#ifdef __GLIBC__
    // As on a PC with 12 processors.
    mallopt(M_ARENA_MAX, 96);
#endif
    choose_address();
    pthread_barrier_init(&all_are_here, NULL, THREADS + 1);
    pthread_t threads[THREADS];
    for (long i = 0; i < THREADS; i++) {
        MUST(-pthread_create(&threads[i], NULL, use_heap, (void *)i));
        sleep_ms(1);
    }
    pthread_barrier_wait(&all_are_here);
    reserve_pieces();
    use_pieces();
    pthread_barrier_wait(&all_are_here);
    pthread_barrier_wait(&all_are_here);
    int wrong = 0;
    for (int i = 0; i < PIECES; i++) wrong += count_wrong(i, i ? MB : PIECE);
    pthread_barrier_wait(&all_are_here);
    for (int i = 0; i < THREADS; i++) wrong += (int)join(threads[i]);
    say("at the end: %d", wrong);
    for (int i = 0; i < PIECES; i++) MUST(munmap(pieces[i], PIECE));
    // Whoever needs them again and again gets them.
    for (int round = 0; round < 100; round++) {
        for (int i = 0; i < PIECES; i++) {
            pieces[i] = MUST(mmap(NULL, PIECE, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
            fill(i, 0, 8192);
        }
        for (int i = 0; i < PIECES; i++) MUST(munmap(pieces[i], PIECE));
    }
    say("done");
}
