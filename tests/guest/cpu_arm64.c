// What a program finds out about an arm64 CPU, and whether it is true. Libraries, compilers
// that run in the program, and lock-free code depend on this.
// only: arm64
#include "test.h"
#include <pthread.h>
#include <stdatomic.h>
#include <sys/auxv.h>
#include <ucontext.h>

__asm__(".arch armv8.4-a");

typedef unsigned __int128 Pair;

#define READ(register) ({ uint64_t value; __asm__ volatile("mrs %0, " register : "=r"(value)); value; })

// --- Features ----------------------------------------------------------------------------

static sigjmp_buf way_out;

static void leave(int number) {
    siglongjmp(way_out, number);
}

// Runs something, and says which signal it got.
static const char *signal_of(void (*run)(void)) {
    int signals[] = {SIGILL, SIGSEGV, SIGBUS, SIGTRAP};
    for (int i = 0; i < COUNT(signals); i++) signal(signals[i], leave);
    int number = sigsetjmp(way_out, 1);
    if (number == 0) run();
    for (int i = 0; i < COUNT(signals); i++) signal(signals[i], SIG_DFL);
    return number ? signal_name(number) : "works";
}

static uint64_t got;

static void crc32(void) {
    uint32_t crc = ~0;
    __asm__("crc32b %w0, %w0, %w1" : "+r"(crc) : "r"('a'));
    got = ~crc;
}

static void atomics(void) {
    uint64_t place = 5, old;
    __asm__("ldaddal %2, %0, %1" : "=r"(old), "+Q"(place) : "r"(7l));
    got = old << 32 | place;
}

static void rounding_products(void) {
    __asm__("movi v0.4h, #1\n movi v1.4h, #0x40, lsl #8\n movi v2.4h, #0x40, lsl #8\n sqrdmlah v0.4h, v1.4h, v2.4h\n fmov %0, d0"
        : "=r"(got) :: "v0", "v1", "v2");
}

static void dot_products(void) {
    __asm__("movi v0.2s, #1\n movi v1.8b, #3\n movi v2.8b, #5\n udot v0.2s, v1.8b, v2.8b\n fmov %0, d0"
        : "=r"(got) :: "v0", "v1", "v2");
}

static void ordered_loads(void) {
    uint64_t place = 77;
    __asm__("ldapr %0, %1" : "=r"(got) : "Q"(place));
}

static void flags(void) {
    __asm__("rmif %1, #0, #15\n mrs %0, nzcv" : "=r"(got) : "r"(0xal) : "cc");
}

static void identification(void) {
    // Programs find out the number of the manufacturer, but it is different for each CPU.
    got = READ("midr_el1") >> 32;
}

TEST(features) {
    static const struct { const char *name; int bit; void (*run)(void); } list[] = {
        {"crc32", 7, crc32}, {"atomics", 8, atomics}, {"cpuid", 11, identification}, {"asimdrdm", 12, rounding_products},
        {"lrcpc", 15, ordered_loads}, {"asimddp", 20, dot_products}, {"flagm", 27, flags},
    };
    unsigned long capabilities = getauxval(AT_HWCAP);
    say("floating point: %d, SIMD: %d", (int)(capabilities & 1), (int)(capabilities >> 1 & 1));
    for (int i = 0; i < COUNT(list); i++) {
        got = 0;
        const char *outcome = signal_of(list[i].run);
        say("%s: announced %d, %s, %#lx", list[i].name, (int)(capabilities >> list[i].bit & 1), outcome, (unsigned long)got);
    }
}

// Linux says the same in the auxiliary vector and in the registers for identification. It
// answers for the registers, because programs cannot read them.
TEST(identification) {
    unsigned long capabilities = getauxval(AT_HWCAP);
    uint64_t isar0 = READ("id_aa64isar0_el1"), isar1 = READ("id_aa64isar1_el1"), pfr0 = READ("id_aa64pfr0_el1");
    const struct { const char *name; int bit; uint64_t value; int place, least; } list[] = {
        {"aes", 3, isar0, 4, 1}, {"pmull", 4, isar0, 4, 2}, {"sha1", 5, isar0, 8, 1}, {"sha2", 6, isar0, 12, 1},
        {"crc32", 7, isar0, 16, 1}, {"atomics", 8, isar0, 20, 2}, {"asimdrdm", 12, isar0, 28, 1},
        {"jscvt", 13, isar1, 12, 1}, {"fcma", 14, isar1, 16, 1}, {"lrcpc", 15, isar1, 20, 1}, {"dcpop", 16, isar1, 0, 1},
        {"sha3", 17, isar0, 32, 1}, {"asimddp", 20, isar0, 44, 1}, {"sha512", 21, isar0, 12, 2}, {"sve", 22, pfr0, 32, 1},
        {"asimdfhm", 23, isar0, 48, 1}, {"flagm", 27, isar0, 52, 1},
    };
    for (int i = 0; i < COUNT(list); i++) {
        bool in_register = (list[i].value >> list[i].place & 15) >= (uint64_t)list[i].least;
        if (in_register != (capabilities >> list[i].bit & 1)) say("%s differs", list[i].name);
    }
    say("the thread's read-only register: %lu", (unsigned long)READ("tpidrro_el0"));
}

// --- Clock -------------------------------------------------------------------------------

static uint64_t nanoseconds(void) {
    struct timespec time;
    clock_gettime(CLOCK_MONOTONIC, &time);
    return time.tv_sec * 1000000000ul + time.tv_nsec;
}

TEST(clock) {
    double frequency = READ("cntfrq_el0");
    say("more than 1 MHz: %d", frequency > 1e6);
    // Each clock measures a time that the other one includes, so nothing can disturb this.
    uint64_t outer = READ("cntvct_el0"), begin = nanoseconds(), inner = READ("cntvct_el0");
    sleep_ms(50);
    uint64_t inner_end = READ("cntvct_el0"), end = nanoseconds(), outer_end = READ("cntvct_el0");
    double measured = (end - begin) / 1e9;
    say("not too fast: %d", (inner_end - inner) / frequency <= measured * 1.001 + 1e-5);
    say("not too slow: %d", (outer_end - outer) / frequency >= measured * 0.999 - 1e-5);
    bool goes_back = false;
    for (int i = 0; i < 10000; i++) {
        uint64_t next = READ("cntvct_el0");
        goes_back |= next < outer_end;
        outer_end = next;
    }
    say("goes back: %d", goes_back);
}

// --- Changing code -----------------------------------------------------------------------

typedef int Code(void);

// mov w0, #number; ret
static void write_code(uint32_t *to, int number) {
    to[0] = 0x52800000 | number << 5;
    to[1] = 0xd65f03c0;
}

static void forget(void *start, size_t length) {
    __builtin___clear_cache((char *)start, (char *)start + length);
}

TEST(changing_code) {
    uint32_t *page = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    int right = 0;
    for (int i = 0; i < 2000; i++) {
        uint32_t *place = page + i % 7 * 32;
        write_code(place, i);
        forget(place, 8);
        // Often enough that a compiler wants to do something about it.
        for (int j = 0; j < 20; j++) right += ((Code *)place)() == i;
    }
    say("in place: %d of 40000", right);
    MUST(munmap(page, 4096));
}

TEST(code_that_cannot_be_written) {
    uint32_t *page = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    int right = 0;
    for (int i = 0; i < 200; i++) {
        MUST(mprotect(page, 4096, PROT_READ | PROT_WRITE));
        write_code(page, i);
        MUST(mprotect(page, 4096, PROT_READ | PROT_EXEC));
        forget(page, 8);
        for (int j = 0; j < 20; j++) right += ((Code *)page)() == i;
    }
    say("with mprotect: %d of 4000", right);
    MUST(munmap(page, 4096));
}

// .NET writes its code at one address and runs it at another one.
TEST(code_at_two_addresses) {
    int fd = MUST(memfd_create("code", MFD_CLOEXEC));
    MUST(ftruncate(fd, 65536));
    uint32_t *writable = MUST(mmap(NULL, 65536, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0));
    uint32_t *executable = MUST(mmap(NULL, 65536, PROT_READ | PROT_EXEC, MAP_SHARED, fd, 0));
    int right = 0;
    for (int i = 0; i < 500; i++) {
        int place = i % 50 * 256;
        write_code(writable + place, i);
        forget(executable + place, 8);
        for (int j = 0; j < 20; j++) right += ((Code *)(executable + place))() == i;
    }
    say("at two addresses: %d of 10000", right);
    MUST(munmap(writable, 65536));
    MUST(munmap(executable, 65536));
    close(fd);
}

// --- Atomics -----------------------------------------------------------------------------

enum { THREADS = 4, ROUNDS = 20000 };

static struct { Pair casp, exclusive; uint64_t plain, exclusive_64; uint8_t bytes[8]; } shared __attribute__((aligned(64)));

static Pair compare_and_swap(Pair *place, Pair expected, Pair new) {
    register uint64_t low __asm__("x0") = expected, high __asm__("x1") = expected >> 64;
    register uint64_t new_low __asm__("x2") = new, new_high __asm__("x3") = new >> 64;
    __asm__ volatile("caspal x0, x1, x2, x3, %2" : "+r"(low), "+r"(high), "+Q"(*place) : "r"(new_low), "r"(new_high));
    return (Pair)high << 64 | low;
}

static void add_to_pair(Pair *place, Pair add) {
    Pair old = 0, seen;
    while ((seen = compare_and_swap(place, old, old + add)) != old) old = seen;
}

static void add_exclusively(Pair *place, uint64_t low_add, uint64_t high_add) {
    uint64_t low, high;
    uint32_t failed;
    do {
        __asm__ volatile("ldaxp %0, %1, %2" : "=&r"(low), "=&r"(high) : "Q"(*place));
        __asm__ volatile("stlxp %w0, %2, %3, %1" : "=&r"(failed), "=Q"(*place) : "r"(low + low_add), "r"(high + high_add));
    } while (failed);
}

static void add_exclusively_64(uint64_t *place) {
    uint64_t old;
    uint32_t failed;
    do {
        __asm__ volatile("ldxr %0, %1" : "=r"(old) : "Q"(*place));
        __asm__ volatile("stxr %w0, %2, %1" : "=&r"(failed), "=Q"(*place) : "r"(old + 1));
    } while (failed);
}

static void *add_everything(void *number) {
    for (int i = 0; i < ROUNDS; i++) {
        add_to_pair(&shared.casp, (Pair)3 << 64 | UINT64_MAX);
        add_exclusively(&shared.exclusive, 1, 2);
        add_exclusively_64(&shared.exclusive_64);
        __asm__ volatile("ldaddal %1, xzr, %0" : "+Q"(shared.plain) : "r"(5l));
        __asm__ volatile("ldaddalb %w1, wzr, %0" : "+Q"(shared.bytes[(long)number]) : "r"(1));
    }
    return NULL;
}

TEST(atomics) {
    memset(&shared, 0, sizeof shared);
    pthread_t threads[THREADS];
    for (long i = 0; i < THREADS; i++) pthread_create(&threads[i], NULL, add_everything, (void *)i);
    for (int i = 0; i < THREADS; i++) pthread_join(threads[i], NULL);
    const Pair total = ((Pair)3 << 64 | UINT64_MAX) * (THREADS * ROUNDS);
    say("casp: %d", shared.casp == total);
    say("ldaxp, stlxp: %lu %lu", (unsigned long)shared.exclusive, (unsigned long)(shared.exclusive >> 64));
    say("ldxr, stxr: %lu", (unsigned long)shared.exclusive_64);
    say("ldadd: %lu", (unsigned long)shared.plain);
    say("ldaddb: %d %d %d %d", shared.bytes[0], shared.bytes[1], shared.bytes[2], shared.bytes[3]);
}

static atomic_bool is_over;

static void *keep_adding(void *) {
    while (!is_over) add_to_pair(&shared.casp, 1);
    return NULL;
}

// The child has only one thread, and must not wait for what the others were doing.
TEST(atomics_in_a_child) {
    is_over = false;
    pthread_t threads[THREADS];
    for (int i = 0; i < THREADS; i++) pthread_create(&threads[i], NULL, keep_adding, NULL);
    int ended = 0;
    for (int i = 0; i < 40; i++) {
        pid_t child = FORK(alarm(5); add_to_pair(&shared.casp, 1));
        ended += !strcmp(outcome(child), "exit 0");
    }
    is_over = true;
    for (int i = 0; i < THREADS; i++) pthread_join(threads[i], NULL);
    say("%d of 40 children ended well", ended);
}

static volatile int signals_handled;

static void add_in_a_handler(int) {
    add_exclusively_64(&shared.exclusive_64);
    add_exclusively(&shared.exclusive, 1, 1);
    signals_handled++;
}

// A signal can come between the load and the store.
TEST(atomics_and_signals) {
    memset(&shared, 0, sizeof shared);
    signals_handled = 0;
    signal(SIGALRM, add_in_a_handler);
    struct itimerval often = {{0, 500}, {0, 500}}, never = {0};
    MUST(setitimer(ITIMER_REAL, &often, NULL));
    uint64_t rounds = 0;
    for (; signals_handled < 50; rounds++) {
        add_exclusively_64(&shared.exclusive_64);
        add_exclusively(&shared.exclusive, 1, 1);
    }
    MUST(setitimer(ITIMER_REAL, &never, NULL));
    signal(SIGALRM, SIG_DFL);
    uint64_t all = rounds + signals_handled;
    say("64 bits: %d, 128 bits: %d", shared.exclusive_64 == all, shared.exclusive == ((Pair)all << 64 | all));
}

// --- The rest ----------------------------------------------------------------------------

TEST(clearing_blocks) {
    uint64_t kind = READ("dczid_el0");
    say("allowed: %d", !(kind >> 4 & 1));
    size_t size = 4ul << (kind & 15);
    static uint8_t area[8192] __attribute__((aligned(2048)));
    memset(area, 0xff, sizeof area);
    __asm__ volatile("dc zva, %0" :: "r"(area + size + 5) : "memory");
    size_t cleared = 0;
    for (size_t i = 0; i < sizeof area; i++) cleared += area[i] == 0;
    say("one block is empty: %d", cleared == size && area[size] == 0 && area[2 * size - 1] == 0);
}

TEST(hints) {
    uint64_t link = (uint64_t)&&here, before = link;
here:
    __asm__ volatile("mov x30, %0\n mov x17, sp\n hint #25\n hint #29\n mov %0, x30" : "+r"(link) :: "x30", "x17");
    say("a signed address is good for its own check: %d", link == before);
    __asm__ volatile("hint #34\n hint #36\n hint #38\n hint #20\n hint #127\n yield\n sevl\n wfe\n isb\n dsb ish\n dmb ishld");
    say("all others do nothing");
}

static void undefined(void) { __asm__ volatile("udf #0"); }
static void breakpoint(void) { __asm__ volatile("brk #1000"); }
static void halt(void) { __asm__ volatile("hlt #1"); }
static void systems_register(void) { READ("sctlr_el1"); }
static void systems_call(void) { __asm__ volatile("hvc #0"); }
static void unknown_register(void) { READ("s3_3_c15_c12_7"); }

TEST(not_for_programs) {
    say("udf: %s", signal_of(undefined));
    say("brk: %s", signal_of(breakpoint));
    say("hlt: %s", signal_of(halt));
    say("sctlr_el1: %s", signal_of(systems_register));
    say("hvc: %s", signal_of(systems_call));
    say("an unknown register: %s", signal_of(unknown_register));
    register long number __asm__("x8") = __NR_getpid, result __asm__("x0");
    __asm__ volatile("svc #1234" : "=r"(result) : "r"(number));
    say("svc with a number: %d", result == getpid());
}

// Ordinary accesses do not have to be aligned.
TEST(anywhere_in_memory) {
    uint8_t *pages = MUST(mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    for (int i = 0; i < 8192; i++) pages[i] = i * 7;
    uint64_t sum = 0;
    for (int offset = 4096 - 40; offset < 4096 + 8; offset++) {
        uint64_t a, b, c;
        __asm__ volatile("ldr %0, [%3]\n ldp %1, %2, [%3, #8]\n str %2, [%3]\n ldr q0, [%3, #3]\n str q0, [%3, #5]\n"
            : "=&r"(a), "=&r"(b), "=&r"(c) : "r"(pages + offset) : "v0", "memory");
        sum = sum * 31 + (a ^ b ^ c);
    }
    for (int i = 0; i < 8192; i++) sum = sum * 31 + pages[i];
    say("sum: %#lx", (unsigned long)sum);
    MUST(munmap(pages, 8192));
}
