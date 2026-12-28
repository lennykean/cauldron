// Replacing the program with another one: what the new one gets, and what goes wrong.
// Scripts are in exec_scripts.c.
// wrong in qemu: writing_to_a_running_program fexecve from_thread
#include "test.h"
#include <pthread.h>

// Runs a call of exec in a child, which says why if it fails.
#define TRY(call) do { \
    pid_t tried = FORK(call; say("%s: %s", #call, error_name(errno)); _exit(77)); \
    say("%s", outcome(tried)); } while (0)

ROLE(arguments) {
    for (int i = 0; i < argc; i++) say("  <%s>", argv[i]);
    return 5;
}

TEST(simple) {
    TRY(execl("/bin/echo", "echo", "hello", "from echo", NULL));
    TRY(execl("/bin/sh", "sh", "-c", "echo hello from the shell; exit 3", NULL));
    char *arguments[] = {"any name", "@arguments", "one", "", " two\t", NULL};
    TRY(execv(self, arguments));
}

ROLE(environment) {
    for (int i = 0; i < argc; i++) {
        const char *value = getenv(argv[i]);
        say("  %s: %s", argv[i], value ? value : "not set");
    }
    return 0;
}

TEST(environment) {
    pid_t child = FORK(
        clearenv();
        setenv("ONE", "1", 1);
        setenv("TWO", "with = and space", 1);
        setenv("THREE", "3", 1);
        unsetenv("THREE");
        execl(self, self, "@environment", "ONE", "TWO", "THREE", NULL);
    );
    say("%s", outcome(child));
    char *variables[] = {"FOUR=4", NULL};
    TRY(execle(self, self, "@environment", "ONE", "FOUR", NULL, variables));
}

static uint32_t mix(uint32_t sum, const char *text) {
    do sum = (sum ^ (unsigned char)*text) * 16777619;
    while (*text++);
    return sum;
}

static uint32_t mix_all(char **texts, int *count, size_t *length) {
    uint32_t sum = 2166136261;
    for (*count = 0; *texts; texts++, ++*count) {
        sum = mix(sum, *texts);
        *length += strlen(*texts) + 1;
    }
    return sum;
}

// The checksums come as an argument, because the texts are too long to print.
ROLE(sums) {
    int count, variables;
    size_t length = 0;
    uint32_t sum = mix_all(argv + 2, &count, &length), other = mix_all(environ, &variables, &length);
    say("  %d arguments and %d variables, %zu bytes, checksums right: %d %d", count, variables, length,
        sum == strtoul(argv[0], NULL, 10), other == strtoul(argv[1], NULL, 10));
    return 0;
}

// Starts this program with many arguments and variables of the same length.
static void run_with(int arguments, int variables, size_t length) {
    char **given = calloc(arguments + 5, sizeof *given), **environment = calloc(variables + 1, sizeof *environment);
    char sums[2][12];
    for (int i = 0; i < arguments + variables; i++) {
        char *text = malloc(length + 1);
        for (size_t j = 0; j < length; j++) text[j] = 'a' + (i * 7 + j * 3 + j / 26) % 26;
        text[length] = 0;
        if (i < arguments) {
            given[4 + i] = text;
        } else {
            char name[12];
            memcpy(environment[i - arguments] = text, name, snprintf(name, sizeof name, "V%d=", i));
        }
    }
    int count;
    size_t total = 0;
    snprintf(sums[0], sizeof sums[0], "%u", mix_all(given + 4, &count, &total));
    snprintf(sums[1], sizeof sums[1], "%u", mix_all(environment, &count, &total));
    given[0] = (char *)self, given[1] = "@sums", given[2] = sums[0], given[3] = sums[1];
    pid_t child = FORK(execve(self, given, environment); say("  %s", error_name(errno)); _exit(77));
    say("%d + %d of %zu bytes: %s", arguments, variables, length, outcome(child));
    for (int i = 0; i < arguments; i++) free(given[4 + i]);
    for (int i = 0; i < variables; i++) free(environment[i]);
    free(given);
    free(environment);
}

TEST(long_arguments) {
    run_with(1, 0, 100000);
    run_with(3000, 0, 50);
    run_with(0, 1000, 200);
    run_with(8, 7, 100000);
}

// One argument can have 128 KB. All together can have a quarter of the stack, which is 2 MB.
TEST(too_large) {
    run_with(1, 0, 131071);
    run_with(1, 0, 131072);
    run_with(0, 1, 131072);
    run_with(25, 0, 100000);
}

ROLE(files) {
    for (int i = 0; i < argc; i++) {
        char text[4] = "";
        int got = read(atoi(argv[i]), text, 3);
        say("  file %d: %s", i, got == -1 ? error_name(errno) : text);
    }
    return 0;
}

TEST(files) {
    write_file("file", "abcdefghijkl");
    int fds[6];
    fds[0] = MUST(open("file", O_RDONLY));
    fds[1] = MUST(open("file", O_RDONLY | O_CLOEXEC));
    fds[2] = MUST(dup(fds[1]));
    fds[3] = MUST(fcntl(fds[0], F_DUPFD_CLOEXEC, 50));
    fds[4] = MUST(open("file", O_RDONLY));
    MUST(fcntl(fds[4], F_SETFD, FD_CLOEXEC));
    fds[5] = MUST(dup2(fds[1], 60));
    char numbers[6][12];
    for (int i = 0; i < 6; i++) snprintf(numbers[i], sizeof numbers[i], "%d", fds[i]);
    pid_t child = FORK(execl(self, self, "@files", numbers[0], numbers[1], numbers[2], numbers[3], numbers[4], numbers[5], NULL));
    say("%s", outcome(child));
    // The first one is still the same open file.
    say("the parent goes on at %ld", (long)lseek(fds[0], 0, SEEK_CUR));
    for (int i = 0; i < 6; i++) close(fds[i]);
    unlink("file");
}

ROLE(signals) {
    int numbers[] = {SIGUSR1, SIGUSR2, SIGHUP, SIGCHLD};
    sigset_t blocked, pending;
    sigprocmask(SIG_BLOCK, NULL, &blocked);
    sigpending(&pending);
    for (int i = 0; i < COUNT(numbers); i++) {
        struct sigaction action;
        sigaction(numbers[i], NULL, &action);
        say("  %s: %s, blocked %d, pending %d", signal_name(numbers[i]),
            action.sa_handler == SIG_DFL ? "default" : action.sa_handler == SIG_IGN ? "ignored" : "handler",
            sigismember(&blocked, numbers[i]), sigismember(&pending, numbers[i]));
    }
    stack_t stack;
    sigaltstack(NULL, &stack);
    say("  a stack for signals: %d", !(stack.ss_flags & SS_DISABLE));
    say("  the alarm still runs: %d", alarm(0) > 0);
    return 0;
}

static void do_nothing(UNUSED int number) {}

TEST(signals) {
    pid_t child = FORK(
        signal(SIGUSR1, do_nothing);
        signal(SIGUSR2, SIG_IGN);
        signal(SIGHUP, do_nothing);
        sigset_t set;
        sigemptyset(&set);
        sigaddset(&set, SIGHUP);
        sigaddset(&set, SIGTERM);
        sigprocmask(SIG_BLOCK, &set, NULL);
        kill(getpid(), SIGHUP);
        static char room[65536];
        stack_t stack = {.ss_sp = room, .ss_size = sizeof room};
        sigaltstack(&stack, NULL);
        alarm(15);
        execl(self, self, "@signals", NULL);
    );
    say("%s", outcome(child));
}

ROLE(place) {
    char folder[PATH_MAX];
    MUST(getcwd(folder, sizeof folder) ? 0 : -1);
    struct rlimit limit;
    getrlimit(RLIMIT_NOFILE, &limit);
    int numbers[] = {getpid(), getppid(), getpgrp(), getsid(0)};
    say("  folder %s, umask %03o", strrchr(folder, '/'), umask(0));
    say("  process %d, parent %d, group %d, session %d", atoi(argv[0]) == numbers[0], atoi(argv[1]) == numbers[1],
        atoi(argv[2]) == numbers[2], atoi(argv[3]) == numbers[3]);
    say("  open files %d, nice %d", (int)limit.rlim_cur, getpriority(PRIO_PROCESS, 0));
    return 0;
}

TEST(what_stays) {
    pid_t child = FORK(
        mkdir("inside", 0755);
        chdir("inside");
        umask(027);
        setpgid(0, 0);
        nice(5);
        struct rlimit limit;
        getrlimit(RLIMIT_NOFILE, &limit);
        limit.rlim_cur = 123;
        setrlimit(RLIMIT_NOFILE, &limit);
        char numbers[4][12];
        int values[] = {getpid(), getppid(), getpgrp(), getsid(0)};
        for (int i = 0; i < 4; i++) snprintf(numbers[i], sizeof numbers[i], "%d", values[i]);
        execl(self, self, "@place", numbers[0], numbers[1], numbers[2], numbers[3], NULL);
    );
    say("%s", outcome(child));
    rmdir("inside");
}

static void copy_file(const char *from, const char *to, mode_t mode) {
    char block[65536];
    int in = MUST(open(from, O_RDONLY)), out = MUST(open(to, O_WRONLY | O_CREAT | O_TRUNC, mode));
    for (ssize_t got; (got = read(in, block, sizeof block)) > 0;) MUST(write(out, block, got));
    close(in);
    close(out);
}

TEST(errors) {
    write_file("text", "just text");
    TRY(execl("missing", "x", NULL));
    TRY(execl("", "x", NULL));
    TRY(execl("text/inside", "x", NULL));
    TRY(execl("text", "x", NULL));
    chmod("text", 0755);
    TRY(execl("text", "x", NULL));
    mkdir("folder", 0755);
    TRY(execl("folder", "x", NULL));
    symlink("loop", "loop");
    TRY(execl("loop", "x", NULL));
    char name[300];
    memset(name, 'n', sizeof name);
    name[sizeof name - 1] = 0;
    TRY(execl(name, "x", NULL));
    // Starts like a program, but is for another processor.
    write_file("foreign", "\177ELF\2\1\1");
    int fd = open("foreign", O_WRONLY);
    unsigned char header[64] = {0x7f, 'E', 'L', 'F', 2, 1, 1, [16] = 2, [18] = 22, [20] = 1, [52] = 64, [54] = 56};
    MUST(write(fd, header, sizeof header));
    close(fd);
    chmod("foreign", 0755);
    TRY(execl("foreign", "x", NULL));
    for (int i = 0; i < 3; i++) unlink((const char *[]){"text", "loop", "foreign"}[i]);
    rmdir("folder");
}

static volatile sig_atomic_t got;
static void remember(int number) { got = number; }

TEST(failure_changes_nothing) {
    pid_t child = FORK(
        int fd = open("/dev/null", O_RDONLY | O_CLOEXEC);
        signal(SIGUSR1, remember);
        char *text = strdup("still here");
        int answer = execl("missing", "x", NULL);
        say("exec: %s", result(answer));
        kill(getpid(), SIGUSR1);
        say("the memory is %s, the handler got %s, the file is open %d", text, signal_name(got), fcntl(fd, F_GETFD) != -1);
        execl("/bin/echo", "echo", "the next one works", NULL);
    );
    say("%s", outcome(child));
}

TEST(busy) {
    copy_file(self, "program", 0755);
    int fd = MUST(open("program", O_WRONLY));
    TRY(execl("./program", "program", "@arguments", NULL));
    close(fd);
    TRY(execl("./program", "program", "@arguments", "nobody writes to it now", NULL));
    unlink("program");
}

ROLE(wait) {
    give((Gate){-1, atoi(argv[0])});
    await((Gate){atoi(argv[1]), -1});
    return 0;
}

TEST(writing_to_a_running_program) {
    copy_file(self, "program", 0755);
    int ready[2], go[2];
    char numbers[2][12];
    MUST(pipe(ready));
    MUST(pipe(go));
    snprintf(numbers[0], sizeof numbers[0], "%d", ready[1]);
    snprintf(numbers[1], sizeof numbers[1], "%d", go[0]);
    pid_t child = FORK(close(go[1]); execl("./program", "program", "@wait", numbers[0], numbers[1], NULL));
    await((Gate){ready[0], -1});
    int fd = open("program", O_WRONLY);
    say("while it runs: %s", result(fd));
    // This is how package managers replace a program.
    copy_file(self, "new", 0755);
    SHOW(rename("new", "program"));
    close(go[1]);
    say("%s", outcome(child));
    TRY(execl("./program", "program", "@arguments", "the new one", NULL));
    unlink("program");
    close(ready[0]), close(ready[1]), close(go[0]);
}

TEST(fexecve) {
    char *arguments[] = {"name", "@arguments", "through a file descriptor", NULL};
    int fd = MUST(open(self, O_RDONLY | O_CLOEXEC));
    TRY(fexecve(fd, arguments, environ));
    int path = MUST(open(self, O_PATH | O_CLOEXEC));
    TRY(fexecve(path, arguments, environ));
    TRY(fexecve(999, arguments, environ));
    close(fd);
    close(path);
}

static int exec_at(int folder, const char *path, int flags) {
    char *arguments[] = {"name", "@arguments", "execveat", NULL};
    return syscall(SYS_execveat, folder, path, arguments, environ, flags);
}

TEST(execveat) {
    mkdir("folder", 0755);
    symlink(self, "folder/link");
    int folder = MUST(open("folder", O_RDONLY | O_DIRECTORY)), file = MUST(open(self, O_RDONLY));
    TRY(exec_at(folder, "link", 0));
    TRY(exec_at(folder, "link", AT_SYMLINK_NOFOLLOW));
    TRY(exec_at(folder, "missing", 0));
    TRY(exec_at(AT_FDCWD, "folder/link", 0));
    TRY(exec_at(file, "", AT_EMPTY_PATH));
    TRY(exec_at(file, "", 0));
    close(folder);
    close(file);
    unlink("folder/link");
    rmdir("folder");
}

// The end of a text, from the last slash on.
static const char *end_of(const char *path) {
    const char *slash = strrchr(path, '/');
    return slash ? slash + 1 : path;
}

ROLE(in_proc) {
    char file[PATH_MAX] = "";
    MUST(readlink("/proc/self/exe", file, sizeof file - 1));
    say("  exe: %s", end_of(file));
    int fd = MUST(open("/proc/self/cmdline", O_RDONLY));
    char text[1000];
    ssize_t length = MUST(read(fd, text, sizeof text));
    for (ssize_t i = 0; i < length; i += strlen(text + i) + 1) say("  cmdline: <%s>", text + i);
    say("  comm: %.*s", (int)strcspn(read_file("/proc/self/comm"), "\n"), read_file("/proc/self/comm"));
    return 0;
}

TEST(names_in_proc) {
    symlink(self, "a-link-with-a-long-name");
    copy_file(self, "copy", 0755);
    TRY(execl("./copy", "first name", "@in_proc", "argument", "", NULL));
    // comm has the name that was used, and exe the file behind it.
    pid_t child = FORK(
        rename("copy", "exec");
        unlink("a-link-with-a-long-name");
        symlink("exec", "a-link-with-a-long-name");
        execl("./a-link-with-a-long-name", "second name", "@in_proc", NULL);
    );
    say("%s", outcome(child));
    unlink("a-link-with-a-long-name");
    unlink("exec");
}

static Gate never;
static void *wait_forever(UNUSED void *nothing) { await(never); return NULL; }
static void *compute_forever(UNUSED void *nothing) { for (volatile int i = 0;; i++); return NULL; }
static void *start_other(void *number) {
    execl(self, self, "@after_thread", (char *)number, NULL);
    return NULL;
}

ROLE(after_thread) {
    int threads = 0;
    DIR *folder = opendir("/proc/self/task");
    for (struct dirent *entry; folder && (entry = readdir(folder));) threads += entry->d_name[0] != '.';
    say("  the same process %d, this is the main thread %d, threads: %d", getpid() == atoi(argv[0]), gettid() == getpid(), threads);
    return 7;
}

TEST(from_thread) {
    never = gate();
    pid_t child = FORK(
        char number[12];
        snprintf(number, sizeof number, "%d", getpid());
        pthread_t thread;
        for (int i = 0; i < 2; i++) pthread_create(&thread, NULL, wait_forever, NULL);
        for (int i = 0; i < 2; i++) pthread_create(&thread, NULL, compute_forever, NULL);
        pthread_create(&thread, NULL, start_other, number);
        await(never);
    );
    say("%s", outcome(child));
    close_gate(never);
}

static void *sleep_forever(UNUSED void *nothing) { for (;;) pause(); }

// Every program starts a thread, and is gone before that has done anything.
ROLE(restless) {
    int left = atoi(argv[0]);
    pthread_t thread;
    if (left == 0) return 9;
    if (pthread_create(&thread, NULL, sleep_forever, NULL) != 0) return 78;
    char next[12];
    snprintf(next, sizeof next, "%d", left - 1);
    execl(self, self, "@restless", next, NULL);
    return 77;
}

TEST(with_a_new_thread) {
    TRY(execl(self, self, "@restless", "50", NULL));
    // The same without another program. If something was left behind, there would be no room for so many.
    int ended = 0;
    for (int i = 0; i < 130; i++) {
        pid_t child = FORK(
            pthread_t thread;
            pthread_create(&thread, NULL, sleep_forever, NULL);
            _exit(3);
        );
        ended += !strcmp(outcome(child), "exit 3");
    }
    say("%d of 130 have ended", ended);
}

ROLE(chain) {
    int left = atoi(argv[0]);
    if (left == 0) {
        say("  the last one is the same process: %d, and got the sum %s", getpid() == atoi(argv[1]), argv[2]);
        return 8;
    }
    char next[2][12];
    snprintf(next[0], sizeof next[0], "%d", left - 1);
    snprintf(next[1], sizeof next[1], "%d", atoi(argv[2]) + left);
    execl(self, self, "@chain", next[0], argv[1], next[1], NULL);
    return 77;
}

TEST(fifty_in_a_row) {
    pid_t child = FORK(
        char number[12];
        snprintf(number, sizeof number, "%d", getpid());
        execl(self, self, "@chain", "50", number, "0", NULL);
    );
    say("%s", outcome(child));
}
