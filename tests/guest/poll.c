// Waiting for several files at once with poll, ppoll, select and pselect: what is reported
// for which file, how long it takes, and what signals do.
#include "events.h"

typedef struct { int from, to; } Pipe;

static Pipe new_pipe(void) {
    int ends[2] = {-1, -1};
    MUST(pipe2(ends, O_CLOEXEC | O_NONBLOCK));
    return (Pipe){ends[0], ends[1]};
}

static void close_pipe(Pipe pipe) {
    close(pipe.from);
    close(pipe.to);
}

static void fill_up(int fd) {
    static char block[65536];
    while (write(fd, block, sizeof block) > 0) {}
}

// Asks for `wanted`, and shows the result with the events of each file.
static void show_poll(struct pollfd *files, int count, int timeout) {
    int ready = poll(files, count, timeout);
    char line[1000];
    int length = snprintf(line, sizeof line, "poll = %s:", result(ready));
    for (int i = 0; i < count; i++) {
        length += snprintf(line + length, sizeof line - length, " %s", events((unsigned short)files[i].revents));
    }
    say("%s", line);
}

static void show_one(const char *what, int fd, short wanted) {
    struct pollfd one = {fd, wanted, -1};
    int ready = poll(&one, 1, 0);
    say("%s: %s, %s", what, result(ready), events((unsigned short)one.revents));
}

TEST(pipe_states) {
    Pipe pipe = new_pipe();
    short in = POLLIN | POLLRDNORM | POLLPRI, out = POLLOUT | POLLWRNORM;
    show_one("empty, reader", pipe.from, in);
    show_one("empty, writer", pipe.to, out);
    show_one("empty, writer asked for input", pipe.to, POLLIN);
    MUST(write(pipe.to, "x", 1));
    show_one("one byte, reader", pipe.from, in);
    show_one("one byte, reader asked for nothing", pipe.from, 0);
    fill_up(pipe.to);
    show_one("full, reader", pipe.from, in);
    show_one("full, writer", pipe.to, out);
    close_pipe(pipe);
}

TEST(hangup) {
    // Reported even if nobody asked for it.
    Pipe pipe = new_pipe();
    MUST(write(pipe.to, "x", 1));
    close(pipe.to);
    char byte;
    show_one("no writer, one byte left", pipe.from, POLLIN);
    MUST(read(pipe.from, &byte, 1));
    show_one("no writer, empty", pipe.from, POLLIN);
    show_one("no writer, asked for nothing", pipe.from, 0);
    close(pipe.from);
    pipe = new_pipe();
    close(pipe.from);
    show_one("no reader", pipe.to, POLLOUT);
    show_one("no reader, asked for nothing", pipe.to, 0);
    close(pipe.to);
}

TEST(closed_and_ignored) {
    // A closed file is reported as an event, not as an error. A negative number is skipped.
    Pipe pipe = new_pipe();
    MUST(write(pipe.to, "x", 1));
    struct pollfd files[] = {{999, POLLIN, 0}, {-1, POLLIN, -1}, {pipe.from, POLLIN, 0}, {-1000, POLLIN, -1}};
    show_poll(files, 4, -1);
    close_pipe(pipe);
    show_poll(files, 4, -1);
}

TEST(always_ready) {
    int file = MUST(open("file", O_RDWR | O_CREAT, 0644));
    show_one("an empty file", file, POLLIN | POLLOUT | POLLPRI | POLLRDNORM | POLLWRNORM);
    int reader = MUST(open("file", O_RDONLY));
    show_one("only for reading", reader, POLLIN | POLLOUT);
    int folder = MUST(open(".", O_RDONLY | O_DIRECTORY));
    show_one("a folder", folder, POLLIN | POLLOUT);
    int null = MUST(open("/dev/null", O_RDWR));
    show_one("/dev/null", null, POLLIN | POLLOUT);
    int zero = MUST(open("/dev/zero", O_RDWR));
    show_one("/dev/zero", zero, POLLIN | POLLOUT);
    int random = MUST(open("/dev/urandom", O_RDONLY));
    show_one("/dev/urandom", random, POLLIN);
    close(file), close(reader), close(folder), close(null), close(zero), close(random);
    unlink("file");
}

TEST(several) {
    Pipe pipes[4];
    struct pollfd files[8];
    for (int i = 0; i < 4; i++) {
        pipes[i] = new_pipe();
        files[i] = (struct pollfd){pipes[i].from, POLLIN, 0};
        files[i + 4] = (struct pollfd){pipes[i].to, POLLOUT, 0};
    }
    show_poll(files, 4, 0);
    MUST(write(pipes[1].to, "x", 1));
    fill_up(pipes[2].to);
    close(pipes[3].from);
    files[3].fd = -1;
    show_poll(files, 8, -1);
    // The same file twice, with different wishes.
    struct pollfd twice[] = {{pipes[1].to, POLLOUT, 0}, {pipes[1].from, POLLIN, 0}, {pipes[1].from, POLLOUT, 0}};
    show_poll(twice, 3, -1);
    close(pipes[3].to);
    for (int i = 0; i < 3; i++) close_pipe(pipes[i]);
}

TEST(timeouts) {
    Pipe pipe = new_pipe();
    struct pollfd one = {pipe.from, POLLIN, 0};
    int64_t start = now_ms();
    show_poll(&one, 1, 30);
    say("%s", waited(start, 30));
    start = now_ms();
    say("without files: %s", result(poll(NULL, 0, 30)));
    say("%s", waited(start, 30));
    struct timespec time = {0, 30000000};
    start = now_ms();
    say("ppoll: %s", result(ppoll(&one, 1, &time, NULL)));
    say("%s", waited(start, 30));
    time = (struct timespec){0, 0};
    say("ppoll without waiting: %s", result(ppoll(&one, 1, &time, NULL)));
    time = (struct timespec){0, 1000000000};
    say("ppoll with a wrong time: %s", result(ppoll(&one, 1, &time, NULL)));
    // Something is ready, so the time does not matter.
    MUST(write(pipe.to, "x", 1));
    show_poll(&one, 1, 1000000);
    close_pipe(pipe);
}

TEST(woken_by_data) {
    Pipe pipe = new_pipe();
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        MUST(write(pipe.to, "x", 1));
        _exit(0);
    }
    struct pollfd one = {pipe.from, POLLIN, 0};
    show_poll(&one, 1, -1);
    say("%s", outcome(child));
    close_pipe(pipe);
}

TEST(woken_by_the_end) {
    // The last writer is gone when the child has ended.
    Pipe pipe = new_pipe();
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        _exit(0);
    }
    close(pipe.to);
    struct pollfd one = {pipe.from, POLLIN, 0};
    show_poll(&one, 1, -1);
    say("%s", outcome(child));
    close(pipe.from);
}

TEST(woken_by_room) {
    Pipe pipe = new_pipe();
    fill_up(pipe.to);
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        static char block[4096];
        MUST(read(pipe.from, block, sizeof block));
        _exit(0);
    }
    struct pollfd files[] = {{pipe.to, POLLOUT, 0}, {-1, 0, 0}};
    show_poll(files, 2, -1);
    say("%s", outcome(child));
    close_pipe(pipe);
}

static volatile sig_atomic_t signals;

static void count_signal(int) {
    signals++;
}

// Sends a signal to its parent again and again, once the parent sleeps.
static pid_t start_nagging(int number) {
    pid_t parent = getpid();
    pid_t child = MUST(fork());
    if (child == 0) {
        for (;;) {
            until_asleep(parent);
            kill(parent, number);
            sleep_ms(20);
        }
    }
    return child;
}

TEST(interrupted) {
    // Never restarted, whatever the handler's flags say.
    struct sigaction action = {.sa_handler = count_signal, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGUSR1, &action, NULL));
    Pipe pipe = new_pipe();
    struct pollfd one = {pipe.from, POLLIN, 0};
    signals = 0;
    pid_t child = start_nagging(SIGUSR1);
    say("poll: %s", result(poll(&one, 1, -1)));
    say("ppoll: %s", result(ppoll(&one, 1, NULL, NULL)));
    fd_set set;
    FD_ZERO(&set);
    FD_SET(pipe.from, &set);
    say("select: %s", result(select(pipe.from + 1, &set, NULL, NULL, NULL)));
    say("the set is as before: %d", !!FD_ISSET(pipe.from, &set));
    kill(child, SIGKILL);
    say("%s, signals: %d", outcome(child), signals > 0);
    signal(SIGUSR1, SIG_DFL);
    close_pipe(pipe);
}

TEST(ignored_signals_do_not_wake) {
    // Neither SIGWINCH nor SIGCHLD does anything without a handler. So the time runs out.
    Pipe pipe = new_pipe();
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        kill(parent, SIGWINCH);
        _exit(0);
    }
    struct pollfd one = {pipe.from, POLLIN, 0};
    int64_t start = now_ms();
    show_poll(&one, 1, 200);
    say("%s", waited(start, 200));
    say("%s", outcome(child));
    close_pipe(pipe);
}

TEST(signal_mask) {
    // The signal is blocked, except while ppoll waits. So it cannot get lost in between.
    struct sigaction action = {.sa_handler = count_signal};
    MUST(sigaction(SIGUSR1, &action, NULL));
    sigset_t blocked, before, now;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGUSR1);
    MUST(sigprocmask(SIG_BLOCK, &blocked, &before));
    signals = 0;
    raise(SIGUSR1);
    say("before: %d signals", signals);
    Pipe pipe = new_pipe();
    struct pollfd one = {pipe.from, POLLIN, 0};
    int ready = ppoll(&one, 1, NULL, &before);
    say("ppoll: %s, %d signals", result(ready), signals);
    sigprocmask(SIG_BLOCK, NULL, &now);
    say("blocked again: %d", sigismember(&now, SIGUSR1));
    // It is taken even when there is no need to wait.
    raise(SIGUSR1);
    struct timespec none = {0, 0};
    ready = ppoll(&one, 1, &none, &before);
    say("ppoll without waiting: %s, %d signals", result(ready), signals);
    raise(SIGUSR1);
    MUST(write(pipe.to, "x", 1));
    ready = ppoll(&one, 1, NULL, &before);
    say("ppoll with data: %s, %s, %d signals", result(ready), events(one.revents), signals);
    ready = pselect(0, NULL, NULL, NULL, NULL, &before);
    say("pselect: %s, %d signals", result(ready), signals);
    MUST(sigprocmask(SIG_SETMASK, &before, NULL));
    say("in the end: %d signals", signals);
    signal(SIGUSR1, SIG_DFL);
    close_pipe(pipe);
}

TEST(select_sets) {
    Pipe a = new_pipe(), b = new_pipe();
    MUST(write(a.to, "x", 1));
    fill_up(b.to);
    int end = b.to + 1;
    fd_set in, out, except;
    FD_ZERO(&in);
    FD_ZERO(&out);
    FD_ZERO(&except);
    FD_SET(a.from, &in), FD_SET(b.from, &in);
    FD_SET(a.to, &out), FD_SET(b.to, &out);
    FD_SET(a.from, &except), FD_SET(b.from, &except);
    say("select = %s", result(select(end, &in, &out, &except, NULL)));
    say("in: %d %d, out: %d %d, except: %d %d", !!FD_ISSET(a.from, &in), !!FD_ISSET(b.from, &in),
        !!FD_ISSET(a.to, &out), !!FD_ISSET(b.to, &out), !!FD_ISSET(a.from, &except), !!FD_ISSET(b.from, &except));
    // The end of the file counts as readable, a missing reader as writable.
    close(a.to), close(b.from);
    char byte;
    MUST(read(a.from, &byte, 1));
    FD_ZERO(&in);
    FD_ZERO(&out);
    FD_SET(a.from, &in), FD_SET(b.to, &out);
    say("select = %s", result(select(end, &in, &out, NULL, NULL)));
    say("in: %d, out: %d", !!FD_ISSET(a.from, &in), !!FD_ISSET(b.to, &out));
    // Only files below the first argument count.
    FD_ZERO(&in);
    FD_SET(a.from, &in);
    struct timeval none = {0, 0};
    say("select = %s", result(select(a.from, &in, NULL, NULL, &none)));
    close(a.from), close(b.to);
    // Here, a closed file is an error.
    FD_ZERO(&in);
    FD_SET(a.from, &in);
    say("select = %s", result(select(end, &in, NULL, NULL, &none)));
    say("select = %s", result(select(-1, &in, NULL, NULL, &none)));
}

TEST(select_timeouts) {
    Pipe pipe = new_pipe();
    fd_set set;
    FD_ZERO(&set);
    FD_SET(pipe.from, &set);
    struct timeval time = {0, 30000};
    int64_t start = now_ms();
    say("select = %s", result(select(pipe.from + 1, &set, NULL, NULL, &time)));
    say("%s, the set is empty: %d", waited(start, 30), !FD_ISSET(pipe.from, &set));
    // As a clock with less than a second, which old programs still do.
    time = (struct timeval){0, 20000};
    start = now_ms();
    say("select = %s", result(select(0, NULL, NULL, NULL, &time)));
    say("%s", waited(start, 20));
    struct timespec exact = {0, 20000000};
    start = now_ms();
    say("pselect = %s", result(pselect(0, NULL, NULL, NULL, &exact, NULL)));
    say("%s", waited(start, 20));
    close_pipe(pipe);
}

TEST(time_that_is_left) {
    // The system calls store the time that is left. Only some C libraries pass it on.
    struct timespec time = {0, 1000000};
    say("pselect = %s", result(syscall(SYS_pselect6, 0, NULL, NULL, NULL, &time, NULL)));
    say("%d seconds and %d nanoseconds are left", (int)time.tv_sec, (int)time.tv_nsec);
    time = (struct timespec){0, 1000000};
    say("ppoll = %s", result(syscall(SYS_ppoll, NULL, 0, &time, NULL, 8)));
    say("%d seconds and %d nanoseconds are left", (int)time.tv_sec, (int)time.tv_nsec);

    Pipe pipe = new_pipe();
    pid_t child = MUST(fork());
    if (child == 0) {
        sleep_ms(20);
        MUST(write(pipe.to, "x", 1));
        _exit(0);
    }
    fd_set set;
    FD_ZERO(&set);
    FD_SET(pipe.from, &set);
    time = (struct timespec){100, 0};
    say("pselect = %s", result(syscall(SYS_pselect6, pipe.from + 1, &set, NULL, NULL, &time, NULL)));
    say("less than 100 seconds are left: %d, more than 50: %d", time.tv_sec < 100, time.tv_sec > 50);
    say("%s", outcome(child));
    close_pipe(pipe);
}

TEST(many_files) {
    // More than FD_SETSIZE. One of them gets something.
    enum { PIPES = 600 };
    struct rlimit before, limit;
    MUST(getrlimit(RLIMIT_NOFILE, &before));
    limit = before;
    if (limit.rlim_cur < 2 * PIPES + 100) limit.rlim_cur = 2 * PIPES + 100;
    MUST(setrlimit(RLIMIT_NOFILE, &limit));
    static Pipe pipes[PIPES];
    static struct pollfd files[PIPES];
    for (int i = 0; i < PIPES; i++) {
        pipes[i] = new_pipe();
        files[i] = (struct pollfd){pipes[i].from, POLLIN, 0};
    }
    say("the last one is larger than FD_SETSIZE: %d", pipes[PIPES - 1].to > FD_SETSIZE);
    say("nothing: %s", result(poll(files, PIPES, 0)));
    MUST(write(pipes[PIPES - 1].to, "x", 1));
    MUST(write(pipes[123].to, "x", 1));
    say("two: %s", result(poll(files, PIPES, -1)));
    for (int i = 0; i < PIPES; i++) if (files[i].revents) say("number %d: %s", i, events(files[i].revents));
    for (int i = 0; i < PIPES; i++) close_pipe(pipes[i]);
    MUST(setrlimit(RLIMIT_NOFILE, &before));
}

TEST(errors) {
    struct pollfd one = {0, 0, 0};
    // Above 4 GB, because our machine does not notice every lower address where nothing is mapped.
    say("a bad address: %s", result(syscall(SYS_ppoll, 1LL << 40, 1, NULL, NULL, 8)));
    say("no files at no address: %s", result(poll(NULL, 0, 0)));
    say("a mask of the wrong size: %s", result(syscall(SYS_ppoll, &one, 1, NULL, &one, 3)));
}
