// Signals with handlers, and starting, replacing and ending programs.
#include "common.h"

#define SHOW(call) printf("%s = %s\n", #call, result(call))

static char *self;
static volatile sig_atomic_t handled, last_signal, last_code, last_status, depth, deepest;
static volatile pid_t last_pid;

static void count(int signal) {
    handled++;
    last_signal = signal;
}

static void explain(int signal, siginfo_t *info, void *context) {
    (void)context;
    handled++;
    last_signal = signal;
    last_code = info->si_code;
    last_pid = info->si_pid;
    last_status = signal == SIGCHLD ? info->si_status : 0;
}

static void set(int signal, void (*handler)(int), int flags) {
    struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
    sigaction(signal, &action, nullptr);
}

static void set_info(int signal, int flags) {
    struct sigaction action = {.sa_sigaction = explain, .sa_flags = flags | SA_SIGINFO};
    sigaction(signal, &action, nullptr);
}

static void pause_for(int milliseconds) {
    struct timespec time = {milliseconds / 1000, milliseconds % 1000 * 1000000};
    while (nanosleep(&time, &time) && errno == EINTR) {}
}

// Starts this program again, in another role.
static pid_t start(const char *role, const char *argument, posix_spawn_file_actions_t *files, posix_spawnattr_t *options) {
    fflush(stdout);
    char *argv[] = {"processes", (char *)role, (char *)argument, nullptr};
    pid_t pid;
    int error = posix_spawn(&pid, self, files, options, argv, environ);
    if (error) printf("posix_spawn: %s\n", error_name(error));
    return error ? -1 : pid;
}

static const char *outcome(pid_t pid) {
    static char text[64];
    int status = 0;
    pid_t ended;
    do ended = waitpid(pid, &status, 0);
    while (ended < 0 && errno == EINTR);
    if (ended != pid) snprintf(text, sizeof text, "waitpid %s", result(ended));
    else if (WIFEXITED(status)) snprintf(text, sizeof text, "exit %d", WEXITSTATUS(status));
    else snprintf(text, sizeof text, "signal %d", WTERMSIG(status));
    return text;
}

static void nest(int signal) {
    if (++depth > deepest) deepest = depth;
    handled++;
    if (signal == SIGUSR1 && handled < 3) raise(SIGUSR1);
    if (signal == SIGUSR1) raise(SIGUSR2);
    depth--;
}

static sigjmp_buf back;

static void jump(int signal) { siglongjmp(back, signal); }

static int be(const char *role, const char *argument) {
    if (!strcmp(role, "exit")) return atoi(argument);
    if (!strcmp(role, "signal-parent")) {
        pause_for(30);
        kill(getppid(), atoi(argument));
        return 0;
    }
    if (!strcmp(role, "write-later")) {
        pause_for(60);
        return write(1, "data", 4) != 4;
    }
    if (!strcmp(role, "print")) {
        printf("printed by %s\n", argument);
        return 0;
    }
    if (!strcmp(role, "signals")) {
        // What a new program inherits.
        sigset_t blocked;
        struct sigaction usr1, usr2;
        sigprocmask(SIG_BLOCK, nullptr, &blocked);
        sigaction(SIGUSR1, nullptr, &usr1);
        sigaction(SIGUSR2, nullptr, &usr2);
        printf("%s: SIGTERM blocked %d, SIGUSR1 ignored %d, SIGUSR2 default %d\n", argument,
            sigismember(&blocked, SIGTERM), usr1.sa_handler == SIG_IGN, usr2.sa_handler == SIG_DFL);
        return 0;
    }
    if (!strcmp(role, "group")) {
        printf("own group %d, own session %d, parent's group %d\n", getpgrp() == getpid(),
            setsid() == -1 && errno == EPERM, getpgrp() == getpgid(getppid()));
        return 0;
    }
    if (!strcmp(role, "exec")) {
        int pid = getpid();
        int kept = dup(1);
        fcntl(kept, F_SETFD, 0);
        int closed = open("/dev/null", O_RDONLY | O_CLOEXEC);
        char numbers[64];
        snprintf(numbers, sizeof numbers, "%d %d %d", pid, kept, closed);
        signal(SIGUSR1, SIG_IGN);
        signal(SIGUSR2, count);
        if (chdir("/tmp")) return 9;
        umask(027);
        execl("/nothing", "nothing", nullptr);
        printf("exec of nothing: %s\n", error_name(errno));
        execl("/tmp", "tmp", nullptr);
        printf("exec of a directory: %s\n", error_name(errno));
        fflush(stdout);
        char *argv[] = {"processes", "after-exec", numbers, nullptr};
        char *env[] = {"ONLY=this", nullptr};
        execve(self, argv, env);
        return 9;
    }
    if (!strcmp(role, "after-exec")) {
        int pid, kept, closed;
        sscanf(argument, "%d %d %d", &pid, &kept, &closed);
        struct sigaction usr1, usr2;
        sigaction(SIGUSR1, nullptr, &usr1);
        sigaction(SIGUSR2, nullptr, &usr2);
        char cwd[100];
        printf("after exec: same process %d, open %d %d, ignored %d, default %d, directory %s, umask %o, %s\n",
            pid == getpid(), fcntl(kept, F_GETFD) >= 0, fcntl(closed, F_GETFD) >= 0, usr1.sa_handler == SIG_IGN,
            usr2.sa_handler == SIG_DFL, getcwd(cwd, sizeof cwd), umask(0), environ[0]);
        return 5;
    }
    if (!strcmp(role, "abort")) abort();
    if (!strcmp(role, "kill-self")) return raise(atoi(argument));
    if (!strcmp(role, "wait")) for (;;) pause();
    return 99;
}

int main(int argc, char **argv) {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    self = argv[0][0] == '/' ? argv[0] : "/bin/processes";
    if (argc > 2) {
        self = "/bin/processes";
        return be(argv[1], argv[2]);
    }
    char text[16] = {0};
    int ends[2];

    puts("-- handlers");
    set(SIGUSR1, count, 0);
    SHOW(raise(SIGUSR1));
    printf("handled %d, signal %d\n", handled, last_signal);
    set_info(SIGUSR1, 0);
    SHOW(kill(getpid(), SIGUSR1));
    printf("handled %d, by kill %d, from this process %d\n", handled, last_code == SI_USER || last_code == SI_TKILL,
        last_pid == getpid());
    set(SIGUSR1, count, SA_RESETHAND);
    raise(SIGUSR1);
    struct sigaction now;
    sigaction(SIGUSR1, nullptr, &now);
    printf("reset %d\n", now.sa_handler == SIG_DFL);
    SHOW(sigaction(SIGKILL, &now, nullptr));
    SHOW(sigaction(0, nullptr, &now));
    SHOW(sigaction(65, nullptr, &now));

    puts("-- blocked signals");
    sigset_t one, before, none, two;
    sigemptyset(&none);
    sigemptyset(&one), sigaddset(&one, SIGUSR1);
    two = one, sigaddset(&two, SIGUSR2);
    set(SIGUSR1, count, 0);
    handled = 0;
    SHOW(sigprocmask(SIG_BLOCK, &one, &before));
    raise(SIGUSR1);
    raise(SIGUSR1);
    printf("while blocked %d\n", handled);
    SHOW(sigprocmask(SIG_SETMASK, &before, nullptr));
    printf("after that %d\n", handled);
    SHOW(sigprocmask(77, &one, nullptr));
    sigprocmask(SIG_BLOCK, &one, nullptr);
    raise(SIGUSR1);
    SHOW(sigsuspend(&none));
    printf("sigsuspend handled %d\n", handled);
    sigprocmask(SIG_BLOCK, nullptr, &before);
    printf("still blocked %d\n", sigismember(&before, SIGUSR1));
    raise(SIGUSR1);
    set(SIGUSR1, SIG_IGN, 0);
    set(SIGUSR1, count, 0);
    sigprocmask(SIG_SETMASK, &none, nullptr);
    printf("ignoring forgets a waiting signal: %d\n", handled);
    // A signal is blocked in its own handler, and so are those in its mask.
    struct sigaction action = {.sa_handler = nest};
    sigaddset(&action.sa_mask, SIGUSR2);
    sigaction(SIGUSR1, &action, nullptr);
    set(SIGUSR2, nest, 0);
    handled = depth = deepest = 0;
    raise(SIGUSR1);
    printf("handled %d, deepest %d\n", handled, deepest);
    action = (struct sigaction){.sa_handler = nest, .sa_flags = SA_NODEFER};
    sigaction(SIGUSR1, &action, nullptr);
    handled = depth = deepest = 0;
    raise(SIGUSR1);
    printf("with SA_NODEFER: handled %d, deepest %d\n", handled, deepest);

    puts("-- jumping out of a handler");
    set(SIGUSR1, jump, 0);
    for (volatile int round = 0; round < 1000; round++) {
        if (!sigsetjmp(back, 1)) {
            raise(SIGUSR1);
            puts("not reached");
        }
    }
    sigprocmask(SIG_BLOCK, nullptr, &before);
    printf("blocked after siglongjmp %d\n", sigismember(&before, SIGUSR1));

    puts("-- signals during a call");
    if (pipe2(ends, O_CLOEXEC)) return 9;
    posix_spawn_file_actions_t files;
    posix_spawn_file_actions_init(&files);
    posix_spawn_file_actions_adddup2(&files, ends[1], 1);
    set(SIGUSR1, count, 0);
    handled = 0;
    pid_t child = start("signal-parent", "10", nullptr, nullptr);
    SHOW(read(ends[0], text, 4));
    printf("handled %d\n", handled);
    outcome(child);
    set(SIGUSR1, count, SA_RESTART);
    child = start("signal-parent", "10", nullptr, nullptr);
    pid_t writer = start("write-later", "", &files, nullptr);
    SHOW(read(ends[0], text, 4));
    printf("with SA_RESTART: handled %d, read %s\n", handled, text);
    outcome(child), outcome(writer);
    child = start("signal-parent", "10", nullptr, nullptr);
    struct timespec time = {2, 0}, left = {0};
    SHOW(nanosleep(&time, &left));
    printf("left %d\n", left.tv_sec == 1);
    outcome(child);
    child = start("signal-parent", "10", nullptr, nullptr);
    struct pollfd item = {.fd = ends[0], .events = POLLIN};
    SHOW(poll(&item, 1, -1));
    outcome(child);
    sigprocmask(SIG_BLOCK, &one, nullptr);
    child = start("signal-parent", "10", nullptr, nullptr);
    pause_for(60);
    handled = 0;
    SHOW(ppoll(&item, 1, nullptr, &none));
    printf("ppoll handled %d\n", handled);
    sigprocmask(SIG_BLOCK, nullptr, &before);
    printf("blocked as before %d\n", sigismember(&before, SIGUSR1));
    time = (struct timespec){0, 0};
    SHOW(ppoll(&item, 1, &time, &none));
    sigprocmask(SIG_SETMASK, &none, nullptr);
    outcome(child);

    puts("-- children");
    set_info(SIGCHLD, SA_RESTART);
    handled = 0;
    child = start("exit", "42", nullptr, nullptr);
    printf("%s\n", outcome(child));
    printf("SIGCHLD %d, exited %d, status %d, from the child %d\n", handled, last_code == CLD_EXITED, last_status,
        last_pid == child);
    child = start("wait", "", nullptr, nullptr);
    kill(child, SIGTERM);
    printf("%s\n", outcome(child));
    printf("killed %d, status %d\n", last_code == CLD_KILLED, last_status);
    set(SIGCHLD, SIG_DFL, 0);
    printf("abort: %s\n", outcome(start("abort", "", nullptr, nullptr)));
    printf("a real-time signal: %s\n", outcome(start("kill-self", "40", nullptr, nullptr)));
    printf("SIGCHLD itself: %s\n", outcome(start("kill-self", "17", nullptr, nullptr)));
    set(SIGCHLD, SIG_IGN, 0);
    child = start("exit", "1", nullptr, nullptr);
    SHOW(waitpid(child, nullptr, 0));
    set(SIGCHLD, SIG_DFL, 0);
    SHOW(waitpid(-1, nullptr, WNOHANG));
    child = start("wait", "", nullptr, nullptr);
    SHOW(waitpid(child, nullptr, WNOHANG));
    SHOW(kill(child, 0));
    kill(child, SIGKILL);
    printf("%s\n", outcome(child));
    SHOW(kill(child, 0));
    SHOW(kill(getpid(), 65));

    puts("-- posix_spawn");
    posix_spawnattr_t options;
    posix_spawnattr_init(&options);
    sigset_t term;
    sigemptyset(&term), sigaddset(&term, SIGTERM);
    set(SIGUSR1, SIG_IGN, 0);
    set(SIGUSR2, count, 0);
    sigprocmask(SIG_BLOCK, &term, nullptr);
    outcome(start("signals", "inherited", nullptr, nullptr));
    posix_spawnattr_setflags(&options, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    posix_spawnattr_setsigmask(&options, &none);
    posix_spawnattr_setsigdefault(&options, &one);
    outcome(start("signals", "changed", nullptr, &options));
    sigprocmask(SIG_SETMASK, &none, nullptr);
    outcome(start("group", "", nullptr, nullptr));
    posix_spawnattr_setflags(&options, POSIX_SPAWN_SETPGROUP);
    outcome(start("group", "", nullptr, &options));
    posix_spawnattr_setflags(&options, POSIX_SPAWN_SETSID);
    outcome(start("group", "", nullptr, &options));
    posix_spawn_file_actions_init(&files);
    posix_spawn_file_actions_addchdir_np(&files, "/tmp");
    posix_spawn_file_actions_addopen(&files, 1, "printed", O_CREAT | O_WRONLY | O_TRUNC, 0644);
    printf("%s\n", outcome(start("print", "a file", &files, nullptr)));
    int fd = open("/tmp/printed", O_RDONLY);
    char output[64] = {0};
    if (read(fd, output, sizeof output - 1) < 0) return 9;
    printf("the file has: %s", output);
    unlink("/tmp/printed");
    posix_spawn_file_actions_addclose(&files, 77);
    posix_spawn_file_actions_adddup2(&files, 78, 1);
    start("exit", "0", &files, nullptr);
    pid_t pid;
    char *arguments[] = {"true", nullptr};
    printf("nothing: %s\n", error_name(posix_spawn(&pid, "/nothing", nullptr, nullptr, arguments, environ)));
    printf("a directory: %s\n", error_name(posix_spawn(&pid, "/tmp", nullptr, nullptr, arguments, environ)));
    printf("not in PATH: %s\n", error_name(posix_spawnp(&pid, "no-such-program", nullptr, nullptr, arguments, environ)));

    puts("-- exec");
    printf("%s\n", outcome(start("exec", "", nullptr, nullptr)));

    puts("-- numbers");
    printf("getppid differs %d, getsid %d\n", getppid() != getpid(), getpgrp() == getpgid(0));
    SHOW(getpgid(9999999));
    SHOW(setpgid(9999999, 0));
    SHOW(setpgid(0, -1));
    child = start("wait", "", nullptr, nullptr);
    SHOW(kill(-child, 0));
    SHOW(setsid() > 0 || errno == EPERM);
    kill(child, SIGKILL);
    outcome(child);
    return 0;
}
