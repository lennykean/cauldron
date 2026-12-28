// Addresses and instructions that a program must not use, and handlers that repair or skip
// them. What only x86-64 processors refuse is in crashes_amd64.c.
#include "signals.h"
#include <pthread.h>
#include <stdatomic.h>
#include <ucontext.h>

static _Thread_local sigjmp_buf back;
static siginfo_t caught;
static uintptr_t caught_pc;

#ifdef __aarch64__
#define PC(context) ((context)->uc_mcontext.pc)
#define RESULT(context) ((context)->uc_mcontext.regs[0])
#else
#define PC(context) ((context)->uc_mcontext.gregs[REG_RIP])
#define RESULT(context) ((context)->uc_mcontext.gregs[REG_RAX])
#endif

static void catch(UNUSED int number, siginfo_t *info, void *context) {
    caught = *info;
    caught_pc = PC((ucontext_t *)context);
    siglongjmp(back, 1);
}

// Does something forbidden, and comes back.
#define CATCH(what, action) do { \
    if (sigsetjmp(back, 1) == 0) { action; say("%s: nothing happened", what); } \
    else say("%s: %s, %s, address %#lx", what, signal_name(caught.si_signo), \
        code_name(caught.si_signo, caught.si_code), (unsigned long)caught.si_addr); } while (0)

__attribute__((noinline)) static int read_from(uintptr_t address) { return *(volatile char *)address; }
__attribute__((noinline)) static void write_to(uintptr_t address) { *(volatile char *)address = 1; }

TEST(null_pointer) {
    handle(SIGSEGV, catch, 0);
    CATCH("reading", read_from(0));
    CATCH("writing", write_to(0));
    // A field of a structure that is not there.
    CATCH("reading a field", read_from(48));
    CATCH("writing a field", write_to(1000));
    signal(SIGSEGV, SIG_DFL);
}

TEST(null_function) {
    handle(SIGSEGV, catch, 0);
    void (*volatile nothing)(void) = NULL;
    CATCH("calling", nothing());
    say("the program was at %#lx", caught_pc);
    signal(SIGSEGV, SIG_DFL);
}

// Above 3 GB, where our machine has no memory of the program.
TEST(high_addresses) {
    handle(SIGSEGV, catch, 0);
    CATCH("reading", read_from(0xc0000000));
    CATCH("writing", write_to(0xc0000000));
    CATCH("reading", read_from(0xd0001234));
    CATCH("writing", write_to(0xe0005678));
    CATCH("reading", read_from(0xffffffff));
    CATCH("writing", write_to(0xfffffff0));
    signal(SIGSEGV, SIG_DFL);
}

// The upper half of an address counts too.
TEST(addresses_beyond_4_gb) {
    static volatile char value = 5;
    handle(SIGSEGV, catch, 0);
    say("the right address: %d", read_from((uintptr_t)&value));
    if (sigsetjmp(back, 1) == 0) say("one bit too much: %d", read_from((uintptr_t)&value ^ 1ULL << 40));
    else say("one bit too much: %s, the address is right %d", signal_name(caught.si_signo), (uintptr_t)caught.si_addr == ((uintptr_t)&value ^ 1ULL << 40));
    CATCH("reading", read_from(0x100000000));
    CATCH("reading", read_from(0x123456789000));
    CATCH("writing", write_to(0x123456789000));
    signal(SIGSEGV, SIG_DFL);
}

static uintptr_t page(int protection) {
    void *memory = mmap(NULL, 4096, protection, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (memory == MAP_FAILED) say("mmap: %s", error_name(errno));
    return (uintptr_t)memory;
}

static void catch_in_page(const char *what, uintptr_t address, void (*action)(uintptr_t)) {
    if (sigsetjmp(back, 1) == 0) {
        action(address);
        say("%s: nothing happened", what);
    } else {
        say("%s: %s, %s, the address is right %d", what, signal_name(caught.si_signo),
            code_name(caught.si_signo, caught.si_code), (uintptr_t)caught.si_addr == address);
    }
}

static void read_only(uintptr_t address) { read_from(address); }

TEST(protected_memory) {
    handle(SIGSEGV, catch, 0);
    uintptr_t memory = page(PROT_READ);
    say("reading what may be read: %d", read_from(memory));
    catch_in_page("writing to it", memory + 100, write_to);
    mprotect((void *)memory, 4096, PROT_NONE);
    catch_in_page("reading what is PROT_NONE", memory + 200, read_only);
    munmap((void *)memory, 4096);
    catch_in_page("reading what is not there any more", memory + 300, read_only);
    static const char constant[] = "constant";
    catch_in_page("writing to a constant", (uintptr_t)constant, write_to);
    signal(SIGSEGV, SIG_DFL);
}

static void call(uintptr_t address) { ((void (*)(void))address)(); }

TEST(data_is_not_code) {
    handle(SIGSEGV, catch, 0);
    uintptr_t memory = page(PROT_READ | PROT_WRITE);
    catch_in_page("calling data", memory, call);
    say("the program was there: %d", caught_pc == memory);
    munmap((void *)memory, 4096);
    signal(SIGSEGV, SIG_DFL);
}

static uintptr_t repaired;
static volatile int repairs;
static void repair(UNUSED int number, siginfo_t *info, UNUSED void *context) {
    if (((uintptr_t)info->si_addr & -4096) != repaired) _exit(3);
    repairs++;
    mprotect((void *)repaired, 4096, PROT_READ | PROT_WRITE);
}

// Garbage collectors do this to learn which memory a program changes.
TEST(repair_and_repeat) {
    handle(SIGSEGV, repair, 0);
    repairs = 0;
    repaired = page(PROT_READ | PROT_WRITE);
    *(volatile char *)repaired = 7;
    for (int i = 0; i < 3; i++) {
        mprotect((void *)repaired, 4096, PROT_READ);
        *(volatile char *)(repaired + 1) += 1;
    }
    say("%d repairs, the memory has %d and %d", repairs, read_from(repaired), read_from(repaired + 1));
    mprotect((void *)repaired, 4096, PROT_NONE);
    int value = read_from(repaired);
    say("reading after one more: %d, %d repairs", value, repairs);
    munmap((void *)repaired, 4096);
    signal(SIGSEGV, SIG_DFL);
}

// Reads from an address. The handler goes on behind the instruction, with another result.
long read_or_skip(uintptr_t address);
#ifdef __aarch64__
__asm__(".text\n.global read_or_skip\nread_or_skip:\n ldr x0, [x0]\n add x0, x0, #1\n ret\n");
enum { READING = 4 };
#else
__asm__(".text\n.globl read_or_skip\nread_or_skip:\n mov (%rdi), %rax\n add $1, %rax\n ret\n");
enum { READING = 3 };
#endif

static void skip(UNUSED int number, UNUSED siginfo_t *info, void *context) {
    if ((uintptr_t)PC((ucontext_t *)context) != (uintptr_t)read_or_skip) _exit(3);
    PC((ucontext_t *)context) += READING;
    RESULT((ucontext_t *)context) = 41;
}

// Java finds null pointers like this.
TEST(skip_the_instruction) {
    handle(SIGSEGV, skip, 0);
    say("%ld", read_or_skip(0xd0000000));
    int sum = 0;
    for (int i = 0; i < 1000; i++) sum += read_or_skip(i * 8);
    say("a thousand times: %d", sum);
    signal(SIGSEGV, SIG_DFL);
}

void illegal(void);
void breakpoint(void);
#ifdef __aarch64__
__asm__(".text\n.global illegal\nillegal:\n .inst 0\n ret\n.global breakpoint\nbreakpoint:\n brk #0\n ret\n");
enum { ILLEGAL = ILL_ILLOPC };
#else
__asm__(".text\n.globl illegal\nillegal:\n ud2\n ret\n");
enum { ILLEGAL = ILL_ILLOPN };
#endif

TEST(illegal_instruction) {
    handle(SIGILL, catch, 0);
    if (sigsetjmp(back, 1) == 0) illegal();
    else say("%s, the right code %d, at the right address %d", signal_name(caught.si_signo),
        caught.si_code == ILLEGAL, caught.si_addr == (void *)illegal && caught_pc == (uintptr_t)illegal);
    signal(SIGILL, SIG_DFL);
    say("without a handler: %s", outcome(FORK(illegal())));
}

TEST(without_handler) {
    say("%s", outcome(FORK(write_to(0xd0000000))));
    say("ignored: %s", outcome(FORK(signal(SIGSEGV, SIG_IGN); write_to(0xd0000000))));
    say("blocked: %s", outcome(FORK(handle(SIGSEGV, catch, 0); block(SIGSEGV); write_to(0xd0000000))));
    say("sent by somebody and ignored: %s", outcome(FORK(signal(SIGSEGV, SIG_IGN); kill(getpid(), SIGSEGV); _exit(4))));
}

static void fail_again(UNUSED int number, UNUSED siginfo_t *info, UNUSED void *context) {
    say("  handler");
    write_to(0xd0000000);
}

TEST(fault_in_the_handler) {
    say("%s", outcome(FORK(handle(SIGSEGV, fail_again, 0); write_to(0xd0000000))));
}

static atomic_int in_other_thread;
static void catch_in_thread(UNUSED int number, siginfo_t *info, UNUSED void *context) {
    if ((uintptr_t)info->si_addr != (uintptr_t)gettid()) in_other_thread++;
    siglongjmp(back, 1);
}

static void *fail_often(UNUSED void *nothing) {
    volatile long found = 0;
    for (volatile int i = 0; i < 200; i++) {
        if (sigsetjmp(back, 1) == 0) read_from(gettid());
        else found++;
    }
    return (void *)found;
}

TEST(every_thread_handles_its_own) {
    handle(SIGSEGV, catch_in_thread, 0);
    pthread_t threads[4];
    for (int i = 0; i < 4; i++) pthread_create(&threads[i], NULL, fail_often, NULL);
    long found = 0;
    for (int i = 0; i < 4; i++) {
        void *result;
        pthread_join(threads[i], &result);
        found += (long)result;
    }
    say("%ld faults in 4 threads, %d of them came to another thread", found, in_other_thread);
    signal(SIGSEGV, SIG_DFL);
}

// The kernel returns an error and sends no signal.
TEST(bad_addresses_in_calls) {
    int ends[2];
    MUST(pipe(ends));
    uintptr_t addresses[] = {0, 100, 0xd0000000, 0x100000000, 0x123456789000};
    for (int i = 0; i < COUNT(addresses); i++) {
        void *bad = (void *)addresses[i];
        MUST(syscall(SYS_write, ends[1], "x", 1));
        int written = syscall(SYS_write, ends[1], bad, 1);
        const char *text = result(written);
        int got = syscall(SYS_read, ends[0], bad, 1);
        say("%#lx: write %s, read %s, chdir %s, pipe %s", addresses[i], text, result(got),
            result(syscall(SYS_chdir, bad)), result(syscall(SYS_pipe2, bad, 0)));
        char byte;
        fcntl(ends[0], F_SETFL, O_NONBLOCK);
        while (read(ends[0], &byte, 1) == 1) {}
    }
    close(ends[0]);
    close(ends[1]);
}

static _Alignas(16) char other_stack[65536];
static void on_overflow(int number, UNUSED siginfo_t *info, UNUSED void *context) {
    char here;
    say("  %s on the alternate stack %d", signal_name(number), (uintptr_t)&here - (uintptr_t)other_stack < sizeof other_stack);
    _exit(5);
}

__attribute__((noinline)) static int recurse(int depth) {
    volatile char block[1000];
    block[0] = depth;
    return depth < 1000000 ? recurse(depth + 1) + block[0] : 0;
}

// Java, Rust and Go report a full stack like this.
TEST(stack_overflow) {
    pid_t child = FORK(
        alarm(10);
        stack_t stack = {.ss_sp = other_stack, .ss_size = sizeof other_stack};
        MUST(sigaltstack(&stack, NULL));
        handle(SIGSEGV, on_overflow, SA_ONSTACK);
        recurse(0);
    );
    say("%s", outcome(child));
    say("without the alternate stack: %s", outcome(FORK(alarm(10); handle(SIGSEGV, on_overflow, 0); recurse(0))));
}
