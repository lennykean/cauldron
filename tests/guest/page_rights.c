// Programs that count on SIGSEGV: they take rights away from pages that they use, and the handler gives them back.
// Garbage collectors find changed pages like that, and databases load pages like that. So no access may go through
// without a signal, whatever instruction makes it, and also not in code that has run a thousand times before.
#include "tools.h"
#include <pthread.h>
#include <spawn.h>
#include <stdatomic.h>

enum { PAGE = 4096, PAGES = 7, RW = PROT_READ | PROT_WRITE, OFTEN = 2000 };

static char *area;
static volatile int faults, wrong;
static char *volatile first, *volatile last;

/// Gives the page back, so that the instruction can go on.
static void give_back(UNUSED int number, siginfo_t *info, UNUSED void *context) {
    char *at = info->si_addr;
    faults++;
    if (at < first || at > last) wrong++;
    mprotect((void *)((uintptr_t)at / PAGE * PAGE), PAGE, RW);
}

static void begin(void) {
    struct sigaction action = {.sa_sigaction = give_back, .sa_flags = SA_SIGINFO};
    MUST(sigaction(SIGSEGV, &action, NULL));
    area = MUST(mmap(NULL, PAGES * PAGE, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    memset(area, 1, PAGES * PAGE);
}

static void end(void) {
    munmap(area, PAGES * PAGE);
    signal(SIGSEGV, SIG_DFL);
}

typedef struct { long a, b; } Pair;
typedef struct { long a[8]; } Line;
typedef char Vector __attribute__((vector_size(16)));

static volatile long sink;
static volatile Vector vector_sink;
#define WORK(name, ...) __attribute__((noinline)) static void name(char *at) { __VA_ARGS__; }

WORK(read_byte, sink = *(volatile char *)at)
WORK(read_short, sink = *(volatile short *)at)
WORK(read_signed, sink = *(volatile signed char *)at)
WORK(read_int, sink = *(volatile int *)at)
WORK(read_long, sink = *(volatile long *)at)
WORK(read_double, sink = *(volatile double *)at > 1)
WORK(read_vector, vector_sink = *(volatile Vector *)at)
WORK(read_pair, Pair pair = *(Pair *)at; sink = pair.a + pair.b)
WORK(read_line, Line line; memcpy(&line, at, sizeof line); __asm__ volatile("" : : "r"(&line) : "memory"))
WORK(read_atomic, sink = atomic_load((_Atomic long *)at))
WORK(read_index, for (long i = 0; i < 8; i++) sink = ((volatile int *)at)[i])
WORK(write_byte, *(volatile char *)at = 2)
WORK(write_short, *(volatile short *)at = 2)
WORK(write_int, *(volatile int *)at = 2)
WORK(write_long, *(volatile long *)at = 2)
WORK(write_zero, *(volatile long *)at = 0)
WORK(write_double, *(volatile double *)at = 2)
WORK(write_vector, *(volatile Vector *)at = (Vector){2})
WORK(write_pair, *(Pair *)at = (Pair){sink, 2}; __asm__ volatile("" : : : "memory"))
WORK(write_line, Line line = {{sink}}; memcpy(at, &line, sizeof line); __asm__ volatile("" : : : "memory"))
WORK(write_many, memset(at, 0, 1024); __asm__ volatile("" : : : "memory"))
WORK(write_atomic, atomic_store((_Atomic long *)at, 2))
WORK(add, ++*(volatile long *)at)
WORK(add_atomic, atomic_fetch_add((_Atomic int *)at, 1))
WORK(exchange, sink = atomic_exchange((_Atomic long *)at, 3))
WORK(compare, long old = 3; atomic_compare_exchange_strong((_Atomic long *)at, &old, 3))
WORK(write_index, for (long i = 0; i < 8; i++) ((volatile int *)at)[i] = i)

static const struct { const char *name; void (*work)(char *); int size; bool writes; } WORKS[] = {
#define READS(name, size) {#name, name, size, false}
#define WRITES(name, size) {#name, name, size, true}
    READS(read_byte, 1), READS(read_short, 2), READS(read_signed, 1), READS(read_int, 4), READS(read_long, 8),
    READS(read_double, 8), READS(read_vector, 16), READS(read_pair, 16), READS(read_line, 64), READS(read_atomic, 8),
    READS(read_index, 32),
    WRITES(write_byte, 1), WRITES(write_short, 2), WRITES(write_int, 4), WRITES(write_long, 8), WRITES(write_zero, 8),
    WRITES(write_double, 8), WRITES(write_vector, 16), WRITES(write_pair, 16), WRITES(write_line, 64),
    WRITES(write_many, 1024), WRITES(write_atomic, 8), WRITES(add, 8), WRITES(add_atomic, 4), WRITES(exchange, 8),
    WRITES(compare, 8), WRITES(write_index, 32),
};

/// Runs each of them often, takes the page away, and runs it once more. Then it has to go on without a signal.
static void take_away(int protection, bool from_writers) {
    for (size_t i = 0; i < sizeof WORKS / sizeof *WORKS; i++) {
        if (from_writers && !WORKS[i].writes) continue;
        char *at = area + PAGE + 1024;
        for (int n = 0; n < OFTEN; n++) WORKS[i].work(at);
        faults = wrong = 0;
        first = at;
        last = at + WORKS[i].size - 1;
        MUST(mprotect(area + PAGE, PAGE, protection));
        WORKS[i].work(at);
        int after_once = faults;
        for (int n = 0; n < OFTEN; n++) WORKS[i].work(at);
        say("%s: %d, later %d%s", WORKS[i].name, after_once, faults - after_once, wrong ? ", wrong address" : "");
    }
}

/// Has to be the first test, because it only counts here what makes the emulator look at rights: one page of a new heap,
/// with nothing but its header.
TEST(only_a_header) {
    begin();
    char *page = area + PAGE;
    memset(page, 0, PAGE);
    for (int n = 0; n < OFTEN; n++) add(page);
    faults = 0;
    first = page, last = page + 7;
    MUST(mprotect(page, PAGE, PROT_NONE));
    add(page);
    say("signals: %d", faults);
    end();
}

/// A zone of two pages with nothing but a word at each end. These marks alone do not make the emulator look at rights, but
/// once it looks, they are pages like all others.
TEST(marks_at_the_ends) {
    begin();
    char *zone = area + PAGE, *mark = zone + 2 * PAGE - 8;
    memset(zone, 0, 2 * PAGE);
    for (int n = 0; n < OFTEN; n++) add(zone), add(mark);
    faults = wrong = 0;
    first = zone, last = zone + 7;
    MUST(mprotect(zone, 2 * PAGE, PROT_NONE));
    add(zone);
    first = mark, last = mark + 7;
    add(mark);
    say("signals: %d, at another address: %d", faults, wrong);
    end();
}

TEST(no_access) {
    begin();
    take_away(PROT_NONE, false);
    end();
}

TEST(read_only) {
    begin();
    take_away(PROT_READ, true);
    end();
}

/// The handler was there first. Then a child inherits everything.
TEST(in_a_child) {
    begin();
    for (int n = 0; n < OFTEN; n++) add(area + PAGE);
    faults = 0;
    first = area + PAGE, last = first + 7;
    MUST(mprotect(area + PAGE, PAGE, PROT_READ));
    outcome(CHILD(for (int n = 0; n < OFTEN; n++) add(area + PAGE); say("the child: %d", faults)));
    add(area + PAGE);
    say("the parent: %d", faults);
    end();
}

/// An access that begins in one page and ends in the next one, when only one of them is forbidden.
static void across(const char *name, void (*work)(char *), int size, int before) {
    char *at = area + 2 * PAGE - before;
    for (int page = 1; page <= 2; page++) {
        for (int n = 0; n < OFTEN; n++) work(at);
        faults = wrong = 0;
        // The signal has the first address that is forbidden.
        first = page == 1 ? at : area + 2 * PAGE;
        last = at + size - 1;
        MUST(mprotect(area + page * PAGE, PAGE, PROT_READ));
        work(at);
        int after_once = faults;
        for (int n = 0; n < OFTEN; n++) work(at);
        say("%s, page %d: %d, later %d%s", name, page, after_once, faults - after_once, wrong ? ", wrong address" : "");
    }
}

TEST(across_two_pages) {
    begin();
    across("a long", write_long, 8, 4);
    across("a sum", add, 8, 1);
    across("a vector", write_vector, 16, 12);
    across("a pair", write_pair, 16, 8);
    across("a line", write_line, 64, 16);
    end();
}

/// The child of `posix_spawn` and `system` gives up all handlers, and can have the parent's memory while it does.
static void after(const char *what) {
    for (int n = 0; n < OFTEN; n++) add(area + PAGE);
    faults = 0;
    first = area + PAGE, last = first + 7;
    MUST(mprotect(area + PAGE, PAGE, PROT_READ));
    add(area + PAGE);
    say("after %s: %d", what, faults);
}

TEST(after_posix_spawn) {
    begin();
    pid_t child;
    int status;
    char *arguments[] = {"true", NULL}, *environment[] = {NULL};
    say("spawned: %d", posix_spawn(&child, "/bin/true", NULL, NULL, arguments, environment));
    MUST(waitpid(child, &status, 0));
    after("posix_spawn");
    end();
}

TEST(after_system) {
    begin();
    say("system: %d", system("true"));
    after("system");
    end();
}

/// The kernel gives no signal, but an error, and changes nothing.
TEST(by_the_kernel) {
    begin();
    int zeros = MUST(open("/dev/zero", O_RDONLY));
    for (int n = 0; n < OFTEN; n++) add(area + PAGE);
    faults = 0;
    MUST(mprotect(area + PAGE, PAGE, PROT_READ));
    ssize_t length = read(zeros, area + PAGE, 8);
    say("read: %s", length == -1 ? error_name(errno) : "done");
    say("signals: %d, the first byte is still there: %d", faults, area[PAGE] != 0);
    close(zeros);
    end();
}

// --- Several threads ---------------------------------------------------------------------------

enum { WRITERS = 3, TAKERS = 4 };
static atomic_int is_over, dirty[WRITERS];
/// A handler must not give a page back that was just taken again.
static atomic_flag is_busy = ATOMIC_FLAG_INIT;
static void enter(void) { while (atomic_flag_test_and_set(&is_busy)) sched_yield(); }
static void leave(void) { atomic_flag_clear(&is_busy); }

static void note(UNUSED int number, siginfo_t *info, UNUSED void *context) {
    long page = ((char *)info->si_addr - area) / PAGE;
    enter();
    atomic_store(&dirty[page], 1);
    mprotect(area + page * PAGE, PAGE, RW);
    leave();
}

static void *write_all_the_time(void *argument) {
    volatile long *mine = (long *)(area + (long)argument * PAGE);
    while (!atomic_load_explicit(&is_over, memory_order_relaxed)) ++*mine;
    return NULL;
}

/// Has nothing to do with the others, but takes rights away from a page of its own.
static void *take_all_the_time(void *argument) {
    char *mine = area + (long)argument * PAGE;
    while (!atomic_load_explicit(&is_over, memory_order_relaxed)) {
        MUST(mprotect(mine, PAGE, PROT_READ));
        MUST(mprotect(mine, PAGE, RW));
    }
    return NULL;
}

/// When `mprotect` has returned, no thread may write any more without a signal, although all of them are in the middle
/// of a hot loop. This is how a garbage collector learns what has changed since it looked.
static void collect(int takers, int enough) {
    begin();
    struct sigaction action = {.sa_sigaction = note, .sa_flags = SA_SIGINFO};
    MUST(sigaction(SIGSEGV, &action, NULL));
    atomic_store(&is_over, 0);
    pthread_t threads[WRITERS + TAKERS];
    for (long i = 0; i < WRITERS; i++) pthread_create(&threads[i], NULL, write_all_the_time, (void *)i);
    for (long i = WRITERS; i < WRITERS + takers; i++) pthread_create(&threads[i], NULL, take_all_the_time, (void *)i);
    usleep(100000);
    int missed = 0, seen = 0;
    while (seen < enough) {
        long before[WRITERS];
        enter();
        for (int i = 0; i < WRITERS; i++) atomic_store(&dirty[i], 0);
        MUST(mprotect(area, WRITERS * PAGE, PROT_READ));
        leave();
        for (int i = 0; i < WRITERS; i++) before[i] = *(volatile long *)(area + i * PAGE);
        usleep(20);
        for (int i = 0; i < WRITERS; i++) {
            // The value first: a thread can say that it is dirty at any moment.
            bool has_changed = *(volatile long *)(area + i * PAGE) != before[i];
            atomic_thread_fence(memory_order_seq_cst);
            if (has_changed && !atomic_load(&dirty[i])) missed++;
            if (has_changed) seen++;
        }
    }
    atomic_store(&is_over, 1);
    for (int i = 0; i < WRITERS + takers; i++) pthread_join(threads[i], NULL);
    say("writes without a signal: %d", missed);
    end();
}

TEST(while_threads_write) { collect(0, 200); }

/// Each thread has to wait for its own call. If one does not, this shows only once in thousands of rounds.
TEST(while_others_take) { collect(TAKERS, 2000); }
