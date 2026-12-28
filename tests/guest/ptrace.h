// What a tracer needs: registers, waiting, and breakpoints, for both processors.
#pragma once
#pragma GCC diagnostic ignored "-Wunused-function"
#include "proc.h"
#include "signals.h"
#include "users.h"
#include <elf.h>
#include <sys/ptrace.h>
#include <sys/user.h>

// --- What both processors have, under different names -------------------------------------------

typedef struct user_regs_struct Registers;

#ifdef __aarch64__
#define PC pc
#define SP sp
#define RESULT regs[0]
#define FIRST regs[0]
#define SECOND regs[1]
#define NUMBER regs[8]
typedef struct user_fpsimd_struct FloatingPoint;
static const unsigned char BREAKPOINT[] = {0x00, 0x00, 0x20, 0xd4}; // brk #0
// How far behind the breakpoint a program stops.
enum { PAST_BREAKPOINT = 0 };
#else
#define PC rip
#define SP rsp
#define RESULT rax
#define FIRST rdi
#define SECOND rsi
#define NUMBER orig_rax
typedef struct user_fpregs_struct FloatingPoint;
static const unsigned char BREAKPOINT[] = {0xcc}; // int3
enum { PAST_BREAKPOINT = 1 };
#endif

static Registers registers(pid_t pid) {
    Registers all = {0};
    struct iovec to = {&all, sizeof all};
    MUST(ptrace(PTRACE_GETREGSET, pid, (void *)NT_PRSTATUS, &to));
    return all;
}

static void set_registers(pid_t pid, Registers all) {
    struct iovec from = {&all, sizeof all};
    MUST(ptrace(PTRACE_SETREGSET, pid, (void *)NT_PRSTATUS, &from));
}

static bool has_registers(pid_t pid, Registers wanted) {
    Registers all = registers(pid);
    return !memcmp(&all, &wanted, sizeof all);
}

// --- What a tracer does --------------------------------------------------------------------------

// PTRACE_EVENT_STOP has this number, but not every C library has the name.
enum { EVENT_STOP = 128 };

static const char *event_name(int event) {
    static const char *names[] = {"no event", "fork", "vfork", "clone", "exec", "vfork done", "exit", "seccomp"};
    return event < COUNT(names) ? names[event] : event == EVENT_STOP ? "stop" : "an unknown event";
}

static int wait_for(pid_t pid) {
    int status = 0;
    pid_t found;
    do found = waitpid(pid, &status, __WALL);
    while (found == -1 && errno == EINTR);
    if (found != pid) say("waitpid: %s", result(found));
    return status;
}

// Waits until a child stops or ends, and says how.
static const char *news(pid_t pid) {
    static char text[4][80];
    static unsigned next;
    char *to = text[next++ % 4];
    int status = wait_for(pid), event = WIFSTOPPED(status) ? status >> 16 : 0;
    snprintf(to, sizeof text[0], "%s%s%s", describe(status & 0xffff), event ? " with event " : "", event ? event_name(event) : "");
    return to;
}

// Lets a child go on, with a signal or with 0.
static void go_on(pid_t pid, int signal) {
    MUST(ptrace(PTRACE_CONT, pid, NULL, (void *)(long)signal));
}

static void step(pid_t pid, int signal) {
    MUST(ptrace(PTRACE_SINGLESTEP, pid, NULL, (void *)(long)signal));
}

// Lets a child run until it ends. It gets every signal, and each stop is printed.
static void watch(pid_t pid) {
    for (;;) {
        int status = wait_for(pid);
        say("%s", describe(status & 0xffff));
        if (!WIFSTOPPED(status)) return;
        go_on(pid, status >> 16 ? 0 : WSTOPSIG(status));
    }
}

// A child that is stopped, and that this process traces.
#define TRACED(...) ({ \
    pid_t traced = CHILD(MUST(ptrace(PTRACE_TRACEME, 0, NULL, NULL)); raise(SIGSTOP); __VA_ARGS__); \
    const char *first = news(traced); \
    if (strcmp(first, "stopped by SIGSTOP")) say("At the beginning, it was %s", first); \
    traced; })

// Why there was a SIGTRAP. The two processors have different codes for the same thing.
static const char *trap_name(int code) {
    if (code >> 8) return event_name(code >> 8);
#ifdef __aarch64__
    if (code == SI_USER) return "a step over a call";
    if (code == TRAP_BRKPT) return "a breakpoint";
#else
    if (code == TRAP_BRKPT) return "a step over a call";
    if (code == SI_KERNEL) return "a breakpoint";
#endif
    return code == TRAP_TRACE ? "a step" : code == SIGTRAP ? "a handler" : "something else";
}

// What the signal says that a child is stopped for.
static const char *cause(pid_t pid) {
    static char text[80];
    siginfo_t info;
    memset(&info, 0xff, sizeof info);
    if (ptrace(PTRACE_GETSIGINFO, pid, NULL, &info) == -1) return error_name(errno);
    if (info.si_signo == SIGTRAP) return trap_name(info.si_code);
    const char *sender = info.si_code > 0 ? "" : info.si_pid == pid ? " from itself" : info.si_pid == getpid() ? " from here" : " from somebody";
    snprintf(text, sizeof text, "%s, %s%s", signal_name(info.si_signo), code_name(info.si_signo, info.si_code), sender);
    return text;
}

static int code_of(pid_t pid) {
    siginfo_t info;
    MUST(ptrace(PTRACE_GETSIGINFO, pid, NULL, &info));
    return info.si_code;
}

// Both. C says nothing about which argument of a call it looks at first.
static const char *whole_news(pid_t pid) {
    static char text[4][200];
    static int next;
    char *to = text[next++ % COUNT(text)];
    const char *what = news(pid);
    snprintf(to, sizeof text[0], "%s: %s", what, cause(pid));
    return to;
}

static unsigned long peek(pid_t pid, unsigned long address) {
    errno = 0;
    unsigned long word = ptrace(PTRACE_PEEKDATA, pid, (void *)address, NULL);
    if (errno) say("PTRACE_PEEKDATA: %s", error_name(errno));
    return word;
}

static void poke(pid_t pid, unsigned long address, unsigned long word) {
    MUST(ptrace(PTRACE_POKEDATA, pid, (void *)address, (void *)word));
}

// Puts a breakpoint at an address. Returns the word that was there.
static unsigned long set_breakpoint(pid_t pid, unsigned long address) {
    unsigned long start = address & -sizeof(long), before = peek(pid, start), word = before;
    memcpy((char *)&word + (address - start), BREAKPOINT, sizeof BREAKPOINT);
    poke(pid, start, word);
    return before;
}

static void remove_breakpoint(pid_t pid, unsigned long address, unsigned long before) {
    poke(pid, address & -sizeof(long), before);
}

// The state in /proc, and who traces it.
static void show_state(pid_t pid) {
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/status", pid);
    const char *status = read_file(path);
    int tracer = atoi(field(status, "TracerPid"));
    say("%s, traced by %s", field(status, "State"), tracer == 0 ? "nobody" : tracer == getpid() ? "us" : "somebody");
}

static bool sleeps(pid_t pid) {
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/status", pid);
    return field(read_file(path), "State")[0] == 'S';
}

ROLE(greet) {
    say("hello from %s", argc ? argv[0] : "nobody");
    return 3;
}

static void run_greet(const char *name) {
    execl(self, "greet", "@greet", name, NULL);
    say("execl: %s", error_name(errno));
}
