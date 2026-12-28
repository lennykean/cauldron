// Memory that a program gets with mmap, mremap and brk, and gives back.
// QEMU says 0 to almost any madvise, and gives the child what MADV_DONTFORK names.
// wrong in qemu: advice_errors not_for_the_child
#include "tools.h"

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE, MEMORY = MAP_PRIVATE | MAP_ANONYMOUS };

// Makes a mapping, and prints whether that worked. The address is different in each run.
#define SHOW_MAP(call) ({ \
    char *mapped = (call); \
    say("%s: %s", #call, mapped == MAP_FAILED ? error_name(errno) : "mapped"); \
    mapped; })

static char *get(size_t length) {
    return MUST(mmap(NULL, length, RW, MEMORY, -1, 0));
}

static bool is_all(const char *memory, size_t length, char value) {
    for (size_t i = 0; i < length; i++) if (memory[i] != value) return false;
    return true;
}

// Is there a mapping at this address? This is how libunwind finds out.
static bool is_mapped(const char *address) {
    return msync((void *)address, PAGE, MS_ASYNC) == 0;
}

// Fills the first page with a, the second with b and so on.
static void fill(char *memory, int pages) {
    for (int i = 0; i < pages; i++) memset(memory + i * PAGE, 'a' + i, PAGE);
}

// The first byte of each page.
static const char *pages(const char *memory, int count) {
    char bytes[16];
    for (int i = 0; i < count; i++) bytes[i] = memory[i * PAGE];
    return visible(bytes, count);
}

TEST(anonymous) {
    char *memory = SHOW_MAP(mmap(NULL, 3 * PAGE, RW, MEMORY, -1, 0));
    say("at the start of a page: %d, zero: %d", (uintptr_t)memory % PAGE == 0, is_all(memory, 3 * PAGE, 0));
    memset(memory, 'x', 3 * PAGE);
    SHOW(munmap(memory, 3 * PAGE));
    char *again = get(3 * PAGE);
    say("zero again: %d", is_all(again, 3 * PAGE, 0));
    munmap(again, 3 * PAGE);
    // Every length means whole pages.
    char *small = get(1);
    small[PAGE - 1] = 1;
    SHOW(munmap(small, 1));
    say("still there: %d", is_mapped(small));
}

TEST(errors) {
    char *memory = get(PAGE);
    int folder = MUST(open(".", O_RDONLY));
    SHOW_MAP(mmap(NULL, 0, RW, MEMORY, -1, 0));
    SHOW_MAP(mmap(NULL, PAGE, RW, MAP_ANONYMOUS, -1, 0));
    SHOW_MAP(mmap(NULL, 1L << 60, RW, MEMORY, -1, 0));
    SHOW_MAP(mmap(memory + 1, PAGE, RW, MEMORY | MAP_FIXED, -1, 0));
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, -1, 0));
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, 999, 0));
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, folder, 0));
    SHOW(munmap(memory + 1, PAGE));
    SHOW(munmap(memory, 0));
    // The raw call, because musl rounds the address itself.
    SHOW(syscall(SYS_mprotect, memory + 1, PAGE, PROT_READ));
    SHOW(munmap(memory, PAGE));
    // It is no error to take away what is not there.
    SHOW(munmap(memory, PAGE));
    SHOW(mprotect(memory, PAGE, PROT_READ));
    close(folder);
}

TEST(fixed) {
    char *memory = get(4 * PAGE);
    fill(memory, 4);
    char *middle = SHOW_MAP(mmap(memory + PAGE, 2 * PAGE, RW, MEMORY | MAP_FIXED, -1, 0));
    say("in place: %d", middle == memory + PAGE);
    say("%s", pages(memory, 4));
    middle[0] = 'x';
    say("%s", pages(memory, 4));
    munmap(memory, 4 * PAGE);
}

TEST(fixed_without_replacing) {
    char *memory = get(4 * PAGE);
    fill(memory, 4);
    SHOW_MAP(mmap(memory + PAGE, PAGE, RW, MEMORY | MAP_FIXED_NOREPLACE, -1, 0));
    MUST(munmap(memory + PAGE, 2 * PAGE));
    char *middle = SHOW_MAP(mmap(memory + PAGE, 2 * PAGE, RW, MEMORY | MAP_FIXED_NOREPLACE, -1, 0));
    say("in place: %d", middle == memory + PAGE);
    say("%s", pages(memory, 4));
    munmap(memory, 4 * PAGE);
}

enum { WASM_PAGE = 65536 };
static const size_t FRONT = 2L << 30, SIZE = 10L << 30;

// V8 wants to begin at a multiple of 64 KB, and gives back the rest.
static char *reserve_as_v8(size_t size) {
    size_t more = WASM_PAGE - PAGE;
    char *all = MUST(mmap(NULL, size + more, PROT_NONE, MEMORY | MAP_NORESERVE, -1, 0));
    char *start = (char *)(((uintptr_t)all + more) / WASM_PAGE * WASM_PAGE);
    if (start > all) MUST(munmap(all, start - all));
    if (start < all + more) MUST(munmap(start + size, all + more - start));
    return start;
}

// Up to Node.js 22, V8 reserves 10 GB around each WebAssembly memory, and only makes a small part of it accessible.
static char *webassembly_memory(void) {
    char *start = reserve_as_v8(SIZE);
    MUST(mprotect(start + FRONT, WASM_PAGE, RW));
    return start + FRONT;
}

TEST(webassembly) {
    char *other = get(PAGE);
    other[0] = 'o';
    char *memories[3];
    for (int i = 0; i < 3; i++) {
        memories[i] = webassembly_memory();
        say("memory %d is empty: %d", i, is_all(memories[i], WASM_PAGE, 0));
        memset(memories[i], 'a' + i, WASM_PAGE);
    }
    // One grows, and nothing else changes.
    SHOW(mprotect(memories[1], 100 * WASM_PAGE, RW));
    say("the new part is empty: %d", is_all(memories[1] + WASM_PAGE, 99 * WASM_PAGE, 0));
    memset(memories[1] + WASM_PAGE, 'x', 99 * WASM_PAGE);
    say("%c %c %c, other %c", memories[0][WASM_PAGE - 1], memories[1][WASM_PAGE - 1], memories[2][0], other[0]);
    pid_t child = FORK(say("child: %c %c", memories[1][0], memories[1][WASM_PAGE]));
    say("%s", outcome(child));
    // The whole reservation goes at once.
    SHOW(munmap(memories[1] - FRONT, SIZE));
    say("gone: %d %d", !is_mapped(memories[1]), !is_mapped(memories[1] + 99 * WASM_PAGE));
    say("%c %c, other %c", memories[0][0], memories[2][WASM_PAGE - 1], other[0]);
    for (int i = 0; i < 3; i += 2) MUST(munmap(memories[i] - FRONT, SIZE));
    say("gone: %d %d", !is_mapped(memories[0]), !is_mapped(memories[2]));
    munmap(other, PAGE);
}

TEST(much_webassembly) {
    enum { COUNT = 200 };
    int *memories[COUNT];
    for (int i = 0; i < COUNT; i++) {
        memories[i] = (int *)webassembly_memory();
        for (size_t at = 0; at < WASM_PAGE / sizeof(int); at++) memories[i][at] = i;
    }
    int good = 0;
    for (int i = 0; i < COUNT; i++) good += memories[i][0] == i && memories[i][WASM_PAGE / sizeof(int) - 1] == i;
    say("%d of %d have what was written", good, COUNT);
    for (int i = 0; i < COUNT; i++) MUST(munmap((char *)memories[i] - FRONT, SIZE));
}

// Later, V8 reserves what each memory can grow to, and checks all addresses.
TEST(growing_webassembly) {
    static const size_t sizes[] = { 65536, 49156, 32768, 16396, 65536, 32768, 65536, 8204 };
    enum { COUNT = sizeof sizes / sizeof *sizes, GROWN = 160 };
    char *memories[COUNT], *others[COUNT];
    for (int i = 0; i < COUNT; i++) {
        memories[i] = reserve_as_v8(sizes[i] * WASM_PAGE);
        MUST(mprotect(memories[i], WASM_PAGE, RW));
        // Something else that the program needs while the memories exist.
        others[i] = get(100 * WASM_PAGE);
        memset(memories[i], 'a' + i, WASM_PAGE);
        memset(others[i], 'A' + i, 100 * WASM_PAGE);
    }
    // They are not in the way of something large.
    size_t much = 1200L << 20;
    MUST(munmap(get(much), much));
    int empty = 0, right = 0;
    for (int i = 0; i < COUNT; i++) {
        MUST(mprotect(memories[i], GROWN * WASM_PAGE, RW));
        empty += is_all(memories[i] + WASM_PAGE, (GROWN - 1) * WASM_PAGE, 0);
        memset(memories[i] + WASM_PAGE, 'a' + i, (GROWN - 1) * WASM_PAGE);
    }
    for (int i = 0; i < COUNT; i++) {
        right += is_all(memories[i], GROWN * WASM_PAGE, 'a' + i) && is_all(others[i], 100 * WASM_PAGE, 'A' + i);
    }
    say("of %d memories, %d were empty where they have grown, and %d have what was written", COUNT, empty, right);
    pid_t child = FORK(say("child: %c %c", memories[1][0], memories[1][WASM_PAGE]));
    say("%s", outcome(child));
    // Every second one goes, and the rest stays as it is.
    for (int i = 0; i < COUNT; i += 2) MUST(munmap(memories[i], sizes[i] * WASM_PAGE));
    int gone = 0, kept = 0;
    for (int i = 0; i < COUNT; i++) {
        if (i % 2) kept += is_all(memories[i], GROWN * WASM_PAGE, 'a' + i);
        else gone += !is_mapped(memories[i]) && !is_mapped(memories[i] + (GROWN - 1) * WASM_PAGE);
        kept += is_all(others[i], 100 * WASM_PAGE, 'A' + i);
    }
    say("gone %d, kept %d", gone, kept);
    for (int i = 0; i < COUNT; i++) {
        if (i % 2) MUST(munmap(memories[i], sizes[i] * WASM_PAGE));
        munmap(others[i], 100 * WASM_PAGE);
    }
}

// The area for code of V8 is reserved in the same way, but used everywhere.
TEST(area_for_code) {
    size_t size = 256L << 20;
    char *start = reserve_as_v8(size);
    char *last = MUST(mmap(start + size - PAGE, PAGE, RW, MEMORY | MAP_FIXED, -1, 0));
    last[0] = 'c';
    SHOW(mprotect(start + size / 2, PAGE, RW));
    start[size / 2] = 'd';
    say("%c %c", start[size / 2], last[0]);
    MUST(munmap(start, size));
}

TEST(unmap_where_nothing_is) {
    char *far = (char *)(1L << 40);
    SHOW(munmap(far, PAGE));
    SHOW(munmap(far, 10L << 30));
    SHOW(munmap(far + 1, PAGE));
    SHOW(munmap(far, 0));
    SHOW(munmap(far, 1L << 60));
    SHOW(munmap(far, -PAGE));
}

// Go and V8 ask for addresses, and check whether they got them.
TEST(wished_address) {
    char *memory = get(4 * PAGE);
    MUST(munmap(memory + PAGE, 3 * PAGE));
    char *free = MUST(mmap(memory + PAGE, 2 * PAGE, RW, MEMORY, -1, 0));
    say("free: got it %d", free == memory + PAGE);
    memory[0] = 'a';
    char *taken = MUST(mmap(memory, PAGE, RW, MEMORY, -1, 0));
    say("taken: got it %d, the old one has %c", taken == memory, memory[0]);
    munmap(taken, PAGE);
    munmap(memory, 3 * PAGE);
}

TEST(unmap_the_middle) {
    char *memory = get(5 * PAGE);
    fill(memory, 5);
    SHOW(munmap(memory + PAGE, PAGE));
    SHOW(munmap(memory + 3 * PAGE, PAGE));
    for (int i = 0; i < 5; i++) say("page %d: %s", i, is_mapped(memory + i * PAGE) ? visible(memory + i * PAGE, 1) : "gone");
    MUST(mmap(memory + PAGE, PAGE, RW, MEMORY | MAP_FIXED, -1, 0));
    say("new in the hole: %s", pages(memory, 3));
    // One call can take away several mappings and the holes between them.
    SHOW(munmap(memory, 5 * PAGE));
    say("left: %d", is_mapped(memory) || is_mapped(memory + 2 * PAGE) || is_mapped(memory + 4 * PAGE));
}

TEST(protect) {
    char *memory = get(4 * PAGE);
    fill(memory, 4);
    SHOW(mprotect(memory + PAGE, 2 * PAGE, PROT_NONE));
    SHOW(mprotect(memory + PAGE, PAGE, PROT_READ));
    say("read only: %c", memory[PAGE]);
    // Across parts with different permissions
    SHOW(mprotect(memory, 4 * PAGE, RW));
    say("%s", pages(memory, 4));
    memory[2 * PAGE] = 'x';
    MUST(munmap(memory + PAGE, PAGE));
    SHOW(mprotect(memory, 4 * PAGE, PROT_READ));
    munmap(memory, 4 * PAGE);
}

TEST(remap) {
    char *memory = get(8 * PAGE);
    fill(memory, 8);
    // Smaller, in the same place
    say("shrunk in place: %d", MUST(mremap(memory, 8 * PAGE, 2 * PAGE, 0)) == memory);
    say("the rest is there: %d", is_mapped(memory + 2 * PAGE));
    // Nothing is behind it now.
    say("grown in place: %d", MUST(mremap(memory, 2 * PAGE, 4 * PAGE, 0)) == memory);
    say("%s", pages(memory, 4));
    // Now something is.
    char *behind = MUST(mmap(memory + 4 * PAGE, PAGE, RW, MEMORY | MAP_FIXED, -1, 0));
    behind[0] = 'z';
    SHOW_MAP(mremap(memory, 4 * PAGE, 6 * PAGE, 0));
    char *moved = SHOW_MAP(mremap(memory, 4 * PAGE, 6 * PAGE, MREMAP_MAYMOVE));
    say("moved: %d, still at the old place: %d", moved != memory, is_mapped(memory));
    say("%s and %c", pages(moved, 6), behind[0]);
    munmap(moved, 6 * PAGE);
    munmap(behind, PAGE);
}

TEST(remap_to_an_address) {
    char *from = get(2 * PAGE), *to = get(4 * PAGE);
    fill(from, 2);
    memset(to, 'z', 4 * PAGE);
    SHOW_MAP(mremap(from, 2 * PAGE, 2 * PAGE, MREMAP_FIXED, to + PAGE));
    char *moved = SHOW_MAP(mremap(from, 2 * PAGE, 2 * PAGE, MREMAP_MAYMOVE | MREMAP_FIXED, to + PAGE));
    say("there: %d, still at the old place: %d", moved == to + PAGE, is_mapped(from));
    say("%s", pages(to, 4));
    SHOW_MAP(mremap(to, 2 * PAGE, 2 * PAGE, MREMAP_MAYMOVE | MREMAP_FIXED, to + PAGE));
    SHOW_MAP(mremap(from, PAGE, 2 * PAGE, MREMAP_MAYMOVE));
    munmap(to, 4 * PAGE);
}

// The C libraries use mremap for large blocks.
TEST(large_realloc) {
    size_t size = 200000, sizes[] = {1000000, 30000000, 70000000, 5000000, 300};
    char *block = malloc(size);
    memset(block, 'x', size);
    for (int i = 0; i < COUNT(sizes); i++) {
        block = realloc(block, sizes[i]);
        size_t kept = size < sizes[i] ? size : sizes[i];
        say("%zu bytes: kept %d", sizes[i], block && is_all(block, kept, 'x'));
        size = sizes[i];
        memset(block, 'x', size);
    }
    free(block);
}

TEST(advice) {
    char *memory = get(4 * PAGE);
    fill(memory, 4);
    SHOW(madvise(memory + PAGE, 2 * PAGE, MADV_DONTNEED));
    say("%s", pages(memory, 4));
    memory[PAGE] = 'x';
    say("%s", pages(memory, 4));
    // The kernel may take this memory away until the program writes to it again.
    SHOW(madvise(memory, 4 * PAGE, MADV_FREE));
    memory[0] = 'y';
    say("written after MADV_FREE: %c", memory[0]);
    SHOW(madvise(memory, 4 * PAGE, MADV_WILLNEED));
    SHOW(madvise(memory, 4 * PAGE, MADV_NOHUGEPAGE));
    munmap(memory, 4 * PAGE);
}

TEST(advice_errors) {
    char *memory = get(3 * PAGE);
    fill(memory, 3);
    SHOW(madvise(memory, 3 * PAGE, 12345));
    SHOW(madvise(memory + 1, PAGE, MADV_DONTNEED));
    // With a hole in the middle, the rest is done all the same.
    MUST(munmap(memory + PAGE, PAGE));
    SHOW(madvise(memory, 3 * PAGE, MADV_DONTNEED));
    say("%s and %s", pages(memory, 1), pages(memory + 2 * PAGE, 1));
    munmap(memory, 3 * PAGE);
}

// The raw call, because musl has no sbrk. The program gives back what it takes, so that
// malloc does not notice.
TEST(program_break) {
#define BREAK(address) ((char *)syscall(SYS_brk, address))
    char *before = BREAK(0), *start = (char *)(((uintptr_t)before + PAGE - 1) / PAGE * PAGE);
    say("grew by %td", BREAK(start + 300000) - start);
    say("zero: %d", is_all(start, 300000, 0));
    memset(start, 'x', 300000);
    say("grew by %td", BREAK(start + 5000000) - start);
    say("kept: %d, zero: %d", is_all(start, 300000, 'x'), is_all(start + 300000, 4700000, 0));
    say("shrunk to %td", BREAK(start + 100) - start);
    say("grew by %td", BREAK(start + 300000) - start);
    say("kept: %d, zero: %d", is_all(start, 100, 'x'), is_all(start + PAGE, 300000 - PAGE, 0));
    // This one does not set an error. The break stays where it is.
    say("too much: %td", BREAK(1L << 60) - start);
    say("as before: %d", BREAK(before) == before);
}

// Go, Java, Node and jemalloc reserve addresses first, and use small parts of them.
TEST(reserve) {
    const size_t all = 512 << 20, part = 4 << 20;
    char *memory = SHOW_MAP(mmap(NULL, all, PROT_NONE, MEMORY | MAP_NORESERVE, -1, 0));
    SHOW(mprotect(memory + part, part, RW));
    say("zero: %d", is_all(memory + part, part, 0));
    memset(memory + part, 'x', part);
    char *other = MUST(mmap(memory + all - part, part, RW, MEMORY | MAP_FIXED, -1, 0));
    memset(other, 'y', part);
    say("%d %d", is_all(memory + part, part, 'x'), is_all(other, part, 'y'));
    // Giving memory back, but keeping the addresses
    char *back = MUST(mmap(memory + part, part, PROT_NONE, MEMORY | MAP_FIXED | MAP_NORESERVE, -1, 0));
    say("in place: %d", back == memory + part);
    SHOW(mprotect(memory + part, part, RW));
    say("zero: %d, the other part is the same: %d", is_all(memory + part, part, 0), is_all(other, part, 'y'));
    SHOW(munmap(memory, all));
}

// Reserves more than necessary, and cuts off both ends to get an aligned address.
TEST(reserve_aligned) {
    const size_t size = 32 << 20, more = 4 << 20;
    char *memory = MUST(mmap(NULL, size + more, PROT_NONE, MEMORY, -1, 0));
    char *start = (char *)(((uintptr_t)memory + more - 1) / more * more);
    if (start != memory) MUST(munmap(memory, start - memory));
    size_t behind = memory + more - start;
    if (behind) MUST(munmap(start + size, behind));
    SHOW(mprotect(start, size, RW));
    start[0] = 'a';
    start[size - 1] = 'z';
    say("%c%c, behind it: %d", start[0], start[size - 1], is_mapped(start + size));
    SHOW(munmap(start, size));
}

TEST(many) {
    enum { COUNT_OF_MAPS = 3000 };
    static char *maps[COUNT_OF_MAPS];
    int failed = 0, wrong = 0;
    for (int i = 0; i < COUNT_OF_MAPS; i++) {
        // Neighbours have different permissions, so they cannot become one mapping.
        maps[i] = mmap(NULL, PAGE, i % 2 ? RW : PROT_READ, MEMORY, -1, 0);
        failed += maps[i] == MAP_FAILED;
        if (i % 2) *(int *)maps[i] = i;
    }
    for (int i = 0; i < COUNT_OF_MAPS; i += 2) failed += munmap(maps[i], PAGE) != 0;
    for (int i = 1; i < COUNT_OF_MAPS; i += 2) wrong += *(int *)maps[i] != i;
    for (int i = 0; i < COUNT_OF_MAPS; i += 2) {
        maps[i] = mmap(NULL, PAGE, RW, MEMORY, -1, 0);
        wrong += *(int *)maps[i] != 0;
        *(int *)maps[i] = i;
    }
    for (int i = 0; i < COUNT_OF_MAPS; i++) wrong += *(int *)maps[i] != i;
    for (int i = 0; i < COUNT_OF_MAPS; i++) failed += munmap(maps[i], PAGE) != 0;
    say("failed %d, wrong %d", failed, wrong);
}

TEST(other_flags) {
    static const struct { int flag; const char *name; } flags[] = {
        {MAP_POPULATE, "MAP_POPULATE"}, {MAP_STACK, "MAP_STACK"}, {MAP_NORESERVE, "MAP_NORESERVE"},
        {MAP_GROWSDOWN, "MAP_GROWSDOWN"}, {MAP_LOCKED, "MAP_LOCKED"},
    };
    for (int i = 0; i < COUNT(flags); i++) {
        char *memory = mmap(NULL, 4 * PAGE, RW, MEMORY | flags[i].flag, -1, 0);
        if (memory == MAP_FAILED) {
            say("%s: %s", flags[i].name, error_name(errno));
            continue;
        }
        bool zero = is_all(memory, 4 * PAGE, 0);
        memset(memory, 'x', 4 * PAGE);
        say("%s: zero %d, unmapped %s", flags[i].name, zero, result(munmap(memory, 4 * PAGE)));
    }
}

// Postgres asks for huge pages first. A system that has none has to say so.
TEST(huge_pages) {
    SHOW_MAP(mmap(NULL, 4 << 20, RW, MAP_SHARED | MAP_ANONYMOUS | MAP_HUGETLB, -1, 0));
    SHOW_MAP(mmap(NULL, 4 << 20, RW, MEMORY | MAP_HUGETLB, -1, 0));
}

TEST(lock_and_sync) {
    unsigned char there[2] = {0};
    char *memory = get(2 * PAGE);
    fill(memory, 2);
    SHOW(mlock(memory, 2 * PAGE));
    SHOW(mincore(memory, 2 * PAGE, there));
    say("in memory: %d %d", there[0] & 1, there[1] & 1);
    SHOW(munlock(memory, 2 * PAGE));
    SHOW(msync(memory, 2 * PAGE, MS_SYNC));
    SHOW(msync(memory + 1, PAGE, MS_SYNC));
    SHOW(msync(memory, PAGE, MS_SYNC | MS_ASYNC));
    SHOW(mincore(memory + 1, PAGE, there));
    MUST(munmap(memory, 2 * PAGE));
    SHOW(mlock(memory, PAGE));
    SHOW(mincore(memory, PAGE, there));
    SHOW(msync(memory, PAGE, MS_SYNC));
    SHOW(munlockall());
}

TEST(after_fork) {
    char *memory = get(3 * PAGE);
    fill(memory, 3);
    Gate changed = gate();
    pid_t child = CHILD(
        say("child has %s", pages(memory, 3));
        memory[0] = 'x';
        MUST(munmap(memory + 2 * PAGE, PAGE));
        await(changed);
        say("child has %s", pages(memory, 2)));
    memory[PAGE] = 'y';
    give(changed);
    say("child: %s", outcome(child));
    say("parent has %s", pages(memory, 3));
    close_gate(changed);
    munmap(memory, 3 * PAGE);
}

// Random number generators must not give the same numbers in parent and child.
TEST(wipe_on_fork) {
    char *memory = get(2 * PAGE);
    fill(memory, 2);
    SHOW(madvise(memory + PAGE, PAGE, MADV_WIPEONFORK));
    say("child: %s", outcome(CHILD(say("child has %s", pages(memory, 2)))));
    say("parent has %s", pages(memory, 2));
    munmap(memory, 2 * PAGE);
}

TEST(not_for_the_child) {
    char *memory = get(2 * PAGE);
    fill(memory, 2);
    SHOW(madvise(memory + PAGE, PAGE, MADV_DONTFORK));
    say("child: %s", outcome(CHILD(
        say("child has %s, the last page is there: %d", pages(memory, 1), is_mapped(memory + PAGE)))));
    say("parent has %s", pages(memory, 2));
    munmap(memory, 2 * PAGE);
}
