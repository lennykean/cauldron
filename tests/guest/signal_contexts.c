// only: arm64
// What a signal handler finds on the stack on arm64, and what happens when it changes
// that. Go, Java and debuggers depend on every detail of it.
#include "test.h"
#include <ucontext.h>

static ucontext_t *context(void *address) {
    return address;
}

static void handle(int number, void (*handler)(int, siginfo_t *, void *), int flags) {
    struct sigaction action = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO | flags};
    MUST(sigaction(number, &action, NULL));
}

static void undo(int number) {
    signal(number, SIG_DFL);
}

// Sends SIGUSR1 to this thread, with known values in many registers. Afterwards, `after`
// has what is in them. `x9` to `x15` are free for the program, but a signal keeps them.
static uint64_t after[31];

__attribute__((noipa)) static void send_with_registers(void) {
    register long pid asm("x0") = getpid();
    register long tid asm("x1") = syscall(SYS_gettid);
    register long number asm("x2") = SIGUSR1;
    register long call asm("x8") = SYS_tgkill;
    asm volatile(
        "mov x9, #109\n mov x10, #110\n mov x11, #111\n mov x12, #112\n mov x13, #113\n"
        "mov x14, #114\n mov x15, #115\n mov x20, #120\n mov x21, #121\n mov x22, #122\n"
        "mov x23, #123\n mov x24, #124\n mov x25, #125\n mov x26, #126\n mov x27, #127\n"
        "cmp xzr, xzr\n" // Z and C
        "svc #0\n"
        ".globl after_the_call\n after_the_call:\n"
        "adrp x16, after\n add x16, x16, :lo12:after\n"
        "stp x8, x9, [x16, #64]\n stp x10, x11, [x16, #80]\n stp x12, x13, [x16, #96]\n"
        "stp x14, x15, [x16, #112]\n stp x20, x21, [x16, #160]\n stp x22, x23, [x16, #176]\n"
        "stp x24, x25, [x16, #192]\n stp x26, x27, [x16, #208]\n str x0, [x16]\n"
        : "+r"(pid) : "r"(tid), "r"(number), "r"(call), "m"(after)
        : "x9", "x10", "x11", "x12", "x13", "x14", "x15", "x16", "x20", "x21", "x22", "x23", "x24",
          "x25", "x26", "x27", "cc", "memory");
}

extern char after_the_call[];

static void show_registers(int number, siginfo_t *info, void *address) {
    mcontext_t *machine = &context(address)->uc_mcontext;
    say("in the handler: %s, from this process: %d, code %d", signal_name(number), info->si_pid == getpid(), info->si_code);
    // The C libraries use different types for the same 64 bits.
    say("x0 %lu, x2 %lu, x8 %lu", (long)machine->regs[0], (long)machine->regs[2], (long)machine->regs[8]);
    for (int i = 9; i < 28; i++) {
        if (i < 16 || i > 19) CHECK(machine->regs[i] == 100u + i);
    }
    say("pc is behind the call: %d", machine->pc == (uintptr_t)after_the_call);
    say("sp is above the frame: %d, aligned: %d", machine->sp > (uintptr_t)address, machine->sp % 16 == 0);
    say("flags %lx, fault address %lu", (long)(machine->pstate & 0xf0000000), (long)machine->fault_address);
}

TEST(registers) {
    handle(SIGUSR1, show_registers, 0);
    send_with_registers();
    say("after it: x0 %lu, x8 %lu", after[0], after[8]);
    for (int i = 9; i < 28; i++) {
        if (i < 16 || i > 19) CHECK(after[i] == 100u + i);
    }
    undo(SIGUSR1);
}

static struct fpsimd_context *vectors(void *address) {
    return (struct fpsimd_context *)context(address)->uc_mcontext.__reserved;
}

static void show_vectors(int number UNUSED, siginfo_t *info UNUSED, void *address) {
    struct fpsimd_context *state = vectors(address);
    say("magic %x, size %u", state->head.magic, state->head.size);
    struct _aarch64_ctx *next = (void *)((char *)state + state->head.size);
    // There can be more, such as the reason of a fault. The list ends with zeros.
    while (next->magic) next = (void *)((char *)next + next->size);
    say("the end: %x, %u", next->magic, next->size);
    say("v8 %llx %llx", (unsigned long long)(state->vregs[8] >> 64), (unsigned long long)state->vregs[8]);
    say("v31 %llx %llx", (unsigned long long)(state->vregs[31] >> 64), (unsigned long long)state->vregs[31]);
    say("rounding %x", state->fpcr & 0xc00000);
    state->vregs[31] = 77;
    state->fpcr = 0;
    // The handler may use them for itself.
    asm volatile("movi v8.16b, #1\n movi v30.16b, #1" ::: "v8", "v30");
}

TEST(vectors) {
    handle(SIGUSR1, show_vectors, 0);
    uint64_t v8[2], v30[2], v31[2], rounding;
    register long pid asm("x0") = getpid();
    register long tid asm("x1") = syscall(SYS_gettid);
    register long number asm("x2") = SIGUSR1;
    register long call asm("x8") = SYS_tgkill;
    asm volatile(
        "movi v8.16b, #0x88\n movi v30.16b, #0x30\n movi v31.8h, #0x31\n"
        "mov x9, #0x400000\n msr fpcr, x9\n svc #0\n mrs %3, fpcr\n msr fpcr, xzr\n"
        "str q8, %0\n str q30, %1\n str q31, %2\n"
        : "=m"(v8), "=m"(v30), "=m"(v31), "=&r"(rounding), "+r"(pid)
        : "r"(tid), "r"(number), "r"(call) : "x9", "v8", "v30", "v31", "memory");
    say("after it: v8 %lx %lx, v30 %lx, v31 %lu %lu, rounding %lx", v8[1], v8[0], v30[0], v31[1], v31[0], rounding);
    undo(SIGUSR1);
}

static void change_registers(int number UNUSED, siginfo_t *info UNUSED, void *address) {
    mcontext_t *machine = &context(address)->uc_mcontext;
    machine->regs[0] = 4242;
    machine->regs[21] = 2121;
    machine->pstate = (machine->pstate & ~0xf0000000ull) | 0x80000000; // only N
}

TEST(change_registers) {
    handle(SIGUSR1, change_registers, 0);
    register long result asm("x0") = getpid();
    register long tid asm("x1") = syscall(SYS_gettid);
    register long number asm("x2") = SIGUSR1;
    register long call asm("x8") = SYS_tgkill;
    long saved, flags;
    asm volatile("mov x21, #1\n cmp xzr, xzr\n svc #0\n mov %1, x21\n mrs %2, nzcv"
                 : "+r"(result), "=r"(saved), "=r"(flags) : "r"(tid), "r"(number), "r"(call) : "x21", "cc", "memory");
    say("x0 %ld, x21 %ld, flags %lx", result, saved, flags);
    undo(SIGUSR1);
}

// Goes on somewhere else, as Go does to interrupt a goroutine: the handler pretends that
// the program has called a function.
__attribute__((used)) static volatile int injected;

void injected_call(void);
asm(".text\n .type injected_call, %function\n injected_call:\n"
    "stp x0, x1, [sp, #-32]!\n stp x9, x30, [sp, #16]\n"
    "adrp x0, injected\n add x0, x0, :lo12:injected\n ldr w1, [x0]\n add w1, w1, #1\n str w1, [x0]\n"
    "ldp x9, x30, [sp, #16]\n ldp x0, x1, [sp], #32\n"
    // The handler left x30 and the place to go on at the top of the stack. This is `ret` and
    // not `br`, because CPUs with branch protection refuse to jump into the middle of a libc
    // that was built for it.
    "ldp x30, x16, [sp], #16\n ret x16\n");

static void inject(int number UNUSED, siginfo_t *info UNUSED, void *address) {
    mcontext_t *machine = &context(address)->uc_mcontext;
    machine->sp -= 16;
    ((uint64_t *)machine->sp)[0] = machine->regs[30];
    ((uint64_t *)machine->sp)[1] = machine->pc;
    machine->pc = (uintptr_t)injected_call;
}

TEST(inject_a_call) {
    handle(SIGUSR1, inject, 0);
    injected = 0;
    for (int i = 0; i < 100; i++) raise(SIGUSR1);
    say("called %d times", injected);
    // The same in the middle of a loop that makes no calls.
    injected = 0;
    handle(SIGALRM, inject, 0);
    struct itimerval timer = {{0, 2000}, {0, 2000}};
    MUST(setitimer(ITIMER_REAL, &timer, NULL));
    uint64_t sum = 0;
    for (uint64_t i = 0; injected < 20; i++) asm volatile("add %0, %0, %1\n sub %0, %0, %1" : "+r"(sum) : "r"(i) : "x16", "memory");
    MUST(setitimer(ITIMER_REAL, &(struct itimerval){}, NULL));
    say("called often enough: %d, sum %lu", injected >= 20, sum);
    undo(SIGALRM);
    undo(SIGUSR1);
}

static void show_fault(int number, siginfo_t *info, void *address) {
    mcontext_t *machine = &context(address)->uc_mcontext;
    say("%s, code %d, at the instruction: %d", signal_name(number), info->si_code, info->si_addr == (void *)machine->pc);
    machine->pc += 4;
}

TEST(breakpoint) {
    handle(SIGTRAP, show_fault, 0);
    asm volatile("brk #0");
    asm volatile("brk #1000");
    undo(SIGTRAP);
}

TEST(undefined) {
    handle(SIGILL, show_fault, 0);
    asm volatile("udf #0");
    asm volatile("udf #7");
    // Reading a register that programs may not read.
    asm volatile("mrs x9, sctlr_el1" ::: "x9");
    undo(SIGILL);
}

static void return_to_caller(int number, siginfo_t *info, void *address) {
    mcontext_t *machine = &context(address)->uc_mcontext;
    say("%s, code %d, address %lx, pc %lx", signal_name(number), info->si_code, (long)info->si_addr, (long)machine->pc);
    machine->pc = machine->regs[30];
}

static void jump(uintptr_t address) {
    asm volatile("blr %0" :: "r"(address) : "x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x9", "x10", "x11",
                 "x12", "x13", "x14", "x15", "x16", "x17", "x18", "x30", "memory", "cc");
}

TEST(jump_to_nowhere) {
    handle(SIGSEGV, return_to_caller, 0);
    handle(SIGBUS, return_to_caller, 0);
    jump(0);
    jump(0x100);
    jump(0x7ffffff000);
    jump(0x102);
    void *data = MUST(mmap((void *)0x30000000, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0));
    jump((uintptr_t)data);
    munmap(data, 4096);
    jump((uintptr_t)data);
    // A misaligned jump into code that is there.
    uint32_t *code = MUST(mmap((void *)0x30000000, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0));
    code[0] = code[1] = 0xd65f03c0; // ret
    MUST(mprotect(code, 4096, PROT_READ | PROT_EXEC));
    __builtin___clear_cache((char *)code, (char *)(code + 2));
    jump((uintptr_t)code + 4);
    say("this one works");
    jump((uintptr_t)code + 2);
    jump((uintptr_t)code + 5);
    munmap(code, 4096);
    undo(SIGSEGV);
    undo(SIGBUS);
}

static void change_mask(int number UNUSED, siginfo_t *info UNUSED, void *address) {
    say("SIGUSR2 was blocked before: %d", sigismember(&context(address)->uc_sigmask, SIGUSR2));
    sigaddset(&context(address)->uc_sigmask, SIGHUP);
    sigdelset(&context(address)->uc_sigmask, SIGUSR2);
}

TEST(change_mask) {
    sigset_t set, now;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR2);
    sigprocmask(SIG_SETMASK, &set, NULL);
    handle(SIGUSR1, change_mask, 0);
    raise(SIGUSR1);
    sigprocmask(SIG_SETMASK, NULL, &now);
    say("afterwards SIGUSR1 %d, SIGUSR2 %d, SIGHUP %d", sigismember(&now, SIGUSR1), sigismember(&now, SIGUSR2), sigismember(&now, SIGHUP));
    sigemptyset(&set);
    sigprocmask(SIG_SETMASK, &set, NULL);
    undo(SIGUSR1);
}

static void walk_frames(int number UNUSED, siginfo_t *info UNUSED, void *address) {
    // Below the handler there is a frame record that leads back to the program.
    uint64_t *record = __builtin_frame_address(0);
    uint64_t *above = (uint64_t *)record[0];
    say("the next record has x29 and x30 of the program: %d %d", above[0] == context(address)->uc_mcontext.regs[29],
        above[1] == context(address)->uc_mcontext.regs[30]);
    say("the record is above the context: %d", (void *)above > address);
}

TEST(frame_records) {
    handle(SIGUSR1, walk_frames, 0);
    raise(SIGUSR1);
    undo(SIGUSR1);
}
