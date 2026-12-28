// The stack that a handler runs on, and the registers that the kernel saves for it.
// limit: 60
// wrong in qemu: disarmed_stack
#include "registers.h"
#include "signals.h"
#include <fenv.h>
#include <pthread.h>
#include <stdatomic.h>
#include <ucontext.h>

#ifndef SS_AUTODISARM
#define SS_AUTODISARM (1U << 31)
#endif

static volatile sig_atomic_t handled;

enum { ROOM = 65536 };
static _Alignas(16) char room[ROOM];

static bool is_in_room(const void *address) {
    return (uintptr_t)address - (uintptr_t)room < ROOM;
}

static void use_room(int flags) {
    stack_t stack = {.ss_sp = room, .ss_size = ROOM, .ss_flags = flags};
    MUST(sigaltstack(&stack, NULL));
}

static void disable_room(void) {
    stack_t stack = {.ss_flags = SS_DISABLE};
    MUST(sigaltstack(&stack, NULL));
}

static void say_stack(const char *when) {
    stack_t now;
    MUST(sigaltstack(NULL, &now));
    char here;
    unsigned flags = now.ss_flags;
    say("%s: on it %d, %s%s%s%s", when, is_in_room(&here), flags & SS_ONSTACK ? "SS_ONSTACK" : "",
        flags & SS_DISABLE ? "SS_DISABLE" : "", flags & SS_AUTODISARM ? "SS_AUTODISARM" : "", flags ? "" : "ready");
}

static void on_stack(UNUSED int number, UNUSED siginfo_t *info, UNUSED void *context) {
    say_stack("  in the handler");
    stack_t stack = {.ss_flags = SS_DISABLE};
    int answer = sigaltstack(&stack, NULL);
    say("  changing it there: %s", result(answer));
}

TEST(alternate_stack) {
    say_stack("at first");
    use_room(0);
    say_stack("now");
    handle(SIGUSR1, on_stack, SA_ONSTACK);
    kill(getpid(), SIGUSR1);
    say_stack("after the handler");
    say("without SA_ONSTACK:");
    handle(SIGUSR1, on_stack, 0);
    kill(getpid(), SIGUSR1);
    say_stack("the return from the handler has undone this");
    disable_room();
    signal(SIGUSR1, SIG_DFL);
}

static uintptr_t outer;
static void nest(int number, UNUSED siginfo_t *info, UNUSED void *context) {
    char here;
    if (number == SIGUSR1) {
        outer = (uintptr_t)&here;
        kill(getpid(), SIGUSR2);
        say_stack("  the first handler goes on");
    } else {
        say("  the second handler is on the same stack %d, below the first one %d", is_in_room(&here), (uintptr_t)&here < outer);
    }
}

TEST(two_handlers_on_the_alternate_stack) {
    use_room(0);
    handle(SIGUSR1, nest, SA_ONSTACK);
    handle(SIGUSR2, nest, SA_ONSTACK);
    kill(getpid(), SIGUSR1);
    say_stack("after both");
    disable_room();
    signal(SIGUSR1, SIG_DFL);
    signal(SIGUSR2, SIG_DFL);
}

TEST(alternate_stack_errors) {
    stack_t stack = {.ss_sp = room, .ss_size = 1000};
    SHOW(sigaltstack(&stack, NULL));
    stack.ss_size = ROOM;
    stack.ss_flags = 77;
    SHOW(sigaltstack(&stack, NULL));
    say_stack("nothing has changed");
}

static void on_disarmed(UNUSED int number, UNUSED siginfo_t *info, UNUSED void *context) {
    char here;
    say("  on it %d", is_in_room(&here));
    stack_t now;
    MUST(sigaltstack(NULL, &now));
    say("  another handler could use it again: %d", now.ss_flags == SS_DISABLE);
}

// For handlers that switch to other stacks.
TEST(disarmed_stack) {
    use_room(SS_AUTODISARM);
    handle(SIGUSR1, on_disarmed, SA_ONSTACK);
    kill(getpid(), SIGUSR1);
    say_stack("after the handler");
    disable_room();
    signal(SIGUSR1, SIG_DFL);
}

static void *look_at_stack(UNUSED void *nothing) {
    say_stack("a new thread");
    return NULL;
}

TEST(alternate_stack_of_a_thread) {
    use_room(0);
    pthread_t thread;
    pthread_create(&thread, NULL, look_at_stack, NULL);
    pthread_join(thread, NULL);
    say_stack("the first thread");
    disable_room();
}

static void destroy(UNUSED int number) {
    destroy_registers();
    handled++;
}

TEST(registers) {
    int general, vector;
    handled = 0;
    signal(SIGUSR1, destroy);
    long answer = call_and_compare(SYS_kill, getpid(), SIGUSR1, &general, &vector);
    say("kill: %ld, the handler has destroyed the registers %d time", answer, handled);
    say("%d general registers and %d vector registers have changed", general, vector);
    signal(SIGUSR1, SIG_DFL);
}

static void change_rounding(UNUSED int number) { fesetround(FE_UPWARD); }

TEST(rounding_mode) {
    signal(SIGUSR1, change_rounding);
    fesetround(FE_DOWNWARD);
    kill(getpid(), SIGUSR1);
    say("the handler has not changed how the program rounds: %d", fegetround() == FE_DOWNWARD);
    fesetround(FE_TONEAREST);
    signal(SIGUSR1, SIG_DFL);
}

// The registers of the interrupted program, in the order of struct Registers.
#ifdef __aarch64__
#define PC(context) ((context)->uc_mcontext.pc)
#define SP(context) ((context)->uc_mcontext.sp)
static uint64_t *general_in(ucontext_t *context, int number) { return (uint64_t *)&context->uc_mcontext.regs[number]; }
static __uint128_t *vectors_in(ucontext_t *context) {
    // A list of blocks, each with a number and a length. This is the one for vector registers.
    unsigned *block = (unsigned *)context->uc_mcontext.__reserved;
    while (block[0] && block[0] != 0x46508001) block += block[1] / sizeof *block;
    return block[0] ? (__uint128_t *)(block + 4) : NULL;
}
enum { SOME_REGISTER = 21 };
#else
#define PC(context) ((context)->uc_mcontext.gregs[REG_RIP])
#define SP(context) ((context)->uc_mcontext.gregs[REG_RSP])
static uint64_t *general_in(ucontext_t *context, int number) {
    static const int order[] = {REG_RAX, REG_RCX, REG_RDX, REG_RBX, REG_RSP, REG_RBP, REG_RSI, REG_RDI,
        REG_R8, REG_R9, REG_R10, REG_R11, REG_R12, REG_R13, REG_R14, REG_R15};
    return (uint64_t *)&context->uc_mcontext.gregs[order[number]];
}
static __uint128_t *vectors_in(ucontext_t *context) { return (__uint128_t *)((char *)context->uc_mcontext.fpregs + 160); }
enum { SOME_REGISTER = 12 };
#endif

static volatile int wrong_general, wrong_vector;
static void compare_context(UNUSED int number, UNUSED siginfo_t *info, void *context) {
    wrong_general = wrong_vector = 0;
#ifdef __aarch64__
    for (int i = 1; i < 31; i++) wrong_general += *general_in(context, i) != registers_before.general[i];
#else
    // Without rax, rcx, rsp and r11.
    for (int i = 2; i < 16; i++) if (i != 4 && i != 11) wrong_general += *general_in(context, i) != registers_before.general[i];
#endif
    __uint128_t *vectors = vectors_in(context);
    for (int i = 0; vectors && i < VECTORS; i++) wrong_vector += vectors[i] != registers_before.vector[i];
    if (!vectors) wrong_vector = -1;
}

TEST(registers_in_the_context) {
    int general, vector;
    handle(SIGUSR1, compare_context, 0);
    call_and_compare(SYS_kill, getpid(), SIGUSR1, &general, &vector);
    say("the handler sees %d wrong general registers and %d wrong vector registers", wrong_general, wrong_vector);
    signal(SIGUSR1, SIG_DFL);
}

static void change_context(UNUSED int number, UNUSED siginfo_t *info, void *context) {
    *general_in(context, 0) = 42;
    *general_in(context, SOME_REGISTER) += 1;
    vectors_in(context)[5] += 1;
}

TEST(changing_registers) {
    int general, vector;
    handle(SIGUSR1, change_context, 0);
    long answer = call_and_compare(SYS_kill, getpid(), SIGUSR1, &general, &vector);
    say("the result of the call is now %ld", answer);
    say("%d general and %d vector register have changed", general, vector);
    signal(SIGUSR1, SIG_DFL);
}

static void say_mask(UNUSED int number, UNUSED siginfo_t *info, void *context) {
    sigset_t *mask = &((ucontext_t *)context)->uc_sigmask;
    say("  blocked before the handler: SIGHUP %d, SIGTERM %d", sigismember(mask, SIGHUP), sigismember(mask, SIGTERM));
}

static void block_after_return(UNUSED int number, UNUSED siginfo_t *info, void *context) {
    sigaddset(&((ucontext_t *)context)->uc_sigmask, SIGTERM);
}

TEST(mask_in_the_context) {
    handle(SIGUSR1, say_mask, 0);
    block(SIGHUP);
    kill(getpid(), SIGUSR1);
    say("sigsuspend with another mask:");
    block(SIGUSR1);
    kill(getpid(), SIGUSR1);
    sigset_t mask = only(SIGTERM);
    sigsuspend(&mask);
    unblock(SIGUSR1);
    unblock(SIGHUP);
    handle(SIGUSR1, block_after_return, 0);
    kill(getpid(), SIGUSR1);
    say("a handler can change the mask for afterwards: %d", is_blocked(SIGTERM));
    unblock(SIGTERM);
    signal(SIGUSR1, SIG_DFL);
}

static volatile uint64_t seed = 1;

// Mixes numbers for a while. The result is always the same. These are more than two million
// instructions, because an emulator may only look for signals now and then. The register is left
// free for a jump in the middle of it, as Go does with x27.
#ifdef __aarch64__
register uint64_t unused_register __asm__("x27");
#endif
__attribute__((noinline, section("computation"))) static uint64_t compute(void) {
    uint64_t a = seed, b = 2, c = 3, d = 4, e = 5, f = 6;
    double x = 1, y = 2;
    for (int i = 0; i < 100000; i++) {
        a = a * 6364136223846793005 + b;
        b ^= a >> 13;
        c += b << 7 | b >> 57;
        d = d > c ? d - c : d ^ c;
        e += d * 31 + (unsigned)i;
        f = (f << 5 | f >> 59) + e;
        x = x * 0.75 + (double)(c & 1023);
        y = y * 0.5 + x;
    }
    return a ^ b ^ c ^ d ^ e ^ f ^ (uint64_t)(x * 1000) ^ (uint64_t)(y * 1000);
}
extern char __start_computation[], __stop_computation[];

static atomic_int rounds;

// Computes for up to a second, and longer if fewer than 20 signals have come by then.
static void compute_until_enough(volatile sig_atomic_t *count, uint64_t right) {
    int wrong = 0;
    for (int64_t begin = now_ms(); *count < 2000 && now_ms() - begin < (*count < 20 ? 10000 : 1000); rounds++)
        wrong += compute() != right;
    say("wrong results: %d, there were enough signals: %d", wrong, *count >= 20);
}

TEST(timer_during_a_computation) {
    uint64_t right = compute();
    handled = 0;
    signal(SIGALRM, destroy);
    struct itimerval often = {{0, 200}, {0, 200}}, never = {0};
    setitimer(ITIMER_REAL, &often, NULL);
    compute_until_enough(&handled, right);
    setitimer(ITIMER_REAL, &never, NULL);
    signal(SIGALRM, SIG_DFL);
}

static pthread_t main_thread;
static atomic_bool stop;
static pthread_t interrupt_by(void *thread(void *)) {
    stop = false;
    main_thread = pthread_self();
    pthread_t started;
    pthread_create(&started, NULL, thread, NULL);
    return started;
}

// Sends the next signal right after the last one was counted, each time a little later. So they
// come before, while and after its handler returns, and none may get lost there. The first
// thread makes no calls in which it could still find one.
static atomic_int lost;
static void *interrupt_often(UNUSED void *nothing) {
    int64_t begin = now_ms();
    for (int i = 0; i < 4000 && (i < 100 || now_ms() - begin < 1000) && !lost; i++) {
        int before = handled;
        pthread_kill(main_thread, SIGUSR1);
        int64_t sent = now_ms();
        while (handled == before && !lost) lost = now_ms() - sent > 10000;
        for (volatile int wait = i % 50 * 4; wait > 0; wait--);
    }
    stop = true;
    return NULL;
}

TEST(thread_during_a_computation) {
    uint64_t right = compute();
    int wrong = 0;
    handled = lost = 0;
    signal(SIGUSR1, destroy);
    pthread_t thread = interrupt_by(interrupt_often);
    while (!stop) wrong += compute() != right;
    pthread_join(thread, NULL);
    say("wrong results: %d, lost signals: %d", wrong, lost);
    signal(SIGUSR1, SIG_DFL);
}

// Go takes a processor away from a goroutine like this: the handler makes it look as if the
// program had called a function at the place where it was interrupted.
void insert_call(void);
void inserted_call(void);
static volatile sig_atomic_t calls;
__attribute__((used)) void inserted_call(void) {
    destroy_registers();
    calls++;
}
#ifdef __aarch64__
// x30 is where to go on, and what was in x30 before is on the stack.
__asm__(".text\n.global insert_call\n.type insert_call, %function\ninsert_call:\n"
    "sub sp, sp, #784\n"
    "stp x0, x1, [sp]\n stp x2, x3, [sp, #16]\n stp x4, x5, [sp, #32]\n stp x6, x7, [sp, #48]\n stp x8, x9, [sp, #64]\n"
    "stp x10, x11, [sp, #80]\n stp x12, x13, [sp, #96]\n stp x14, x15, [sp, #112]\n stp x16, x17, [sp, #128]\n"
    "stp x18, x19, [sp, #144]\n stp x20, x21, [sp, #160]\n stp x22, x23, [sp, #176]\n stp x24, x25, [sp, #192]\n"
    "stp x26, x28, [sp, #208]\n stp x29, x30, [sp, #224]\n mrs x0, nzcv\n mrs x1, fpsr\n stp x0, x1, [sp, #240]\n"
    "stp q0, q1, [sp, #256]\n stp q2, q3, [sp, #288]\n stp q4, q5, [sp, #320]\n stp q6, q7, [sp, #352]\n"
    "stp q8, q9, [sp, #384]\n stp q10, q11, [sp, #416]\n stp q12, q13, [sp, #448]\n stp q14, q15, [sp, #480]\n"
    "stp q16, q17, [sp, #512]\n stp q18, q19, [sp, #544]\n stp q20, q21, [sp, #576]\n stp q22, q23, [sp, #608]\n"
    "stp q24, q25, [sp, #640]\n stp q26, q27, [sp, #672]\n stp q28, q29, [sp, #704]\n stp q30, q31, [sp, #736]\n"
    "bl inserted_call\n"
    "ldp q0, q1, [sp, #256]\n ldp q2, q3, [sp, #288]\n ldp q4, q5, [sp, #320]\n ldp q6, q7, [sp, #352]\n"
    "ldp q8, q9, [sp, #384]\n ldp q10, q11, [sp, #416]\n ldp q12, q13, [sp, #448]\n ldp q14, q15, [sp, #480]\n"
    "ldp q16, q17, [sp, #512]\n ldp q18, q19, [sp, #544]\n ldp q20, q21, [sp, #576]\n ldp q22, q23, [sp, #608]\n"
    "ldp q24, q25, [sp, #640]\n ldp q26, q27, [sp, #672]\n ldp q28, q29, [sp, #704]\n ldp q30, q31, [sp, #736]\n"
    "ldp x0, x1, [sp, #240]\n msr nzcv, x0\n msr fpsr, x1\n ldp x29, x27, [sp, #224]\n ldp x26, x28, [sp, #208]\n"
    "ldp x24, x25, [sp, #192]\n ldp x22, x23, [sp, #176]\n ldp x20, x21, [sp, #160]\n ldp x18, x19, [sp, #144]\n"
    "ldp x16, x17, [sp, #128]\n ldp x14, x15, [sp, #112]\n ldp x12, x13, [sp, #96]\n ldp x10, x11, [sp, #80]\n"
    "ldp x8, x9, [sp, #64]\n ldp x6, x7, [sp, #48]\n ldp x4, x5, [sp, #32]\n ldp x2, x3, [sp, #16]\n ldp x0, x1, [sp]\n"
    "ldr x30, [sp, #784]\n"
    "add sp, sp, #800\n"
    "br x27\n");

static void push_call(ucontext_t *context) {
    SP(context) -= 16;
    *(uint64_t *)SP(context) = *general_in(context, 30);
    *general_in(context, 30) = PC(context);
    PC(context) = (uint64_t)insert_call;
}
#else
// The address to go on is on the stack. 128 bytes above it belong to the interrupted function.
__asm__(".text\n.globl insert_call\n.type insert_call, @function\ninsert_call:\n"
    "pushfq\n push %rax\n push %rbx\n push %rcx\n push %rdx\n push %rsi\n push %rdi\n push %rbp\n push %r8\n push %r9\n"
    "push %r10\n push %r11\n push %r12\n push %r13\n push %r14\n push %r15\n"
    "mov %rsp, %rbp\n sub $256, %rsp\n and $-16, %rsp\n"
    "movaps %xmm0, (%rsp)\n movaps %xmm1, 16(%rsp)\n movaps %xmm2, 32(%rsp)\n movaps %xmm3, 48(%rsp)\n"
    "movaps %xmm4, 64(%rsp)\n movaps %xmm5, 80(%rsp)\n movaps %xmm6, 96(%rsp)\n movaps %xmm7, 112(%rsp)\n"
    "movaps %xmm8, 128(%rsp)\n movaps %xmm9, 144(%rsp)\n movaps %xmm10, 160(%rsp)\n movaps %xmm11, 176(%rsp)\n"
    "movaps %xmm12, 192(%rsp)\n movaps %xmm13, 208(%rsp)\n movaps %xmm14, 224(%rsp)\n movaps %xmm15, 240(%rsp)\n"
    "cld\n call inserted_call\n"
    "movaps (%rsp), %xmm0\n movaps 16(%rsp), %xmm1\n movaps 32(%rsp), %xmm2\n movaps 48(%rsp), %xmm3\n"
    "movaps 64(%rsp), %xmm4\n movaps 80(%rsp), %xmm5\n movaps 96(%rsp), %xmm6\n movaps 112(%rsp), %xmm7\n"
    "movaps 128(%rsp), %xmm8\n movaps 144(%rsp), %xmm9\n movaps 160(%rsp), %xmm10\n movaps 176(%rsp), %xmm11\n"
    "movaps 192(%rsp), %xmm12\n movaps 208(%rsp), %xmm13\n movaps 224(%rsp), %xmm14\n movaps 240(%rsp), %xmm15\n"
    "mov %rbp, %rsp\n"
    "pop %r15\n pop %r14\n pop %r13\n pop %r12\n pop %r11\n pop %r10\n pop %r9\n pop %r8\n pop %rbp\n pop %rdi\n"
    "pop %rsi\n pop %rdx\n pop %rcx\n pop %rbx\n pop %rax\n popfq\n"
    "ret $128\n");

static void push_call(ucontext_t *context) {
    SP(context) -= 128 + 8;
    *(uint64_t *)SP(context) = PC(context);
    PC(context) = (uint64_t)insert_call;
}
#endif

static void preempt(UNUSED int number, UNUSED siginfo_t *info, void *context) {
    uintptr_t pc = PC((ucontext_t *)context);
    if (pc >= (uintptr_t)__start_computation && pc < (uintptr_t)__stop_computation) push_call(context);
    handled++;
}

// Sends one signal in each round of the computation, always at another place. If the next one
// came too early, the program would never get out of the inserted function.
static void *interrupt_each_round(UNUSED void *nothing) {
    for (unsigned i = 0; !stop; i++) {
        int round = rounds;
        for (volatile int wait = i * 7919 % 50000; wait > 0; wait--);
        pthread_kill(main_thread, SIGURG);
        while (rounds == round && !stop) sched_yield();
    }
    return NULL;
}

TEST(inserting_a_call) {
#ifdef __aarch64__
    uint64_t before = unused_register;
#endif
    handle(SIGURG, preempt, SA_ONSTACK | SA_RESTART);
    uint64_t right = compute();
    calls = 0;
    pthread_t thread = interrupt_by(interrupt_each_round);
    compute_until_enough(&calls, right);
    stop = true;
    pthread_join(thread, NULL);
    signal(SIGURG, SIG_DFL);
#ifdef __aarch64__
    unused_register = before;
#endif
}

__attribute__((noinline)) static int use_stack(int depth) {
    volatile char block[1000];
    memset((char *)block, depth, sizeof block);
    int below = depth ? use_stack(depth - 1) : 0;
    return below + (block[500] == (char)depth);
}

static void work_hard(UNUSED int number) {
    char text[100];
    snprintf(text, sizeof text, "%d levels, %.3f, %s", use_stack(300), 1234.5678, strerror(ENOENT) ? "text" : "");
    say("  handler: %s", text);
}

TEST(large_handler) {
    signal(SIGUSR1, work_hard);
    char text[100];
    double number = 0.1;
    kill(getpid(), SIGUSR1);
    snprintf(text, sizeof text, "%.17g", number + 0.2);
    say("%s", text);
    signal(SIGUSR1, SIG_DFL);
}

static volatile int depth, deepest;
static void nest_deeply(UNUSED int number) {
    if (++depth < 100) kill(getpid(), SIGUSR1);
    else deepest = depth;
    depth--;
}

TEST(hundred_frames) {
    depth = deepest = 0;
    struct sigaction action = {.sa_handler = nest_deeply, .sa_flags = SA_NODEFER};
    sigaction(SIGUSR1, &action, NULL);
    kill(getpid(), SIGUSR1);
    say("%d handlers were active at the same time, and now %d", deepest, depth);
    signal(SIGUSR1, SIG_DFL);
}
