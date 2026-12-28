// Far addresses at random: reserves, opens, closes, gives back and forks. The program keeps its own list of what has
// to be where, and compares. Linux has room for everything. We may refuse a few, but nothing may be wrong.
#include "test.h"

#define KB ((size_t)1 << 10)
#define MB ((size_t)1 << 20)
#define GB ((size_t)1 << 30)
#define PAGE_ ((size_t)4096)
#define RW (PROT_READ | PROT_WRITE)
#define NONE_ (MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE)
#define SPACES 14
#define PARTS 220
#define NEAR 24

typedef struct { char *start; size_t length; } Space;
typedef struct { char *start; size_t length; uint64_t stamp; int space, dead, hole; } Part;

static Space spaces[SPACES];
static Part parts[PARTS], near[NEAR];
static uint64_t state, stamps;
static int wrong, refused, opened, shown;

static uint64_t any(void) {
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    return state * 0x2545F4914F6CDD1Dull >> 16;
}

static void fault(const char *what, const char *at, uint64_t is, uint64_t should) {
    wrong++;
    if (shown++ < 6) fprintf(stderr, "%s at %p: %#llx instead of %#llx\n", what, at, (unsigned long long)is, (unsigned long long)should);
}

static uint64_t value(const Part *part, size_t at) { return part->stamp ? part->stamp * 0x9E3779B97F4A7C15ull ^ at : 0; }

static void filling(const Part *part);
static void fill(Part *part) {
    part->stamp = ++stamps;
    filling(part);
    for (size_t at = 0; at < part->length; at += PAGE_) *(uint64_t *)(part->start + at + at / PAGE_ % 64 * 8) = value(part, at);
}

static const Part *current;
static const char *doing = "";
static int number_of_round;

static void broken(int signal, siginfo_t *info, UNUSED void *context) {
    fprintf(stderr, "signal %d, code %d, at %p, round %d, %s, process %s\n", signal, info->si_code, info->si_addr, number_of_round, doing, getpid() == 1 ? "1" : "child");
    if (current) fprintf(stderr, "part %p to %p, stamp %d, space %d, dead %d\n", current->start, current->start + current->length, (int)current->stamp, current->space, current->dead);
    for (int i = 0; i < SPACES; i++) if (spaces[i].start && current && current->start >= spaces[i].start && current->start < spaces[i].start + spaces[i].length) fprintf(stderr, "in space %d, %p to %p\n", i, spaces[i].start, spaces[i].start + spaces[i].length);
    FILE *maps = fopen("/proc/self/maps", "r");
    char line[300];
    while (current && maps && fgets(line, sizeof line, maps)) {
        char *from, *to;
        if (sscanf(line, "%p-%p", (void **)&from, (void **)&to) == 2 && to + 64 * MB > current->start && from < current->start + current->length + 64 * MB) fputs(line, stderr);
    }
    _exit(77);
}

static void check(const Part *part, const char *what) {
    current = part;
    doing = what;
    if (!part->start || part->dead) return;
    for (size_t at = 0; at < part->length; at += PAGE_) {
        uint64_t is = *(volatile uint64_t *)(part->start + at + at / PAGE_ % 64 * 8);
        if (is != value(part, at)) return fault(what, part->start + at, is, value(part, at));
    }
}

static void filling(const Part *part) { current = part; doing = "fill"; }

static void check_all(const char *what) {
    for (int i = 0; i < PARTS; i++) check(&parts[i], what);
    for (int i = 0; i < NEAR; i++) check(&near[i], what);
}

static bool touches(const char *start, size_t length) {
    for (int i = 0; i < PARTS; i++)
        if (parts[i].start && start < parts[i].start + parts[i].length && parts[i].start < start + length) return true;
    return false;
}

static void reserve(Space *space) {
    static const size_t sizes[] = {64 * MB, 300 * MB, 1 * GB, 5 * GB, 33 * GB, 400 * GB, 3000 * GB};
    size_t length = sizes[any() % COUNT(sizes)] + any() % 512 * 64 * KB;
    char *wish = NULL;
    int flags = NONE_;
    if (any() % 2) {
        // Often right behind another one, so that they share a slot of the table.
        Space *other = &spaces[any() % SPACES];
        wish = other->start && any() % 2 ? other->start + other->length : (char *)((any() % 120 + 2) * 1024 * GB + any() % 4096 * MB);
        flags |= MAP_FIXED_NOREPLACE;
    }
    char *start = mmap(wish, length, PROT_NONE, flags, -1, 0);
    if (start == MAP_FAILED) { refused += errno != EEXIST; return; }
    if (wish && start != wish) fault("a fixed address", start, (uint64_t)start, (uint64_t)wish);
    for (int i = 0; i < SPACES; i++)
        if (spaces[i].start && start < spaces[i].start + spaces[i].length && spaces[i].start < start + length) fault("two in one place", start, 0, 0);
    *space = (Space){start, length};
}

static void open_part(void) {
    int number = any() % SPACES;
    Space *space = &spaces[number];
    if (!space->start) return reserve(space);
    Part *part = NULL;
    for (int i = 0; i < PARTS; i++) if (!parts[i].start) part = &parts[i];
    if (!part) return;
    size_t length = (any() % 24 + 1) * 16 * PAGE_, room = space->length - length, at;
    switch (any() % 4) {
        case 0: at = any() % (8 * MB); break;
        case 1: at = room - any() % (8 * MB); break;
        case 2: at = (room / 2 | 0x3ffffff) - any() % (2 * MB); break;
        default: at = any() % room;
    }
    at = (at > room ? room : at) & ~(PAGE_ - 1);
    char *start = space->start + at;
    if (touches(start, length)) return;
    void *result = any() % 3 ? (mprotect(start, length, RW) ? MAP_FAILED : start) : mmap(start, length, RW, NONE_ | MAP_FIXED, -1, 0);
    if (result == MAP_FAILED) { refused++; return; }
    opened++;
    *part = (Part){start, length, 0, number, 0};
    check(part, "new");
    fill(part);
}

static void change(Part *part) {
    if (!part->start || part->dead) return;
    size_t length = part->length;
    switch (any() % 7) {
        case 0:
            MUST(mprotect(part->start, length, PROT_NONE));
            if (mprotect(part->start, length, RW)) { refused++; part->dead = 1; return; }
            return check(part, "closed and opened");
        case 1:
            MUST(madvise(part->start, length, MADV_DONTNEED));
            part->stamp = 0;
            return check(part, "given back");
        case 2:
            if (mmap(part->start, length, PROT_NONE, NONE_ | MAP_FIXED, -1, 0) == MAP_FAILED) { refused++; part->dead = 1; return; }
            if (any() % 2) { *part = (Part){0}; return; }
            if (mprotect(part->start, length, RW)) { refused++; part->dead = 1; return; }
            part->stamp = 0;
            return check(part, "replaced");
        case 3:
            // Straight away something else in the hole, or Linux would give it to anybody.
            MUST(munmap(part->start, length));
            if (mmap(part->start, length, any() % 2 ? PROT_NONE : RW, NONE_ | MAP_FIXED_NOREPLACE, -1, 0) == MAP_FAILED) { refused++; part->dead = part->hole = 1; return; }
            if (mprotect(part->start, length, RW)) { refused++; part->dead = 1; return; }
            part->stamp = 0;
            return check(part, "a hole that is full again");
        case 4:
            MUST(mprotect(part->start, length, PROT_READ));
            check(part, "only to read");
            MUST(mprotect(part->start, length, RW));
            return;
        default: fill(part);
    }
}

static void change_near(Part *part) {
    if (part->start) {
        check(part, "near");
        MUST(munmap(part->start, part->length));
        part->start = NULL;
        return;
    }
    size_t length = any() % 3 ? (any() % 64 + 1) * 64 * KB : (any() % 24 + 1) * MB;
    char *start = mmap(NULL, length, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (start == MAP_FAILED) { refused++; return; }
    *part = (Part){start, length, 0, 0, 0};
    check(part, "new and near");
    fill(part);
}

static void close_space(int number) {
    Space *space = &spaces[number];
    if (!space->start) return;
    // A hole that could not be filled again can belong to somebody else by now.
    for (char *from = space->start, *end = from + space->length; from < end;) {
        Part *next = NULL;
        for (int i = 0; i < PARTS; i++)
            if (parts[i].start >= from && parts[i].start < end && parts[i].hole && parts[i].space == number && (!next || parts[i].start < next->start)) next = &parts[i];
        char *to = next ? next->start : end;
        if (to > from) MUST(munmap(from, to - from));
        from = next ? to + next->length : end;
    }
    for (int i = 0; i < PARTS; i++) if (parts[i].start && parts[i].space == number) parts[i] = (Part){0};
    space->start = NULL;
}

static void in_child(void) {
    pid_t child = MUST(fork());
    if (!child) {
        shown = wrong = 0;
        check_all("in the child");
        for (int i = 0; i < 60; i++) any() % 2 ? open_part() : change(&parts[any() % PARTS]);
        check_all("in the child, later");
        _exit(wrong != 0);
    }
    int status;
    MUST(waitpid(child, &status, 0));
    if (status) fault("a child", NULL, status, 0);
    check_all("after a child");
}

static void work(uint64_t seed, int rounds) {
    struct sigaction action = {.sa_sigaction = broken, .sa_flags = SA_SIGINFO};
    sigaction(SIGSEGV, &action, NULL);
    sigaction(SIGBUS, &action, NULL);
    state = seed * 0x9E3779B97F4A7C15ull | 1;
    wrong = refused = opened = shown = 0;
    for (int round = 0; round < rounds; round++) {
        number_of_round = round;
        int what = any() % 100;
        if (what < 45) open_part();
        else if (what < 80) change(&parts[any() % PARTS]);
        else if (what < 95) change_near(&near[any() % NEAR]);
        else if (what < 98) close_space(any() % SPACES);
        else check_all("somewhere");
        if (round % 500 == 499) in_child();
        // It would only tell the same again.
        if (wrong > 20) break;
    }
    check_all("at the end");
    if (refused * 10 >= opened) fprintf(stderr, "%d opened, %d without room\n", opened, refused);
    for (int i = 0; i < SPACES; i++) close_space(i);
    for (int i = 0; i < NEAR; i++) if (near[i].start) change_near(&near[i]);
    say("wrong: %d, room for nearly all: %d", wrong, refused * 10 < opened);
}

TEST(seed_1) { work(1, 3000); }
TEST(seed_2) { work(2, 3000); }
TEST(seed_3) { work(3, 3000); }
TEST(seed_4) { work(4, 3000); }
TEST(seed_5) { work(5, 3000); }
TEST(seed_6) { work(6, 3000); }
