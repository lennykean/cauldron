// Several threads or processes change one file at the same time, each its own blocks: with
// pwrite, and with stores in mappings that come and go. Nothing of that may get lost.
// limit: 60
#include "tools.h"
#include <pthread.h>

enum { PAGE = 4096, SIZE = 12 * PAGE, RW = PROT_READ | PROT_WRITE, WORKERS = 6, ROUNDS = 2000 };
// Some blocks are in two pages.
enum { BLOCK = 48, OWN = SIZE / BLOCK / WORKERS };

typedef struct {
    const char *path;
    int number, wrong;
    unsigned seed;
    // What it has written last to each of its blocks.
    unsigned char values[OWN];
} Worker;

static unsigned below(Worker *worker, unsigned limit) { return rand_r(&worker->seed) % limit; }

static off_t position_of(const Worker *worker, int block) { return (block * WORKERS + worker->number) * BLOCK; }

static bool is_right(const Worker *worker, int block, const char *text) {
    char expected[BLOCK];
    memset(expected, worker->values[block], BLOCK);
    return !memcmp(text, expected, BLOCK);
}

static void write_one(Worker *worker, int fd, char *memory) {
    int block = below(worker, OWN);
    off_t position = position_of(worker, block);
    char text[BLOCK];
    worker->values[block] = below(worker, 256);
    memset(text, worker->values[block], BLOCK);
    if (memory && below(worker, 2)) memcpy(memory + position, text, BLOCK);
    else worker->wrong += pwrite(fd, text, BLOCK, position) != BLOCK;
}

static void read_one(Worker *worker, int fd, char *memory) {
    int block = below(worker, OWN);
    off_t position = position_of(worker, block);
    char text[BLOCK];
    if (memory && below(worker, 2)) memcpy(text, memory + position, BLOCK);
    else worker->wrong += pread(fd, text, BLOCK, position) != BLOCK;
    worker->wrong += !is_right(worker, block, text);
}

static void *work(void *argument) {
    Worker *worker = argument;
    int fd = MUST(open(worker->path, O_RDWR));
    char *memory = NULL;
    for (int round = 0; round < ROUNDS; round++) {
        if (below(worker, 8) == 0) {
            if (memory) MUST(munmap(memory, SIZE));
            memory = below(worker, 2) ? NULL : MUST(mmap(NULL, SIZE, RW, MAP_SHARED, fd, 0));
        }
        write_one(worker, fd, memory);
        read_one(worker, fd, memory);
        // The end of the file is nobody's.
        if (below(worker, 20) == 0) worker->wrong += ftruncate(fd, SIZE + below(worker, 3 * PAGE)) != 0;
        // Not often, because a real disk is slow.
        if (below(worker, 400) == 0) worker->wrong += (memory ? msync(memory, SIZE, MS_SYNC) : fsync(fd)) != 0;
    }
    close(fd);
    return NULL;
}

static void prepare(Worker *workers, const char *path) {
    int fd = MUST(open(path, O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(ftruncate(fd, SIZE));
    close(fd);
    for (int i = 0; i < WORKERS; i++) workers[i] = (Worker){.path = path, .number = i, .seed = i + 1};
}

static void check(const Worker *workers, const char *path) {
    int wrong = 0, lost = 0;
    int fd = MUST(open(path, O_RDONLY));
    for (int i = 0; i < WORKERS; i++) {
        wrong += workers[i].wrong;
        for (int block = 0; block < OWN; block++) {
            char text[BLOCK];
            pread(fd, text, BLOCK, position_of(&workers[i], block));
            lost += !is_right(&workers[i], block, text);
        }
    }
    say("wrong: %d, and at the end: %d", wrong, lost);
    close(fd);
    unlink(path);
}

static void in_threads(const char *path) {
    static Worker workers[WORKERS];
    pthread_t threads[WORKERS];
    prepare(workers, path);
    for (int i = 0; i < WORKERS; i++) MUST(pthread_create(&threads[i], NULL, work, &workers[i]) ? -1 : 0);
    for (int i = 0; i < WORKERS; i++) pthread_join(threads[i], NULL);
    check(workers, path);
}

static void in_processes(const char *path) {
    Worker *workers = MUST(mmap(NULL, WORKERS * sizeof *workers, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t children[WORKERS];
    prepare(workers, path);
    for (int i = 0; i < WORKERS; i++) children[i] = CHILD(work(&workers[i]));
    for (int i = 0; i < WORKERS; i++) {
        const char *end = outcome(children[i]);
        if (strcmp(end, "exit 0")) say("%s", end);
    }
    check(workers, path);
    munmap(workers, WORKERS * sizeof *workers);
}

TEST(threads) { in_threads("file"); }
TEST(threads_in_shm) { in_threads("/dev/shm/file"); }
TEST(processes) { in_processes("file"); }
TEST(processes_in_shm) { in_processes("/dev/shm/file"); }
