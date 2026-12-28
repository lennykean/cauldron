// What servers and tools do with processes and events, as whole sequences of calls. nginx,
// Postgres and tini do not start, or do not stop, if one of these steps fails.
#include "events.h"
#include <sys/prctl.h>
#include <sys/signalfd.h>

static void close_both(int *ends) {
    close(ends[0]);
    close(ends[1]);
}

static bool until_ready(int epoll, struct epoll_event *found) {
    int count;
    do count = epoll_wait(epoll, found, 1, -1);
    while (count == -1 && errno == EINTR);
    return count == 1;
}

// --- nginx ---------------------------------------------------------------------

static volatile sig_atomic_t signals;

static void count_signal(int) {
    signals++;
}

// What the master process writes to its workers: a command, and perhaps an open file.
static ssize_t write_command(int socket, char command, int file) {
    struct iovec data = {&command, 1};
    union { struct cmsghdr header; char room[CMSG_SPACE(sizeof(int))]; } control = {0};
    struct msghdr message = {.msg_iov = &data, .msg_iovlen = 1};
    if (file != -1) {
        message.msg_control = &control;
        message.msg_controllen = sizeof control;
        control.header = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
        memcpy(CMSG_DATA(&control.header), &file, sizeof file);
    }
    return sendmsg(socket, &message, 0);
}

static ssize_t read_command(int socket, char *command, int *file) {
    struct iovec data = {command, 1};
    union { struct cmsghdr header; char room[CMSG_SPACE(sizeof(int))]; } control;
    struct msghdr message = {.msg_iov = &data, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = sizeof control};
    ssize_t got = recvmsg(socket, &message, 0);
    *file = -1;
    if (got > 0 && message.msg_controllen >= CMSG_LEN(sizeof(int))) memcpy(file, CMSG_DATA(&control.header), sizeof *file);
    return got;
}

TEST(nginx_channel) {
    // Between the master and each worker. nginx starts no worker if one of these calls fails.
    int channel[2], on = 1;
    // Linux sends this for the socket with FIOASYNC. nginx does nothing when it comes.
    signal(SIGIO, count_signal);
    SHOW(socketpair(AF_UNIX, SOCK_STREAM, 0, channel));
    SHOW(ioctl(channel[0], FIONBIO, &on));
    SHOW(ioctl(channel[1], FIONBIO, &on));
    SHOW(ioctl(channel[0], FIOASYNC, &on));
    SHOW(fcntl(channel[0], F_SETOWN, getpid()));
    SHOW(fcntl(channel[0], F_SETFD, FD_CLOEXEC));
    SHOW(fcntl(channel[1], F_SETFD, FD_CLOEXEC));
    say("the owner is set: %d", fcntl(channel[0], F_GETOWN) == getpid());
    pid_t worker = MUST(fork());
    if (worker == 0) {
        close(channel[0]);
        int epoll = MUST(epoll_create(512));
        struct epoll_event event = {.events = EPOLLIN | EPOLLRDHUP}, found;
        MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, channel[1], &event));
        while (until_ready(epoll, &found)) {
            char command;
            int file;
            while (read_command(channel[1], &command, &file) > 0) {
                if (command == 'q') _exit(0);
                char text[20] = "";
                read(file, text, sizeof text - 1);
                say("worker: command %c with a file that says <%s>", command, text);
                close(file);
            }
        }
        _exit(1);
    }
    close(channel[1]);
    write_file("file", "hello");
    int file = MUST(open("file", O_RDONLY));
    CHECK(write_command(channel[0], 'o', file) == 1);
    CHECK(write_command(channel[0], 'q', -1) == 1);
    close(file);
    say("%s", outcome(worker));
    char command;
    say("then the master reads: %s", result(read_command(channel[0], &command, &file)));
    signal(SIGIO, SIG_DFL);
    close(channel[0]);
    unlink("file");
}

// --- Postgres --------------------------------------------------------------------

TEST(postgres_latch) {
    // A backend waits for its latch, which is SIGURG through a signalfd, and for the end of the
    // main process, which is the end of a pipe. By default, SIGURG does nothing at all.
    int alive[2];
    MUST(pipe(alive));
    Gate ready = gate(), done = gate();
    pid_t postmaster = MUST(fork());
    if (postmaster == 0) {
        close(alive[0]);
        pause();
        _exit(0);
    }
    pid_t backend = MUST(fork());
    if (backend == 0) {
        close(alive[1]);
        sigset_t urgent;
        sigemptyset(&urgent);
        sigaddset(&urgent, SIGURG);
        MUST(sigprocmask(SIG_BLOCK, &urgent, NULL));
        int latch = MUST(signalfd(-1, &urgent, SFD_NONBLOCK | SFD_CLOEXEC)), epoll = MUST(epoll_create1(EPOLL_CLOEXEC));
        struct epoll_event event = {.events = EPOLLIN | EPOLLERR | EPOLLHUP, .data.u32 = 1}, found;
        MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, latch, &event));
        event.data.u32 = 2;
        MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, alive[0], &event));
        give(ready);
        for (int round = 0; until_ready(epoll, &found); round++) {
            say("backend: %s, %s", found.data.u32 == 1 ? "latch" : "main process", events(found.events));
            if (found.data.u32 == 2) _exit(round);
            struct signalfd_siginfo info[4];
            say("backend: %d signal", (int)(read(latch, info, sizeof info) / sizeof *info));
            give(done);
        }
    }
    close_both(alive);
    await(ready);
    for (int i = 0; i < 2; i++) {
        kill(backend, SIGURG);
        await(done);
    }
    say("the main process ends");
    kill(postmaster, SIGKILL);
    say("%s", outcome(backend));
    say("%s", outcome(postmaster));
    close_gate(ready), close_gate(done);
}

// --- tini, which many images use as their first process -----------------------------

TEST(tini) {
    // Blocks all signals, takes them one at a time, passes them on, and cleans up after everybody.
    Gate ready = gate();
    pid_t init = MUST(fork());
    if (init == 0) {
        sigset_t all, before;
        sigfillset(&all);
        static const int keep[] = {SIGFPE, SIGILL, SIGSEGV, SIGBUS, SIGABRT, SIGTRAP, SIGSYS, SIGTTIN, SIGTTOU};
        for (int i = 0; i < COUNT(keep); i++) sigdelset(&all, keep[i]);
        MUST(sigprocmask(SIG_SETMASK, &all, &before));
        MUST(prctl(PR_SET_CHILD_SUBREAPER, 1));
        pid_t child = MUST(fork());
        if (child == 0) {
            setpgid(0, 0);
            MUST(sigprocmask(SIG_SETMASK, &before, NULL));
            // A grandchild that nobody waits for.
            if (fork() == 0) _exit(33);
            signal(SIGTERM, count_signal);
            sigset_t term, old;
            sigemptyset(&term);
            sigaddset(&term, SIGTERM);
            sigprocmask(SIG_BLOCK, &term, &old);
            signals = 0;
            give(ready);
            while (!signals) sigsuspend(&old);
            say("child: got the signal");
            // The grandchild has to be an orphan before anybody can clean it up.
            _exit(42);
        }
        int code = -1, orphans = 0;
        while (code == -1 || orphans == 0) {
            siginfo_t info;
            struct timespec second = {1, 0};
            int number = sigtimedwait(&all, &info, &second);
            if (number > 0 && number != SIGCHLD) {
                say("init: passes %s on", signal_name(number));
                kill(child, number);
            }
            int status;
            for (pid_t ended; (ended = waitpid(-1, &status, WNOHANG)) > 0;) {
                if (ended == child) code = WEXITSTATUS(status);
                else orphans += WEXITSTATUS(status) == 33;
            }
        }
        say("init: cleaned up %d orphan", orphans);
        _exit(code);
    }
    await(ready);
    kill(init, SIGTERM);
    say("%s", outcome(init));
    close_gate(ready);
}

// --- Starting programs -----------------------------------------------------------------

TEST(errors_of_exec) {
    // How libuv, Python and others learn whether a program could be started: a pipe that the
    // new program closes, or that brings the error.
    static const char *paths[] = {"/bin/true", "/no/such/program", "/etc/passwd"};
    for (int i = 0; i < COUNT(paths); i++) {
        int ends[2], error = 0;
        MUST(pipe2(ends, O_CLOEXEC));
        pid_t child = MUST(fork());
        if (child == 0) {
            execl(paths[i], paths[i], NULL);
            error = errno;
            MUST(write(ends[1], &error, sizeof error));
            _exit(127);
        }
        close(ends[1]);
        ssize_t got = read(ends[0], &error, sizeof error);
        say("%s: %s, %s", paths[i], got == 0 ? "started" : error_name(error), outcome(child));
        close(ends[0]);
    }
}

ROLE(filter) {
    // Reads all of its input, and answers in capitals.
    char text[100];
    for (ssize_t got; (got = read(0, text, sizeof text)) > 0;) {
        for (int i = 0; i < got; i++) if (text[i] >= 'a' && text[i] <= 'z') text[i] -= 'a' - 'A';
        MUST(write(1, text, got));
    }
    MUST(write(2, "done", 4));
    return 5;
}

TEST(talk_to_a_program) {
    // As Node's child_process: sockets for the standard files, and one epoll for all of them.
    int in[2], out[2], error[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0, in));
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0, out));
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0, error));
    pid_t child = MUST(fork());
    if (child == 0) {
        dup2(in[1], 0), dup2(out[1], 1), dup2(error[1], 2);
        for (int fd = 0; fd < 3; fd++) set_nonblocking(fd, false);
        execl(self, "filter", "@filter", NULL);
        _exit(127);
    }
    close(in[1]), close(out[1]), close(error[1]);
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), open = 2;
    struct epoll_event event = {.events = EPOLLIN, .data.fd = out[0]}, found;
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, out[0], &event));
    event.data.fd = error[0];
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, error[0], &event));
    MUST(write(in[0], "some text", 9));
    char answers[2][50] = {"", ""};
    while (open && until_ready(epoll, &found)) {
        char *answer = answers[found.data.fd == error[0]];
        ssize_t got = read(found.data.fd, answer + strlen(answer), 49 - strlen(answer));
        if (got > 0 && found.data.fd == out[0] && strlen(answer) == 9) shutdown(in[0], SHUT_WR);
        if (got == 0) {
            MUST(epoll_ctl(epoll, EPOLL_CTL_DEL, found.data.fd, NULL));
            open--;
        }
    }
    say("standard output <%s>, standard error <%s>, %s", answers[0], answers[1], outcome(child));
    close(in[0]), close(out[0]), close(error[0]), close(epoll);
}

TEST(a_reader_that_leaves) {
    // `yes | head -1`: the writer ends because nobody reads any more.
    int ends[2];
    MUST(pipe(ends));
    pid_t writer = MUST(fork());
    if (writer == 0) {
        close(ends[0]);
        for (;;) if (write(ends[1], "y\n", 2) != 2) _exit(1);
    }
    pid_t reader = MUST(fork());
    if (reader == 0) {
        close(ends[1]);
        char text[2];
        say("%s", read(ends[0], text, 2) == 2 && text[0] == 'y' ? "one line" : "nothing");
        _exit(0);
    }
    close_both(ends);
    say("%s", outcome(reader));
    say("%s", outcome(writer));
}

// --- Stopping a group of processes ---------------------------------------------------

TEST(stop_all_workers) {
    // The main process of a server passes SIGTERM on, and waits for each of its workers.
    enum { WORKERS = 5 };
    Gate ready = gate(), running = gate();
    pid_t master = MUST(fork());
    if (master == 0) {
        sigset_t set, before;
        sigemptyset(&set);
        sigaddset(&set, SIGCHLD);
        sigaddset(&set, SIGTERM);
        MUST(sigprocmask(SIG_BLOCK, &set, &before));
        signal(SIGTERM, count_signal);
        signal(SIGCHLD, count_signal);
        pid_t workers[WORKERS];
        for (int i = 0; i < WORKERS; i++) {
            workers[i] = MUST(fork());
            if (workers[i]) continue;
            signal(SIGTERM, SIG_DFL);
            MUST(sigprocmask(SIG_SETMASK, &before, NULL));
            give(ready);
            for (;;) pause();
        }
        for (int i = 0; i < WORKERS; i++) await(ready);
        say("all workers are ready");
        signals = 0;
        give(running);
        // nginx waits like this for whatever happens next.
        while (!signals) sigsuspend(&before);
        for (int i = 0; i < WORKERS; i++) kill(workers[i], SIGTERM);
        int left = WORKERS, killed = 0, status;
        while (left) {
            pid_t ended = waitpid(-1, &status, WNOHANG);
            if (ended > 0) left--, killed += WIFSIGNALED(status) && WTERMSIG(status) == SIGTERM;
            else if (ended == 0) sigsuspend(&before);
            else break;
        }
        say("ended by SIGTERM: %d, left: %d", killed, left);
        _exit(0);
    }
    await(running);
    kill(master, SIGTERM);
    say("%s", outcome(master));
    close_gate(ready), close_gate(running);
}
