// Filters with which programs limit their own calls, as sshd and browsers do.
// limit: 60
#include "random.h"
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <pthread.h>
#include <sys/prctl.h>
#include <ucontext.h>
// wrong in qemu: answers arguments call_place strictest inherited vfork all_threads trap_changes trap kill kill_a_thread wrong_programs which_actions

#ifdef __aarch64__
#define ARCHITECTURE AUDIT_ARCH_AARCH64
#define RESULT(context) ((context)->uc_mcontext.regs[0])
#else
#define ARCHITECTURE AUDIT_ARCH_X86_64
#define RESULT(context) ((context)->uc_mcontext.gregs[REG_RAX])
#endif

typedef struct sock_filter Step;
#define FIELD(name) (offsetof(struct seccomp_data, name))
// Loads a number of 32 bits from the call. `args` have 64, with the lower half first.
#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, FIELD(field))
#define LOAD_HALF(index, half) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, FIELD(args) + 8 * (index) + 4 * (half))
#define ANSWER(value) BPF_STMT(BPF_RET | BPF_K, value)
#define UNLESS_EQUAL(value, skip) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, value, 0, skip)
// Only the call `getppid` goes on to the next step.
#define FOR_GETPPID LOAD(nr), UNLESS_EQUAL(SYS_getppid, 1), BPF_STMT(BPF_JMP | BPF_JA, 1), ANSWER(SECCOMP_RET_ALLOW)

// The older function, which cannot take flags.
static long set_filter(const Step *steps, int count) {
    struct sock_fprog program = {count, (Step *)steps};
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

static long add_filter(unsigned flags, const Step *steps, int count) {
    struct sock_fprog program = {count, (Step *)steps};
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, flags, &program);
}

#define FILTER(...) ({ const Step steps[] = {__VA_ARGS__}; set_filter(steps, COUNT(steps)); })
#define FILTER_WITH(flags, ...) ({ const Step steps[] = {__VA_ARGS__}; add_filter(flags, steps, COUNT(steps)); })

static void no_new_privileges(void) {
    MUST(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
}

// Nobody gets rid of a filter, so every test has a process of its own.
#define ALONE(...) do { fflush(stdout); \
    say("%s", outcome(FORK(no_new_privileges(); __VA_ARGS__))); } while (0)

static long refused_call(void) {
    return syscall(SYS_getppid);
}

TEST(needs_a_promise) {
    // Not even root may do it, because Docker takes away the right for that.
    say("%s", outcome(FORK(SHOW(FILTER(ANSWER(SECCOMP_RET_ALLOW))))));
}

TEST(answers) {
    ALONE({
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | EDOM)));
        SHOW(refused_call());
        SHOW(getpid() > 0);
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | 0)));
        // The newer filter runs first, and wins against others that are as strict.
        SHOW(refused_call());
    });
    // The largest error is 4095.
    ALONE({
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | 0xffff)));
        SHOW(refused_call());
    });
    ALONE({
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_LOG)));
        SHOW(refused_call() == getppid());
        // Nobody traces the process.
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_TRACE | 7)));
        SHOW(refused_call());
    });
}

static long with_arguments(long a, long b, long c, long d, long e, long f) {
    return syscall(SYS_getppid, a, b, c, d, e, f);
}

TEST(arguments) {
    // The filter returns one half of an argument, and those have 12 bits here.
    for (int index = 0; index < 6; index++) {
        for (int half = 0; half < 2; half++) {
            const Step steps[] = {
                FOR_GETPPID, LOAD_HALF(index, half),
                BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xfff), BPF_STMT(BPF_ALU | BPF_OR | BPF_K, SECCOMP_RET_ERRNO),
                BPF_STMT(BPF_RET | BPF_A, 0),
            };
            pid_t child = FORK({
                no_new_privileges();
                MUST(set_filter(steps, COUNT(steps)));
                with_arguments(0x76500000123, 0x76600000124, 0x76700000125, 0x76800000126, 0x76900000127, 0x76a00000128);
                say("argument %d, half %d: %#x", index, half, errno);
            });
            outcome(child);
        }
    }
    ALONE({
        MUST(FILTER(FOR_GETPPID, LOAD(arch), UNLESS_EQUAL(ARCHITECTURE, 1), ANSWER(SECCOMP_RET_ERRNO | 100), ANSWER(SECCOMP_RET_ERRNO | 101)));
        SHOW(refused_call());
    });
}

#ifdef __aarch64__
#define CALL_HERE(number, first, after) ({ \
    register long x8 __asm__("x8") = number; register long x0 __asm__("x0") = first; \
    __asm__ volatile("svc #0\n1: adr %1, 1b" : "+r"(x0), "=&r"(after) : "r"(x8) : "memory"); x0; })
#else
#define CALL_HERE(number, first, after) ({ \
    long rax = number; \
    __asm__ volatile("syscall\n1: leaq 1b(%%rip), %1" : "+a"(rax), "=&r"(after) : "D"(first) : "rcx", "r11", "memory"); rax; })
#endif

__attribute__((noinline)) static long call_at(uintptr_t *after) {
    uintptr_t place;
    long result = CALL_HERE(SYS_getppid, 0, place);
    *after = place;
    return result;
}

// A filter sees the address behind the instruction.
TEST(call_place) {
    for (int off = 0; off < 2; off++) {
        ALONE({
            uintptr_t after = 0;
            call_at(&after);
            MUST(FILTER(FOR_GETPPID, BPF_STMT(BPF_LD | BPF_W | BPF_ABS, FIELD(instruction_pointer)),
                UNLESS_EQUAL((uint32_t)after + off, 3), BPF_STMT(BPF_LD | BPF_W | BPF_ABS, FIELD(instruction_pointer) + 4),
                UNLESS_EQUAL((uint32_t)(after >> 32), 1), ANSWER(SECCOMP_RET_ERRNO | 100), ANSWER(SECCOMP_RET_ERRNO | 101)));
            say("%d bytes off: %ld", off, call_at(&after));
        });
    }
}

// Whatever comes first, the strictest answer counts. Each one here is stricter than the next.
TEST(strictest) {
    static const struct { const char *name; uint32_t answer; } answers[] = {
        {"kill the process", SECCOMP_RET_KILL_PROCESS}, {"kill the thread", SECCOMP_RET_KILL_THREAD},
        {"trap", SECCOMP_RET_TRAP}, {"error", SECCOMP_RET_ERRNO | 33}, {"trace", SECCOMP_RET_TRACE},
        {"log", SECCOMP_RET_LOG}, {"allow", SECCOMP_RET_ALLOW}, {"unknown", 0x12340000},
        {"unknown, but late", 0x7ffe0000},
    };
    for (int i = 0; i < 2 * (COUNT(answers) - 1); i++) {
        const int one = i / 2 + i % 2, other = i / 2 + !(i % 2);
        const Step first[] = {FOR_GETPPID, ANSWER(answers[one].answer)};
        const Step second[] = {FOR_GETPPID, ANSWER(answers[other].answer)};
        pid_t child = FORK({
            no_new_privileges();
            MUST(set_filter(first, COUNT(first)));
            MUST(set_filter(second, COUNT(second)));
            errno = 0;
            long value = refused_call();
            _exit(value > 0 ? 1 : errno);
        });
        say("%s, then %s: %s", answers[one].name, answers[other].name, outcome(child));
    }
}

// The number in /proc/self/status. Docker has a filter of its own.
static int own_filters(void) {
    static int before = -1;
    const char *line = strstr(read_file("/proc/self/status"), "Seccomp_filters:");
    int count = line ? atoi(line + strlen("Seccomp_filters:")) : 0;
    if (before == -1) before = count;
    return count - before;
}

static void *in_a_thread(void *unused) {
    say("a new thread: %s", result(refused_call()));
    return unused;
}

ROLE(filtered) {
    say("a new program: %s", result(refused_call()));
    return 0;
}

TEST(inherited) {
    own_filters();
    ALONE({
        say("filters: %d", own_filters());
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | EDOM)));
        MUST(FILTER(ANSWER(SECCOMP_RET_ALLOW)));
        say("filters: %d", own_filters());
        pthread_t thread;
        pthread_create(&thread, NULL, in_a_thread, NULL);
        pthread_join(thread, NULL);
        outcome(FORK({
            say("a child: %s", result(refused_call()));
            MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | EXDEV)));
            say("with a filter of its own: %s, filters: %d", result(refused_call()), own_filters());
        }));
        say("the parent: %s, filters: %d", result(refused_call()), own_filters());
        fflush(stdout);
        outcome(FORK(execl(self, self, "@filtered", NULL)));
        // Only this one has the filter, not the thread that has made it.
        say("mode %d", prctl(PR_GET_SECCOMP));
    });
}

// The child runs in the memory of its parent, but the filter is only for the child.
TEST(vfork) {
    ALONE({
        static volatile long in_child;
        static volatile int error;
        pid_t child = vfork();
        if (child == 0) {
            FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | EDOM));
            in_child = refused_call();
            error = errno;
            _exit(3);
        }
        say("in the child: %ld %s, %s", in_child, error_name(error), outcome(child));
        SHOW(refused_call() == getppid());
        child = vfork();
        if (child == 0) {
            FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | EDOM));
            execl(self, self, "@filtered", NULL);
            _exit(9);
        }
        say("%s", outcome(child));
        SHOW(refused_call() == getppid());
    });
}

static Gate begin, end;
static volatile pid_t other_tid;

static void *other_thread(void *filter) {
    other_tid = syscall(SYS_gettid);
    if (filter) MUST(FILTER(ANSWER(SECCOMP_RET_ALLOW)));
    give(end);
    await(begin);
    say("the other thread: %s", result(refused_call()));
    return NULL;
}

TEST(all_threads) {
    for (int has_other = 0; has_other < 2; has_other++) {
        say("the other thread has a filter of its own: %d", has_other);
        ALONE({
            pthread_t thread;
            begin = gate();
            end = gate();
            pthread_create(&thread, NULL, other_thread, has_other ? &begin : NULL);
            await(end);
            long found = FILTER_WITH(SECCOMP_FILTER_FLAG_TSYNC, FOR_GETPPID, ANSWER(SECCOMP_RET_ERRNO | EDOM));
            say("%s", found == other_tid ? "that thread" : result(found));
            SHOW(FILTER_WITH(SECCOMP_FILTER_FLAG_TSYNC | SECCOMP_FILTER_FLAG_TSYNC_ESRCH, FOR_GETPPID,
                ANSWER(SECCOMP_RET_ERRNO | EXDEV)));
            say("this thread: %s", refused_call() == getppid() ? "allowed" : result(refused_call()));
            give(begin);
            pthread_join(thread, NULL);
        });
    }
}

static volatile uintptr_t trap_address;
static volatile int changes_result;

static void on_trap(int signal, siginfo_t *info, void *context) {
    trap_address = (uintptr_t)info->si_call_addr;
    say("%s, code %d, error %d, call %s, architecture %s, result %s", signal_name(signal), info->si_code, info->si_errno,
        info->si_syscall == SYS_getppid ? "getppid" : "another one", info->si_arch == ARCHITECTURE ? "right" : "wrong",
        RESULT((ucontext_t *)context) == (changes_result == 2 ? SYS_getppid : 4321) ? "as before" : "changed");
    if (changes_result == 1) RESULT((ucontext_t *)context) = -EDOM;
}

static void handle_traps(void) {
    struct sigaction action = {.sa_sigaction = on_trap, .sa_flags = SA_SIGINFO};
    MUST(sigaction(SIGSYS, &action, NULL));
}

#ifdef __aarch64__
enum { BEFORE = 0 };
#else
enum { BEFORE = 2 };
#endif

// The call does not happen, and the program goes on behind it, with what the handler wants.
TEST(trap) {
    ALONE({
        handle_traps();
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_TRAP | 0xabcd)));
        uintptr_t after = 0;
        changes_result = BEFORE;
        long value = CALL_HERE(SYS_getppid, 4321L, after);
        say("result %s, the right address: %d", value == (BEFORE ? SYS_getppid : 4321) ? "as before" : "changed", trap_address == after);
    });
}

TEST(trap_changes) {
    ALONE({
        handle_traps();
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_TRAP)));
        uintptr_t after = 0;
        changes_result = 1;
#ifdef __aarch64__
        say("result %ld", CALL_HERE(SYS_getppid, 4321L, after));
#else
        say("result %ld", CALL_HERE(SYS_getppid, 0L, after));
#endif
        signal(SIGSYS, SIG_IGN);
        // It cannot be ignored.
        CALL_HERE(SYS_getppid, 4321L, after);
        say("not reached");
    });
    ALONE({
        handle_traps();
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_TRAP)));
        sigset_t set;
        sigemptyset(&set);
        sigaddset(&set, SIGSYS);
        sigprocmask(SIG_BLOCK, &set, NULL);
        refused_call();
        say("not reached");
    });
}

TEST(kill) {
    static const uint32_t answers[] = {SECCOMP_RET_KILL_PROCESS, SECCOMP_RET_KILL_THREAD, 0x7f000000, 0x80010000};
    for (int i = 0; i < COUNT(answers); i++) {
        const Step steps[] = {FOR_GETPPID, ANSWER(answers[i])};
        ALONE({
            handle_traps();
            MUST(set_filter(steps, COUNT(steps)));
            refused_call();
            say("not reached");
        });
    }
}

static void *killed(void *unused) {
    refused_call();
    say("not reached");
    return unused;
}

static int thread_count(void) {
    return atoi(strstr(read_file("/proc/self/status"), "Threads:") + strlen("Threads:"));
}

TEST(kill_a_thread) {
    ALONE({
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_KILL_THREAD)));
        for (int i = 0; i < 3; i++) {
            pthread_t thread;
            pthread_create(&thread, NULL, killed, NULL);
            say("only this one is left: %d", SOON(thread_count() == 1));
        }
        refused_call();
        say("not reached");
    });
    ALONE({
        MUST(FILTER(FOR_GETPPID, ANSWER(SECCOMP_RET_KILL_PROCESS)));
        pthread_t thread;
        pthread_create(&thread, NULL, killed, NULL);
        SOON(false);
        say("not reached");
    });
}

TEST(wrong_programs) {
    enum { PLENTY = 5000 };
    static Step many[PLENTY];
    for (int i = 0; i < PLENTY; i++) many[i] = (Step)ANSWER(SECCOMP_RET_ALLOW);
#define TRY(...) say("%s: %s", #__VA_ARGS__, result(FILTER(__VA_ARGS__, ANSWER(SECCOMP_RET_ALLOW))))
    ALONE({
        SHOW(set_filter(many, 0));
        SHOW(set_filter(many, 4097));
        SHOW(set_filter(NULL, 1));
        SHOW(set_filter((Step *)8, 1));
        SHOW(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, NULL));
        SHOW(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, 8));
        SHOW(prctl(PR_SET_SECCOMP, 7, many));
        SHOW(prctl(PR_SET_SECCOMP, SECCOMP_MODE_STRICT));
        SHOW(FILTER(BPF_STMT(BPF_LD | BPF_IMM, 1)));
        SHOW(FILTER(BPF_STMT(BPF_RET | BPF_X, 1)));
        TRY(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, 1));
        TRY(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, 60));
        TRY(BPF_STMT(BPF_LD | BPF_W | BPF_ABS, 64));
        TRY(BPF_STMT(BPF_LD | BPF_H | BPF_ABS, 0));
        TRY(BPF_STMT(BPF_LD | BPF_W | BPF_IND, 0));
        TRY(BPF_STMT(BPF_LD | BPF_W | BPF_LEN, 0));
        TRY(BPF_STMT(BPF_LDX | BPF_W | BPF_LEN, 0));
        TRY(BPF_STMT(BPF_LDX | BPF_B | BPF_MSH, 0));
        TRY(BPF_STMT(BPF_ST, 15), BPF_STMT(BPF_LD | BPF_MEM, 15));
        TRY(BPF_STMT(BPF_ST, 16));
        TRY(BPF_STMT(BPF_LD | BPF_MEM, 0));
        TRY(BPF_STMT(BPF_STX, 3), BPF_STMT(BPF_LDX | BPF_MEM, 4));
        TRY(BPF_STMT(BPF_ALU | BPF_DIV | BPF_K, 0));
        TRY(BPF_STMT(BPF_ALU | BPF_DIV | BPF_X, 0));
        TRY(BPF_STMT(BPF_ALU | BPF_MOD | BPF_K, 3));
        TRY(BPF_STMT(BPF_ALU | BPF_LSH | BPF_K, 31));
        TRY(BPF_STMT(BPF_ALU | BPF_LSH | BPF_K, 32));
        TRY(BPF_STMT(BPF_ALU | BPF_RSH | BPF_K, 32));
        TRY(BPF_STMT(BPF_ALU | BPF_NEG, 0));
        TRY(BPF_STMT(BPF_JMP | BPF_JA, 0));
        TRY(BPF_STMT(BPF_JMP | BPF_JA, 1));
        TRY(BPF_STMT(BPF_JMP | BPF_JA, -1));
        TRY(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 1));
        TRY(BPF_JUMP(BPF_JMP | BPF_JSET | BPF_X, 0, 0, 0));
        // Only one of two ways writes the word.
        TRY(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 1), BPF_STMT(BPF_ST, 2), BPF_STMT(BPF_LD | BPF_MEM, 2));
        TRY(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 2), BPF_STMT(BPF_ST, 2), BPF_STMT(BPF_JMP | BPF_JA, 1),
            BPF_STMT(BPF_ST, 2), BPF_STMT(BPF_LD | BPF_MEM, 2));
        TRY({0xffff, 0, 0, 0});
    });
    ALONE({
        // All together may have 32768 steps. Linux counts them after it has translated them.
        int large = 0, small = 0;
        while (set_filter(many, 4096) == 0) large++;
        say("3 to 7 large ones: %d, then %s", large >= 3 && large <= 7, error_name(errno));
        while (set_filter(many, 1) == 0) small++;
        say("hundreds of small ones: %d, then %s", small > 200 && small < 1000, error_name(errno));
        SHOW(getpid() > 0);
        say("the child: %s", outcome(FORK(CHECK(getpid() > 0))));
    });
}

TEST(which_actions) {
    static const uint32_t actions[] = {SECCOMP_RET_KILL_PROCESS, SECCOMP_RET_KILL_THREAD, SECCOMP_RET_TRAP, SECCOMP_RET_ERRNO,
        SECCOMP_RET_TRACE, SECCOMP_RET_LOG, SECCOMP_RET_ALLOW, 0x12340000, SECCOMP_RET_ERRNO | 1};
    for (int i = 0; i < COUNT(actions); i++) {
        say("%#x: %s", actions[i], result(syscall(SYS_seccomp, SECCOMP_GET_ACTION_AVAIL, 0, &actions[i])));
    }
    SHOW(syscall(SYS_seccomp, SECCOMP_GET_ACTION_AVAIL, 1, &actions[0]));
    SHOW(syscall(SYS_seccomp, SECCOMP_GET_ACTION_AVAIL, 0, NULL));
    SHOW(syscall(SYS_seccomp, 99, 0, NULL));
    SHOW(syscall(SYS_seccomp, SECCOMP_SET_MODE_STRICT, 0, NULL));
    // libseccomp asks this way which flags there are. The answer for one that is known is EFAULT.
    static const unsigned flags[] = {0, SECCOMP_FILTER_FLAG_TSYNC, SECCOMP_FILTER_FLAG_LOG, SECCOMP_FILTER_FLAG_SPEC_ALLOW,
        SECCOMP_FILTER_FLAG_TSYNC_ESRCH, 1 << 20};
    for (int i = 0; i < COUNT(flags); i++) {
        say("flag %#x: %s", flags[i], result(syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, flags[i], NULL)));
    }
}

// --- Random programs --------------------------------------------------------------------

static uint32_t random_number(void) {
    switch (pick(4)) {
        case 0: return pick(40);
        case 1: return 1u << pick(32);
        case 2: return ~pick(1000);
        default: return pick(1 << 16) << 16 | pick(1 << 16);
    }
}

// Mostly right ones, because a wrong one ends the whole program's chance.
static Step random_step(int left, bool may_be_wrong) {
    static const uint16_t calculations[] = {BPF_ADD, BPF_SUB, BPF_MUL, BPF_DIV, BPF_OR, BPF_AND, BPF_LSH, BPF_RSH, BPF_XOR};
    static const uint16_t comparisons[] = {BPF_JEQ, BPF_JGT, BPF_JGE, BPF_JSET};
    uint16_t source = pick(2) ? BPF_X : BPF_K;
    uint32_t number = random_number();
    int reach = left > 1 ? left - 1 : 1;
    if (may_be_wrong && pick(30) == 0) return (Step){pick(256), pick(4), pick(4), number};
    switch (pick(12)) {
        case 0: return (Step)BPF_STMT(BPF_LD | BPF_IMM, number);
        case 1: return (Step)BPF_STMT(BPF_LDX | BPF_IMM, number);
        case 2: return (Step)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, 16 + 4 * pick(12));
        case 3: return (Step)BPF_STMT(pick(2) ? BPF_ST : BPF_STX, pick(4));
        case 4: return (Step)BPF_STMT((pick(2) ? BPF_LD : BPF_LDX) | BPF_MEM, pick(4));
        case 5: return (Step)BPF_STMT(BPF_MISC | (pick(2) ? BPF_TAX : BPF_TXA), 0);
        case 6: return (Step)BPF_JUMP(BPF_JMP | comparisons[pick(4)] | source, number, pick(reach), pick(reach));
        case 7: return pick(3) ? (Step)BPF_STMT(BPF_ALU | BPF_NEG, 0) : (Step)BPF_STMT(BPF_JMP | BPF_JA, pick(reach));
        default: {
            uint16_t what = calculations[pick(COUNT(calculations))];
            // X could be 0, and that would end the process.
            if (what == BPF_DIV) source = BPF_K, number |= 1;
            if (source == BPF_K && (what == BPF_LSH || what == BPF_RSH)) number &= 31;
            return (Step)BPF_STMT(BPF_ALU | what | source, number);
        }
    }
}

// All in one process: the newest filter answers, and the others only say other errors.
static void random_filters(int steps) {
    enum { LONGEST = 24, PER_PROCESS = 50 };
    for (int done = 0; done < steps; done += PER_PROCESS) {
        int results[2];
        MUST(pipe2(results, O_CLOEXEC));
        pid_t child = FORK({
            no_new_privileges();
            for (int i = 0; i < PER_PROCESS; i++) {
                Step program[LONGEST + 20] = {FOR_GETPPID};
                int count = 4;
                // The four words have values, so that most programs may read them.
                for (int word = 0; word < 4; word++) program[count++] = (Step)BPF_STMT(BPF_ST, word);
                int length = 1 + pick(LONGEST);
                for (int left = length; left > 0; left--) program[count++] = random_step(left, i % 2);
                // 12 bits of the result, one after the other.
                program[count++] = (Step)BPF_STMT(BPF_ALU | BPF_RSH | BPF_K, 4 * pick(6));
                program[count++] = (Step)BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xfff);
                program[count++] = (Step)BPF_STMT(BPF_ALU | BPF_OR | BPF_K, SECCOMP_RET_ERRNO);
                program[count++] = (Step)BPF_STMT(BPF_RET | BPF_A, 0);
                long arguments[6];
                for (int j = 0; j < 6; j++) arguments[j] = (long)((uint64_t)random_number() << 32 | random_number());
                errno = 0;
                set_filter(program, count);
                write(results[1], &errno, sizeof errno);
                errno = 0;
                with_arguments(arguments[0], arguments[1], arguments[2], arguments[3], arguments[4], arguments[5]);
                write(results[1], &errno, sizeof errno);
            }
        });
        close(results[1]);
        int number;
        for (int i = 0; read(results[0], &number, sizeof number) == sizeof number; i++) step("%d: %d", i, number);
        close(results[0]);
        step("%s", outcome(child));
        // The child has used the random numbers, and not this process.
        for (int i = 0; i < 100; i++) pick(2);
        block_done();
    }
}

enum { SEEDS = 4, STEPS = 200 };

TEST(random) {
    for (int seed = 0; seed < SEEDS; seed++) run_seed(seed, STEPS, random_filters);
}

// @trace TEST SEED
ROLE(trace) {
    tracing = true;
    run_seed(atoi(argv[1]), STEPS, random_filters);
    return 0;
}
