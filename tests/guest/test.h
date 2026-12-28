// What every program in this folder shares.
//
// A program covers one topic. It consists of tests, and each test prints facts as
// text. The same file runs on real Linux and on our machine, and has to print the same.
//
//   PROGRAM            runs all tests
//   PROGRAM NAME...    runs only these
//   PROGRAM -a NAME    runs the tests after this one
//   PROGRAM -l         lists them
//
// Rules for a test:
// - Print nothing that differs between two runs: no addresses, process numbers, times,
//   free memory, or the order in which two processes happen to run.
// - Leave nothing behind: close files, wait for children, put back signal handlers.
//   Every test must print the same when it runs alone.
// - Test what real programs depend on.
#pragma once
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <poll.h>
#include <sched.h>
#include <setjmp.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define UNUSED __attribute__((unused))
#define COUNT(array) ((int)(sizeof(array) / sizeof *(array)))

extern char **environ;

// The path of this program, to start it again in another role.
static const char *self UNUSED;

// Prints one line, with one call. So nothing gets lost when the program crashes, and
// nothing is printed twice after a fork.
__attribute__((format(printf, 1, 2))) static void say(const char *format, ...) {
    int error = errno;
    char line[4096];
    va_list arguments;
    va_start(arguments, format);
    int length = vsnprintf(line, sizeof line - 1, format, arguments);
    va_end(arguments);
    if (length > (int)sizeof line - 2) length = sizeof line - 2;
    line[length++] = '\n';
    for (int done = 0; done < length;) {
        ssize_t written = write(1, line + done, length - done);
        if (written > 0) done += written;
        else if (written == 0 || errno != EINTR) break;
    }
    errno = error;
}

// The name of an error, because the texts depend on the C library.
UNUSED static const char *error_name(int error) {
    static const struct { int number; const char *name; } names[] = {
#define E(name) {name, #name}
        E(EPERM), E(ENOENT), E(ESRCH), E(EINTR), E(EIO), E(ENXIO), E(E2BIG), E(ENOEXEC), E(EBADF),
        E(ECHILD), E(EAGAIN), E(ENOMEM), E(EACCES), E(EFAULT), E(ENOTBLK), E(EBUSY), E(EEXIST), E(EXDEV),
        E(ENODEV), E(ENOTDIR), E(EISDIR), E(EINVAL), E(ENFILE), E(EMFILE), E(ENOTTY), E(ETXTBSY),
        E(EFBIG), E(ENOSPC), E(ESPIPE), E(EROFS), E(EMLINK), E(EPIPE), E(EDOM), E(ERANGE), E(EDEADLK),
        E(ENAMETOOLONG), E(ENOLCK), E(ENOSYS), E(ENOTEMPTY), E(ELOOP), E(ENOMSG), E(EIDRM), E(ENODATA),
        E(EOVERFLOW), E(EILSEQ), E(EUSERS), E(ENOTSOCK), E(EDESTADDRREQ), E(EMSGSIZE), E(EPROTOTYPE),
        E(ENOPROTOOPT), E(EPROTONOSUPPORT), E(ESOCKTNOSUPPORT), E(EOPNOTSUPP), E(EPFNOSUPPORT),
        E(EAFNOSUPPORT), E(EADDRINUSE), E(EADDRNOTAVAIL), E(ENETDOWN), E(ENETUNREACH), E(ECONNABORTED),
        E(ECONNRESET), E(ENOBUFS), E(EISCONN), E(ENOTCONN), E(ESHUTDOWN), E(ETIMEDOUT), E(ECONNREFUSED),
        E(EHOSTUNREACH), E(EALREADY), E(EINPROGRESS), E(ESTALE), E(ECANCELED), E(EOWNERDEAD),
        E(ENOTRECOVERABLE), E(EPROTO), E(EBADMSG), E(ETIME), E(ENOSR), E(ENOSTR),
#undef E
    };
    static char text[4][24];
    static unsigned next;
    if (error == 0) return "0";
    for (int i = 0; i < COUNT(names); i++) {
        if (names[i].number == error) return names[i].name;
    }
    char *to = text[__atomic_fetch_add(&next, 1, __ATOMIC_RELAXED) % 4];
    snprintf(to, sizeof text[0], "error %d", error);
    return to;
}

// The result of a call: a number, or the error.
UNUSED static const char *result(long value) {
    static char texts[16][24];
    static unsigned next;
    if (value == -1) return error_name(errno);
    char *text = texts[__atomic_fetch_add(&next, 1, __ATOMIC_RELAXED) % 16];
    snprintf(text, sizeof texts[0], "%ld", value);
    return text;
}

// Makes a call, and prints it with its result.
#define SHOW(call) do { long shown = (long)(call); say("%s = %s", #call, result(shown)); } while (0)

// For what has to work before the actual test can start. Prints only problems.
#define MUST(call) ({ __typeof__(call) must = (call); \
    if ((long)must == -1) say("%s:%d: %s: %s", strrchr("/" __FILE__, '/') + 1, __LINE__, #call, error_name(errno)); \
    must; })

// For something that has to be true. Prints only problems.
#define CHECK(condition) do { if (!(condition)) \
    say("%s:%d: not true: %s", strrchr("/" __FILE__, '/') + 1, __LINE__, #condition); } while (0)

UNUSED static const char *signal_name(int number) {
    static const char *names[] = {
        "0", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL",
        "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT",
        "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF",
        "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS",
    };
    static char text[4][24];
    static unsigned next;
    if (number >= 0 && number < COUNT(names)) return names[number];
    char *to = text[__atomic_fetch_add(&next, 1, __ATOMIC_RELAXED) % 4];
    if (number >= SIGRTMIN && number <= SIGRTMAX) snprintf(to, sizeof text[0], "SIGRTMIN+%d", number - SIGRTMIN);
    else snprintf(to, sizeof text[0], "signal %d", number);
    return to;
}

// What wait() said about a process.
UNUSED static const char *describe(int status) {
    static char text[48];
    if (WIFEXITED(status)) snprintf(text, sizeof text, "exit %d", WEXITSTATUS(status));
    else if (WIFSIGNALED(status)) snprintf(text, sizeof text, "killed by %s", signal_name(WTERMSIG(status)));
    else if (WIFSTOPPED(status)) snprintf(text, sizeof text, "stopped by %s", signal_name(WSTOPSIG(status)));
    else if (WIFCONTINUED(status)) snprintf(text, sizeof text, "continued");
    else snprintf(text, sizeof text, "status %#x", status);
    return text;
}

// Waits for a child to end, and says how it did.
UNUSED static const char *outcome(pid_t pid) {
    int status = 0;
    pid_t ended;
    do ended = waitpid(pid, &status, 0);
    while (ended == -1 && errno == EINTR);
    if (ended == -1) return error_name(errno);
    if (ended != pid) return "another process ended";
    return describe(status);
}

// Runs something in a child, which then ends with 0. Returns the child's number.
#define FORK(...) ({ pid_t forked = MUST(fork()); \
    if (forked == 0) { __VA_ARGS__; _exit(0); } \
    forked; })

UNUSED static int64_t now_ms(void) {
    struct timespec time;
    clock_gettime(CLOCK_MONOTONIC, &time);
    return time.tv_sec * 1000LL + time.tv_nsec / 1000000;
}

UNUSED static void sleep_ms(int milliseconds) {
    struct timespec time = {milliseconds / 1000, milliseconds % 1000 * 1000000L};
    while (nanosleep(&time, &time) == -1 && errno == EINTR) {}
}

// Waits until something is true, for at most five seconds. Returns whether it is.
#define SOON(condition) ({ int64_t until = now_ms() + 5000; bool is_true; \
    while (!(is_true = (condition)) && now_ms() < until) sleep_ms(2); \
    is_true; })

// Something that one process or thread waits for and another one gives.
typedef struct { int wait, give; } Gate;

UNUSED static Gate gate(void) {
    int ends[2] = {-1, -1};
    MUST(pipe2(ends, O_CLOEXEC));
    return (Gate){ends[0], ends[1]};
}

UNUSED static void give(Gate gate) {
    MUST(write(gate.give, "x", 1));
}

// Returns false if nobody can give any more.
UNUSED static bool await(Gate gate) {
    char byte;
    ssize_t got;
    do got = read(gate.wait, &byte, 1);
    while (got == -1 && errno == EINTR);
    return got == 1;
}

UNUSED static void close_gate(Gate gate) {
    close(gate.wait);
    close(gate.give);
}

UNUSED static void write_file(const char *path, const char *text) {
    int fd = MUST(open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, text, strlen(text)));
    close(fd);
}

// The start of a file as text. Returns the error if there is one.
UNUSED static const char *read_file(const char *path) {
    static char text[65536];
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd == -1) return error_name(errno);
    size_t length = 0;
    ssize_t got;
    while (length < sizeof text - 1 && (got = read(fd, text + length, sizeof text - 1 - length)) != 0) {
        if (got == -1 && errno == EINTR) continue;
        if (got == -1) { close(fd); return error_name(errno); }
        length += got;
    }
    text[length] = 0;
    close(fd);
    return text;
}

typedef void Test(void);
static struct { const char *name; Test *run; } tests[100];
static int test_count;

#define TEST(title) \
    static void test_##title(void); \
    __attribute__((constructor)) static void add_test_##title(void) { \
        tests[test_count].name = #title; \
        tests[test_count++].run = test_##title; \
    } \
    static void test_##title(void)

// Another role of the same program, for tests that need `exec`:
//   ROLE(greet) { say("hello %s", argv[0]); return 3; }
//   execl(self, "whatever", "@greet", "you", NULL);
typedef int Role(int argc, char **argv);
static struct { const char *name; Role *run; } roles[40];
static int role_count;

#define ROLE(title) \
    static int role_##title(int argc, char **argv); \
    __attribute__((constructor)) static void add_role_##title(void) { \
        roles[role_count].name = #title; \
        roles[role_count++].run = role_##title; \
    } \
    static int role_##title(UNUSED int argc, UNUSED char **argv)

static void run_test(int index) {
    say("[%s]", tests[index].name);
    // Ends a test that hangs. A test may use the alarm for itself.
    alarm(20);
    tests[index].run();
    alarm(0);
}

int main(int argc, char **argv) {
    static char path[PATH_MAX];
    // Tests that start this program again change their folder first.
    if (argv[0][0] == '/' || !realpath(argv[0], path)) snprintf(path, sizeof path, "%s", argv[0]);
    self = path;
    if (argc > 1 && argv[1][0] == '@') {
        for (int i = 0; i < role_count; i++) {
            if (!strcmp(roles[i].name, argv[1] + 1)) return roles[i].run(argc - 2, argv + 2);
        }
        say("There is no role %s", argv[1]);
        return 99;
    }
    if (argc > 1 && !strcmp(argv[1], "-l")) {
        for (int i = 0; i < test_count; i++) say("%s", tests[i].name);
        return 0;
    }

    char folder[64];
    const char *slash = strrchr(argv[0], '/');
    snprintf(folder, sizeof folder, "/tmp/%s.%d", slash ? slash + 1 : argv[0], getpid());
    mkdir("/tmp", 01777);
    if (mkdir(folder, 0755) || chdir(folder)) say("%s: %s", folder, error_name(errno));

    umask(022);
    bool after = argc > 2 && !strcmp(argv[1], "-a");
    bool started = !after;
    for (int i = 0; i < test_count; i++) {
        if (argc > 1 && !after) {
            for (int j = 1; j < argc; j++) if (!strcmp(argv[j], tests[i].name)) run_test(i);
        } else if (started) {
            run_test(i);
        } else {
            started = !strcmp(tests[i].name, argv[2]);
        }
    }
    say("[end]");
    return 0;
}
