// Starting programs without a copy of the memory: vfork, clone and posix_spawn.
// QEMU makes a fork of every vfork.
// wrong in qemu: vfork_exit vfork_waits other_threads_go_on signal_for_the_parent error_through_memory spawn_groups spawn_errors spawnp
#include "test.h"
#include <pthread.h>
#include <spawn.h>

// What parent and child write to the same memory, in this order.
static char events[16];
static volatile int event_count;
static void event(char name) { events[event_count++] = name; }

static void clear_events(void) {
    memset(events, 0, sizeof events);
    event_count = 0;
}

TEST(vfork_exit) {
    clear_events();
    pid_t child = vfork();
    if (child == 0) {
        event('c');
        _exit(5);
    }
    say("what the child has written to the memory: <%s>", events);
    say("%s", outcome(child));
}

TEST(vfork_waits) {
    clear_events();
    pid_t child = vfork();
    if (child == 0) {
        event('c');
        sleep_ms(50);
        event('C');
        _exit(0);
    }
    event('p');
    say("the child twice, then the parent: %s", events);
    say("%s", outcome(child));
}

ROLE(wait) {
    say("  the new program runs");
    char byte;
    MUST(read(atoi(argv[0]), &byte, 1));
    say("  it got %c", byte);
    return 6;
}

// After exec, both go on.
TEST(vfork_exec) {
    int ends[2];
    char number[12];
    MUST(pipe(ends));
    snprintf(number, sizeof number, "%d", ends[0]);
    pid_t child = vfork();
    if (child == 0) {
        execl(self, self, "@wait", number, NULL);
        _exit(77);
    }
    MUST(write(ends[1], "x", 1));
    say("%s", outcome(child));
    close(ends[0]);
    close(ends[1]);
}

static void do_nothing(UNUSED int number) {}

// Only the memory is shared.
TEST(vfork_is_a_process) {
    static pid_t parent;
    static int fd;
    parent = getpid();
    fd = MUST(open("/dev/null", O_RDONLY));
    signal(SIGUSR1, do_nothing);
    pid_t child = vfork();
    if (child == 0) {
        say("child: another process %d, the right parent %d", getpid() != parent, getppid() == parent);
        close(fd);
        MUST(chdir("/"));
        umask(0);
        setpgid(0, 0);
        sigset_t all;
        sigfillset(&all);
        sigprocmask(SIG_SETMASK, &all, NULL);
        signal(SIGUSR1, SIG_IGN);
        _exit(0);
    }
    say("%s", outcome(child));
    char folder[PATH_MAX];
    mode_t mask = umask(022);
    sigset_t blocked;
    sigprocmask(SIG_BLOCK, NULL, &blocked);
    say("parent: the file is open %d, in its own folder %d, umask %03o", fcntl(fd, F_GETFD) != -1,
        strcmp(getcwd(folder, sizeof folder), "/") != 0, mask);
    say("parent: in its own group %d, SIGTERM is blocked %d, the handler is there %d", getpgrp() != child,
        sigismember(&blocked, SIGTERM), signal(SIGUSR1, SIG_DFL) == do_nothing);
    close(fd);
}

static int to_child[2];
static void *write_when_started(UNUSED void *nothing) {
    SOON(event_count == 1);
    event('t');
    MUST(write(to_child[1], "x", 1));
    return NULL;
}

// The child waits for something that another thread of the parent does.
TEST(other_threads_go_on) {
    clear_events();
    MUST(pipe(to_child));
    pthread_t thread;
    pthread_create(&thread, NULL, write_when_started, NULL);
    pid_t child = vfork();
    if (child == 0) {
        event('c');
        char byte;
        event(read(to_child[0], &byte, 1) == 1 ? byte : '?');
        _exit(0);
    }
    event('p');
    pthread_join(thread, NULL);
    say("child, thread, child, parent: %s", events);
    say("%s", outcome(child));
    close(to_child[0]);
    close(to_child[1]);
}

static void event_in_handler(UNUSED int number) { event('h'); }

TEST(signal_for_the_parent) {
    clear_events();
    signal(SIGUSR1, event_in_handler);
    pid_t child = vfork();
    if (child == 0) {
        kill(getppid(), SIGUSR1);
        sleep_ms(20);
        event('c');
        _exit(0);
    }
    say("%s", outcome(child));
    say("the handler runs when the child is done: %s", events);
    signal(SIGUSR1, SIG_DFL);
}

// Python and Go learn like this that exec failed: a pipe that a successful exec closes.
static void run_with_pipe(const char *path) {
    static int ends[2], error;
    MUST(pipe2(ends, O_CLOEXEC));
    pid_t child = vfork();
    if (child == 0) {
        execl(path, "sh", "-c", "exit 3", NULL);
        error = errno;
        write(ends[1], &error, sizeof error);
        _exit(127);
    }
    close(ends[1]);
    int told = 0;
    ssize_t got = read(ends[0], &told, sizeof told);
    say("%s: %zd bytes, %s", path, got, error_name(told));
    say("%s", outcome(child));
    close(ends[0]);
}

TEST(error_through_a_pipe) {
    run_with_pipe("/bin/sh");
    run_with_pipe("/missing/program");
    run_with_pipe("/tmp");
}

// This is how the C library does it in posix_spawn: with a stack of its own, and all signals blocked.
struct Start { const char *path; int error; sigset_t before; };
static int start(void *argument) {
    struct Start *start = argument;
    sigprocmask(SIG_SETMASK, &start->before, NULL);
    execl(start->path, "sh", "-c", "exit 4", NULL);
    start->error = errno;
    _exit(127);
}

static void run_with_clone(const char *path) {
    static _Alignas(16) char stack[65536];
    struct Start arguments = {.path = path};
    sigset_t all;
    sigfillset(&all);
    sigprocmask(SIG_BLOCK, &all, &arguments.before);
    pid_t child = MUST(clone(start, stack + sizeof stack, CLONE_VM | CLONE_VFORK | SIGCHLD, &arguments));
    sigprocmask(SIG_SETMASK, &arguments.before, NULL);
    say("%s: %s, %s", path, error_name(arguments.error), outcome(child));
}

TEST(error_through_memory) {
    run_with_clone("/bin/sh");
    run_with_clone("/missing/program");
    run_with_clone("/tmp");
}

// Starts a program, and says what went wrong or how it ended.
static void spawn(const char *path, char **arguments, const posix_spawn_file_actions_t *actions, const posix_spawnattr_t *attributes) {
    pid_t child;
    int error = posix_spawn(&child, path, actions, attributes, arguments, environ);
    if (error) say("%s: %s, children: %s", path, error_name(error), result(waitpid(-1, NULL, WNOHANG)));
    else say("%s", outcome(child));
}

#define SPAWN(path, actions, attributes, ...) \
    spawn(path, (char *[]){__VA_ARGS__, NULL}, actions, attributes)

TEST(spawn_simple) {
    SPAWN("/bin/echo", NULL, NULL, "echo", "hello");
    SPAWN("/bin/sh", NULL, NULL, "sh", "-c", "echo hello from the shell; exit 3");
    SPAWN("/bin/sh", NULL, NULL, "sh", "-c", "kill -9 $$");
    pid_t child;
    char *arguments[] = {"sh", "-c", "echo A is $A, HOME is $HOME.", NULL}, *variables[] = {"A=1", NULL};
    MUST(-posix_spawn(&child, "/bin/sh", NULL, NULL, arguments, variables));
    say("%s", outcome(child));
}

TEST(spawn_files) {
    write_file("in", "the input\n");
    int extra = MUST(open("in", O_RDONLY)), other = MUST(open("in", O_RDONLY | O_CLOEXEC));
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_addopen(&actions, 0, "in", O_RDONLY, 0);
    posix_spawn_file_actions_addopen(&actions, 1, "out", O_WRONLY | O_CREAT | O_TRUNC, 0600);
    posix_spawn_file_actions_adddup2(&actions, 1, 2);
    posix_spawn_file_actions_adddup2(&actions, other, 70);
    posix_spawn_file_actions_addclose(&actions, extra);
    char script[200];
    snprintf(script, sizeof script, "cat; echo an error >&2; cat <&70; for fd in %d %d; do "
        "[ -e /proc/self/fd/$fd ] && echo open || echo closed; done", extra, other);
    SPAWN("/bin/sh", &actions, NULL, "sh", "-c", script);
    posix_spawn_file_actions_destroy(&actions);
    say("%.*s", (int)strlen(read_file("out")) - 1, read_file("out"));
    struct stat status;
    MUST(stat("out", &status));
    say("mode %o, the parent's file is still open: %d", status.st_mode & 0777, fcntl(extra, F_GETFD) != -1);
    close(extra);
    close(other);
    unlink("in");
    unlink("out");
}

// Keeps a file open that would be closed.
TEST(spawn_dup2_to_itself) {
    write_file("in", "still open\n");
    int fd = MUST(open("in", O_RDONLY | O_CLOEXEC));
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_adddup2(&actions, fd, fd);
    char script[50];
    snprintf(script, sizeof script, "cat <&%d", fd);
    SPAWN("/bin/sh", &actions, NULL, "sh", "-c", script);
    posix_spawn_file_actions_destroy(&actions);
    say("the parent will still close it: %d", fcntl(fd, F_GETFD) == FD_CLOEXEC);
    close(fd);
    unlink("in");
}

TEST(spawn_folder) {
    mkdir("inside", 0755);
    write_file("inside/file", "in the other folder\n");
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_addchdir_np(&actions, "inside");
    posix_spawn_file_actions_addopen(&actions, 0, "file", O_RDONLY, 0);
    SPAWN("/bin/cat", &actions, NULL, "cat");
    posix_spawn_file_actions_destroy(&actions);
    say("the parent is where it was: %d", access("inside", F_OK) == 0);
    unlink("inside/file");
    rmdir("inside");
}

ROLE(signals) {
    int numbers[] = {SIGUSR1, SIGUSR2, SIGPIPE};
    sigset_t blocked;
    sigprocmask(SIG_BLOCK, NULL, &blocked);
    for (int i = 0; i < COUNT(numbers); i++) {
        struct sigaction action;
        sigaction(numbers[i], NULL, &action);
        say("  %s: %s, blocked %d", signal_name(numbers[i]), action.sa_handler == SIG_DFL ? "default" :
            action.sa_handler == SIG_IGN ? "ignored" : "handler", sigismember(&blocked, numbers[i]));
    }
    return 0;
}

TEST(spawn_signals) {
    signal(SIGUSR1, do_nothing);
    signal(SIGUSR2, SIG_IGN);
    signal(SIGPIPE, SIG_IGN);
    say("without attributes:");
    SPAWN(self, NULL, NULL, (char *)self, "@signals");
    posix_spawnattr_t attributes;
    posix_spawnattr_init(&attributes);
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    posix_spawnattr_setsigmask(&attributes, &set);
    sigemptyset(&set);
    sigaddset(&set, SIGPIPE);
    posix_spawnattr_setsigdefault(&attributes, &set);
    say("SIGUSR1 blocked, SIGPIPE back to the default:");
    SPAWN(self, NULL, &attributes, (char *)self, "@signals");
    posix_spawnattr_destroy(&attributes);
    sigprocmask(SIG_BLOCK, NULL, &set);
    say("in the parent, nothing has changed: %d %d", signal(SIGUSR1, SIG_DFL) == do_nothing, !sigismember(&set, SIGUSR1));
    signal(SIGUSR2, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
}

ROLE(group) {
    say("  leads a group %d, leads a session %d, in the group of the parent %d", getpgrp() == getpid(),
        getsid(0) == getpid(), getpgrp() == getpgid(getppid()));
    return 0;
}

TEST(spawn_groups) {
    SPAWN(self, NULL, NULL, (char *)self, "@group");
    posix_spawnattr_t attributes;
    posix_spawnattr_init(&attributes);
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETPGROUP);
    say("a group of its own:");
    SPAWN(self, NULL, &attributes, (char *)self, "@group");
    posix_spawnattr_setpgroup(&attributes, getpgrp());
    say("the group of the parent:");
    SPAWN(self, NULL, &attributes, (char *)self, "@group");
    posix_spawnattr_setpgroup(&attributes, 99999999);
    say("a group that does not exist:");
    SPAWN("/bin/echo", NULL, &attributes, "echo", "it runs");
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSID);
    say("a session of its own:");
    SPAWN(self, NULL, &attributes, (char *)self, "@group");
    posix_spawnattr_destroy(&attributes);
}

TEST(spawn_errors) {
    write_file("text", "not a program");
    SPAWN("missing", NULL, NULL, "x");
    SPAWN("text", NULL, NULL, "x");
    chmod("text", 0755);
    SPAWN("text", NULL, NULL, "x");
    SPAWN("/tmp", NULL, NULL, "x");
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_addclose(&actions, 88);
    say("closing a file that is not open:");
    SPAWN("/bin/echo", &actions, NULL, "echo", "does not matter");
    posix_spawn_file_actions_adddup2(&actions, 88, 1);
    say("copying a file that is not open:");
    SPAWN("/bin/echo", &actions, NULL, "echo", "it runs");
    posix_spawn_file_actions_destroy(&actions);
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_addopen(&actions, 0, "text/inside", O_RDONLY, 0);
    say("opening a file that cannot be there:");
    SPAWN("/bin/echo", &actions, NULL, "echo", "it runs");
    posix_spawn_file_actions_destroy(&actions);
    unlink("text");
}

TEST(spawnp) {
    char *before = strdup(getenv("PATH"));
    char *arguments[] = {"program", "x", NULL};
    pid_t child;
    mkdir("folder", 0755);
    write_file("folder/program", "#!/bin/echo\n");
    chmod("folder/program", 0755);
    say("%s", error_name(posix_spawnp(&child, "program", NULL, NULL, arguments, environ)));
    setenv("PATH", "missing:folder", 1);
    MUST(-posix_spawnp(&child, "program", NULL, NULL, arguments, environ));
    say("%s", outcome(child));
    setenv("PATH", before, 1);
    free(before);
    unlink("folder/program");
    rmdir("folder");
}

TEST(pipeline) {
    int first[2], second[2];
    MUST(pipe2(first, O_CLOEXEC));
    MUST(pipe2(second, O_CLOEXEC));
    char *commands[][4] = {{"printf", "pear\\napple\\nfig\\n"}, {"sort"}, {"tr", "a-z", "A-Z"}};
    int in[] = {-1, first[0], second[0]}, out[] = {first[1], second[1], -1};
    pid_t children[3];
    for (int i = 0; i < 3; i++) {
        posix_spawn_file_actions_t actions;
        posix_spawn_file_actions_init(&actions);
        if (in[i] != -1) posix_spawn_file_actions_adddup2(&actions, in[i], 0);
        if (out[i] != -1) posix_spawn_file_actions_adddup2(&actions, out[i], 1);
        MUST(-posix_spawnp(&children[i], commands[i][0], &actions, NULL, commands[i], environ));
        posix_spawn_file_actions_destroy(&actions);
    }
    for (int i = 0; i < 2; i++) close(first[i]), close(second[i]);
    int statuses[3];
    for (int i = 0; i < 3; i++) MUST(waitpid(children[i], &statuses[i], 0));
    for (int i = 0; i < 3; i++) say("%s: %s", commands[i][0], describe(statuses[i]));
}

static void *spawn_often(void *number) {
    long right = 0;
    for (int i = 0; i < 10; i++) {
        char script[20];
        int code = 100 + (long)number * 10 + i, status = 0;
        snprintf(script, sizeof script, "exit %d", code);
        char *arguments[] = {"sh", "-c", script, NULL};
        pid_t child;
        if (posix_spawn(&child, "/bin/sh", NULL, NULL, arguments, environ)) continue;
        if (waitpid(child, &status, 0) == child && WEXITSTATUS(status) == code) right++;
    }
    return (void *)right;
}

TEST(spawn_from_many_threads) {
    pthread_t threads[4];
    long right = 0;
    for (long i = 0; i < 4; i++) pthread_create(&threads[i], NULL, spawn_often, (void *)i);
    for (int i = 0; i < 4; i++) {
        void *result;
        pthread_join(threads[i], &result);
        right += (long)result;
    }
    say("4 threads started 10 programs each: %ld are right", right);
}
