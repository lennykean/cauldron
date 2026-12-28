// Kills processes at random moments, while their threads fork, start programs and other
// threads, take signals, and use pipes, files and memory. If one of them leaves something
// half done in the kernel, this hangs or finds a wrong status.
// limit: 120
#include "test.h"
#include <pthread.h>
#include <sys/prctl.h>

enum { TOGETHER = 4, THREADS = 3 };

static unsigned pick(unsigned *state, unsigned below) {
    *state ^= *state << 13;
    *state ^= *state >> 17;
    *state ^= *state << 5;
    return *state % below;
}

ROLE(nothing) { return 0; }

// All processes of one round share it.
static int shared[2];
static volatile unsigned calculation;
static void count(UNUSED int signal) { calculation++; }

static void *end_soon(void *value) { return value; }

// Children end by themselves, because nobody kills them when their parent is gone.
static void start_child(unsigned *state) {
    pid_t child = pick(state, 2) ? fork() : vfork();
    if (child == 0) {
        if (pick(state, 2)) execl(self, self, "@nothing", NULL);
        _exit(0);
    }
    if (child > 0) waitpid(child, NULL, 0);
}

static void use_pipe(unsigned *state) {
    static char data[20000];
    int ends[2];
    if (pipe2(ends, O_CLOEXEC)) return;
    if (write(ends[1], data, 1 + pick(state, sizeof data)) > 0 && read(ends[0], data, sizeof data) < 0) abort();
    close(ends[0]);
    close(ends[1]);
}

static void use_memory(unsigned *state) {
    size_t size = 4096 * (1 + pick(state, 50));
    char *memory = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (memory == MAP_FAILED) return;
    memory[0] = memory[size - 1] = 1;
    munmap(memory, size);
}

static void use_file(unsigned *state) {
    char name[20];
    snprintf(name, sizeof name, "file%u", pick(state, 5));
    int fd = open(name, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd == -1) return;
    if (write(fd, name, sizeof name) < 0) abort();
    close(fd);
    if (pick(state, 3) == 0) unlink(name);
}

static void *be_busy(void *seed) {
    unsigned state = (uintptr_t)seed;
    char data[5000] = "";
    for (;;) {
        switch (pick(&state, 12)) {
        case 0: start_child(&state); break;
        case 1: {
            pthread_t thread;
            if (!pthread_create(&thread, NULL, end_soon, NULL)) pthread_join(thread, NULL);
            break;
        }
        case 2: use_pipe(&state); break;
        case 3: use_memory(&state); break;
        case 4: use_file(&state); break;
        case 5: kill(getpid(), SIGUSR1); break;
        case 6: sched_yield(); break;
        case 7: case 8: if (write(shared[1], data, 1 + pick(&state, sizeof data)) < 0) return NULL; break;
        case 9: case 10: if (read(shared[0], data, 1 + pick(&state, sizeof data)) < 0) return NULL; break;
        case 11: for (int i = pick(&state, 20000); i > 0; i--) calculation++; break;
        }
    }
}

static void begin(unsigned seed) {
    signal(SIGUSR1, count);
    for (int i = 1; i < THREADS; i++) {
        pthread_t thread;
        pthread_create(&thread, NULL, be_busy, (void *)(uintptr_t)(seed + i));
    }
    be_busy((void *)(uintptr_t)seed);
}

TEST(killed_at_any_moment) {
    unsigned state = 12345;
    int wrong = 0;
    // Children of killed processes come here, and get their last rest.
    prctl(PR_SET_CHILD_SUBREAPER, 1);
    for (int round = 0; round < 60; round++) {
        MUST(pipe2(shared, O_CLOEXEC));
        pid_t pids[TOGETHER];
        for (int i = 0; i < TOGETHER; i++) pids[i] = FORK(begin(1 + pick(&state, 1000000)););
        // Sometimes before they do anything, usually in full action.
        usleep(pick(&state, 4) ? 2000 + pick(&state, 20000) : pick(&state, 2000));
        for (int i = 0; i < TOGETHER; i++) kill(pids[i], pick(&state, 2) ? SIGKILL : SIGTERM);
        for (int i = 0; i < TOGETHER; i++) {
            int status = 0;
            MUST(waitpid(pids[i], &status, 0));
            if (status != SIGKILL && status != SIGTERM) wrong++, say("%s", describe(status));
        }
        // All others that have the pipe end by themselves, and then there is nothing more to read.
        static char rest[65536];
        close(shared[1]);
        while (read(shared[0], rest, sizeof rest) > 0) {}
        close(shared[0]);
        while (waitpid(-1, NULL, 0) > 0) {}
    }
    for (int i = 0; i < 5; i++) {
        char name[20];
        snprintf(name, sizeof name, "file%d", i);
        unlink(name);
    }
    prctl(PR_SET_CHILD_SUBREAPER, 0);
    say("wrong ends: %d", wrong);
}
