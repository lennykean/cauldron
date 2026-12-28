// Random calls that change what is mapped, with looks at the contents after each. See random.h.
// Only touches memory that has to be there, because our machine does not notice anything else.
// trace: yes
#include "random.h"

enum { STEPS = 300, SEEDS = 12, FILE_PAGES = 24 };
#define PAGE 4096
#define RW (PROT_READ | PROT_WRITE)

static const char *protection_name(int protection) {
    return protection == PROT_NONE ? "none" : protection == PROT_READ ? "r" : "rw";
}

static int random_protection(void) {
    return (int[]){RW, RW, RW, RW, RW, PROT_READ, PROT_READ, PROT_NONE}[pick(8)];
}

static int make_file(const char *name, int number) {
    int fd = MUST(open(name, O_RDWR | O_CREAT | O_TRUNC, 0644));
    uint8_t page[PAGE];
    for (int i = 0; i < FILE_PAGES; i++) {
        for (int j = 0; j < PAGE; j++) page[j] = (uint8_t)(number + i * 3 + j / 64);
        MUST(write(fd, page, PAGE));
    }
    return fd;
}

// Changes some bytes of a page.
static void scribble(uint8_t *page) {
    for (int i = 0; i < 5; i++) page[pick(PAGE)] = (uint8_t)pick(256);
    if (pick(3)) return;
    int from = pick(2000), length = pick(2000);
    memset(page + from, pick(256), length);
}

// --- Private memory at fixed places in one region --------------------------------------

enum { PAGES = 48 };
static uint8_t *region;
static int region_file;

/** What we know about each page of the region. */
static struct {
    bool mapped, readable, writable;
    /** Which call made it, and whether nothing of that has changed since. */
    int from;
    bool whole;
} pages[PAGES];
static int calls;

static void note(int first, int count, bool mapped, int protection) {
    calls++;
    for (int i = first; i < first + count; i++) {
        pages[i].mapped = mapped;
        pages[i].readable = mapped && protection & PROT_READ;
        pages[i].writable = mapped && protection & PROT_WRITE;
        pages[i].from = calls;
        pages[i].whole = mapped;
    }
}

// What loses a part, or gets another protection there, cannot be moved as a whole any more.
static void split(int first, int count) {
    for (int i = first; i < first + count; i++) {
        for (int j = 0; j < PAGES; j++) if (pages[j].from == pages[i].from) pages[j].whole = false;
    }
}

static uint64_t hash_pages(int first, int count) {
    uint64_t hash = 0;
    for (int i = first; i < first + count; i++) {
        if (pages[i].readable) hash = hash * 31 + hash_of(region + i * PAGE, PAGE);
    }
    return hash;
}

static void map_pages(int first, int count) {
    int protection = random_protection(), offset = 0;
    bool from_file = !pick(3);
    split(first, count);
    void *at = region + first * PAGE, *got;
    if (from_file) {
        offset = pick(FILE_PAGES - count + 1);
        got = mmap(at, count * PAGE, protection, MAP_FIXED | MAP_PRIVATE, region_file, offset * PAGE);
    } else {
        got = mmap(at, count * PAGE, protection, MAP_FIXED | MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    }
    step("map %d+%d %s, %s %d: %s", first, count, protection_name(protection), from_file ? "file from page" : "memory", offset,
        got == at ? "ok" : result(-1));
    if (got == at) note(first, count, true, protection);
}

static void move_pages(int first) {
    int start = first, length = 0;
    while (start > 0 && pages[start - 1].from == pages[first].from) start--;
    while (start + length < PAGES && pages[start + length].from == pages[first].from) length++;
    if (!pages[start].mapped || !pages[start].whole) return;
    int size = pick(3) ? length : 1 + pick(length), to = pick(PAGES - size + 1);
    if (to < start + length && start < to + size) return; // They must not overlap.
    int protection = (pages[start].readable ? PROT_READ : 0) | (pages[start].writable ? PROT_WRITE : 0);
    split(to, size);
    void *got = mremap(region + start * PAGE, length * PAGE, size * PAGE, MREMAP_MAYMOVE | MREMAP_FIXED, region + to * PAGE);
    step("move %d+%d to %d+%d: %s", start, length, to, size, got == region + to * PAGE ? "ok" : result(-1));
    if (got == MAP_FAILED) return;
    note(start, length, false, 0);
    note(to, size, true, protection);
}

static void protect_pages(int first, int count) {
    int protection = random_protection(), done = 0;
    split(first, count);
    int code = mprotect(region + first * PAGE, count * PAGE, protection);
    step("protect %d+%d %s: %s", first, count, protection_name(protection), result(code));
    // With a hole, only the pages before it have changed.
    while (done < count && pages[first + done].mapped) done++;
    for (int i = first; i < first + done; i++) {
        pages[i].readable = protection & PROT_READ;
        pages[i].writable = protection & PROT_WRITE;
    }
}

// A child sees the same, and what it changes is only for itself.
static void fork_and_look(int first, int count) {
    uint64_t before = hash_pages(0, PAGES);
    pid_t child = MUST(fork());
    if (child == 0) {
        bool same = hash_pages(0, PAGES) == before;
        for (int i = first; i < first + count; i++) if (pages[i].writable) scribble(region + i * PAGE);
        mprotect(region, PAGE, PROT_NONE);
        munmap(region + 20 * PAGE, 5 * PAGE);
        _exit(same ? 7 : 1);
    }
    int status = 0;
    MUST(waitpid(child, &status, 0));
    step("fork: %s, %s", describe(status), hash_pages(0, PAGES) == before ? "nothing changed" : "something changed");
}

static void private_step(void) {
    int count = 1 + pick(pick(3) ? 5 : 16), first = pick(PAGES - count + 1);
    switch (pick(16)) {
        case 0: case 1: case 2:
            map_pages(first, count);
            break;
        case 3: {
            split(first, count);
            int code = munmap(region + first * PAGE, count * PAGE);
            step("unmap %d+%d: %s", first, count, result(code));
            note(first, count, false, 0);
            break;
        }
        case 4: case 5: case 6:
            protect_pages(first, count);
            break;
        case 7: case 8: case 9: case 10: {
            int written = 0;
            for (int i = first; i < first + count; i++) if (pages[i].writable) scribble(region + i * PAGE), written++;
            step("write %d+%d: %d pages", first, count, written);
            break;
        }
        case 11: case 12:
            step("forget %d+%d: %s", first, count, result(madvise(region + first * PAGE, count * PAGE, MADV_DONTNEED)));
            break;
        case 13: case 14:
            move_pages(first);
            break;
        case 15:
            if (!pick(3)) fork_and_look(first, count);
            else step("all: %016" PRIx64, hash_pages(0, PAGES));
            break;
    }
    step("  %016" PRIx64, hash_pages(first, count));
}

static void private_work(int steps) {
    // A place that is free: the kernel has just found it.
    region = MUST(mmap(NULL, PAGES * PAGE, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    note(0, PAGES, true, RW);
    region_file = make_file("private", 7);
    for (int i = 0; i < steps; i++) {
        private_step();
        if (i % 50 == 49) block_done();
    }
    munmap(region, PAGES * PAGE);
    // Nothing of this may reach the file.
    static uint8_t contents[FILE_PAGES * PAGE];
    MUST(pread(region_file, contents, sizeof contents, 0));
    step("file: %016" PRIx64, hash_of(contents, sizeof contents));
    block_done();
    close(region_file);
    unlink("private");
}

TEST(private) {
    for (int seed = 0; seed < SEEDS; seed++) run_seed(seed, STEPS, private_work);
}

// --- Blocks that grow, shrink and move, at places that the kernel chooses --------------

enum { BLOCKS = 12 };
static struct {
    uint8_t *at;
    int pages;
    uint64_t hash;
} blocks[BLOCKS];

// No two blocks may overlap, and each has to have what was written there.
static void check_blocks(void) {
    for (int i = 0; i < BLOCKS; i++) {
        if (!blocks[i].at) continue;
        if (hash_of(blocks[i].at, blocks[i].pages * PAGE) != blocks[i].hash) step("block %d is damaged", i);
        for (int j = 0; j < i; j++) {
            if (blocks[j].at && blocks[i].at < blocks[j].at + blocks[j].pages * PAGE && blocks[j].at < blocks[i].at + blocks[i].pages * PAGE) {
                step("blocks %d and %d overlap", j, i);
            }
        }
    }
}

static void block_step(void) {
    int number = pick(BLOCKS), size = 1 + pick(pick(4) ? 8 : 60);
    uint8_t *at = blocks[number].at;
    int before = blocks[number].pages;
    if (!at) {
        at = mmap(NULL, size * PAGE, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        step("new %d, %d pages: %s", number, size, at == MAP_FAILED ? result(-1) : "ok");
        if (at == MAP_FAILED) return;
        blocks[number].at = at;
        blocks[number].pages = size;
        step("  %016" PRIx64, hash_of(at, size * PAGE));
        scribble(at + pick(size) * PAGE);
    } else {
        switch (pick(7)) {
            case 0: case 1: case 2: {
                bool may_move = pick(4);
                uint8_t *got = mremap(at, before * PAGE, size * PAGE, may_move ? MREMAP_MAYMOVE : 0);
                if (!may_move && size > before) {
                    // Whether there is room depends on the addresses, so nothing may come from that.
                    if (got != MAP_FAILED) mremap(got, size * PAGE, before * PAGE, 0);
                    break;
                }
                step("resize %d from %d to %d: %s", number, before, size, got == MAP_FAILED ? result(-1) : "ok");
                if (got == MAP_FAILED) break;
                blocks[number].at = got;
                blocks[number].pages = size;
                if (size > before) memset(got + before * PAGE, number, PAGE);
                break;
            }
            case 3:
                step("free %d: %s", number, result(munmap(at, before * PAGE)));
                blocks[number].at = NULL;
                return;
            case 4: {
                // Cuts off the start or the end.
                int cut = pick(before);
                bool start = pick(2);
                if (cut == 0) break;
                step("cut %d pages of %d: %s", cut, number, result(munmap(start ? at : at + (before - cut) * PAGE, cut * PAGE)));
                if (start) blocks[number].at += cut * PAGE;
                blocks[number].pages -= cut;
                break;
            }
            default:
                for (int i = 0; i < 3; i++) scribble(at + pick(before) * PAGE);
                step("write %d", number);
        }
    }
    blocks[number].hash = hash_of(blocks[number].at, blocks[number].pages * PAGE);
    step("  %016" PRIx64, blocks[number].hash);
}

static void block_work(int steps) {
    for (int i = 0; i < steps; i++) {
        block_step();
        if (i % 10 == 9) check_blocks();
        if (i % 50 == 49) block_done();
    }
    for (int i = 0; i < BLOCKS; i++) if (blocks[i].at) munmap(blocks[i].at, blocks[i].pages * PAGE), blocks[i].at = NULL;
}

TEST(blocks) {
    for (int seed = 100; seed < 100 + SEEDS; seed++) run_seed(seed, STEPS, block_work);
}

// --- Shared mappings of files, together with calls on the same files -------------------

enum { OBJECTS = 3, VIEWS = 7 };
static const char *const objects[OBJECTS] = {"memfd", "/dev/shm", "file"};
static int fds[OBJECTS];
static struct {
    uint8_t *at;
    int object, offset, pages;
    bool writable;
} views[VIEWS];
static uint8_t *common; // Without a file, and always there.
enum { COMMON_PAGES = 4 };

static uint64_t hash_object(int object) {
    static uint8_t contents[FILE_PAGES * PAGE];
    MUST(pread(fds[object], contents, sizeof contents, 0));
    return hash_of(contents, sizeof contents);
}

static void open_view(int number) {
    int object = pick(OBJECTS), count = 1 + pick(8), offset = pick(FILE_PAGES - count + 1);
    bool writable = pick(3);
    uint8_t *at = mmap(NULL, count * PAGE, writable ? RW : PROT_READ, MAP_SHARED, fds[object], offset * PAGE);
    step("view %d: %s %d+%d %s: %s", number, objects[object], offset, count, writable ? "rw" : "r", at == MAP_FAILED ? result(-1) : "ok");
    if (at == MAP_FAILED) return;
    views[number].at = at;
    views[number].object = object;
    views[number].offset = offset;
    views[number].pages = count;
    views[number].writable = writable;
    step("  %016" PRIx64, hash_of(at, count * PAGE));
}

static void shared_step(void) {
    static uint8_t buffer[3 * PAGE];
    int number = pick(VIEWS), object = pick(OBJECTS);
    uint8_t *at = views[number].at;
    int count = views[number].pages;
    int length = 1 + pick(sizeof buffer), position = pick(FILE_PAGES * PAGE - length + 1);
    switch (pick(12)) {
        case 0: case 1:
            // Through the file, for everybody who looks at it.
            memset(buffer, pick(256), length);
            step("pwrite %s %d+%d: %s", objects[object], position, length, result(pwrite(fds[object], buffer, length, position)));
            break;
        case 2:
            step("pread %s %d+%d: %s", objects[object], position, length, result(pread(fds[object], buffer, length, position)));
            step("  %016" PRIx64, hash_of(buffer, length));
            break;
        case 3: {
            // The kernel copies out of one file's mapping into another file.
            if (!at || views[number].object == object) break;
            int part = length < count * PAGE ? length : count * PAGE;
            step("pwrite %s %d+%d from view %d: %s", objects[object], position, part, number, result(pwrite(fds[object], at, part, position)));
            break;
        }
        case 4: {
            if (!at || views[number].object == object || !views[number].writable) break;
            int part = length < count * PAGE ? length : count * PAGE;
            step("pread %s %d+%d into view %d: %s", objects[object], position, part, number, result(pread(fds[object], at, part, position)));
            break;
        }
        case 5: {
            // Another process changes what this one sees.
            pid_t child = MUST(fork());
            if (child == 0) {
                if (at && views[number].writable) scribble(at + pick(count) * PAGE);
                scribble(common + pick(COMMON_PAGES) * PAGE);
                _exit(0);
            }
            MUST(waitpid(child, NULL, 0));
            // The child has used up random numbers, but only its own.
            step("a child writes to view %d: %016" PRIx64, number, hash_of(common, COMMON_PAGES * PAGE));
            break;
        }
        case 6:
            if (!at) break;
            step("sync view %d: %s", number, result(msync(at, count * PAGE, pick(2) ? MS_SYNC : MS_ASYNC)));
            break;
        case 7:
            if (!at) break;
            // For shared memory, this forgets nothing.
            step("advice for view %d: %s", number, result(madvise(at, count * PAGE, MADV_DONTNEED)));
            break;
        case 8:
            if (!at) break;
            if (count > 1 && pick(2)) {
                step("unmap the last page of view %d: %s", number, result(munmap(at + (count - 1) * PAGE, PAGE)));
                views[number].pages--;
            } else {
                step("unmap view %d: %s", number, result(munmap(at, count * PAGE)));
                views[number].at = NULL;
            }
            break;
        default:
            if (!at) open_view(number);
            else if (views[number].writable) scribble(at + pick(count) * PAGE), step("write to view %d", number);
    }
    if (views[number].at) step("  view %d: %016" PRIx64, number, hash_of(views[number].at, views[number].pages * PAGE));
    step("  %s: %016" PRIx64, objects[object], hash_object(object));
}

static void shared_work(int steps) {
    fds[0] = MUST(memfd_create("test", 0));
    fds[1] = make_file("/dev/shm/random_memory", 50);
    fds[2] = make_file("shared", 100);
    MUST(ftruncate(fds[0], FILE_PAGES * PAGE));
    common = MUST(mmap(NULL, COMMON_PAGES * PAGE, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    for (int i = 0; i < steps; i++) {
        shared_step();
        if (i % 50 == 49) block_done();
    }
    munmap(common, COMMON_PAGES * PAGE);
    for (int i = 0; i < VIEWS; i++) if (views[i].at) munmap(views[i].at, views[i].pages * PAGE), views[i].at = NULL;
    for (int i = 0; i < OBJECTS; i++) {
        step("%s: %016" PRIx64, objects[i], hash_object(i));
        close(fds[i]);
    }
    block_done();
    unlink("/dev/shm/random_memory");
    unlink("shared");
}

TEST(shared) {
    for (int seed = 200; seed < 200 + SEEDS; seed++) run_seed(seed, STEPS, shared_work);
}

// @trace TEST SEED
ROLE(trace) {
    tracing = true;
    MUST(chdir("/tmp"));
    Steps *work = strcmp(argv[0], "private") == 0 ? private_work : strcmp(argv[0], "blocks") == 0 ? block_work : shared_work;
    run_seed(atoi(argv[1]), STEPS, work);
    return 0;
}
