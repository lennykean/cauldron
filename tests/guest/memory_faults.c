// What happens when a program uses memory in a way that it must not: memory that is protected,
// that was given back, or that the file or the stack behind it does not have.
//
// Our machine notices only some of this, by design: see docs/machine.md, "A process's
// memory". So failures here do not mean that something broke.
// QEMU checks the whole buffer of a call first.
// wrong in qemu: partly_there
#include "tools.h"
#include <pthread.h>
#include <stdatomic.h>
#include <ucontext.h>

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE, MEMORY = MAP_PRIVATE | MAP_ANONYMOUS };

static void *volatile expected;
static volatile char used;

static const char *code_name(int number, int code) {
    if (number == SIGSEGV && code == SEGV_MAPERR) return "nothing is there";
    if (number == SIGSEGV && code == SEGV_ACCERR) return "not allowed";
    if (number == SIGBUS && code == BUS_ADRERR) return "beyond the end";
    return "another code";
}

static void explain(int number, siginfo_t *info, UNUSED void *context) {
    say("  %s, %s, address %s", signal_name(number), code_name(number, info->si_code),
        info->si_addr == expected ? "right" : "wrong");
    _exit(0);
}

static void handle(void (*handler)(int, siginfo_t *, void *), int flags) {
    struct sigaction action = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO | flags};
    sigaction(SIGSEGV, &action, NULL);
    sigaction(SIGBUS, &action, NULL);
}

// Does something in a child with a handler, and in one without.
#define TRY(address, ...) do { \
    say("%s", #__VA_ARGS__); \
    outcome(CHILD(expected = (void *)(address); handle(explain, 0); __VA_ARGS__; say("  nothing happened"))); \
    say("  without a handler: %s", outcome(CHILD(__VA_ARGS__))); \
} while (0)

static char *get(size_t length, int protection) {
    return MUST(mmap(NULL, length, protection, MEMORY, -1, 0));
}

TEST(taken_away) {
    volatile char *memory = get(3 * PAGE, RW);
    MUST(munmap((char *)memory + PAGE, PAGE));
    memory[PAGE - 1] = 1;
    TRY(memory + PAGE, used = memory[PAGE]);
    TRY(memory + PAGE, memory[PAGE] = 1);
    munmap((char *)memory, 3 * PAGE);
}

TEST(no_access) {
    volatile char *memory = get(PAGE, PROT_NONE);
    TRY(memory + 5, used = memory[5]);
    TRY(memory + 5, memory[5] = 1);
    munmap((char *)memory, PAGE);
}

TEST(read_only) {
    volatile char *memory = get(PAGE, PROT_READ);
    TRY(memory + 5, memory[5] = 1);
    volatile char *volatile constant = (char *)"constant";
    TRY(constant, constant[0] = 'C');
    TRY(test_read_only, *(volatile char *)test_read_only = 0);
    munmap((char *)memory, PAGE);
}

TEST(not_executable) {
    char *memory = get(PAGE, RW);
    void (*volatile code)(void) = (void *)memory;
#ifdef __aarch64__
    memcpy(memory, (uint32_t[]){0xd65f03c0}, 4); // ret
#else
    memory[0] = 0xc3;
#endif
    __builtin___clear_cache(memory, memory + 4);
    TRY(memory, code());
    munmap(memory, PAGE);
}

TEST(beyond_a_file) {
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(ftruncate(fd, 2 * PAGE - 10));
    volatile char *memory = MUST(mmap(NULL, 3 * PAGE, RW, MAP_SHARED, fd, 0));
    used = memory[2 * PAGE - 1];
    TRY(memory + 2 * PAGE, used = memory[2 * PAGE]);
    // Somebody makes the file shorter.
    MUST(ftruncate(fd, PAGE));
    TRY(memory + PAGE, used = memory[PAGE]);
    munmap((char *)memory, 3 * PAGE);
    close(fd);
    unlink("file");
}

__attribute__((noinline)) static int recurse(int depth) {
    volatile char frame[1024];
    frame[depth % 1024] = depth;
    return depth == 0 ? 0 : recurse(depth - 1) + frame[depth % 1024];
}

static void on_other_stack(int number, UNUSED siginfo_t *info, UNUSED void *context) {
    say("  %s", signal_name(number));
    _exit(0);
}

TEST(stack_overflow) {
    // 6 MB are fine, because a container's limit is 8 MB.
    say("%s", outcome(CHILD(recurse(6 << 10); say("enough"))));
    say("%s", outcome(CHILD(recurse(1 << 30))));
    // A handler needs a stack too.
    say("%s", outcome(CHILD(handle(on_other_stack, 0); recurse(1 << 30))));
    say("%s", outcome(CHILD(
        static char other[65536];
        stack_t stack = {.ss_sp = other};
        stack.ss_size = sizeof other;
        MUST(sigaltstack(&stack, NULL));
        handle(on_other_stack, SA_ONSTACK);
        recurse(1 << 30))));
}

static void *overflow(UNUSED void *argument) {
    recurse(1 << 30);
    return NULL;
}

// There is a page without access below the stack of a thread.
TEST(stack_overflow_in_a_thread) {
    say("%s", outcome(CHILD(
        pthread_t thread;
        MUST(pthread_create(&thread, NULL, overflow, NULL) ? -1 : 0);
        pthread_join(thread, NULL))));
}

static volatile char *volatile page;
static volatile int repaired;

static void repair(UNUSED int number, siginfo_t *info, UNUSED void *context) {
    repaired++;
    if (repaired > 10) _exit(1);
    CHECK((volatile char *)info->si_addr >= page && (volatile char *)info->si_addr < page + 4 * PAGE);
    MUST(mprotect((char *)((uintptr_t)info->si_addr & -PAGE), PAGE, RW));
}

// Some garbage collectors find out like this which pages a program changes.
TEST(repaired_by_the_handler) {
    say("%s", outcome(CHILD(
        page = get(4 * PAGE, PROT_READ);
        handle(repair, 0);
        page[2 * PAGE + 7] = 'c';
        page[2 * PAGE + 8] = 'd';
        page[PAGE] = 'b';
        say("repaired %d", repaired);
        say("%s and %s", visible((char *)page + 2 * PAGE + 6, 4), visible((char *)page + PAGE, 2)))));
}

// Both of these count to 1000 and use memory each time: `read_often` reads from the start of a page,
// and `reach_down` writes 20 pages below the stack pointer.
long read_often(volatile char *page);
long reach_down(volatile char *page);
void reading(void);
void writing(void);
#ifdef __aarch64__
__asm__(".text\n"
    ".global read_often\nread_often:\n mov x2, #0\n1: add x2, x2, #1\n"
    ".global reading\nreading: ldr wzr, [x0]\n cmp x2, #1000\n b.ne 1b\n mov x0, x2\n ret\n"
    ".global reach_down\nreach_down:\n mov x2, #0\n1: add x2, x2, #1\n sub x9, sp, #20, lsl #12\n"
    ".global writing\nwriting: str xzr, [x9]\n cmp x2, #1000\n b.ne 1b\n mov x0, x2\n ret\n");
#define PC(context) ((ucontext_t *)(context))->uc_mcontext.pc
#define COUNTER(context) ((ucontext_t *)(context))->uc_mcontext.regs[2]
#else
__asm__(".text\n"
    ".globl read_often\nread_often:\n xor %edx, %edx\n1: inc %rdx\n"
    ".globl reading\nreading: testl %eax, (%rdi)\n cmp $1000, %rdx\n jne 1b\n mov %rdx, %rax\n ret\n"
    ".globl reach_down\nreach_down:\n xor %eax, %eax\n xor %edx, %edx\n1: inc %rdx\n"
    ".globl writing\nwriting: mov %eax, -81920(%rsp)\n cmp $1000, %rdx\n jne 1b\n mov %rdx, %rax\n ret\n");
#define PC(context) ((ucontext_t *)(context))->uc_mcontext.gregs[REG_RIP]
#define COUNTER(context) ((ucontext_t *)(context))->uc_mcontext.gregs[REG_RDX]
#endif

typedef struct {
    long (*run)(volatile char *page);
    void (*instruction)(void);
} Loop;
static Loop loop;
static atomic_int stops, mistakes, is_over;

// The registers have to be those from right before the instruction.
static void let_it_go_on(UNUSED int number, siginfo_t *info, void *context) {
    uintptr_t address = (uintptr_t)info->si_addr, count = COUNTER(context);
    if ((address & -PAGE) != (uintptr_t)page || (uintptr_t)PC(context) != (uintptr_t)loop.instruction) mistakes++;
    if (count < 1 || count > 1000) mistakes++;
    MUST(mprotect((char *)page, PAGE, RW));
    stops++;
}

static void *run_loop(UNUSED void *nothing) {
    do {
        if (loop.run(page) != 1000) mistakes++;
    } while (!is_over);
    return NULL;
}

enum { STACK = 64 * PAGE };

static pthread_t start_loop(Loop which, char *stack) {
    pthread_t thread;
    pthread_attr_t attributes;
    loop = which;
    pthread_attr_init(&attributes);
    pthread_attr_setstack(&attributes, stack, STACK);
    pthread_create(&thread, &attributes, run_loop, NULL);
    return thread;
}

// Runs the loop in a thread, and forbids the page now and then.
static void stop_often(Loop which, char *stack) {
    handle(let_it_go_on, 0);
    is_over = 0;
    pthread_t thread = start_loop(which, stack);
    for (int i = 0; i < 20 && stops == i; i++) {
        usleep(5000);
        MUST(mprotect((char *)page, PAGE, PROT_NONE));
        for (int wait = 0; wait < 2000 && stops == i; wait++) usleep(1000);
    }
    is_over = 1;
    pthread_join(thread, NULL);
    say("stopped %d times, %d mistakes", stops, mistakes);
}

// Java stops its threads like this: they read from a page all the time, until it is forbidden.
TEST(stop_at_a_page) {
    say("%s", outcome(CHILD(
        page = get(PAGE, RW);
        stop_often((Loop){read_often, reading}, get(STACK, RW)))));
}

// And before a method runs, it writes far below the stack pointer, so that a full stack shows
// before anything has happened.
TEST(reach_below_the_stack) {
    say("%s", outcome(CHILD(
        char *stack = get(STACK, RW);
        // The first time shows which page this is.
        memset(stack, 1, STACK - 16 * PAGE);
        is_over = 1;
        pthread_join(start_loop((Loop){reach_down, writing}, stack), NULL);
        page = (char *)((uintptr_t)memchr(stack, 0, STACK - 16 * PAGE) & -PAGE);
        stop_often((Loop){reach_down, writing}, stack))));
}

static sigjmp_buf back;

static void jump(UNUSED int number, UNUSED siginfo_t *info, UNUSED void *context) {
    siglongjmp(back, 1);
}

TEST(jump_out_of_the_handler) {
    say("%s", outcome(CHILD(
        volatile int caught = 0;
        volatile char *memory = get(PAGE, PROT_NONE);
        handle(jump, 0);
        for (volatile int i = 0; i < 1000; i++) {
            if (sigsetjmp(back, 1)) caught++;
            else used = memory[i];
        }
        say("caught %d", caught))));
}

// The kernel never sends a signal for a bad address in a call.
TEST(in_calls) {
    char *memory = get(3 * PAGE, RW);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "0123456789", 10));
    MUST(mprotect(memory, PAGE, PROT_READ));
    MUST(mprotect(memory + 2 * PAGE, PAGE, PROT_NONE));
    SHOW(pread(fd, memory, 10, 0));
    SHOW(pwrite(fd, memory, 10, 100));
    SHOW(pwrite(fd, memory + 2 * PAGE, 10, 100));
    SHOW(pread(fd, memory + 2 * PAGE, 10, 0));
    MUST(munmap(memory + 2 * PAGE, PAGE));
    SHOW(pread(fd, memory + 2 * PAGE, 10, 0));
    SHOW(stat(memory + 2 * PAGE, (struct stat *)(memory + PAGE)));
    // This text has no end.
    memset(memory + PAGE, 'x', PAGE);
    SHOW(open(memory + 2 * PAGE - 4, O_RDONLY));
    munmap(memory, 2 * PAGE);
    close(fd);
    unlink("file");
}

TEST(partly_there) {
    char *memory = get(2 * PAGE, RW);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "0123456789", 10));
    MUST(munmap(memory + PAGE, PAGE));
    SHOW(pread(fd, memory + PAGE - 4, 10, 0));
    say("%.4s", memory + PAGE - 4);
    SHOW(pwrite(fd, memory + PAGE - 4, 10, 100));
    say("size %ld", size_of("file"));
    munmap(memory, PAGE);
    close(fd);
    unlink("file");
}
