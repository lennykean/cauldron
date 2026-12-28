// What only x86-64 processors refuse. The rest is in crashes.c.
// only: amd64
#include "signals.h"
#include <ucontext.h>

static sigjmp_buf back;
static siginfo_t caught;
static uintptr_t caught_pc;

static void catch(UNUSED int number, siginfo_t *info, void *context) {
    caught = *info;
    caught_pc = ((ucontext_t *)context)->uc_mcontext.gregs[REG_RIP];
    siglongjmp(back, 1);
}

// Runs a function that consists of one bad instruction and some good ones before it.
#define CATCH(what, action, instruction) do { \
    if (sigsetjmp(back, 1) == 0) { action; say("%s: nothing happened", what); } \
    else say("%s: %s, %s, at the instruction %d, address %s", what, signal_name(caught.si_signo), \
        code_name(caught.si_signo, caught.si_code), caught_pc == (uintptr_t)instruction, \
        caught.si_addr == NULL ? "0" : (uintptr_t)caught.si_addr == caught_pc ? "of the instruction" : "?"); } while (0)

int divide(int number, int by);
unsigned long divide_long(unsigned long high, unsigned long low, unsigned long by);
void privileged(void);
void breakpoint(void);
void unaligned(void *address);
extern char divide_instruction[], divide_long_instruction[], breakpoint_end[], unaligned_instruction[];
__asm__(".text\n"
    ".globl divide\ndivide:\n mov %edi, %eax\n cltd\n divide_instruction: idivl %esi\n ret\n"
    ".globl divide_long\ndivide_long:\n mov %rdx, %rcx\n mov %rdi, %rdx\n mov %rsi, %rax\n divide_long_instruction: divq %rcx\n ret\n"
    ".globl privileged\nprivileged:\n hlt\n ret\n"
    ".globl breakpoint\nbreakpoint:\n int3\n breakpoint_end: ret\n"
    ".globl unaligned\nunaligned:\n pxor %xmm0, %xmm0\n unaligned_instruction: movaps %xmm0, (%rdi)\n ret\n");

TEST(division) {
    handle(SIGFPE, catch, 0);
    say("%d", divide(-7, 2));
    CATCH("by zero", divide(1, 0), divide_instruction);
    CATCH("the smallest number by -1", divide(INT_MIN, -1), divide_instruction);
    say("%lu", divide_long(1, 0, 16));
    CATCH("by zero, 128 bits", divide_long(0, 5, 0), divide_long_instruction);
    CATCH("a result with more than 64 bits", divide_long(16, 0, 16), divide_long_instruction);
    signal(SIGFPE, SIG_DFL);
    say("without a handler: %s", outcome(FORK(divide(1, 0))));
}

static void divide_by_one(UNUSED int number, UNUSED siginfo_t *info, void *context) {
    ((ucontext_t *)context)->uc_mcontext.gregs[REG_RSI] = 1;
}

TEST(repaired_division) {
    handle(SIGFPE, divide_by_one, 0);
    say("%d", divide(42, 0));
    signal(SIGFPE, SIG_DFL);
}

static void say_breakpoint(int number, siginfo_t *info, void *context) {
    say("  %s, %s, the program is behind the instruction %d", signal_name(number), code_name(number, info->si_code),
        ((ucontext_t *)context)->uc_mcontext.gregs[REG_RIP] == (long long)breakpoint_end);
}

TEST(breakpoint) {
    handle(SIGTRAP, say_breakpoint, 0);
    breakpoint();
    say("it goes on");
    signal(SIGTRAP, SIG_DFL);
    say("without a handler: %s", outcome(FORK(breakpoint())));
}

__attribute__((noinline)) static int read_from(uintptr_t address) { return *(volatile char *)address; }

// For these, Linux does not say which address it was.
TEST(general_protection) {
    handle(SIGSEGV, catch, 0);
    CATCH("privileged", privileged(), privileged);
    static _Alignas(16) char memory[32];
    unaligned(memory);
    CATCH("movaps without alignment", unaligned(memory + 1), unaligned_instruction);
    // On real Linux, the code is SI_KERNEL. QEMU says SEGV_MAPERR.
    if (sigsetjmp(back, 1) == 0) read_from(0x8000000000000000);
    else say("an address that cannot exist: %s, address %s", signal_name(caught.si_signo), caught.si_addr ? "?" : "0");
    signal(SIGSEGV, SIG_DFL);
}
