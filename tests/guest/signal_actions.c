// What signals do without a handler, which processes they reach, and stopping and continuing.
// wrong in qemu: default_actions news_about_stopping
#include "signals.h"

enum { NOBODY = 99999999 };

// A child that waits until a signal ends it.
#define WAITING(...) FORK(__VA_ARGS__; for (;;) pause())

// Waits until a child ends or stops.
static const char *state_of(pid_t pid) {
    int status = 0;
    if (waitpid(pid, &status, WUNTRACED | WCONTINUED) == -1) return error_name(errno);
    return describe(status);
}

static void end(pid_t pid) {
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
}

TEST(default_actions) {
    for (int number = 1; number <= SIGSYS; number++) {
        // In a group of its own, because some signals do not stop a group without a shell.
        pid_t child = FORK(setpgid(0, 0); raise(number));
        const char *state = state_of(child);
        say("%s: %s", signal_name(number), state);
        if (!strncmp(state, "stopped", 7)) end(child);
    }
    say("SIGRTMIN: %s", outcome(FORK(raise(SIGRTMIN))));
    int status = 0;
    waitpid(FORK(raise(SIGRTMAX)), &status, 0);
    say("SIGRTMAX: killed by it %d", WIFSIGNALED(status) && WTERMSIG(status) == SIGRTMAX);
}

// Nobody could continue the group of process 1, so Ctrl-Z does not stop it.
TEST(stopping_an_orphaned_group) {
    int numbers[] = {SIGTSTP, SIGTTIN, SIGTTOU, SIGSTOP};
    for (int i = 0; i < COUNT(numbers); i++) {
        pid_t child = FORK(raise(numbers[i]));
        const char *state = state_of(child);
        say("%s: %s", signal_name(numbers[i]), state);
        if (!strncmp(state, "stopped", 7)) end(child);
    }
}

TEST(stop_and_continue) {
    volatile int *counter = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    pid_t child = FORK(for (;;) ++*counter);
    SOON(*counter > 0);
    kill(child, SIGSTOP);
    say("%s", state_of(child));
    int before = *counter;
    sleep_ms(30);
    say("it does nothing now: %d", *counter == before);
    say("the news comes only once: %d", waitpid(child, NULL, WUNTRACED | WNOHANG));
    kill(child, SIGCONT);
    say("%s", state_of(child));
    say("it goes on: %d", SOON(*counter != before));
    kill(child, SIGTERM);
    say("%s", state_of(child));
    munmap((void *)counter, 4096);
}

TEST(stop_with_waitid) {
    pid_t child = WAITING();
    siginfo_t info;
    kill(child, SIGSTOP);
    MUST(waitid(P_PID, child, &info, WSTOPPED | WNOWAIT));
    say("%s with %s", code_name(SIGCHLD, info.si_code), signal_name(info.si_status));
    MUST(waitid(P_PID, child, &info, WSTOPPED));
    say("%s with %s", code_name(SIGCHLD, info.si_code), signal_name(info.si_status));
    kill(child, SIGCONT);
    MUST(waitid(P_PID, child, &info, WCONTINUED));
    say("%s with %s", code_name(SIGCHLD, info.si_code), signal_name(info.si_status));
    end(child);
}

TEST(signals_for_a_stopped_process) {
    pid_t child = WAITING();
    kill(child, SIGSTOP);
    say("%s", state_of(child));
    kill(child, SIGTERM);
    sleep_ms(20);
    say("SIGTERM has to wait: %d", waitpid(child, NULL, WNOHANG));
    kill(child, SIGCONT);
    int status;
    while (waitpid(child, &status, 0) == child && !WIFSIGNALED(status)) {}
    say("%s", describe(status));
    child = WAITING();
    kill(child, SIGSTOP);
    say("%s", state_of(child));
    kill(child, SIGKILL);
    say("SIGKILL does not wait: %s", state_of(child));
}

static volatile sig_atomic_t codes[8], code_count;
static void remember_code(UNUSED int number, siginfo_t *info, UNUSED void *context) { codes[code_count++] = info->si_code; }

TEST(news_about_stopping) {
    for (int flags = 0; flags <= SA_NOCLDSTOP; flags += SA_NOCLDSTOP) {
        code_count = 0;
        handle(SIGCHLD, remember_code, SA_RESTART | flags);
        pid_t child = WAITING();
        // Two signals that nobody has taken yet would become one.
        kill(child, SIGSTOP);
        state_of(child);
        if (!flags) SOON(code_count == 1);
        kill(child, SIGCONT);
        state_of(child);
        if (!flags) SOON(code_count == 2);
        kill(child, SIGTERM);
        state_of(child);
        say("%s:", flags ? "SA_NOCLDSTOP" : "without flags");
        for (int i = 0; i < code_count; i++) say("  %s", code_name(SIGCHLD, codes[i]));
    }
    signal(SIGCHLD, SIG_DFL);
}

static void pause_program(UNUSED int number) {
    say("  handler: puts the terminal back");
    raise(SIGSTOP);
    say("  handler: takes the terminal again");
}
static void say_continued(UNUSED int number) { say("  handler: continued"); }

// What an editor does for Ctrl-Z.
TEST(handler_that_stops) {
    pid_t child = FORK(
        signal(SIGTSTP, pause_program);
        signal(SIGCONT, say_continued);
        raise(SIGTSTP);
        say("  the program goes on");
    );
    say("%s", state_of(child));
    kill(child, SIGCONT);
    int status;
    while (waitpid(child, &status, 0) == child && !WIFEXITED(status)) {}
    say("%s", describe(status));
}

// A shell ends, and one of its jobs is stopped. The kernel wakes it up with SIGHUP and SIGCONT.
TEST(stopped_orphan) {
    int ends[2];
    MUST(pipe(ends));
    pid_t shell = FORK(
        setsid();
        pid_t job = FORK(setpgid(0, 0); raise(SIGSTOP));
        say("the job: %s", state_of(job));
        MUST(write(ends[1], &job, sizeof job));
    );
    pid_t job = 0;
    MUST(read(ends[0], &job, sizeof job));
    say("the shell: %s", outcome(shell));
    int status = 0;
    while (waitpid(job, &status, 0) == job && !WIFSIGNALED(status) && !WIFEXITED(status)) {}
    say("the job: %s", describe(status));
    close(ends[0]);
    close(ends[1]);
}

TEST(kill_group) {
    Gate ready = gate();
    pid_t members[3], outside = WAITING();
    for (int i = 0; i < 3; i++) {
        members[i] = WAITING();
        MUST(setpgid(members[i], members[0]));
    }
    say("%s", result(kill(-members[0], 0)));
    say("%s", result(killpg(members[0], SIGTERM)));
    for (int i = 0; i < 3; i++) say("member: %s", outcome(members[i]));
    say("nobody is left: %s", result(kill(-members[0], SIGTERM)));
    say("the one outside still runs: %d", waitpid(outside, NULL, WNOHANG));
    end(outside);
    pid_t leader = FORK(
        setpgid(0, 0);
        pid_t member = WAITING(give(ready));
        await(ready);
        signal(SIGTERM, SIG_IGN);
        say("kill(0): %s", result(kill(0, SIGTERM)));
        say("member: %s", outcome(member));
        signal(SIGTERM, SIG_DFL);
        kill(0, SIGTERM);
        say("this should not be here");
    );
    say("the sender is a member too: %s", outcome(leader));
    close_gate(ready);
}

TEST(kill_errors) {
    pid_t child = WAITING();
    say("signal 0 only asks: %s", result(kill(child, 0)));
    say("nobody: %s", result(kill(NOBODY, SIGTERM)));
    say("a group that does not exist: %s", result(kill(-NOBODY, SIGTERM)));
    say("signal 65: %s", result(kill(child, 65)));
    say("signal -1: %s", result(kill(child, -1)));
    say("a thread of another process: %s", result(syscall(SYS_tgkill, getpid(), child, 0)));
    say("the right process: %s", result(syscall(SYS_tgkill, child, child, 0)));
    end(child);
}

TEST(permission) {
    pid_t root = WAITING(), child = FORK(
        MUST(setuid(1000));
        pid_t own = WAITING();
        say("process 1: %s, only asking: %s", result(kill(1, SIGTERM)), result(kill(1, 0)));
        say("a process of root: %s", result(kill(root, SIGTERM)));
        say("a process of the same user: %s", result(kill(own, SIGTERM)));
        say("%s", outcome(own));
    );
    say("%s", outcome(child));
    end(root);
}

static void say_signal(int number) { say("  handler: %s", signal_name(number)); }

TEST(broken_pipe) {
    int ends[2];
    MUST(pipe(ends));
    close(ends[0]);
    say("%s", outcome(FORK(write(ends[1], "x", 1); say("this should not be here"))));
    signal(SIGPIPE, SIG_IGN);
    SHOW(write(ends[1], "x", 1));
    signal(SIGPIPE, say_signal);
    SHOW(write(ends[1], "x", 1));
    close(ends[1]);
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, ends));
    close(ends[0]);
    SHOW(send(ends[1], "x", 1, 0));
    SHOW(send(ends[1], "x", 1, MSG_NOSIGNAL));
    close(ends[1]);
    signal(SIGPIPE, SIG_DFL);
    say("%s", describe(system("yes | head -n 1")));
}

static void do_nothing(UNUSED int number) {}

TEST(abort) {
    say("%s", outcome(FORK(abort())));
    say("with a handler: %s", outcome(FORK(signal(SIGABRT, say_signal); abort())));
    say("ignored: %s", outcome(FORK(signal(SIGABRT, SIG_IGN); abort())));
    say("blocked: %s", outcome(FORK(block(SIGABRT); abort())));
}

TEST(kill_always_works) {
    Gate ready = gate();
    pid_t child = WAITING(
        for (int number = 1; number < 65; number++) signal(number, SIG_IGN);
        sigset_t all;
        sigfillset(&all);
        sigprocmask(SIG_BLOCK, &all, NULL);
        give(ready);
    );
    await(ready);
    kill(child, SIGTERM);
    kill(child, SIGQUIT);
    say("it survives SIGTERM and SIGQUIT: %d", waitpid(child, NULL, WNOHANG));
    kill(child, SIGKILL);
    say("%s", outcome(child));
    close_gate(ready);
}

static void exit_9(UNUSED int number) { _exit(9); }

TEST(exit_in_a_handler) {
    Gate ready = gate();
    pid_t child = WAITING(signal(SIGTERM, exit_9); give(ready));
    await(ready);
    kill(child, SIGTERM);
    say("%s", outcome(child));
    close_gate(ready);
}

// Everybody except for process 1 and the sender.
TEST(kill_everybody) {
    say("nobody else is there: %s", result(kill(-1, SIGTERM)));
    Gate ready = gate();
    pid_t children[] = {
        WAITING(give(ready)),
        WAITING(setpgid(0, 0); give(ready)),
        WAITING(setsid(); give(ready)),
        WAITING(signal(SIGTERM, exit_9); give(ready)),
    };
    for (int i = 0; i < COUNT(children); i++) await(ready);
    signal(SIGTERM, do_nothing);
    pid_t sender = FORK(say("%s", result(kill(-1, SIGTERM))); _exit(3));
    say("the sender: %s", outcome(sender));
    for (int i = 0; i < COUNT(children); i++) say("%s", outcome(children[i]));
    signal(SIGTERM, SIG_DFL);
    close_gate(ready);
}
