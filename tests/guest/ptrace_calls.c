// ptrace with stops before and after each system call, as strace uses it. QEMU does not have it.
// wrong in qemu: calls without_a_mark info_of_other_stops changed_calls no_call_at_all interrupted_by_a_handler interrupted_without_a_handler fork_and_vfork exec from_the_middle listen_to_the_group last_call last_words last_words_of_a_thread
#include "ptrace.h"
#include <linux/ptrace.h>
#include <pthread.h>
#include <sys/syscall.h>

#define MARK PTRACE_O_TRACESYSGOOD

typedef struct ptrace_syscall_info Info;

static void to_call(pid_t pid, int signal) {
    MUST(ptrace(PTRACE_SYSCALL, pid, NULL, (void *)(long)signal));
}

static const char *name_of(long number) {
    static const struct { long number; const char *name; } names[] = {
        {SYS_getpid, "getpid"}, {SYS_getppid, "getppid"}, {SYS_getuid, "getuid"}, {SYS_exit_group, "exit_group"},
        {SYS_nanosleep, "nanosleep"}, {SYS_restart_syscall, "restart_syscall"}, {SYS_execve, "execve"},
        {SYS_clone, "clone"}, {SYS_read, "read"}, {SYS_rt_sigreturn, "rt_sigreturn"},
        {SYS_tgkill, "tgkill"}, {SYS_gettid, "gettid"}, {SYS_close, "close"}, {-1, "none"},
    };
    for (int i = 0; i < COUNT(names); i++)
        if (names[i].number == number) return names[i].name;
    return "another one";
}

// What strace shows.
static Info info_of(pid_t pid) {
    Info info;
    memset(&info, 0x55, sizeof info);
    long size = MUST(syscall(SYS_ptrace, PTRACE_GET_SYSCALL_INFO, pid, sizeof info, &info));
    if (info.op == PTRACE_SYSCALL_INFO_NONE) say("  not at a call, %ld bytes", size);
    if (info.op == PTRACE_SYSCALL_INFO_ENTRY) say("  %s, %ld bytes", name_of(info.entry.nr), size);
    if (info.op == PTRACE_SYSCALL_INFO_EXIT) {
        // Only the numbers that mean something in every run.
        bool is_known = info.exit.is_error || info.exit.rval < 10;
        say("  returns %lld, error %d, %ld bytes", is_known ? (long long)info.exit.rval : 10, info.exit.is_error, size);
    }
    return info;
}

static Info at_call(pid_t pid) {
    say("%s", news(pid));
    return info_of(pid);
}

static void ignore(UNUSED int signal) {}

// Nothing but these calls. The C library would make others in between.
#define CALL(name, ...) syscall(SYS_##name __VA_OPT__(,) __VA_ARGS__)

// The C library makes some at the end of raise(SIGSTOP). So a child begins with sched_yield, and this
// goes on until that is over.
static void to_own_calls(pid_t child) {
    Info info = {0};
    while (info.op != PTRACE_SYSCALL_INFO_ENTRY || (long)info.entry.nr != SYS_sched_yield) {
        to_call(child, 0);
        news(child);
        MUST(syscall(SYS_ptrace, PTRACE_GET_SYSCALL_INFO, child, sizeof info, &info));
    }
    to_call(child, 0);
    news(child);
}

TEST(calls) {
    pid_t child = TRACED(CALL(sched_yield); CALL(getppid); CALL(close, 99); CALL(getuid));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)MARK));
    to_own_calls(child);
    for (int i = 0; i < 6; i++) {
        to_call(child, 0);
        Info info = at_call(child);
        Registers now = registers(child);
        say("  pc is right: %d, sp too: %d", info.instruction_pointer == now.PC, info.stack_pointer == now.SP);
        if (i == 0) say("  SIGTRAP: %s", cause(child));
        if (i == 2) say("  its argument: %lld", (long long)info.entry.args[0]);
        unsigned long number;
        MUST(ptrace(PTRACE_GETEVENTMSG, child, NULL, &number));
        say("  message %ld", number);
    }
    go_on(child, 0);
    say("%s", news(child));
}

TEST(without_a_mark) {
    pid_t child = TRACED(CALL(sched_yield); CALL(getppid));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)MARK));
    to_own_calls(child);
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, NULL));
    for (int i = 0; i < 2; i++) {
        to_call(child, 0);
        say("%s", news(child));
        unsigned long number;
        MUST(ptrace(PTRACE_GETEVENTMSG, child, NULL, &number));
        say("  message %ld", number);
    }
    go_on(child, 0);
    say("%s", news(child));
}

TEST(info_of_other_stops) {
    pid_t child = TRACED(raise(SIGUSR1));
    info_of(child);
    Info info;
    memset(&info, 0x55, sizeof info);
    SHOW(syscall(SYS_ptrace, PTRACE_GET_SYSCALL_INFO, child, 5, &info));
    say("only as much as there was room for: %#x", ((unsigned char *)&info)[5]);
    SHOW(syscall(SYS_ptrace, PTRACE_GET_SYSCALL_INFO, child, sizeof info, 16));
    kill(child, SIGKILL);
    say("%s", news(child));
}

// Whoever stops a program before a call can have it do another one, with other arguments.
TEST(changed_calls) {
    Gate silent = gate();
    pid_t child = TRACED(CALL(sched_yield); _exit(CALL(close, silent.wait) == 0 ? 3 : 4));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)MARK));
    to_own_calls(child);
    to_call(child, 0);
    at_call(child);
    Registers now = registers(child);
    now.FIRST = 99;
    set_registers(child, now);
    info_of(child);
    to_call(child, 0);
    at_call(child);
    now = registers(child);
    now.RESULT = 0;
    set_registers(child, now);
    info_of(child);
    go_on(child, 0);
    say("%s", news(child));
    close_gate(silent);
}

#ifdef __aarch64__
static void set_number(pid_t child, int number) {
    struct iovec all = {&number, sizeof number};
    MUST(ptrace(PTRACE_SETREGSET, child, (void *)(long)NT_ARM_SYSTEM_CALL, &all));
}
#else
static void set_number(pid_t child, int number) {
    Registers now = registers(child);
    now.orig_rax = number;
    set_registers(child, now);
}
#endif

TEST(no_call_at_all) {
    pid_t child = TRACED(CALL(sched_yield); _exit(CALL(getpid) == -1 && errno == ENOSYS ? 3 : 4));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)MARK));
    to_own_calls(child);
    to_call(child, 0);
    at_call(child);
    set_number(child, -1);
    to_call(child, 0);
    at_call(child);
    go_on(child, 0);
    say("%s", news(child));
}

static void read_with(pid_t *child, Gate *gate, int flags) {
    *gate = (Gate){0};
    int ends[2];
    MUST(pipe(ends));
    *child = TRACED(
        struct sigaction action = {.sa_handler = ignore, .sa_flags = flags};
        char byte;
        if (flags != -1) sigaction(SIGUSR1, &action, NULL);
        long got = CALL(read, ends[0], &byte, 1);
        _exit(got == 1 ? byte : 77)
    );
    MUST(ptrace(PTRACE_SETOPTIONS, *child, NULL, (void *)MARK));
    gate->wait = ends[0];
    gate->give = ends[1];
}

static void find_read(pid_t child) {
    for (;;) {
        to_call(child, 0);
        news(child);
        Info info;
        MUST(syscall(SYS_ptrace, PTRACE_GET_SYSCALL_INFO, child, sizeof info, &info));
        if (info.op == PTRACE_SYSCALL_INFO_ENTRY && (long)info.entry.nr == SYS_read) return;
    }
}

TEST(interrupted_by_a_handler) {
    for (int restarts = 0; restarts < 2; restarts++) {
        pid_t child;
        Gate gate;
        read_with(&child, &gate, restarts ? SA_RESTART : 0);
        find_read(child);
        to_call(child, 0);
        sleep_ms(20);
        kill(child, SIGUSR1);
        at_call(child);
        to_call(child, 0);
        at_call(child);
        to_call(child, SIGUSR1);
        // The handler goes back, and then the call is made again, or not.
        at_call(child);
        to_call(child, 0);
        say("%s", news(child));
        to_call(child, 0);
        at_call(child);
        MUST(write(gate.give, "\5", 1));
        go_on(child, 0);
        say("%s", news(child));
        close(gate.wait);
        close(gate.give);
    }
}

TEST(interrupted_without_a_handler) {
    pid_t child;
    Gate gate;
    read_with(&child, &gate, -1);
    find_read(child);
    to_call(child, 0);
    sleep_ms(20);
    kill(child, SIGCHLD);
    at_call(child);
    to_call(child, 0);
    say("%s", news(child));
    to_call(child, 0);
    at_call(child);
    to_call(child, 0);
    MUST(write(gate.give, "\6", 1));
    at_call(child);
    go_on(child, 0);
    say("%s", news(child));
    close(gate.wait);
    close(gate.give);
}

// Lets everybody go on from call to call, and counts what belongs together.
static void follow(pid_t child, long options) {
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)(MARK | options)));
    int before = 0, after = 0, processes = 1, events[8] = {0};
    pid_t all[8] = {child};
    int begun[8] = {0};
    to_call(child, 0);
    while (processes > 0) {
        int status;
        pid_t who = MUST(waitpid(-1, &status, __WALL));
        if (!WIFSTOPPED(status)) {
            for (int i = 0; i < 8; i++)
                if (all[i] == who) { processes--; say("%s %s, in a call: %d", i ? "another one" : "the first one", describe(status & 0xffff), begun[i]); }
            continue;
        }
        int own = 0;
        while (own < 8 && all[own] != who) own++;
        if (own == 8) {
            for (own = 0; all[own];) own++;
            all[own] = who;
            processes++;
        }
        if (status >> 8 == (SIGTRAP | 0x80)) {
            Info info;
            MUST(syscall(SYS_ptrace, PTRACE_GET_SYSCALL_INFO, who, sizeof info, &info));
            bool is_before = info.op == PTRACE_SYSCALL_INFO_ENTRY;
            CHECK(is_before != begun[own]);
            begun[own] = is_before;
            is_before ? before++ : after++;
        } else if (status >> 16) {
            // The order depends on who is faster.
            events[status >> 16 & 7]++;
            CHECK(begun[own]);
        }
        int signal = WSTOPSIG(status);
        to_call(who, (signal & 0x7f) == SIGTRAP || signal == SIGSTOP ? 0 : signal);
    }
    for (int i = 1; i < 8; i++)
        if (events[i]) say("%d times %s", events[i], event_name(i));
    // Those that end the processes do not come back.
    say("calls that do not return: %d", before - after);
}

TEST(fork_and_vfork) {
    follow(TRACED(
        pid_t own = CALL(clone, SIGCHLD, 0, 0, 0, 0);
        if (own == 0) CALL(exit_group, 4);
        waitpid(own, NULL, 0)
    ), PTRACE_O_TRACEFORK);
    follow(TRACED(
        pid_t own = vfork();
        if (own == 0) run_greet("the child");
        waitpid(own, NULL, 0)
    ), PTRACE_O_TRACEVFORK | PTRACE_O_TRACEVFORKDONE | PTRACE_O_TRACEEXEC);
    // Nobody follows the child here.
    follow(TRACED(
        pid_t own = vfork();
        if (own == 0) run_greet("the child");
        waitpid(own, NULL, 0)
    ), 0);
}

TEST(exec) {
    pid_t child = TRACED(CALL(sched_yield); run_greet("the next one"));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)(MARK | PTRACE_O_TRACEEXEC)));
    to_own_calls(child);
    to_call(child, 0);
    at_call(child);
    to_call(child, 0);
    say("%s", news(child));
    to_call(child, 0);
    at_call(child);
    go_on(child, 0);
    say("%s", news(child));
}

// strace -p: the program is in the middle of a call.
TEST(from_the_middle) {
    int ends[2];
    MUST(pipe(ends));
    pid_t child = CHILD(char byte; CALL(read, ends[0], &byte, 1); _exit(byte));
    sleep_ms(30);
    MUST(ptrace(PTRACE_SEIZE, child, NULL, (void *)MARK));
    MUST(ptrace(PTRACE_INTERRUPT, child, NULL, NULL));
    say("%s", news(child));
    to_call(child, 0);
    at_call(child);
    to_call(child, 0);
    MUST(write(ends[1], "\7", 1));
    at_call(child);
    to_call(child, 0);
    at_call(child);
    to_call(child, 0);
    say("%s", news(child));
    close(ends[0]);
    close(ends[1]);
}

// Ctrl-Z for a program under strace: it stays stopped, and strace hears when it goes on.
TEST(listen_to_the_group) {
    pid_t child = CHILD(for (;;) CALL(getppid));
    MUST(ptrace(PTRACE_SEIZE, child, NULL, NULL));
    SHOW(ptrace(PTRACE_LISTEN, child, NULL, NULL));
    kill(child, SIGSTOP);
    say("%s", news(child));
    SHOW(ptrace(PTRACE_LISTEN, child, NULL, NULL));
    go_on(child, SIGSTOP);
    say("%s", news(child));
    SHOW(ptrace(PTRACE_LISTEN, child, NULL, NULL));
    sleep_ms(30);
    SHOW(waitpid(child, NULL, WNOHANG | __WALL));
    SHOW(ptrace(PTRACE_CONT, child, NULL, NULL));
    kill(child, SIGCONT);
    say("%s", news(child));
    go_on(child, 0);
    say("%s", news(child));
    go_on(child, SIGCONT);
    kill(child, SIGKILL);
    say("%s", news(child));
}

TEST(last_call) {
    pid_t child = TRACED(CALL(sched_yield); CALL(exit_group, 6));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)MARK));
    to_own_calls(child);
    to_call(child, 0);
    at_call(child);
    to_call(child, 0);
    say("%s", news(child));
}

static void see_exit(pid_t child) {
    unsigned long number;
    say("%s", news(child));
    MUST(ptrace(PTRACE_GETEVENTMSG, child, NULL, &number));
    say("  message %#lx, cause %s", number, cause(child));
    info_of(child);
}

// It is still there, with its registers and its memory.
TEST(last_words) {
    pid_t child = TRACED(CALL(sched_yield); CALL(exit_group, 6));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)(MARK | PTRACE_O_TRACEEXIT)));
    to_own_calls(child);
    to_call(child, 0);
    at_call(child);
    to_call(child, 0);
    see_exit(child);
    say("the call: %s", name_of(registers(child).NUMBER));
    go_on(child, 0);
    say("%s", news(child));

    child = TRACED(raise(SIGTERM));
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)PTRACE_O_TRACEEXIT));
    go_on(child, 0);
    say("%s", news(child));
    go_on(child, SIGTERM);
    see_exit(child);
    go_on(child, 0);
    say("%s", news(child));
}

static void *leave(UNUSED void *none) {
    CALL(exit, 3);
    return NULL;
}

TEST(last_words_of_a_thread) {
    pid_t child = TRACED(
        pthread_t thread;
        pthread_create(&thread, NULL, leave, NULL);
        pause()
    );
    MUST(ptrace(PTRACE_SETOPTIONS, child, NULL, (void *)(PTRACE_O_TRACECLONE | PTRACE_O_TRACEEXIT)));
    go_on(child, 0);
    say("%s", news(child));
    unsigned long new;
    MUST(ptrace(PTRACE_GETEVENTMSG, child, NULL, &new));
    news(new);
    go_on(child, 0);
    go_on(new, 0);
    see_exit(new);
    go_on(new, 0);
    say("%s", news(new));
    kill(child, SIGKILL);
    // Linux sometimes gets to tell of this end, too.
    int status = wait_for(child);
    if (WIFSTOPPED(status)) {
        ptrace(PTRACE_CONT, child, NULL, NULL);
        status = wait_for(child);
    }
    say("%s", describe(status));
}
