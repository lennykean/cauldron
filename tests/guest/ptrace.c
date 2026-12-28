// ptrace, as gdb, Delve and lldb use it for programs with one thread.
// QEMU does not have it. The test itself must never use PTRACE_TRACEME: in a container of its own, its
// parent is a program of Docker, which would never let it go on.
// wrong in qemu: trace_me signals other_signals causes memory calling_functions registers_stay sets_of_registers floating_point breakpoints steps steps_through_a_handler blocked_and_ignored blocked_signals exec exec_as_an_event exec_after_vfork two_programs attach call_while_it_waits attach_to_a_sleeper attach_to_a_busy_one breakpoint_in_hot_code seize group_stops group_stops_as_events attach_to_a_stopped_one kill end_of_the_tracer waiting mistakes who_may set_user_id
#include "ptrace.h"

// --- Beginning and stopping ------------------------------------------------------------------------

TEST(trace_me) {
    pid_t child = CHILD(
        SHOW(ptrace(PTRACE_TRACEME, 0, NULL, NULL));
        SHOW(ptrace(PTRACE_TRACEME, 0, NULL, NULL));
        raise(SIGSTOP);
        say("it goes on");
        _exit(7)
    );
    say("%s", news(child));
    // It stays like that until we want something else, and nobody hears of it twice.
    SHOW(waitpid(child, NULL, WNOHANG | WUNTRACED));
    go_on(child, 0);
    say("%s", news(child));
    SHOW(ptrace(PTRACE_CONT, child, NULL, NULL));
}

static volatile sig_atomic_t seen, sender;

static void note(int number, siginfo_t *info, UNUSED void *context) {
    seen = seen * 100 + number;
    sender = info->si_code == SI_USER ? info->si_pid : -1;
}

TEST(signals) {
    pid_t child = TRACED(
        handle(SIGUSR1, note, 0);
        signal(SIGUSR2, SIG_IGN);
        kill(getpid(), SIGUSR1);
        say("handled: %d", seen);
        // Whoever traces a program also hears of signals that mean nothing to it.
        kill(getpid(), SIGUSR2);
        kill(getpid(), SIGCHLD);
        kill(getpid(), SIGTERM);
        say("not here")
    );
    go_on(child, 0);
    watch(child);
}

TEST(other_signals) {
    pid_t parent = getpid();
    pid_t child = TRACED(
        handle(SIGUSR1, note, 0);
        handle(SIGUSR2, note, 0);
        kill(getpid(), SIGTERM);
        say("it did not get SIGTERM");
        kill(getpid(), SIGUSR1);
        say("handled %s from %s", signal_name(seen), sender == parent ? "the parent" : "somebody");
        kill(getpid(), SIGUSR2);
        kill(getpid(), SIGCONT);
        say("not here")
    );
    go_on(child, 0);
    say("%s", whole_news(child));
    go_on(child, 0);
    say("%s", whole_news(child));
    // It gets another one.
    go_on(child, SIGUSR2);
    say("%s", whole_news(child));
    siginfo_t info;
    MUST(ptrace(PTRACE_GETSIGINFO, child, NULL, &info));
    info.si_code = SI_QUEUE;
    SHOW(ptrace(PTRACE_SETSIGINFO, child, NULL, &info));
    say("now %s", cause(child));
    go_on(child, SIGUSR2);
    say("%s", news(child));
    go_on(child, SIGKILL);
    say("%s", news(child));
}

TEST(causes) {
    pid_t child = TRACED(
        kill(getpid(), SIGUSR1);
        syscall(SYS_tgkill, getpid(), getpid(), SIGUSR1);
        union sigval value = {.sival_int = 1234};
        sigqueue(getpid(), SIGUSR1, value);
        MUST(mprotect(NULL, 0, PROT_NONE));
        *(volatile int *)16 = 1
    );
    say("%s", cause(child));
    for (int i = 0; i < 3; i++) {
        go_on(child, 0);
        say("%s", whole_news(child));
    }
    siginfo_t info;
    MUST(ptrace(PTRACE_GETSIGINFO, child, NULL, &info));
    say("with %d", info.si_value.sival_int);
    go_on(child, 0);
    say("%s", whole_news(child));
    MUST(ptrace(PTRACE_GETSIGINFO, child, NULL, &info));
    say("at %ld", (long)info.si_addr);
    go_on(child, SIGSEGV);
    say("%s", news(child));
}

// --- Memory ------------------------------------------------------------------------------------------

static volatile long numbers[4] = {11, 22, 33, 44};
static const char constant[64] = "nobody can write here";

TEST(memory) {
    pid_t child = TRACED(say("%ld %ld %ld, %s", numbers[0], numbers[1], numbers[2], constant));
    say("%ld %ld", (long)peek(child, (long)&numbers[1]), (long)ptrace(PTRACE_PEEKTEXT, child, &numbers[2], NULL));
    poke(child, (long)&numbers[1], 2222);
    MUST(ptrace(PTRACE_POKETEXT, child, &numbers[2], (void *)3333));
    // The program itself cannot do this.
    unsigned long word;
    memcpy(&word, "somebody", 8);
    poke(child, (long)constant, word);
    say("%s", visible(&(unsigned long){peek(child, (long)constant + 3)}, 8));
    // The C library returns the word. The kernel writes it to an address.
    SHOW(syscall(SYS_ptrace, PTRACE_PEEKDATA, child, &numbers[1], &word));
    say("%ld, here %ld", (long)word, numbers[1]);
    SHOW(syscall(SYS_ptrace, PTRACE_PEEKDATA, child, 16, &word));
    SHOW(syscall(SYS_ptrace, PTRACE_POKEDATA, child, 16, 1));
    SHOW(syscall(SYS_ptrace, PTRACE_PEEKDATA, child, &numbers[1], 16));
    go_on(child, 0);
    say("%s", news(child));
}

// --- Registers -----------------------------------------------------------------------------------------

__attribute__((noinline)) static long combine(long a, long b) {
    __asm__ volatile("" : "+r"(a), "+r"(b));
    return a * 1000 + b;
}

// Has a stopped child call a function, as `print combine(12, 34)` in gdb does. Its return address
// is 0, so the child gets a SIGSEGV there.
static long call_in(pid_t child, long first, long second) {
    Registers before = registers(child), now = before;
    now.SP = (before.SP - 1024) & -16L;
    now.PC = (long)combine;
    now.FIRST = first;
    now.SECOND = second;
#ifdef __aarch64__
    now.regs[30] = 0;
#else
    now.SP -= 8;
    poke(child, now.SP, 0);
    now.orig_rax = -1; // It is in no call any more.
#endif
    set_registers(child, now);
    go_on(child, 0);
    say("%s", whole_news(child));
    Registers after = registers(child);
    say("it has returned: %s", after.PC == 0 ? "yes" : "no");
    set_registers(child, before);
    return after.RESULT;
}

TEST(calling_functions) {
    pid_t child = TRACED(say("goes on: %ld", combine(5, 6)));
    say("%ld", call_in(child, 12, 34));
    say("%ld", call_in(child, 56, 78));
    go_on(child, 0);
    say("%s", news(child));
}

TEST(registers_stay) {
    pid_t child = TRACED(say("not here"));
    Registers before = registers(child), now = before;
    say("they have not changed: %d", has_registers(child, before));
    now.FIRST = 0x1122334455667788;
    now.SECOND = -1;
    set_registers(child, now);
    say("they are as we want them: %d", has_registers(child, now));
    now.PC = 0;
    set_registers(child, now);
    go_on(child, 0);
    say("%s", whole_news(child));
    now = registers(child);
    say("%#lx %ld", (long)now.FIRST, (long)now.SECOND);
    go_on(child, SIGKILL);
    say("%s", news(child));
}

TEST(sets_of_registers) {
    enum { UNIT = 8 };
    pid_t child = TRACED();
    uint64_t space[200];
    for (int set = NT_PRSTATUS; set <= NT_PRFPREG; set++) {
        say(set == NT_PRSTATUS ? "general registers" : "floating point");
        struct iovec all = {space, sizeof space};
        SHOW(ptrace(PTRACE_GETREGSET, child, (void *)(long)set, &all));
        say("as large as the structure: %d", all.iov_len == (set == NT_PRSTATUS ? sizeof(Registers) : sizeof(FloatingPoint)));
        // Only the first one.
        memset(space, 0xff, sizeof space);
        struct iovec one = {space, UNIT};
        SHOW(ptrace(PTRACE_GETREGSET, child, (void *)(long)set, &one));
        say("%zu bytes, not more: %d", one.iov_len, space[1] == -1UL);
        SHOW(ptrace(PTRACE_SETREGSET, child, (void *)(long)set, &one));
        struct iovec odd = {space, UNIT + 1}, none = {space, 0}, wrong = {(void *)16, UNIT};
        SHOW(ptrace(PTRACE_GETREGSET, child, (void *)(long)set, &odd));
        SHOW(ptrace(PTRACE_GETREGSET, child, (void *)(long)set, &none));
        SHOW(ptrace(PTRACE_GETREGSET, child, (void *)(long)set, &wrong));
        SHOW(ptrace(PTRACE_SETREGSET, child, (void *)(long)set, &wrong));
    }
    struct iovec all = {space, sizeof space};
    SHOW(ptrace(PTRACE_GETREGSET, child, (void *)0x777, &all));
    SHOW(ptrace(PTRACE_GETREGSET, child, (void *)NT_PRSTATUS, (void *)16));
    go_on(child, 0);
    say("%s", news(child));
}

TEST(floating_point) {
    pid_t child = TRACED(
#ifdef __aarch64__
        register double value __asm__("d9") = 1.5;
        __asm__ volatile("1: brk #0\n" : "+w"(value));
#else
        register double value __asm__("xmm9") = 1.5;
        __asm__ volatile("int3" : "+x"(value));
#endif
        say("it is %g", value)
    );
    go_on(child, 0);
    say("%s", whole_news(child));
    FloatingPoint all;
    struct iovec to = {&all, sizeof all};
    MUST(ptrace(PTRACE_GETREGSET, child, (void *)NT_PRFPREG, &to));
#ifdef __aarch64__
    double *value = (double *)&all.vregs[9];
#else
    double *value = (double *)&((char *)all.xmm_space)[9 * 16];
#endif
    say("it is %g", *value);
    *value = 42.25;
    MUST(ptrace(PTRACE_SETREGSET, child, (void *)NT_PRFPREG, &to));
#ifdef __aarch64__
    Registers now = registers(child);
    now.PC += sizeof BREAKPOINT;
    set_registers(child, now);
#endif
    go_on(child, 0);
    say("%s", news(child));
}

// --- Breakpoints and steps ------------------------------------------------------------------------------

__attribute__((noinline)) static long doubled(long number) {
    __asm__ volatile("" : "+r"(number));
    return number * 2;
}

// What gdb does for `break doubled` and `continue`.
TEST(breakpoints) {
    pid_t child = TRACED(
        long sum = 0;
        for (int i = 1; i <= 4; i++) sum += doubled(i);
        say("sum: %ld", sum)
    );
    unsigned long place = (unsigned long)doubled, before = set_breakpoint(child, place);
    for (int i = 0; i < 3; i++) {
        go_on(child, 0);
        say("%s", whole_news(child));
        Registers now = registers(child);
        say("there: %d, with %ld", now.PC == place + PAST_BREAKPOINT, (long)now.FIRST);
        // The second time, it gets another number.
        if (i == 1) now.FIRST = 100;
        now.PC = place;
        set_registers(child, now);
        remove_breakpoint(child, place, before);
        step(child, 0);
        say("%s", whole_news(child));
        if (i < 2) set_breakpoint(child, place);
    }
    go_on(child, 0);
    say("%s", news(child));
}

// Some instructions, each with a name.
long instructions(void);
extern const char step_1[], step_2[], step_3[], step_4[], step_5[], step_6[], step_7[], step_8[];
__asm__(
    ".text\n"
    ".balign 16\n"
    ".globl instructions\n"
    "instructions:\n"
#ifdef __aarch64__
    "step_1: mov x9, #1\n"
    "step_2: b step_4\n"
    "step_3: mov x9, #2\n"
    "step_4: mov x8, #172\n" // getpid
    "step_5: svc #0\n"
    "step_6: ldr x9, [sp]\n"
    "step_7: mov x0, #99\n"
    "step_8: ret\n"
#else
    "step_1: movl $1, %ecx\n"
    "step_2: jmp step_4\n"
    "step_3: movl $2, %ecx\n"
    "step_4: movl $39, %eax\n" // getpid
    "step_5: syscall\n"
    "step_6: movq (%rsp), %rcx\n"
    "step_7: movl $99, %eax\n"
    "step_8: ret\n"
#endif
);

static const char *place(unsigned long pc) {
    static const char *const places[] = {step_1, step_2, step_3, step_4, step_5, step_6, step_7, step_8};
    static char text[24];
    for (int i = 0; i < COUNT(places); i++) {
        if ((unsigned long)places[i] == pc) {
            snprintf(text, sizeof text, "instruction %d", i + 1);
            return text;
        }
    }
    return "somewhere else";
}

TEST(steps) {
    pid_t child = TRACED(say("%ld", instructions()));
    unsigned long before = set_breakpoint(child, (unsigned long)step_1);
    go_on(child, 0);
    say("%s", whole_news(child));
    remove_breakpoint(child, (unsigned long)step_1, before);
    Registers now = registers(child);
    now.PC = (unsigned long)step_1;
    set_registers(child, now);
    // After a call, Linux on arm64 says a second time that the program is where it is already.
    for (unsigned long last = 0, i = 0; i < 7;) {
        step(child, 0);
        const char *how = news(child);
        unsigned long at = registers(child).PC;
        if (at != last) say("%s: %s at %s", how, cause(child), place(at)), i++;
        last = at;
    }
    go_on(child, 0);
    say("%s", news(child));
}

// The debugger can stop at the first instruction of a handler, and see how it ends.
void short_handler(int number);
__asm__(".text\n.balign 16\n.globl short_handler\nshort_handler:\n    ret\n");

TEST(steps_through_a_handler) {
    pid_t child = TRACED(
        signal(SIGUSR1, short_handler);
        kill(getpid(), SIGUSR1);
        say("the handler is over")
    );
    go_on(child, 0);
    say("%s", whole_news(child));
    unsigned long before = registers(child).PC;
    step(child, SIGUSR1);
    say("%s", whole_news(child));
    say("at the handler: %d", registers(child).PC == (unsigned long)short_handler);
    int count = 0;
    do {
        step(child, 0);
        const char *how = news(child);
        say("%s: %s", how, cause(child));
    } while (registers(child).PC != before && ++count < 10);
    go_on(child, 0);
    say("%s", news(child));
}

// A program cannot hide a breakpoint from its debugger.
TEST(blocked_and_ignored) {
    pid_t child = TRACED(
        block(SIGTRAP);
        block(SIGUSR1);
        say("%ld", doubled(1));
        say("SIGTRAP is blocked: %d", is_blocked(SIGTRAP));
        kill(getpid(), SIGUSR1);
        say("SIGUSR1 waits: %d", is_pending(SIGUSR1));
        unblock(SIGUSR1);
        say("not here")
    );
    unsigned long place = (unsigned long)doubled, before = set_breakpoint(child, place);
    go_on(child, 0);
    say("%s", whole_news(child));
    Registers now = registers(child);
    now.PC = place;
    set_registers(child, now);
    remove_breakpoint(child, place, before);
    go_on(child, 0);
    watch(child);
}

TEST(blocked_signals) {
    pid_t child = TRACED(
        say("SIGUSR1 is blocked: %d", is_blocked(SIGUSR1));
        kill(getpid(), SIGUSR1);
        say("it waits: %d", is_pending(SIGUSR1))
    );
    uint64_t set = -1;
    SHOW(ptrace(PTRACE_GETSIGMASK, child, 8, &set));
    say("%" PRIx64, set);
    set = 1 << (SIGUSR1 - 1);
    SHOW(ptrace(PTRACE_SETSIGMASK, child, 8, &set));
    SHOW(ptrace(PTRACE_GETSIGMASK, child, 8, &set));
    say("%" PRIx64, set);
    SHOW(ptrace(PTRACE_GETSIGMASK, child, 16, &set));
    SHOW(ptrace(PTRACE_SETSIGMASK, child, 4, &set));
    go_on(child, 0);
    say("%s", news(child));
}

// --- Other programs ----------------------------------------------------------------------------------------

TEST(exec) {
    pid_t child = TRACED(run_greet("the next program"));
    go_on(child, 0);
    say("%s", news(child));
    say("SI_USER: %d", code_of(child) == SI_USER);
    go_on(child, 0);
    say("%s", news(child));
}

TEST(exec_as_an_event) {
    pid_t child = TRACED(run_greet("the next program"));
    SHOW(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)PTRACE_O_TRACEEXEC));
    go_on(child, 0);
    say("%s", whole_news(child));
    unsigned long message = 0;
    SHOW(ptrace(PTRACE_GETEVENTMSG, child, NULL, &message));
    say("the number that it had before: %d", message == (unsigned long)child);
    go_on(child, 0);
    say("%s", news(child));
}

// Go starts all programs like this, so Delve does it with those that it debugs.
TEST(exec_after_vfork) {
    pid_t child = vfork();
    if (child == 0) {
        if (ptrace(PTRACE_TRACEME, 0, NULL, NULL) == 0) execl(self, "greet", "@greet", "a child of vfork", NULL);
        _exit(9);
    }
    say("%s", news(child));
    say("SI_USER: %d", code_of(child) == SI_USER);
    go_on(child, 0);
    say("%s", news(child));
}

// A shell starts the program, so there are two of these stops. gdb counts them.
TEST(two_programs) {
    char command[PATH_MAX + 40];
    snprintf(command, sizeof command, "exec %s @greet somebody", self);
    pid_t child = CHILD(
        MUST(ptrace(PTRACE_TRACEME, 0, NULL, NULL));
        execl("/bin/sh", "sh", "-c", command, NULL)
    );
    watch(child);
}

// --- Processes that already run ---------------------------------------------------------------------------------

TEST(attach) {
    Gate end = gate();
    pid_t child = CHILD(await(end); say("the call has gone on"));
    CHECK(SOON(sleeps(child)));
    show_state(child);
    SHOW(ptrace(PTRACE_ATTACH, child, NULL, NULL));
    say("%s", whole_news(child));
    show_state(child);
    SHOW(ptrace(PTRACE_ATTACH, child, NULL, NULL));
    go_on(child, 0);
    CHECK(SOON(sleeps(child)));
    show_state(child);
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    kill(child, SIGSTOP);
    say("%s", whole_news(child));
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    CHECK(SOON(sleeps(child)));
    show_state(child);
    give(end);
    say("%s", outcome(child));
    close_gate(end);
}

// What Python needs to attach a debugger to versions before 3.14.
TEST(call_while_it_waits) {
    Gate end = gate();
    pid_t child = CHILD(await(end); say("the call has gone on"));
    CHECK(SOON(sleeps(child)));
    MUST(ptrace(PTRACE_ATTACH, child, NULL, NULL));
    say("%s", news(child));
    say("%ld", call_in(child, 21, 43));
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    CHECK(SOON(sleeps(child)));
    give(end);
    say("%s", outcome(child));
    close_gate(end);
}

// It waits for a time. That does not begin again when a debugger looks at it.
TEST(attach_to_a_sleeper) {
    pid_t child = CHILD(
        int64_t start = now_ms();
        struct timespec time = {0, 600 * 1000000L};
        SHOW(nanosleep(&time, NULL));
        int64_t took = now_ms() - start;
        say("it took %s", took < 590 ? "too little" : took < 1100 ? "as long as it had to" : "too long")
    );
    CHECK(SOON(sleeps(child)));
    for (int i = 0; i < 3; i++) {
        sleep_ms(100);
        MUST(ptrace(PTRACE_ATTACH, child, NULL, NULL));
        say("%s", news(child));
        MUST(ptrace(PTRACE_DETACH, child, NULL, NULL));
    }
    say("%s", outcome(child));
}

TEST(attach_to_a_busy_one) {
    volatile unsigned long *count = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t child = CHILD(for (;;) ++*count);
    CHECK(SOON(*count > 1000));
    MUST(ptrace(PTRACE_ATTACH, child, NULL, NULL));
    say("%s", news(child));
    unsigned long before = *count;
    sleep_ms(50);
    say("it rests: %d", *count == before);
    go_on(child, 0);
    say("it runs: %d", SOON(*count > before + 1000));
    kill(child, SIGUSR1);
    say("%s", news(child));
    // It gets this signal when nobody traces it any more.
    SHOW(ptrace(PTRACE_DETACH, child, NULL, (void *)SIGTERM));
    say("%s", outcome(child));
    munmap((void *)count, 4096);
}

__attribute__((noinline)) static unsigned long next_of(unsigned long value) {
    __asm__ volatile("" : "+r"(value));
    return value + 1;
}

// The function runs all the time, so it has been compiled long before the breakpoint comes.
TEST(breakpoint_in_hot_code) {
    volatile unsigned long *count = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t child = CHILD(for (;;) *count = next_of(*count));
    MUST(ptrace(PTRACE_SEIZE, child, NULL, NULL));
    for (int round = 0; round < 3; round++) {
        unsigned long start = *count;
        CHECK(SOON(*count > start + 3000000));
        MUST(ptrace(PTRACE_INTERRUPT, child, NULL, NULL));
        say("%s", news(child));
        unsigned long before = set_breakpoint(child, (unsigned long)next_of);
        for (int i = 0; i < 2; i++) {
            go_on(child, 0);
            say("%s", whole_news(child));
            Registers now = registers(child);
            say("at the function: %d, with the right value: %d", now.PC == (unsigned long)next_of + PAST_BREAKPOINT, now.FIRST == *count);
            now.PC = (unsigned long)next_of;
            set_registers(child, now);
            remove_breakpoint(child, (unsigned long)next_of, before);
            step(child, 0);
            say("%s", whole_news(child));
            if (i == 0) set_breakpoint(child, (unsigned long)next_of);
        }
        go_on(child, 0);
    }
    kill(child, SIGKILL);
    say("%s", news(child));
    munmap((void *)count, 4096);
}

TEST(seize) {
    Gate end = gate();
    pid_t child = CHILD(await(end); say("the call has gone on"));
    CHECK(SOON(sleeps(child)));
    SHOW(ptrace(PTRACE_SEIZE, child, NULL, (void *)(1L << 30)));
    SHOW(ptrace(PTRACE_SEIZE, child, (void *)1, NULL));
    SHOW(ptrace(PTRACE_SEIZE, child, NULL, (void *)PTRACE_O_TRACEEXEC));
    // It does not stop by itself.
    sleep_ms(20);
    SHOW(waitpid(child, NULL, WNOHANG | __WALL));
    SHOW(ptrace(PTRACE_CONT, child, NULL, NULL));
    SHOW(ptrace(PTRACE_INTERRUPT, child, NULL, NULL));
    say("%s", whole_news(child));
    show_state(child);
    // This one is for later.
    SHOW(ptrace(PTRACE_INTERRUPT, child, NULL, NULL));
    SHOW(ptrace(PTRACE_CONT, child, NULL, NULL));
    say("%s", whole_news(child));
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    give(end);
    say("%s", outcome(child));

    child = TRACED();
    SHOW(ptrace(PTRACE_INTERRUPT, child, NULL, NULL));
    go_on(child, 0);
    say("%s", news(child));
    close_gate(end);
}

// --- Stopping a whole process -------------------------------------------------------------------------------------

// Whoever traces a program decides whether it stops with its process.
TEST(group_stops) {
    Gate next = gate(), said = gate();
    pid_t child = TRACED(await(next); say("it runs"); give(said); await(next); say("it still runs"));
    go_on(child, 0);
    CHECK(SOON(sleeps(child)));
    kill(child, SIGSTOP);
    say("%s", whole_news(child));
    go_on(child, SIGSTOP);
    say("%s", whole_news(child));
    show_state(child);
    go_on(child, 0);
    give(next);
    await(said);
    kill(child, SIGCONT);
    say("%s", whole_news(child));
    go_on(child, SIGCONT);
    give(next);
    say("%s", news(child));
    close_gate(next);
    close_gate(said);
}

TEST(group_stops_as_events) {
    Gate end = gate();
    pid_t child = CHILD(await(end));
    MUST(ptrace(PTRACE_SEIZE, child, NULL, NULL));
    kill(child, SIGSTOP);
    say("%s", whole_news(child));
    go_on(child, SIGSTOP);
    say("%s", whole_news(child));
    // When nobody traces it any more, it is stopped like any other process.
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    say("%s", describe(({ int status; MUST(waitpid(child, &status, WUNTRACED)); status; })));
    sleep_ms(20);
    show_state(child);
    kill(child, SIGCONT);
    give(end);
    say("%s", outcome(child));
    close_gate(end);
}

TEST(attach_to_a_stopped_one) {
    Gate end = gate();
    pid_t child = CHILD(await(end));
    kill(child, SIGSTOP);
    say("%s", describe(({ int status; MUST(waitpid(child, &status, WUNTRACED)); status; })));
    SHOW(ptrace(PTRACE_ATTACH, child, NULL, NULL));
    say("%s", news(child));
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    kill(child, SIGCONT);
    give(end);
    say("%s", outcome(child));
    close_gate(end);
}

// --- Ends -----------------------------------------------------------------------------------------------------------

TEST(kill) {
    pid_t child = TRACED(say("not here"));
    kill(child, SIGKILL);
    say("%s", news(child));

    child = TRACED(say("not here"));
    SHOW(ptrace(PTRACE_KILL, child, NULL, NULL));
    say("%s", news(child));
}

// The one in the middle traces a child, and ends.
static void end_as_tracer(long options, bool has_seen, int signal) {
    Gate end = gate(), known = gate();
    MUST(prctl(PR_SET_CHILD_SUBREAPER, 1));
    pid_t *child = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t tracer = CHILD(
        close(end.wait);
        *child = TRACED(raise(signal); await(known); say("it goes on alone"));
        MUST(ptrace(PTRACE_SETOPTIONS, *child, NULL, (void *)options));
        go_on(*child, 0);
        siginfo_t info;
        // Without WNOWAIT, the signal is ours.
        MUST(waitid(P_PID, *child, &info, WSTOPPED | WEXITED | (has_seen ? 0 : WNOWAIT)));
        say("the child has stopped for %s", signal_name(info.si_status))
    );
    say("the tracer: %s", outcome(tracer));
    give(known);
    say("the child: %s", outcome(*child));
    munmap(child, 4096);
    MUST(prctl(PR_SET_CHILD_SUBREAPER, 0));
    close_gate(end);
    close_gate(known);
}

TEST(end_of_the_tracer) {
    end_as_tracer(0, true, SIGUSR1);
    // Nobody has heard of this signal, so it is still for the child.
    end_as_tracer(0, false, SIGUSR1);
    end_as_tracer(PTRACE_O_EXITKILL, true, SIGUSR1);
}

// --- Waiting -------------------------------------------------------------------------------------------------------------

static siginfo_t told;
static volatile sig_atomic_t told_count;
static void hear(UNUSED int number, siginfo_t *info, UNUSED void *context) { told = *info; told_count++; }

TEST(waiting) {
    handle(SIGCHLD, hear, SA_RESTART);
    told_count = 0;
    pid_t child = CHILD(MUST(ptrace(PTRACE_TRACEME, 0, NULL, NULL)); raise(SIGSTOP); run_greet("here"));
    CHECK(SOON(told_count == 1));
    say("%s: %s, status %d, from the child: %d", signal_name(told.si_signo), code_name(SIGCHLD, told.si_code), told.si_status, told.si_pid == child);
    siginfo_t info;
    for (int i = 0; i < 3; i++) {
        memset(&info, 0, sizeof info);
        // It also hears of this if it only asks for ends.
        SHOW(waitid(P_PID, child, &info, WEXITED | WNOHANG | (i == 0 ? WNOWAIT : 0)));
        say("%s, status %d", info.si_pid ? code_name(SIGCHLD, info.si_code) : "nothing", info.si_status);
    }
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)PTRACE_O_TRACEEXEC));
    go_on(child, 0);
    MUST(waitid(P_PID, child, &info, WEXITED));
    say("%s, status %#x", code_name(SIGCHLD, info.si_code), info.si_status);
    CHECK(SOON(told_count == 2));
    say("%s: %s, status %#x", signal_name(told.si_signo), code_name(SIGCHLD, told.si_code), told.si_status);
    // Nobody is told any more, except about the end.
    handle(SIGCHLD, hear, SA_RESTART | SA_NOCLDSTOP);
    go_on(child, SIGUSR1);
    say("%s", news(child));
    CHECK(SOON(told_count == 3));
    say("%s: %s, status %d", signal_name(told.si_signo), code_name(SIGCHLD, told.si_code), told.si_status);
    signal(SIGCHLD, SIG_DFL);
}

// --- Mistakes -----------------------------------------------------------------------------------------------------------------

TEST(mistakes) {
    Gate end = gate();
    pid_t child = CHILD(await(end));
    CHECK(SOON(sleeps(child)));
    long word;
    say("nobody traces it");
    SHOW(ptrace(PTRACE_CONT, child, NULL, NULL));
    SHOW(ptrace(PTRACE_KILL, child, NULL, NULL));
    SHOW(syscall(SYS_ptrace, 0x5555, child, NULL, NULL));
    SHOW(ptrace(PTRACE_CONT, 999999, NULL, NULL));
    SHOW(ptrace(PTRACE_ATTACH, 999999, NULL, NULL));
    SHOW(ptrace(PTRACE_ATTACH, 0, NULL, NULL));
    SHOW(ptrace(PTRACE_ATTACH, -1, NULL, NULL));
    SHOW(ptrace(PTRACE_ATTACH, getpid(), NULL, NULL));

    say("it is not stopped");
    MUST(ptrace(PTRACE_SEIZE, child, NULL, NULL));
    SHOW(ptrace(PTRACE_CONT, child, NULL, NULL));
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    SHOW(ptrace(PTRACE_SETOPTIONS, child, NULL, NULL));
    SHOW(syscall(SYS_ptrace, PTRACE_PEEKDATA, child, &numbers, &word));
    SHOW(syscall(SYS_ptrace, 0x5555, child, NULL, NULL));

    say("it is stopped");
    MUST(ptrace(PTRACE_INTERRUPT, child, NULL, NULL));
    say("%s", news(child));
    SHOW(syscall(SYS_ptrace, 0x5555, child, NULL, NULL));
    SHOW(ptrace(PTRACE_CONT, child, NULL, (void *)65));
    SHOW(ptrace(PTRACE_CONT, child, NULL, (void *)-1));
    SHOW(ptrace(PTRACE_SINGLESTEP, child, NULL, (void *)65));
    SHOW(ptrace(PTRACE_DETACH, child, NULL, (void *)65));
    SHOW(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)(1L << 30)));
    SHOW(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)(PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEFORK | PTRACE_O_EXITKILL)));
    SHOW(ptrace(PTRACE_GETSIGINFO, child, NULL, (void *)16));
    SHOW(ptrace(PTRACE_GETEVENTMSG, child, NULL, (void *)16));

    say("it has ended");
    kill(child, SIGKILL);
    siginfo_t info;
    MUST(waitid(P_PID, child, &info, WEXITED | WNOWAIT));
    SHOW(ptrace(PTRACE_CONT, child, NULL, NULL));
    SHOW(ptrace(PTRACE_ATTACH, child, NULL, NULL));
    say("%s", news(child));
    close_gate(end);
}

TEST(who_may) {
    enum { OTHER_USER, OTHER_GROUP, PRIVATE, CASES };
    Gate end = gate(), ready = gate();
    pid_t children[CASES];
    for (int i = 0; i < CASES; i++) {
        children[i] = CHILD(
            if (i == OTHER_USER) MUST(setuid(1000));
            if (i == OTHER_GROUP) MUST(setgid(1000));
            if (i == PRIVATE) MUST(prctl(PR_SET_DUMPABLE, 0));
            give(ready);
            await(end)
        );
        await(ready);
        SHOW(ptrace(PTRACE_ATTACH, children[i], NULL, NULL));
        SHOW(ptrace(PTRACE_SEIZE, children[i], NULL, NULL));
    }
    for (int i = 0; i < CASES; i++) give(end);
    for (int i = 0; i < CASES; i++) say("%s", outcome(children[i]));
    // A child can always ask for this.
    pid_t child = CHILD(become(1000, 1000, 0); SHOW(ptrace(PTRACE_TRACEME, 0, NULL, NULL)); raise(SIGSTOP));
    watch(child);
    close_gate(end);
    close_gate(ready);
}

ROLE(show_ids) {
    show_ids();
    return 0;
}

// A program that has the rights of its owner does not get them while somebody else decides what it does.
TEST(set_user_id) {
    copy_program("as_root", 0, 0, 06755);
    IN_CHILD(
        become(1000, 1000, 0);
        execl("as_root", "as_root", "@show_ids", NULL);
        say("execl: %s", error_name(errno))
    );
    IN_CHILD(
        become(1000, 1000, 0);
        pid_t child = TRACED(execl("as_root", "as_root", "@show_ids", NULL));
        go_on(child, 0);
        watch(child)
    );
    unlink("as_root");
}
