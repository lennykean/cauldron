// A heap for pointers of 32 bits, as the JavaScript engine in Claude Code makes it. It has to begin at a certain
// distance from a multiple of 32 GB, `HEAP_AT`. See "Far addresses" in docs/machine.md.
#include "threads.h"

#define MB ((size_t)1 << 20)
#define PAGE 4096
#define GAP ((size_t)32 << 30)
// This much of the reservation stays. Nobody may use it, except for one page of zeros.
#define KEPT (16 * MB)
#define ZEROS_AT 0x800000
#define HEAP_SIZE (112 * MB)
// The heap begins with a part that is closed.
#define CLOSED (4 * MB)
#define RESERVED (MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE)
#define RW (PROT_READ | PROT_WRITE)

static char *base, *heap;

// A pointer says how many times 8 bytes an object is away from `base`.
typedef uint32_t Pointer;
static Pointer pack(const void *address) { return ((const char *)address - base) >> 3; }
static void *unpack(Pointer pointer) { return base + ((uintptr_t)pointer << 3); }

// Reserves enough to find a multiple of 32 GB, and gives back the rest.
static void find_base(void) {
    char *start = MUST(mmap(NULL, GAP + KEPT, PROT_READ, RESERVED, -1, 0)), *end = start + GAP + KEPT;
    base = (char *)(((uintptr_t)start + GAP - 1) & -GAP);
    if (base > start) MUST(munmap(start, base - start));
    if (end > base + KEPT) MUST(munmap(base + KEPT, end - (base + KEPT)));
}

static void make_heap(void) {
    if (heap) return;
    // If there is no room for the heap, the engine gives everything back and looks for another place.
    find_base();
    MUST(munmap(base, KEPT));
    find_base();
    MUST(mprotect(base, KEPT, PROT_NONE));
    heap = MUST(mmap(base + HEAP_AT, HEAP_SIZE, PROT_NONE, RESERVED, -1, 0));
    if (heap != base + HEAP_AT) say("the heap is somewhere else");
    MUST(madvise(heap, HEAP_SIZE, MADV_DONTDUMP));
    MUST(mprotect(heap + CLOSED, HEAP_SIZE - CLOSED, RW));
    MUST(mprotect(base + ZEROS_AT, PAGE, PROT_READ));
}

static bool is_all(const char *memory, size_t length, char value) {
    for (size_t i = 0; i < length; i++) {
        if (memory[i] != value) return false;
    }
    return true;
}

// Every test has a part of its own, which it leaves empty.
#define PART (8 * MB)
static char *part(int number) {
    make_heap();
    return heap + CLOSED + number * PART;
}
static void leave(int number) {
    MUST(madvise(part(number), PART, MADV_DONTNEED));
}

TEST(what_is_there) {
    char *memory = part(0);
    say("it begins at a multiple: %d", (uintptr_t)base % GAP == 0 && base != NULL);
    say("zeros: %d %d %d", is_all(memory, PART, 0), is_all(base + ZEROS_AT, PAGE, 0), is_all(heap + HEAP_SIZE - PAGE, PAGE, 0));
    strcpy(memory, "the first");
    strcpy(heap + HEAP_SIZE - 9, "the last");
    say("<%s> <%s>", memory, heap + HEAP_SIZE - 9);
    say("a pointer and back: %d", unpack(pack(memory + 800)) == memory + 800);
    // The program itself is at low addresses, and has to be as before.
    static int variable = 5;
    char *block = malloc(100000);
    memset(block, 'b', 100000);
    say("%d %d", variable, is_all(block, 100000, 'b'));
    free(block);
    memset(heap + HEAP_SIZE - 9, 0, 9);
    leave(0);
}

// --- Objects ---

typedef struct { Pointer next, other; uint64_t value; } Node;

static Pointer make_list(char *memory, int count) {
    Node *nodes = (Node *)memory;
    for (int i = 0; i < count; i++) {
        // Far apart, so that this is not a simple loop over memory.
        Node *node = &nodes[(uint64_t)i * 7919 % count], *next = &nodes[(uint64_t)(i + 1) * 7919 % count];
        *node = (Node){i + 1 < count ? pack(next) : 0, pack(&nodes[i]), i};
    }
    return pack(nodes);
}

static uint64_t sum_of(Pointer first) {
    uint64_t sum = 0;
    for (Pointer at = first; at; at = ((Node *)unpack(at))->next) {
        Node *node = unpack(at);
        sum += node->value ^ ((Node *)unpack(node->other))->value;
        node->value++;
    }
    return sum;
}

TEST(objects) {
    enum { NODES = 100003 };
    char *memory = part(1);
    Pointer first = make_list(memory, NODES);
    for (int i = 0; i < 20; i++) {
        uint64_t sum = sum_of(first);
        if (i % 5 == 0) say("round %d: %" PRIu64, i, sum);
    }
    leave(1);
    say("empty again: %d", is_all(memory, PART, 0));
}

TEST(kinds_of_access) {
    char *memory = part(2);
    float *numbers = (float *)memory;
    double *doubles = (double *)(memory + MB);
    for (int i = 0; i < 100000; i++) numbers[i] = i;
    float sum = 0;
    for (int round = 0; round < 10; round++) {
        for (int i = 0; i < 100000; i++) numbers[i] = numbers[i] * 0.5f + 1;
    }
    for (int i = 0; i < 100000; i++) sum += numbers[i], doubles[i] = numbers[i];
    say("%.0f %.3f", sum, doubles[99999]);
    memcpy(memory + 2 * MB, memory, MB);
    memmove(memory + 2 * MB + 5, memory + 2 * MB, MB);
    say("copied: %d", !memcmp(memory + 2 * MB + 5, memory, MB));
    char *text = memory + 4 * MB;
    memset(text, 'x', 100000);
    memcpy(text + 50000, "needle", 6);
    say("%zu %d %zu", strlen(text), (int)(strstr(text, "needle") - text), strspn(text, "x"));
    // Numbers that are not at a multiple of their size, and pairs of them.
    uint64_t total = 0;
    for (int i = 0; i < 200000; i++) {
        uint64_t *place = (uint64_t *)(text + 1 + i % 1000 * 3);
        total += __atomic_load_n((uint32_t *)(text + i % 1000 * 4), __ATOMIC_ACQUIRE);
        __builtin_memcpy(place, &total, 8);
    }
    say("%" PRIx64, total);
    leave(2);
}

// --- What Linux does with these addresses ---

TEST(calls) {
    char *memory = part(3);
    int ends[2];
    MUST(pipe(ends));
    strcpy(memory + 100, "through a pipe");
    SHOW(write(ends[1], memory + 100, 15));
    SHOW(read(ends[0], memory + MB, 100));
    say("<%s>", memory + MB);
    struct iovec *parts = (struct iovec *)(memory + 2000);
    parts[0] = (struct iovec){strcpy(memory + 3000, "in "), 3};
    parts[1] = (struct iovec){strcpy(memory + 4000, "parts"), 6};
    SHOW(writev(ends[1], parts, 2));
    SHOW(readv(ends[0], (struct iovec[]){{memory + 5000, 4}, {memory + 6000, 100}}, 2));
    say("<%.4s> <%s>", memory + 5000, memory + 6000);
    char *folder = strcpy(memory + 7000, "/tmp"), *found = memory + 8 * PAGE - 5;
    SHOW(chdir(folder));
    SHOW(getcwd(found, 100) == found);
    say("<%s>", found);
    struct stat *status = (struct stat *)(memory + 9 * PAGE);
    SHOW(stat(folder, status));
    say("a folder: %d", S_ISDIR(status->st_mode));
    // Memory that nobody may use.
    SHOW(write(ends[1], heap + 100, 1));
    SHOW(write(ends[1], unpack(0), 1));
    SHOW(write(ends[1], unpack(1), 1));
    SHOW(write(ends[1], base + HEAP_AT - 1, 1));
    MUST(write(ends[1], "abc", 3));
    SHOW(read(ends[0], heap + 100, 3));
    SHOW(read(ends[0], base + ZEROS_AT, 3));
    SHOW(read(ends[0], memory + 100, 3));
    say("<%s>", memory + 100);
    // An address that is higher than all of them.
    SHOW(write(ends[1], base + GAP + 5 * MB, 1));
    close(ends[0]);
    close(ends[1]);
    MUST(chdir("/"));
    leave(3);
}

static sigjmp_buf before;
static void *where;
static int reason;

static void on_fault(int number, siginfo_t *info, UNUSED void *context) {
    where = info->si_addr;
    reason = number;
    siglongjmp(before, 1);
}

static void show_fault(const char *what, char *address, bool writes) {
    where = NULL;
    reason = 0;
    if (!sigsetjmp(before, 1)) {
        if (writes) *(volatile char *)address = 1;
        else (void)*(volatile char *)address;
    }
    say("%s: %s, the address is right: %d", what, signal_name(reason), where == address);
}

TEST(faults) {
    char *memory = part(4);
    struct sigaction action = {.sa_sigaction = on_fault, .sa_flags = SA_SIGINFO}, old[2];
    sigaction(SIGSEGV, &action, &old[0]);
    sigaction(SIGBUS, &action, &old[1]);
    show_fault("a null pointer", unpack(0), false);
    show_fault("a field of it", unpack(2), true);
    show_fault("writing to the page of zeros", base + ZEROS_AT, true);
    show_fault("the closed part", heap + CLOSED - 1, false);
    show_fault("in front of the heap", heap - 1, true);
    show_fault("far behind it", base + GAP + ZEROS_AT, false);
    MUST(mprotect(memory, PAGE, PROT_READ));
    show_fault("a page that cannot be written", memory + 10, true);
    MUST(mprotect(memory, PAGE, RW));
    MUST(munmap(memory + PAGE, PAGE));
    show_fault("a page that is gone", memory + PAGE + 1, false);
    say("in its place: %d", mmap(memory + PAGE, PAGE, RW, RESERVED, -1, 0) == memory + PAGE);
    memory[PAGE] = 'n';
    say("%c", memory[PAGE]);
    say("by force: %d", mmap(memory, 3 * PAGE, RW, RESERVED | MAP_FIXED, -1, 0) == memory);
    say("empty: %d", is_all(memory, 3 * PAGE, 0));
    sigaction(SIGSEGV, &old[0], NULL);
    sigaction(SIGBUS, &old[1], NULL);
    leave(4);
}

// --- Threads and processes ---

typedef struct {
    pthread_mutex_t lock;
    pthread_cond_t changed;
    int turn, count;
    atomic_int sum;
} Shared;

static void *take_turns(void *argument) {
    Shared *shared = (Shared *)(part(5) + 64);
    int own = (long)argument;
    for (int i = 0; i < 300; i++) {
        pthread_mutex_lock(&shared->lock);
        while (shared->turn != own) pthread_cond_wait(&shared->changed, &shared->lock);
        shared->turn = (own + 1) % 4;
        shared->count++;
        pthread_cond_broadcast(&shared->changed);
        pthread_mutex_unlock(&shared->lock);
        for (int k = 0; k < 100; k++) atomic_fetch_add(&shared->sum, k);
    }
    return NULL;
}

TEST(threads) {
    Shared *shared = (Shared *)(part(5) + 64);
    pthread_mutex_init(&shared->lock, NULL);
    pthread_cond_init(&shared->changed, NULL);
    pthread_t all[4];
    for (int i = 0; i < 4; i++) all[i] = start(take_turns, i);
    for (int i = 0; i < 4; i++) join(all[i]);
    say("%d turns, sum %d", shared->count, atomic_load(&shared->sum));
    leave(5);
}

TEST(fork) {
    enum { NODES = 1009 };
    char *memory = part(6);
    Pointer first = make_list(memory, NODES);
    pid_t child = FORK(
        uint64_t sum = sum_of(first);
        say("in the child: %" PRIu64 " %" PRIu64, sum, sum_of(first));
        strcpy(heap + HEAP_SIZE - 9, "of child");
        pid_t grandchild = FORK(say("in its child: %" PRIu64 " <%s>", sum_of(first), heap + HEAP_SIZE - 9));
        say("%s", outcome(grandchild));
        exit(is_all(base + ZEROS_AT, PAGE, 0) ? 7 : 8);
    );
    say("%s", outcome(child));
    say("in the parent: %" PRIu64 " <%s>", sum_of(first), heap + HEAP_SIZE - 9);
    child = FORK(execl("/bin/echo", "echo", "another program", NULL));
    say("%s", outcome(child));
    leave(6);
}

TEST(shared_memory) {
    char *memory = part(7);
    // Both kinds of memory in the same loop.
    uint32_t *shared = MUST(mmap(NULL, 2 * MB, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    uint32_t *own = (uint32_t *)memory;
    pid_t child = FORK(
        for (int round = 0; round < 10; round++) {
            for (uint32_t i = 0; i < 2 * MB / 4; i++) own[i] = shared[i] += i ^ round;
        }
    );
    say("%s", outcome(child));
    uint64_t sum = 0;
    for (uint32_t i = 0; i < 2 * MB / 4; i++) sum += shared[i];
    say("%" PRIu64 ", and nothing here: %d", sum, is_all(memory, 2 * MB, 0));
    memcpy(memory, shared, 2 * MB);
    say("the same: %d", !memcmp(shared, own, 2 * MB));
    munmap(shared, 2 * MB);
    leave(7);
}

TEST(maps) {
    make_heap();
    FILE *file = fopen("/proc/self/maps", "r");
    char line[512];
    unsigned long from, to, last = 0;
    char rights[8];
    bool is_in_order = true;
    while (fgets(line, sizeof line, file)) {
        if (sscanf(line, "%lx-%lx %7s", &from, &to, rights) != 3) continue;
        is_in_order &= from >= last;
        last = to;
        if ((char *)from == base + ZEROS_AT) say("zeros: %lu bytes %s", to - from, rights);
        if ((char *)from == heap) say("closed: %lu MB %s", (to - from) / MB, rights);
        // Its size depends on what the other tests have done there.
        if ((char *)from == heap + CLOSED) say("open: %s", rights);
    }
    fclose(file);
    say("in order: %d", is_in_order);
}
