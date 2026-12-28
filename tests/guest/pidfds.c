// Processes as files: pidfd_open, waiting with poll and waitid, signals. Python's asyncio,
// Go and systemd use them.
#include "events.h"

#ifndef P_PIDFD
#define P_PIDFD 3
#endif

static int pidfd_open(pid_t pid, unsigned flags) {
    return syscall(SYS_pidfd_open, pid, flags);
}

static void show_flags(int fd) {
    say("close on exec %d, non-blocking %d", fcntl(fd, F_GETFD), !!(fcntl(fd, F_GETFL) & O_NONBLOCK));
}

static int pidfd_send_signal(int fd, int number) {
    return syscall(SYS_pidfd_send_signal, fd, number, NULL, 0);
}

// A child that ends with `code` once it is let go.
static pid_t start_child(Gate go, int code) {
    pid_t child = MUST(fork());
    if (child == 0) {
        await(go);
        _exit(code);
    }
    return child;
}

// The C libraries hide the raw result, and older ones do not know P_PIDFD.
static void show_waitid(int fd, int options) {
    siginfo_t info = {0};
    int error = syscall(SYS_waitid, P_PIDFD, fd, &info, options, NULL);
    if (error == -1) say("waitid: %s", error_name(errno));
    else if (info.si_pid == 0) say("waitid: not yet");
    else say("waitid: %s, %s %d", signal_name(info.si_signo),
        info.si_code == CLD_EXITED ? "exit" : info.si_code == CLD_KILLED ? "killed by" : "something else", info.si_status);
}

TEST(poll_and_wait) {
    Gate go = gate();
    pid_t child = start_child(go, 7);
    int fd = MUST(pidfd_open(child, 0));
    show_flags(fd);
    say("while it runs: %s", state(fd));
    show_waitid(fd, WEXITED | WNOHANG);
    give(go);
    struct pollfd one = {fd, POLLIN, 0};
    int count = poll(&one, 1, -1);
    say("poll: %d, %s", count, events(one.revents));
    // It can be asked again and again, until somebody takes the result.
    show_waitid(fd, WEXITED | WNOWAIT);
    show_waitid(fd, WEXITED);
    show_waitid(fd, WEXITED);
    say("waitpid: %s", result(waitpid(child, NULL, 0)));
    char byte;
    SHOW(read(fd, &byte, 1));
    close(fd);
    close_gate(go);
}

TEST(nonblocking) {
    Gate go = gate();
    pid_t child = start_child(go, 0);
    int fd = MUST(pidfd_open(child, O_NONBLOCK));
    show_flags(fd);
    show_waitid(fd, WEXITED);
    give(go);
    struct pollfd one = {fd, POLLIN, 0};
    MUST(poll(&one, 1, -1));
    show_waitid(fd, WEXITED);
    close(fd);
    close_gate(go);
}

TEST(signals) {
    Gate go = gate();
    pid_t child = start_child(go, 0);
    int fd = MUST(pidfd_open(child, 0));
    SHOW(pidfd_send_signal(fd, 0));
    SHOW(pidfd_send_signal(fd, 1000));
    SHOW(pidfd_send_signal(fd, SIGTERM));
    struct pollfd one = {fd, POLLIN, 0};
    MUST(poll(&one, 1, -1));
    // It has ended, but its parent has not looked at it yet.
    SHOW(pidfd_send_signal(fd, SIGTERM));
    say("%s", outcome(child));
    SHOW(pidfd_send_signal(fd, SIGTERM));
    close(fd);
    close_gate(go);
}

TEST(event_loop) {
    // asyncio watches every child with a pidfd in epoll.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), files[3];
    Gate go[3];
    for (int i = 0; i < 3; i++) {
        go[i] = gate();
        files[i] = MUST(pidfd_open(start_child(go[i], 10 + i), 0));
        struct epoll_event event = {.events = EPOLLIN, .data.u32 = i};
        MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, files[i], &event));
    }
    static const int order[] = {1, 2, 0};
    for (int i = 0; i < 3; i++) {
        give(go[order[i]]);
        struct epoll_event found;
        int count = epoll_wait(epoll, &found, 1, -1);
        say("epoll: %d, child %u, %s", count, found.data.u32, events(found.events));
        show_waitid(files[found.data.u32], WEXITED);
        MUST(epoll_ctl(epoll, EPOLL_CTL_DEL, files[found.data.u32], NULL));
        close(files[found.data.u32]);
    }
    for (int i = 0; i < 3; i++) close_gate(go[i]);
    close(epoll);
}

TEST(which_process) {
    // glibc's pidfd_getpid reads this.
    Gate go = gate();
    pid_t child = start_child(go, 0);
    int fd = MUST(pidfd_open(child, 0));
    char path[64];
    snprintf(path, sizeof path, "/proc/self/fdinfo/%d", fd);
    const char *line = strstr(read_file(path), "\nPid:");
    say("fdinfo has the right number: %d", line && atoi(line + 5) == child);
    give(go);
    say("%s", outcome(child));
    line = strstr(read_file(path), "\nPid:");
    say("after its end: %d", line ? atoi(line + 5) : 0);
    close(fd);
    close_gate(go);
}

TEST(made_by_clone) {
    // Go starts programs like this, and gets the number and the file at the same time.
    int fd = -1;
    pid_t child = syscall(SYS_clone, 0x1000 /* CLONE_PIDFD */ | SIGCHLD, NULL, &fd, NULL, NULL);
    if (child == 0) _exit(9);
    MUST(child);
    show_flags(fd);
    show_waitid(fd, WEXITED);
    close(fd);
}

TEST(errors) {
    SHOW(pidfd_open(0, 0));
    SHOW(pidfd_open(-1, 0));
    SHOW(pidfd_open(4000000, 0));
    SHOW(pidfd_open(getpid(), 1));
    show_waitid(-1, WEXITED);
    show_waitid(0, WEXITED);
    SHOW(pidfd_send_signal(-1, 0));
    SHOW(pidfd_send_signal(0, 0));
    // Go asks this at its start, to find out whether the calls work.
    int self = MUST(pidfd_open(getpid(), 0));
    say("itself: %s", state(self));
    SHOW(pidfd_send_signal(self, 0));
    show_waitid(self, WEXITED);
    close(self);
}
