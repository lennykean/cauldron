// Handlers for signals, blocking them and waiting for them.
// What signals do without a handler, and who gets them: signal_actions.c.
#include "signals.h"
#include <pthread.h>

static void say_signal(int number) { say("  handler: %s", signal_name(number)); }

TEST(handler) {
    say("%s", signal(SIGUSR1, say_signal) == SIG_DFL ? "it had the default action" : "?");
    say("kill returns after the handler:");
    kill(getpid(), SIGUSR1);
    say("raise too:");
    raise(SIGUSR1);
    say("%s", signal(SIGUSR1, SIG_DFL) == say_signal ? "signal returns the old handler" : "?");
}

static void say_info(int number, siginfo_t *info, UNUSED void *context) {
    say("  %s: %s, number %d", signal_name(number), code_name(number, info->si_code), info->si_signo == number);
}

static void say_sender(int number, siginfo_t *info, void *context) {
    say_info(number, info, context);
    say("  from this process %d, user %d", info->si_pid == getpid(), info->si_uid);
}

static void say_value(int number, siginfo_t *info, void *context) {
    say_sender(number, info, context);
    say("  value %d", info->si_value.sival_int);
}

static volatile pid_t child;
static volatile sig_atomic_t handled;
static void say_child(int number, siginfo_t *info, void *context) {
    say_info(number, info, context);
    say("  from the child %d, user %d, status %d", info->si_pid == child, info->si_uid, info->si_status);
    handled++;
}

static void count(UNUSED int number) { handled++; }

TEST(info_from_kill) {
    handle(SIGUSR1, say_sender, 0);
    kill(getpid(), SIGUSR1);
    say("tgkill:");
    syscall(SYS_tgkill, getpid(), gettid(), SIGUSR1);
    signal(SIGUSR1, SIG_DFL);
}

TEST(info_from_sigqueue) {
    handle(SIGUSR1, say_value, 0);
    handle(SIGRTMIN, say_value, 0);
    SHOW(sigqueue(getpid(), SIGUSR1, (union sigval){.sival_int = 42}));
    SHOW(sigqueue(getpid(), SIGRTMIN, (union sigval){.sival_int = -1}));
    signal(SIGUSR1, SIG_DFL);
    signal(SIGRTMIN, SIG_DFL);
}

TEST(info_from_child) {
    handle(SIGCHLD, say_child, 0);
    int codes[] = {5, -1};
    for (int i = 0; i < 2; i++) {
        handled = 0;
        block(SIGCHLD);
        child = FORK(codes[i] < 0 ? raise(SIGKILL) : (_exit(codes[i]), 0));
        unblock(SIGCHLD);
        SOON(handled);
        say("%s", outcome(child));
    }
    signal(SIGCHLD, SIG_DFL);
}

static void say_kernel(int number, siginfo_t *info, void *context) {
    say_info(number, info, context);
    handled++;
}

TEST(info_from_alarm) {
    handled = 0;
    handle(SIGALRM, say_kernel, 0);
    struct itimerval soon = {.it_value.tv_usec = 1000};
    MUST(setitimer(ITIMER_REAL, &soon, NULL));
    SOON(handled);
    signal(SIGALRM, SIG_DFL);
}

static void say_blocked(int number) {
    say("  in the handler: %s is blocked %d, SIGUSR2 is blocked %d", signal_name(number), is_blocked(number), is_blocked(SIGUSR2));
}

TEST(blocked_in_the_handler) {
    struct sigaction action = {.sa_handler = say_blocked};
    say("nothing special:");
    sigaction(SIGUSR1, &action, NULL);
    raise(SIGUSR1);
    say("SIGUSR2 in sa_mask:");
    action.sa_mask = only(SIGUSR2);
    sigaction(SIGUSR1, &action, NULL);
    raise(SIGUSR1);
    say("SA_NODEFER:");
    action.sa_flags = SA_NODEFER;
    sigaction(SIGUSR1, &action, NULL);
    raise(SIGUSR1);
    say("after the handler: %d %d", is_blocked(SIGUSR1), is_blocked(SIGUSR2));
    signal(SIGUSR1, SIG_DFL);
}

static int depth;
static void raise_again(int number) {
    int level = ++depth;
    say("  %d starts", level);
    if (level < 3) raise(number);
    say("  %d ends", level);
}

TEST(signal_in_its_own_handler) {
    say("it has to wait:");
    depth = 0;
    signal(SIGUSR1, raise_again);
    raise(SIGUSR1);
    say("SA_NODEFER:");
    depth = 0;
    struct sigaction action = {.sa_handler = raise_again, .sa_flags = SA_NODEFER};
    sigaction(SIGUSR1, &action, NULL);
    raise(SIGUSR1);
    signal(SIGUSR1, SIG_DFL);
}

static void raise_other(int number) {
    say("  %s starts", signal_name(number));
    if (number == SIGUSR1) raise(SIGUSR2);
    if (number == SIGUSR2) raise(SIGHUP);
    say("  %s ends", signal_name(number));
}

TEST(nested) {
    int numbers[] = {SIGUSR1, SIGUSR2, SIGHUP};
    for (int i = 0; i < 3; i++) signal(numbers[i], raise_other);
    raise(SIGUSR1);
    for (int i = 0; i < 3; i++) signal(numbers[i], SIG_DFL);
}

static void say_reset(int number) {
    struct sigaction action;
    sigaction(number, NULL, &action);
    say("  in the handler, the action is the default: %d", action.sa_handler == SIG_DFL);
}

TEST(reset) {
    pid_t child = FORK(
        struct sigaction action = {.sa_handler = say_reset, .sa_flags = SA_RESETHAND};
        sigaction(SIGUSR1, &action, NULL);
        raise(SIGUSR1);
        say("the second time:");
        raise(SIGUSR1);
    );
    say("%s", outcome(child));
}

TEST(old_action) {
    struct sigaction action = {.sa_handler = say_signal, .sa_flags = SA_RESTART | SA_NODEFER, .sa_mask = only(SIGHUP)}, old;
    sigaction(SIGUSR1, &action, NULL);
    sigaction(SIGUSR1, NULL, &old);
    say("handler %d, SA_RESTART %d, SA_NODEFER %d, SA_SIGINFO %d, SIGHUP %d, SIGINT %d", old.sa_handler == say_signal,
        !!(old.sa_flags & SA_RESTART), !!(old.sa_flags & SA_NODEFER), !!(old.sa_flags & SA_SIGINFO),
        sigismember(&old.sa_mask, SIGHUP), sigismember(&old.sa_mask, SIGINT));
    signal(SIGUSR1, SIG_DFL);
}

TEST(errors) {
    struct sigaction action = {.sa_handler = say_signal};
    SHOW(sigaction(SIGKILL, &action, NULL));
    SHOW(sigaction(SIGSTOP, &action, NULL));
    SHOW(sigaction(0, &action, NULL));
    SHOW(sigaction(65, &action, NULL));
    SHOW(sigprocmask(77, &action.sa_mask, NULL));
    SHOW(raise(65));
    sigset_t all, before;
    sigfillset(&all);
    SHOW(sigprocmask(SIG_BLOCK, &all, &before));
    say("everything is blocked, SIGTERM %d, but SIGKILL %d and SIGSTOP %d", is_blocked(SIGTERM), is_blocked(SIGKILL), is_blocked(SIGSTOP));
    sigprocmask(SIG_SETMASK, &before, NULL);
}

TEST(pending) {
    signal(SIGUSR1, say_signal);
    block(SIGUSR1);
    say("blocked: pending %d", is_pending(SIGUSR1));
    for (int i = 0; i < 3; i++) kill(getpid(), SIGUSR1);
    say("sent three times: pending %d", is_pending(SIGUSR1));
    unblock(SIGUSR1);
    say("it came once: pending %d", is_pending(SIGUSR1));
    signal(SIGUSR1, SIG_DFL);
}

static void say_queued(int number, siginfo_t *info, UNUSED void *context) {
    say("  %s with %d", signal_name(number), info->si_value.sival_int);
}

static void block_all_in_handler(int number, Handler *handler) {
    struct sigaction action = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO};
    sigfillset(&action.sa_mask);
    MUST(sigaction(number, &action, NULL));
}

// Every single one of these signals arrives, the lowest number first.
TEST(realtime_signals) {
    int numbers[] = {SIGRTMIN + 2, SIGRTMIN + 1, SIGRTMIN + 3};
    sigset_t set, before;
    sigemptyset(&set);
    for (int i = 0; i < 3; i++) {
        block_all_in_handler(numbers[i], say_queued);
        sigaddset(&set, numbers[i]);
    }
    sigprocmask(SIG_BLOCK, &set, &before);
    for (int round = 1; round <= 3; round++) {
        for (int i = 0; i < 3; i++) MUST(sigqueue(getpid(), numbers[i], (union sigval){.sival_int = round * 10 + i}));
    }
    sigprocmask(SIG_SETMASK, &before, NULL);
    for (int i = 0; i < 3; i++) signal(numbers[i], SIG_DFL);
}

static void say_plain(int number, UNUSED siginfo_t *info, UNUSED void *context) { say_signal(number); }

static void unblock_together(void) {
    int numbers[] = {SIGTERM, SIGUSR2, SIGHUP, SIGUSR1};
    sigset_t set, before;
    sigemptyset(&set);
    for (int i = 0; i < 4; i++) sigaddset(&set, numbers[i]);
    sigprocmask(SIG_BLOCK, &set, &before);
    for (int i = 0; i < 4; i++) kill(getpid(), numbers[i]);
    sigprocmask(SIG_SETMASK, &before, NULL);
}

TEST(several_at_once) {
    int numbers[] = {SIGTERM, SIGUSR2, SIGHUP, SIGUSR1};
    say("handlers that block everything:");
    for (int i = 0; i < 4; i++) block_all_in_handler(numbers[i], say_plain);
    unblock_together();
    // Each one interrupts the handler of the one before it, at its first instruction.
    say("handlers that block nothing:");
    for (int i = 0; i < 4; i++) signal(numbers[i], say_signal);
    unblock_together();
    for (int i = 0; i < 4; i++) signal(numbers[i], SIG_DFL);
}

TEST(sigsuspend) {
    signal(SIGUSR1, say_signal);
    signal(SIGUSR2, say_signal);
    block(SIGUSR1);
    sigset_t none;
    sigemptyset(&none);
    kill(getpid(), SIGUSR1);
    say("one is pending:");
    SHOW(sigsuspend(&none));
    say("the old mask is back: %d", is_blocked(SIGUSR1));
    // The signal of somebody else, later or already there.
    pid_t child = FORK(kill(getppid(), SIGUSR1));
    SHOW(sigsuspend(&none));
    say("%s", outcome(child));
    unblock(SIGUSR1);
    signal(SIGUSR1, SIG_DFL);
    signal(SIGUSR2, SIG_DFL);
}

TEST(sigwait) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    sigaddset(&set, SIGRTMIN + 1);
    sigprocmask(SIG_BLOCK, &set, NULL);
    signal(SIGUSR1, say_signal);
    sigqueue(getpid(), SIGRTMIN + 1, (union sigval){.sival_int = 7});
    kill(getpid(), SIGUSR1);
    siginfo_t info;
    int number = sigwaitinfo(&set, &info);
    say("sigwaitinfo: %s, %s, from this process %d", signal_name(number), code_name(number, info.si_code), info.si_pid == getpid());
    number = sigwaitinfo(&set, &info);
    say("sigwaitinfo: %s, %s, value %d", signal_name(number), code_name(number, info.si_code), info.si_value.sival_int);
    say("no handler ran, and nothing is pending: %d %d", is_pending(SIGUSR1), is_pending(SIGRTMIN + 1));
    struct timespec nothing = {0, 0}, moment = {0, 20000000};
    SHOW(sigtimedwait(&set, &info, &nothing));
    int64_t start = now_ms();
    SHOW(sigtimedwait(&set, &info, &moment));
    say("it waited for at least 19 ms: %d", now_ms() - start >= 19);
    // Somebody else sends it later, or has already.
    pid_t child = FORK(sleep_ms(20); kill(getppid(), SIGUSR1));
    MUST(-sigwait(&set, &number));
    say("sigwait: %s", signal_name(number));
    say("%s", outcome(child));
    sigprocmask(SIG_UNBLOCK, &set, NULL);
    signal(SIGUSR1, SIG_DFL);
}

// Small init programs wait like this, without any handler.
TEST(sigwait_for_children) {
    block(SIGCHLD);
    sigset_t set = only(SIGCHLD);
    pid_t child = FORK(_exit(4));
    siginfo_t info;
    int number = sigwaitinfo(&set, &info);
    say("%s: %s, from the child %d, status %d", signal_name(number), code_name(number, info.si_code), info.si_pid == child, info.si_status);
    say("%s", outcome(child));
    unblock(SIGCHLD);
}

TEST(ignored) {
    signal(SIGUSR1, SIG_IGN);
    block(SIGUSR1);
    kill(getpid(), SIGUSR1);
    say("ignored, but blocked: pending %d", is_pending(SIGUSR1));
    signal(SIGUSR1, SIG_IGN);
    say("ignoring it once more removes it: %d", is_pending(SIGUSR1));
    signal(SIGUSR1, say_signal);
    unblock(SIGUSR1);
    say("the handler has not run");
    signal(SIGUSR1, SIG_IGN);
    say("not blocked: %s", result(kill(getpid(), SIGUSR1)));
    signal(SIGUSR1, SIG_DFL);
}

static sigjmp_buf target;
static void jump(UNUSED int number) { siglongjmp(target, 5); }

TEST(jump_out_of_a_handler) {
    signal(SIGUSR1, jump);
    volatile int jumps = 0;
    if (sigsetjmp(target, 1) == 5) jumps++;
    say("jump %d, the signal is blocked %d", jumps, is_blocked(SIGUSR1));
    if (jumps < 2) raise(SIGUSR1);
    while (jumps < 1000) {
        if (sigsetjmp(target, 1) == 0) raise(SIGUSR1);
        else jumps++;
    }
    say("%d jumps", jumps);
    if (sigsetjmp(target, 0) == 0) raise(SIGUSR1);
    say("without the mask, it stays blocked: %d", is_blocked(SIGUSR1));
    unblock(SIGUSR1);
    signal(SIGUSR1, SIG_DFL);
}

static volatile sig_atomic_t collected;
static void collect(UNUSED int number) {
    int error = errno;
    while (waitpid(-1, NULL, WNOHANG) > 0) collected++;
    errno = error;
}

// Several children can end before the handler runs once.
TEST(many_children) {
    collected = 0;
    signal(SIGCHLD, collect);
    for (int i = 0; i < 20; i++) FORK();
    say("the handler has collected all 20: %d", SOON(collected == 20));
    signal(SIGCHLD, SIG_DFL);
}

// A program that lives from its signals: one process asks, the other one answers.
TEST(ping_pong) {
    handled = 0;
    signal(SIGUSR1, count);
    block(SIGUSR1);
    sigset_t none;
    sigemptyset(&none);
    pid_t child = FORK(
        for (int i = 1; i <= 200; i++) {
            while (handled < i) sigsuspend(&none);
            kill(getppid(), SIGUSR1);
        }
    );
    for (int i = 1; i <= 200; i++) {
        kill(child, SIGUSR1);
        while (handled < i) sigsuspend(&none);
    }
    say("%s, %d answers", outcome(child), (int)handled);
    unblock(SIGUSR1);
    signal(SIGUSR1, SIG_DFL);
}
