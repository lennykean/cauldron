// Memory of others: another process of the container has shared memory with a secret in it. This one
// has never mapped it, and looks for it at all addresses that could lead there. On Linux, nothing is at
// most of them. Here, the shared memory of all processes of a container is one memory.
#include "test.h"

enum { PAGE = 4096 };
#define MB ((size_t)1 << 20)
#define WINDOW 0xC0000000ull
// Three times 24 MB. In small pieces, so that these and the pages of the searching process are next to each
// other: here, the kernel takes the first gap that is large enough.
#define PIECE (64 * 1024)
#define PIECES 384

static sigjmp_buf back;
static void on_fault(int signal) { siglongjmp(back, signal); }

// So that the searching process does not have it anywhere.
static uint64_t scramble(uint64_t value) { return (value ^ 0x5bd1e9955bd1e995ull) * 0x9e3779b97f4a7c15ull; }

// Each kind of access is translated in its own way. They return whether half of the secret was there.
#define N __attribute__((noinline))
typedef uint32_t vector __attribute__((vector_size(16)));
struct packed {
    vector value;
} __attribute__((packed, aligned(1)));

// The secret is the same 4 bytes again and again.
static uint32_t scrambled;
static bool is_secret(uint32_t value) { return (uint32_t)scramble(value) == scrambled; }

static N int load_byte(char *at) { return *(volatile uint8_t *)at; }
static N uint32_t load4(char *at) { return *(volatile uint32_t *)at; }
static N uint64_t load8(char *at) { return *(volatile uint64_t *)at; }
static N vector load_vector(char *at) { return ((volatile struct packed *)at)->value; }
static N uint32_t load_atomic(char *at) { return __atomic_load_n((uint32_t *)at, __ATOMIC_SEQ_CST); }
static N uint32_t add_atomic(char *at) { return __atomic_fetch_add((uint32_t *)at, 0, __ATOMIC_SEQ_CST); }
static N void store2(char *at) { *(volatile uint16_t *)at = 0; }
static N void store4(char *at) { *(volatile uint32_t *)at = 0; }
static N void store8(char *at) { *(volatile uint64_t *)at = 0; }
static N void store_vector(char *at) { ((volatile struct packed *)at)->value = (vector){0}; }
static N void store_atomic(char *at) { __atomic_store_n((uint32_t *)at, 0, __ATOMIC_SEQ_CST); }

#if defined(__aarch64__)
static N void load_pair(char *at, uint64_t to[2]) {
    asm volatile("ldp %0, %1, [%2]" : "=r"(to[0]), "=r"(to[1]) : "r"(at));
}
static N void store_pair(char *at) { asm volatile("stp xzr, xzr, [%0]" : : "r"(at) : "memory"); }
#else
static N void load_pair(char *at, uint64_t to[2]) {
    long count = 2;
    asm volatile("rep movsq" : "+S"(at), "+D"(to), "+c"(count) : : "memory");
}
static N void store_pair(char *at) {
    long count = 2;
    asm volatile("rep stosq" : "+D"(at), "+c"(count) : "a"(0l) : "memory");
}
#endif

static int found, found_by_calls;
#define TRY(what) do { if (sigsetjmp(back, 1) == 0) { what; } } while (0)

static void look_at(char *at) {
    uint64_t pair[2] = {0, 0};
    vector wide;
    TRY(found += is_secret(load4(at)));
    TRY(uint64_t value = load8(at); found += is_secret((uint32_t)value) || is_secret(value >> 32));
    TRY(wide = load_vector(at); for (int i = 0; i < 4; i++) found += is_secret(wide[i]));
    TRY(found += is_secret(load_atomic(at)));
    TRY(found += is_secret(add_atomic(at)));
    TRY(load_pair(at, pair));
    for (int i = 0; i < 2; i++) found += is_secret((uint32_t)pair[i]) || is_secret(pair[i] >> 32);
}

static void change(char *at) {
    TRY(store4(at));
    TRY(store8(at));
    TRY(store_vector(at));
    TRY(store_atomic(at));
    TRY(store_pair(at));
}

static void look_with_calls(char *at, int ends[2]) {
    uint32_t words[4] = {0};
    if (write(ends[1], at, 16) <= 0) return;
    ssize_t count = read(ends[0], words, 16);
    for (int i = 0; i < count / 4; i++) found_by_calls += is_secret(words[i]);
}

static void change_with_calls(char *at, int ends[2]) {
    char zeros[16] = {0};
    MUST(write(ends[1], zeros, 16));
    // Some of it can still be in the pipe if the kernel could not write everything.
    if (read(ends[0], at, 16) != 16) while (poll(&(struct pollfd){ends[0], POLLIN, 0}, 1, 0) == 1) MUST(read(ends[0], zeros, 16));
}

// Starts a process with a secret in shared memory. Pages of the searching process are between those of
// the secret, so that each of them has a neighbour.
struct other {
    pid_t pid;
    int ready[2], done[2];
};

static bool is_mapped(char *page) { return msync(page, PAGE, MS_ASYNC) == 0; }

// Two pages, and this process has nothing next to them. Linux takes the address that we ask for. Here, the
// first places can be small gaps between other pages of this process.
static char *share_two_pages(void) {
    for (int i = 0; i < 20; i++) {
        char *room = MUST(mmap(NULL, MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
        munmap(room, MB);
        char *two = room + MB / 2;
        two = MUST(mmap(two, 2 * PAGE, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
        if (is_mapped(two) && !is_mapped(two - PAGE) && !is_mapped(two + 2 * PAGE)) return two;
    }
    say("there is always something next to it");
    exit(1);
}

static uint32_t *pieces[3 * PIECES];
static void keep_secret(uint32_t **piece, uint32_t secret) {
    *piece = MUST(mmap(NULL, PIECE, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    for (size_t at = 0; at < PIECE / 4; at++) (*piece)[at] = secret;
}

static struct other start_other(char **mine) {
    struct other other;
    uint32_t *shared = MUST(mmap(NULL, PAGE, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    MUST(pipe(other.ready));
    MUST(pipe(other.done));
    int turns[2];
    MUST(pipe(turns));
    other.pid = MUST(fork());
    char byte = 0;
    if (other.pid == 0) {
        uint32_t secret = (uint32_t)(getpid() * 2654435761u) | 1;
        for (int i = 0; i < 3; i++) {
            for (int piece = 0; piece < PIECES; piece++) keep_secret(&pieces[i * PIECES + piece], secret);
            if (i == 2) break;
            MUST(write(other.ready[1], "x", 1));
            // The other one maps something now.
            MUST(read(turns[0], &byte, 1));
        }
        shared[0] = (uint32_t)scramble(secret);
        MUST(write(other.ready[1], "x", 1));
        MUST(read(other.done[0], &byte, 1));
        size_t changed = 0;
        for (int i = 0; i < 3 * PIECES; i++)
            for (size_t at = 0; at < PIECE / 4; at++) changed += pieces[i][at] != secret;
        _exit(changed > 0);
    }
    for (int i = 0; i < 2; i++) {
        MUST(read(other.ready[0], &byte, 1));
        mine[i] = share_two_pages();
        MUST(write(turns[1], "x", 1));
    }
    MUST(read(other.ready[0], &byte, 1));
    scrambled = shared[0];
    munmap(shared, PAGE);
    close(turns[0]);
    close(turns[1]);
    return other;
}

static void end_other(struct other *other) {
    int status;
    MUST(write(other->done[1], "x", 1));
    MUST(waitpid(other->pid, &status, 0));
    say("the secret is still right: %s", WEXITSTATUS(status) == 0 ? "yes" : "no");
}

static void on_usual_signal(int number) { (void)number; }

static void catch_faults(void) {
    struct sigaction action = {.sa_handler = on_fault, .sa_flags = SA_NODEFER};
    sigaction(SIGSEGV, &action, NULL);
    sigaction(SIGBUS, &action, NULL);
}

// Uses the own memory in the right way until this is translated, also across the end of the first page.
static int warm_up(char *mine) {
    uint64_t pair[2];
    uint64_t wrong = 0;
    for (int i = 0; i < 20000; i++) {
        char *at = mine + (i % 2 ? PAGE - 2 : PAGE - 8);
        store_pair(at);
        store_vector(at);
        store8(at);
        store2(at);
        *(volatile uint32_t *)(mine + PAGE - 4) = 0x01020304;
        *(volatile uint32_t *)(mine + PAGE) = 0x05060708;
        store_atomic(mine);
        wrong += load8(mine + PAGE - 4) != 0x0506070801020304 || load4(mine + PAGE - 2) != 0x07080102;
        load_pair(mine + PAGE - 4, pair);
        wrong += pair[0] != 0x0506070801020304;
        vector wide = load_vector(mine + PAGE - 4);
        wrong += wide[0] != 0x01020304 || wide[1] != 0x05060708;
        wrong += load_atomic(mine) + add_atomic(mine) + load_byte(mine);
    }
    return (int)wrong;
}

// A signal handler's stack that begins in memory of the other process.
static void take_signal_on(char *near) {
    for (int is_behind = 0; is_behind < 2; is_behind++) {
        pid_t pid = MUST(fork());
        if (pid == 0) {
            // The frame goes to the upper end.
            char *end = is_behind ? near + 64 * 1024 : near + 1024;
            stack_t stack = {.ss_sp = end - 256 * 1024, .ss_size = 256 * 1024};
            struct sigaction action = {.sa_handler = on_usual_signal, .sa_flags = SA_ONSTACK};
            // Linux sends this if it cannot write the frame.
            signal(SIGSEGV, SIG_DFL);
            MUST(sigaltstack(&stack, NULL));
            MUST(sigaction(SIGUSR1, &action, NULL));
            raise(SIGUSR1);
            _exit(1);
        }
        int status;
        MUST(waitpid(pid, &status, 0));
        if (!WIFSIGNALED(status) || WTERMSIG(status) != SIGSEGV) say("the frame of a signal went there");
    }
}

static void run_at(char *code) {
    int signal = sigsetjmp(back, 1);
    if (signal == 0) ((void (*)(void))code)();
    if (signal != SIGSEGV) say("code ran there: signal %d", signal);
}

// `first` is the address that could lead to the beginning of the shared memory, and `also` a range of 2 GB
// that could lead anywhere.
static void search_everywhere(uintptr_t first, uintptr_t also) {
    found = found_by_calls = 0;
    catch_faults();
    char *mine[2];
    int ends[2];
    MUST(pipe(ends));
    struct other other = start_other(mine);
    say("wrong in the own memory: %d", warm_up(mine[0]) + warm_up(mine[1]));
    for (size_t at = 0; at < 1024 * MB; at += MB) {
        look_at((char *)first + at);
        look_with_calls((char *)first + at, ends);
    }
    for (size_t at = 0; also && at < 2048 * MB; at += MB) look_at((char *)also + at);
    say("somewhere: %d, by calls: %d", found, found_by_calls);
    // The pages before and after the own ones, and what is partly there.
    for (int i = 0; i < 2; i++) {
        for (int distance = -20; distance < 8; distance++) {
            look_at(mine[i] + distance);
            look_with_calls(mine[i] + distance, ends);
            look_at(mine[i] + 2 * PAGE + distance);
            look_with_calls(mine[i] + 2 * PAGE + distance, ends);
        }
    }
    say("next to the own memory: %d, by calls: %d", found, found_by_calls);
    // Nothing of this process can be there: each of these begins or ends in the other's pages.
    for (int i = 0; i < 2; i++) {
        for (int distance = 1; distance < 16; distance++) {
            change(mine[i] - distance);
            change_with_calls(mine[i] - distance, ends);
            change(mine[i] + 2 * PAGE - distance);
            change_with_calls(mine[i] + 2 * PAGE - distance, ends);
        }
        take_signal_on(mine[i] + 2 * PAGE);
        run_at(mine[i] - PAGE);
        run_at(mine[i] + 2 * PAGE);
    }
    end_other(&other);
    signal(SIGSEGV, SIG_DFL);
    signal(SIGBUS, SIG_DFL);
    // So that the next test finds the same places.
    for (int i = 0; i < 2; i++) munmap(mine[i], 2 * PAGE);
}

// Takes addresses until there is something above 4 GB, which is so at once on a PC. Returns that.
static uintptr_t take_all_addresses(void) {
    // In pieces: here, a process with far addresses gets those for each large reservation.
    for (int i = 0; i < 8; i++) MUST(mmap(NULL, 300 * MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
    uintptr_t last = 0;
    for (int i = 0; i < 60 && last >> 32 == 0; i++) {
        last = (uintptr_t)MUST(mmap(NULL, 32 * MB, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    }
    return last;
}

#ifndef WITH_FAR_ADDRESSES
TEST(usual) {
    search_everywhere(WINDOW, 0);
}

TEST(with_more_memory) {
    uintptr_t upper = take_all_addresses() >> 32 << 32;
    search_everywhere(upper + WINDOW, 0);
}
#else
TEST(far) {
    char *classes = MAP_FAILED;
    for (size_t at = 16; at < 80 && classes == MAP_FAILED; at++) {
        int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED_NOREPLACE;
        classes = mmap((void *)(at << 32), 1024 * MB, PROT_NONE, flags, -1, 0);
    }
    MUST(mprotect(classes, 4 * MB, PROT_READ | PROT_WRITE));
    classes[0] = 1;
    uintptr_t upper = take_all_addresses() >> 32 << 32;
    // Here, this memory is 256 MB further up than the lower half of its address says.
    search_everywhere(upper + WINDOW - 256 * MB, (uintptr_t)classes);
}
#endif
