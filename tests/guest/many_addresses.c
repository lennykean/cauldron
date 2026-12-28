// A program that needs nearly all addresses that there are: a large reservation, and many threads with stacks of
// 8 MB. Here, the last ones are behind the shared memory. See "Memory behind the shared window" in docs/machine.md.
#include "threads.h"
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/wait.h>

#define MB ((size_t)1 << 20)
#define THREADS 120

static pthread_barrier_t barrier;
static char *reserved;

#ifdef WITH_FAR_ADDRESSES
// As Java does it for its classes: it tries many addresses, and opens a part of what it gets.
static void choose_address(void) {
    char *classes = MAP_FAILED;
    for (size_t at = 16; at < 80 && classes == MAP_FAILED; at++) {
        void *address = (void *)(at << 32);
        int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED_NOREPLACE;
        classes = mmap(address, 1024 * MB, PROT_NONE, flags, -1, 0);
    }
    MUST(mprotect(classes, 4 * MB, PROT_READ | PROT_WRITE));
    classes[4 * MB - 1] = 7;
    if (classes[4 * MB - 1] != 7) say("the classes are lost");
}
#endif

static void reserve(void) {
    if (reserved) return;
#ifdef WITH_FAR_ADDRESSES
    choose_address();
#endif
    reserved = MUST(mmap(NULL, 2100 * MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
    MUST(mprotect(reserved + 2099 * MB, MB, PROT_READ | PROT_WRITE));
    memset(reserved + 2099 * MB, 1, MB);
}

static int depth(int n) {
    volatile char frame[1024];
    frame[0] = (char)n;
    return n == 0 ? 0 : depth(n - 1) + 1 + (frame[0] != (char)n);
}

static __thread volatile int signals;
static void count(int number) {
    (void)number;
    char text[64];
    signals += snprintf(text, sizeof text, "%p", (void *)text) > 0;
}

static void *work(void *argument) {
    long number = (long)argument;
    char text[4096], back[4096];
    int ends[2];
    pthread_barrier_wait(&barrier);
    // 5 MB of the stack.
    long wrong = depth(5000) != 5000;
    memset(text, (int)number, sizeof text);
    wrong += pipe(ends) != 0;
    wrong += write(ends[1], text, sizeof text) != sizeof text || read(ends[0], back, sizeof back) != sizeof back;
    wrong += memcmp(text, back, sizeof text) != 0;
    close(ends[0]);
    close(ends[1]);
    pthread_kill(pthread_self(), SIGUSR1);
    wrong += signals != 1;
    char *memory = malloc(200000);
    memset(memory, 7, 200000);
    memory = realloc(memory, 3 * MB);
    wrong += memory[199999] != 7;
    free(memory);
    pthread_barrier_wait(&barrier);
    return (void *)wrong;
}

TEST(threads) {
    reserve();
    signal(SIGUSR1, count);
    pthread_t threads[THREADS];
    pthread_barrier_init(&barrier, NULL, THREADS + 1);
    int started = 0;
    pthread_attr_t large;
    pthread_attr_init(&large);
    MUST(-pthread_attr_setstacksize(&large, 8 * MB));
    for (long i = 0; i < THREADS; i++) {
        int error = pthread_create(&threads[i], &large, work, (void *)i);
        if (error) {
            say("thread %ld: %s", i, strerror(error));
            exit(1);
        }
        started++;
    }
    pthread_barrier_wait(&barrier);
    pthread_barrier_wait(&barrier);
    long wrong = 0;
    for (int i = 0; i < THREADS; i++) wrong += join(threads[i]);
    say("threads: %d, wrong: %ld, reserved: %d", started, wrong, reserved[2099 * MB + 5]);
}

// Memory after the threads, for all that a program does with it.
TEST(more_memory) {
    reserve();
    char *parts[6];
    for (int i = 0; i < 6; i++) {
        parts[i] = MUST(mmap(NULL, 40 * MB, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
        parts[i][0] = (char)('a' + i);
        parts[i][40 * MB - 1] = (char)('A' + i);
    }
    char *last = parts[5];
    SHOW(munmap(last + 20 * MB, MB));
    SHOW(mprotect(last, 4096, PROT_READ));
    SHOW(madvise(last + 39 * MB, MB, MADV_DONTNEED));
    say("%c %d", last[0], last[40 * MB - 1]);
    int *word = (int *)(last + 8 * MB);
    say("%d %d", __atomic_fetch_add(word, 5, __ATOMIC_SEQ_CST), *word);
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        *word += 1;
        _exit(*word + last[0]);
    }
    int status;
    waitpid(child, &status, 0);
    say("the child: %d, here: %d", WEXITSTATUS(status), *word);
    char line[512];
    unsigned long start, end, before = 0;
    int found = 0, in_order = 1;
    FILE *maps = fopen("/proc/self/maps", "r");
    while (fgets(line, sizeof line, maps)) {
        sscanf(line, "%lx-%lx", &start, &end);
        in_order &= start >= before || strstr(line, "vsyscall") != NULL;
        before = end;
        found += start <= (unsigned long)last + 4096 && (unsigned long)last + 4096 < end;
    }
    fclose(maps);
    say("found: %d, in order: %d", found, in_order);
    for (int i = 0; i < 6; i++) MUST(munmap(parts[i], 40 * MB));
}

// V8 reserves pages at random addresses, and says later that they are for code.
TEST(code_at_a_wish) {
    reserve();
#ifdef __aarch64__
    const unsigned code[] = {0x52800540, 0xD65F03C0}; // mov w0, #42; ret
#else
    const unsigned char code[] = {0xB8, 42, 0, 0, 0, 0xC3}; // mov eax, 42; ret
#endif
    int right = 0;
    for (size_t i = 0; i < 64; i++) {
        void *wish = (void *)(((size_t)i << 29) + ((size_t)16 << 30) + 0x5285000);
        char *place = MUST(mmap(wish, MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
        MUST(mprotect(place, MB, PROT_READ | PROT_WRITE | PROT_EXEC));
        memcpy(place, code, sizeof code);
        __builtin___clear_cache(place, place + sizeof code);
        right += ((int (*)(void))place)() == 42;
        MUST(munmap(place, MB));
    }
    say("right: %d", right);
}

static void *return_it(void *argument) {
    return argument;
}

// The program hears of it, and goes on.
TEST(nothing_left) {
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        // The threads before this have left something behind.
        unsigned long start, end, mapped = 0;
        char line[512];
        FILE *maps = fopen("/proc/self/maps", "r");
        while (fgets(line, sizeof line, maps)) {
            if (sscanf(line, "%lx-%lx", &start, &end) == 2) mapped += end - start;
        }
        fclose(maps);
        struct rlimit limit = {mapped + 1000 * MB, mapped + 1000 * MB};
        MUST(setrlimit(RLIMIT_AS, &limit));
        char *part, *last = NULL;
        for (size_t size = 64 * MB; size >= 4096; size /= 2) {
            while ((part = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0)) != MAP_FAILED) {
                part[size - 1] = 5;
                *(char **)part = last;
                last = part;
            }
        }
        SHOW(errno == ENOMEM);
        pthread_t thread;
        pthread_attr_t large;
        pthread_attr_init(&large);
        pthread_attr_setstacksize(&large, 256 * MB);
        SHOW(pthread_create(&thread, &large, return_it, NULL) == EAGAIN);
        int count = 0;
        for (; last; last = *(char **)last) count++;
        say("many pieces: %d", count > 5);
        fflush(stdout);
        pid_t other = fork();
        if (other == 0) _exit(7);
        int status;
        MUST(waitpid(other, &status, 0));
        say("a process: %d", WEXITSTATUS(status));
        fflush(stdout);
        _exit(0);
    }
    int status;
    waitpid(child, &status, 0);
    say("the end: %d", status);
}

TEST(shared_memory) {
    reserve();
    char *last = NULL;
    char *parts[18];
    int count = 0;
    // The threads before this have left heaps, so there is not always room for all of them.
    for (; count < 18; count++) {
        parts[count] = mmap(NULL, 40 * MB, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (parts[count] == MAP_FAILED) break;
        last = parts[count];
    }
    int *shared = MUST(mmap(NULL, MB, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t child = fork();
    if (child == 0) {
        __atomic_fetch_add(shared, 9, __ATOMIC_SEQ_CST);
        last[0] = 1;
        _exit(0);
    }
    waitpid(child, NULL, 0);
    say("%d %d", *shared, last[0]);
    for (int i = 0; i < count; i++) MUST(munmap(parts[i], 40 * MB));
}

enum { HEAPS = 40, BLOCKS = 6000 };
static pthread_barrier_t full;

// Three times 5 MB in blocks of different sizes. glibc begins a second heap for some of them.
static void *use_heap(void *argument) {
    size_t number = (size_t)argument, wrong = 0;
    for (int round = 0; round < 3; round++) {
        unsigned char **blocks = malloc(BLOCKS * sizeof *blocks);
        for (size_t i = 0; i < BLOCKS; i++) {
            size_t size = 100 + (i * 7919 + number) % 1500;
            blocks[i] = malloc(size);
            memset(blocks[i], (int)(i + number), size);
        }
        if (round == 1) pthread_barrier_wait(&full);
        for (size_t i = 0; i < BLOCKS; i++) {
            size_t size = 100 + (i * 7919 + number) % 1500;
            wrong += blocks[i][0] != (unsigned char)(i + number) || blocks[i][size - 1] != blocks[i][0];
            free(blocks[i]);
        }
        free(blocks);
    }
    return (void *)wrong;
}

TEST(heaps) {
    reserve();
    pthread_barrier_init(&full, NULL, HEAPS);
    pthread_attr_t large;
    pthread_attr_init(&large);
    MUST(-pthread_attr_setstacksize(&large, 8 * MB));
    pthread_t threads[HEAPS];
    for (size_t i = 0; i < HEAPS; i++) MUST(-pthread_create(&threads[i], &large, use_heap, (void *)i));
    size_t wrong = 0;
    for (int i = 0; i < HEAPS; i++) {
        void *result;
        pthread_join(threads[i], &result);
        wrong += (size_t)result;
    }
    say("wrong: %zu", wrong);
}

enum { FEW = 8, SMALL_BLOCKS = 60000 };
static pthread_barrier_t taken;

static int count_mappings(void) {
    char line[512];
    int count = 0;
    FILE *maps = fopen("/proc/self/maps", "r");
    while (fgets(line, sizeof line, maps)) count++;
    fclose(maps);
    return count;
}

// 6 MB in small blocks. One half of the threads has a heap when all addresses are taken, and the other
// half has never allocated anything.
static void *use_small_blocks(void *argument) {
    size_t number = (size_t)argument, wrong = 0;
    if (number % 2) free(malloc(100));
    pthread_barrier_wait(&taken);
    pthread_barrier_wait(&taken);
    int count = number % 2 ? SMALL_BLOCKS : SMALL_BLOCKS / 50;
    unsigned char **blocks = malloc(count * sizeof *blocks);
    for (int i = 0; i < count; i++) {
        blocks[i] = malloc(100);
        memset(blocks[i], (int)(i + number), 100);
    }
    pthread_barrier_wait(&taken);
    pthread_barrier_wait(&taken);
    for (int i = 0; i < count; i++) {
        wrong += blocks[i][0] != (unsigned char)(i + number) || blocks[i][99] != blocks[i][0];
        free(blocks[i]);
    }
    free(blocks);
    return (void *)wrong;
}

TEST(without_heaps) {
    reserve();
    pthread_barrier_init(&taken, NULL, FEW + 1);
    pthread_t threads[FEW];
    for (size_t i = 0; i < FEW; i++) MUST(-pthread_create(&threads[i], NULL, use_small_blocks, (void *)i));
    pthread_barrier_wait(&taken);
    static void *parts[2000];
    int count = 0;
    const size_t length = 2 * MB;
    // On a PC, there is no end of it.
    while (count < 2000) {
        parts[count] = mmap(NULL, length, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (parts[count] == MAP_FAILED) break;
        count++;
    }
    // What the arrays of the blocks need, and some more.
    for (int i = 0; i < 20 && count > 0; i++) munmap(parts[--count], length);
    int before = count_mappings();
    pthread_barrier_wait(&taken);
    pthread_barrier_wait(&taken);
    say("a mapping for each block: %s", count_mappings() - before > SMALL_BLOCKS / 8 ? "yes" : "no");
    pthread_barrier_wait(&taken);
    size_t wrong = 0;
    for (int i = 0; i < FEW; i++) {
        void *result;
        pthread_join(threads[i], &result);
        wrong += (size_t)result;
    }
    for (int i = 0; i < count; i++) munmap(parts[i], length);
    say("wrong: %zu", wrong);
}
