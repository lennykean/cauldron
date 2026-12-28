// A heap for pointers of 32 bits, as in programs made with GraalVM: 32 GB that are reserved, and mappings of its
// own in them, from the beginning on. Here, only the beginning of such a reservation is real.
#include "test.h"
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/wait.h>

#define KB ((size_t)1 << 10)
#define MB (KB << 10)
#define REACH ((size_t)32 << 30)
#define CHUNK (512 * KB)
#define RW (PROT_READ | PROT_WRITE)

static char *shared;

// Like GraalVM: reserves a little more, and gives back both ends.
static char *reserve(void) {
    char *start = mmap(NULL, REACH + CHUNK, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    if (start == MAP_FAILED) return NULL;
    char *heap = (char *)(((uintptr_t)start + CHUNK - 1) & -CHUNK);
    if (heap > start) MUST(munmap(start, heap - start));
    if (heap < start + CHUNK) MUST(munmap(heap + REACH, start + CHUNK - heap));
    return heap;
}

static char *open_part(char *at, size_t length) {
    return mmap(at, length, RW, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
}

static int count_wrong(char *heap, size_t length) {
    int wrong = 0;
    for (size_t i = 0; i < length; i += CHUNK) wrong += *(uint32_t *)(heap + i) != (uint32_t)(i / CHUNK + 1);
    return wrong;
}

TEST(a_heap_grows) {
    char *heap = reserve();
    say("reserved: %d, at a multiple: %d", heap != NULL, (uintptr_t)heap % CHUNK == 0);
    int failed = 0;
    for (size_t i = 0; i < 400 * MB; i += CHUNK) {
        failed += open_part(heap + i, CHUNK) != heap + i;
        *(uint32_t *)(heap + i) = i / CHUNK + 1;
    }
    say("failed: %d, wrong: %d", failed, count_wrong(heap, 400 * MB));
    // The collector gives back a part, and takes it again.
    MUST(mmap(heap + 100 * MB, 10 * MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED | MAP_NORESERVE, -1, 0));
    say("again: %d", open_part(heap + 100 * MB, 10 * MB) == heap + 100 * MB);
    int left = 0;
    for (size_t i = 0; i < 10 * MB; i += 4096) left += heap[100 * MB + i];
    say("left there: %d", left);
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) _exit(count_wrong(heap, 100 * MB) == 0 ? 7 : 8);
    int status;
    MUST(waitpid(child, &status, 0));
    say("in a child: %d", WEXITSTATUS(status));
    SHOW(munmap(heap, REACH));
}

// Nothing else goes away, no matter how far the program gets: other memory, and what is shared with a child.
TEST(others_stay) {
    char *before = MUST(mmap(NULL, MB, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    shared = MUST(mmap(NULL, MB, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    char *heap = reserve();
    char *after = MUST(mmap(NULL, MB, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    char *later = MUST(mmap(NULL, MB, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    char *all[] = {before, shared, after, later};
    for (int i = 0; i < 4; i++) memset(all[i], 'a' + i, MB);
    int is_as_asked = 1;
    for (size_t i = 0; i < REACH; i += 16 * MB) {
        char *part = open_part(heap + i, 4096);
        if (part == MAP_FAILED) is_as_asked &= errno == ENOMEM;
        else is_as_asked &= part == heap + i && *part == 0 && (*part = 1);
    }
    say("each piece is there, or there is no memory: %d", is_as_asked);
    MUST(munmap(heap, REACH));
    int wrong = 0;
    for (int i = 0; i < 4; i++)
        for (size_t at = 0; at < MB; at++) wrong += all[i][at] != 'a' + i;
    say("wrong bytes elsewhere: %d", wrong);
    say("again: %d", reserve() != NULL);
}
