// Switching between stacks with getcontext and its relatives, which only glibc has. And looking
// at the callers of a function, which glibc does when it cancels a thread.
// only: glibc
#include "signals.h"
#include <ucontext.h>
#include <unwind.h>

static ucontext_t main_context, others[3];
static char stacks[3][65536];

TEST(going_back) {
    volatile int count = 0;
    ucontext_t here;
    MUST(getcontext(&here));
    count++;
    if (count < 5) setcontext(&here);
    say("%d times here", count);
}

static void say_arguments(int first, int second, int third) {
    char here;
    say("  arguments %d %d %d, on its own stack %d", first, second, third,
        (uintptr_t)&here - (uintptr_t)stacks[0] < sizeof stacks[0]);
}

static void prepare(int which, void (*function)(void), ucontext_t *after) {
    MUST(getcontext(&others[which]));
    others[which].uc_stack = (stack_t){.ss_sp = stacks[which], .ss_size = sizeof stacks[which]};
    others[which].uc_link = after;
    if (function) makecontext(&others[which], function, 0);
}

TEST(another_stack) {
    prepare(0, NULL, &main_context);
    makecontext(&others[0], (void (*)(void))say_arguments, 3, 1, -2, 3);
    MUST(swapcontext(&main_context, &others[0]));
    say("back in the first one");
}

static volatile int turns[3], active;
static double sums[3];

// All three go on in turn, in the middle of a loop with local variables.
static void take_turns(void) {
    int own = active;
    double sum = own;
    for (int i = 0; i < 1000; i++) {
        turns[own]++;
        sum = sum * 0.5 + i;
        active = (own + 1) % 3;
        swapcontext(&others[own], &others[active]);
    }
    sums[own] = sum;
}

TEST(taking_turns) {
    for (int i = 0; i < 3; i++) turns[i] = 0;
    prepare(0, take_turns, &main_context);
    prepare(1, take_turns, &main_context);
    prepare(2, take_turns, &main_context);
    active = 0;
    MUST(swapcontext(&main_context, &others[0]));
    say("turns: %d %d %d, the first one has the sum %.3f", turns[0], turns[1], turns[2], sums[0]);
}

static void say_blocked(void) { say("  in the other context, SIGUSR1 is blocked: %d", is_blocked(SIGUSR1)); }

TEST(blocked_signals) {
    block(SIGUSR1);
    prepare(0, say_blocked, &main_context);
    unblock(SIGUSR1);
    MUST(swapcontext(&main_context, &others[0]));
    say("back again, it is blocked: %d", is_blocked(SIGUSR1));
}

// Makes the call itself, because functions of the library need not say how to find their callers.
__attribute__((noinline)) static void interrupted(void) {
    long process = getpid();
#ifdef __aarch64__
    register long number __asm__("x8") = SYS_kill, first __asm__("x0") = process, second __asm__("x1") = SIGUSR1;
    __asm__ volatile("svc #0" : "+r"(first) : "r"(number), "r"(second) : "memory");
#else
    long answer;
    __asm__ volatile("syscall" : "=a"(answer) : "a"(SYS_kill), "D"(process), "S"((long)SIGUSR1) : "rcx", "r11", "memory");
#endif
}

static volatile bool found;
static _Unwind_Reason_Code look(struct _Unwind_Context *context, UNUSED void *nothing) {
    if (_Unwind_GetRegionStart(context) == (uintptr_t)interrupted) found = true;
    return _URC_NO_REASON;
}
static void look_back(UNUSED int number) { _Unwind_Backtrace(look, NULL); }

// The unwinder recognizes the frame of a signal by the instructions that the handler returns to.
TEST(callers_behind_a_signal) {
    signal(SIGUSR1, look_back);
    found = false;
    interrupted();
    say("the interrupted function is among the callers of the handler: %d", found);
    signal(SIGUSR1, SIG_DFL);
}
