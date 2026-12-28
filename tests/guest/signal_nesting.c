// Several signals at once: which handler runs first, what is blocked meanwhile, and what
// comes later.
#include "test.h"

static void set(int number, void (*handler)(int), int flags, int blocks) {
    struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
    if (blocks) sigaddset(&action.sa_mask, blocks);
    MUST(sigaction(number, &action, NULL));
}

static void block(int how, int number) {
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, number);
    sigprocmask(how, &mask, NULL);
}

static void show_blocked(const char *when) {
    sigset_t mask;
    sigprocmask(SIG_SETMASK, NULL, &mask);
    say("%s: SIGHUP %d, SIGUSR1 %d, SIGUSR2 %d", when, sigismember(&mask, SIGHUP), sigismember(&mask, SIGUSR1), sigismember(&mask, SIGUSR2));
}

static void defaults(void) {
    for (int number = 1; number < 32; number++) {
        if (number != SIGALRM) signal(number, SIG_DFL);
    }
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
}

static void enter(int number) {
    say("begin %s", signal_name(number));
    show_blocked("inside");
    say("end %s", signal_name(number));
}

TEST(what_is_blocked) {
    set(SIGUSR1, enter, 0, 0);
    raise(SIGUSR1);
    set(SIGUSR1, enter, 0, SIGUSR2);
    raise(SIGUSR1);
    set(SIGUSR1, enter, SA_NODEFER, SIGHUP);
    raise(SIGUSR1);
    show_blocked("after");
    defaults();
}

static void raise_other(int number) {
    say("begin %s", signal_name(number));
    raise(SIGUSR2);
    say("end %s", signal_name(number));
}

TEST(one_in_another) {
    set(SIGUSR1, raise_other, 0, 0);
    set(SIGUSR2, enter, 0, 0);
    raise(SIGUSR1);
    say("now it is blocked");
    set(SIGUSR1, raise_other, 0, SIGUSR2);
    raise(SIGUSR1);
    defaults();
}

static volatile int depth;

static void raise_itself(int number) {
    int own = ++depth;
    say("begin %d", own);
    if (own < 3) raise(number);
    say("end %d", own);
}

TEST(the_same_in_itself) {
    depth = 0;
    set(SIGUSR1, raise_itself, 0, 0);
    raise(SIGUSR1);
    say("with SA_NODEFER");
    depth = 0;
    set(SIGUSR1, raise_itself, SA_NODEFER, 0);
    raise(SIGUSR1);
    defaults();
}

static void mark(int number) {
    say("begin %s", signal_name(number));
    say("end %s", signal_name(number));
}

TEST(several_at_once) {
    sigset_t mask;
    sigfillset(&mask);
    sigprocmask(SIG_SETMASK, &mask, NULL);
    set(SIGHUP, mark, 0, 0);
    set(SIGUSR1, mark, 0, 0);
    set(SIGUSR2, mark, 0, 0);
    raise(SIGUSR2);
    raise(SIGHUP);
    raise(SIGUSR1);
    raise(SIGUSR1);
    sigset_t pending;
    sigpending(&pending);
    say("pending: SIGHUP %d, SIGUSR1 %d, SIGUSR2 %d, SIGTERM %d", sigismember(&pending, SIGHUP), sigismember(&pending, SIGUSR1),
        sigismember(&pending, SIGUSR2), sigismember(&pending, SIGTERM));
    sigemptyset(&mask);
    sigprocmask(SIG_SETMASK, &mask, NULL);
    defaults();
}

static void show_value(int number, siginfo_t *info, void *context UNUSED) {
    say("%s, value %d, code %d, from this process: %d", signal_name(number), info->si_value.sival_int, info->si_code, info->si_pid == getpid());
}

TEST(queued) {
    struct sigaction action = {.sa_sigaction = show_value, .sa_flags = SA_SIGINFO};
    sigfillset(&action.sa_mask);
    MUST(sigaction(SIGRTMIN, &action, NULL));
    MUST(sigaction(SIGRTMIN + 1, &action, NULL));
    MUST(sigaction(SIGUSR1, &action, NULL));
    block(SIG_BLOCK, SIGRTMIN);
    block(SIG_BLOCK, SIGRTMIN + 1);
    block(SIG_BLOCK, SIGUSR1);
    for (int i = 1; i <= 3; i++) {
        MUST(sigqueue(getpid(), SIGRTMIN + 1, (union sigval){.sival_int = 10 + i}));
        MUST(sigqueue(getpid(), SIGRTMIN, (union sigval){.sival_int = i}));
        // Of the ordinary ones, only the first is kept.
        MUST(sigqueue(getpid(), SIGUSR1, (union sigval){.sival_int = 100 + i}));
    }
    // All in one go, so that the order is the kernel's.
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    signal(SIGRTMIN, SIG_DFL);
    signal(SIGRTMIN + 1, SIG_DFL);
    defaults();
}

TEST(only_once) {
    struct sigaction now;
    set(SIGUSR1, mark, SA_RESETHAND, 0);
    raise(SIGUSR1);
    MUST(sigaction(SIGUSR1, NULL, &now));
    say("back to the default: %d", now.sa_handler == SIG_DFL);
    defaults();
}

static sigjmp_buf out;

static void leave(int number) {
    siglongjmp(out, number);
}

TEST(jump_out) {
    set(SIGUSR1, leave, 0, SIGUSR2);
    int got = sigsetjmp(out, 1);
    if (!got) raise(SIGUSR1);
    say("came back with %s", signal_name(got));
    show_blocked("with the mask");
    got = sigsetjmp(out, 0);
    if (!got) raise(SIGUSR1);
    say("came back with %s", signal_name(got));
    show_blocked("without it");
    defaults();
}

static volatile sig_atomic_t ticks;

static void tick(int number UNUSED) {
    ticks++;
}

TEST(in_the_middle_of_computing) {
    // The registers of a loop have to survive any number of signals.
    set(SIGVTALRM, tick, SA_RESTART, 0);
    set(SIGALRM, tick, SA_RESTART, 0);
    ticks = 0;
    struct itimerval timer = {{0, 1000}, {0, 1000}};
    MUST(setitimer(ITIMER_REAL, &timer, NULL));
    uint32_t a = 1, b = 2, c = 3, d = 4;
    double x = 1;
    uint32_t rounds = 0;
    do {
        a = 1, b = 2, c = 3, d = 4, x = 1;
        for (int i = 0; i < 200000; i++) {
            a = a * 1664525 + 1013904223;
            b ^= a >> 3;
            c += b * 5;
            d = d << 7 | d >> 25;
            d ^= c;
            x = x * 1.0000001 + 0.5;
        }
        rounds++;
        if (rounds > 1 && (a != 2838031169u)) break;
    } while (ticks < 30);
    MUST(setitimer(ITIMER_REAL, &(struct itimerval){}, NULL));
    say("%u %u %u %u %.6f", a, b, c, d, x);
    signal(SIGALRM, SIG_DFL);
    defaults();
}

TEST(suspend) {
    set(SIGUSR1, mark, 0, 0);
    block(SIG_BLOCK, SIGUSR1);
    raise(SIGUSR1);
    sigset_t none;
    sigemptyset(&none);
    SHOW(sigsuspend(&none));
    show_blocked("after");
    defaults();
}

TEST(errors) {
    struct sigaction action = {.sa_handler = mark};
    SHOW(sigaction(SIGKILL, &action, NULL));
    SHOW(sigaction(SIGSTOP, &action, NULL));
    SHOW(sigaction(65, &action, NULL));
    SHOW(sigaction(0, &action, NULL));
    SHOW(kill(getpid(), 65));
    SHOW(kill(getpid(), 0));
    SHOW(raise(-1));
    // These cannot be blocked, and nothing says so.
    sigset_t all, now;
    sigfillset(&all);
    SHOW(sigprocmask(SIG_SETMASK, &all, NULL));
    sigprocmask(SIG_SETMASK, NULL, &now);
    say("SIGKILL %d, SIGSTOP %d, SIGTERM %d", sigismember(&now, SIGKILL), sigismember(&now, SIGSTOP), sigismember(&now, SIGTERM));
    defaults();
}
