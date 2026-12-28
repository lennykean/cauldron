// What happens to a call that waits when a signal comes: some go on after the handler if
// it has SA_RESTART, others never do.
#include "test.h"
#include <linux/futex.h>
#include <sys/file.h>

static volatile int handled;
// The handler gives this, so that the child knows when it has run.
static Gate has_run;

static void count(int number UNUSED) {
    handled++;
    give(has_run);
}

static void use(int flags) {
    struct sigaction action = {.sa_handler = count, .sa_flags = flags};
    MUST(sigaction(SIGUSR1, &action, NULL));
    handled = 0;
    if (has_run.give) close_gate(has_run);
    has_run = gate();
}

// Whether a process waits for something. On a busy computer it can take a while until it does.
static bool is_asleep(pid_t pid) {
    char path[32];
    snprintf(path, sizeof path, "/proc/%d/stat", pid);
    const char *end = strrchr(read_file(path), ')');
    return end && end[2] == 'S';
}

// Sends the signal to the parent while it waits.
static void send_signal(void) {
    pid_t parent = getppid();
    SOON(is_asleep(parent));
    // For a system that does not say how a process is.
    sleep_ms(20);
    kill(parent, SIGUSR1);
}

// Starts a child that sends a signal while this process waits, and does something that ends
// the waiting after the handler has run.
#define DISTURB(...) FORK(send_signal(); await(has_run); sleep_ms(20); __VA_ARGS__)
// The same when nobody gives `has_run`.
#define DISTURB_IN_VAIN(...) FORK(send_signal(); sleep_ms(50); __VA_ARGS__)

static void finish(pid_t child) {
    signal(SIGUSR1, SIG_IGN);
    kill(child, SIGKILL);
    waitpid(child, NULL, 0);
    signal(SIGUSR1, SIG_DFL);
}

// Makes a call with SA_RESTART and without.
#define BOTH(end, call) do { \
    for (int restarts = 1; restarts >= 0; restarts--) { \
        use(restarts ? SA_RESTART : 0); \
        pid_t child = DISTURB(end); \
        long got = (long)(call); \
        say("%s: %s, handled %d", restarts ? "SA_RESTART" : "without", result(got), handled); \
        finish(child); \
    } \
} while (0)

TEST(read_a_pipe) {
    int ends[2];
    MUST(pipe(ends));
    char byte;
    BOTH(MUST(write(ends[1], "x", 1)), read(ends[0], &byte, 1));
    close(ends[0]);
    close(ends[1]);
}

TEST(write_to_a_pipe) {
    int ends[2];
    MUST(pipe(ends));
    static char data[65536];
    MUST(write(ends[1], data, sizeof data));
    BOTH(MUST(read(ends[0], data, 4096)), write(ends[1], data, 4096));
    close(ends[0]);
    close(ends[1]);
}

TEST(write_a_part) {
    // What was already written counts, so this is not an error.
    for (int restarts = 1; restarts >= 0; restarts--) {
        int ends[2];
        MUST(pipe(ends));
        static char data[100000];
        use(restarts ? SA_RESTART : 0);
        pid_t child = DISTURB(static char sink[100000]; close(ends[1]); while (read(ends[0], sink, sizeof sink) > 0) {});
        SHOW(write(ends[1], data, sizeof data));
        say("handled %d", handled);
        close(ends[1]);
        finish(child);
        close(ends[0]);
    }
}

TEST(wait_for_a_child) {
    for (int restarts = 1; restarts >= 0; restarts--) {
        use(restarts ? SA_RESTART : 0);
        pid_t child = DISTURB((void)0);
        pid_t got = waitpid(child, NULL, 0);
        say("%s: %s, handled %d", restarts ? "SA_RESTART" : "without", got == child ? "the child" : result(got), handled);
        if (got != child) finish(child);
    }
    signal(SIGUSR1, SIG_DFL);
}

TEST(open_a_fifo) {
    MUST(mkfifo("fifo", 0600));
    BOTH(int fd = open("fifo", O_WRONLY); sleep_ms(200); close(fd), ({
        int fd = open("fifo", O_RDONLY);
        if (fd != -1) close(fd);
        fd == -1 ? -1 : 0;
    }));
    unlink("fifo");
}

TEST(lock_a_file) {
    int fd = MUST(open("locked", O_RDWR | O_CREAT, 0600));
    Gate has_lock = gate();
    for (int restarts = 1; restarts >= 0; restarts--) {
        use(restarts ? SA_RESTART : 0);
        pid_t child = FORK(
            int own = MUST(open("locked", O_RDWR));
            MUST(flock(own, LOCK_EX));
            give(has_lock);
            send_signal();
            await(has_run);
            sleep_ms(20););
        await(has_lock);
        int got = flock(fd, LOCK_EX);
        say("%s: %s, handled %d", restarts ? "SA_RESTART" : "without", result(got), handled);
        flock(fd, LOCK_UN);
        finish(child);
    }
    close_gate(has_lock);
    close(fd);
    unlink("locked");
}

static uint32_t word;

TEST(futex) {
    // Without a time limit it goes on. With one it does not.
    // Nobody wakes this one, so without SA_RESTART it has to end by itself.
    use(0);
    pid_t child = DISTURB((void)0);
    SHOW(syscall(SYS_futex, &word, FUTEX_WAIT, 0, NULL, NULL, 0));
    say("handled %d", handled);
    finish(child);
    struct timespec limit = {8, 0};
    for (int restarts = 1; restarts >= 0; restarts--) {
        use(restarts ? SA_RESTART : 0);
        child = DISTURB((void)0);
        SHOW(syscall(SYS_futex, &word, FUTEX_WAIT, 0, &limit, NULL, 0));
        say("handled %d", handled);
        finish(child);
    }
}

TEST(sleeping) {
    struct timespec time = {8, 0}, left = {9, 9};
    BOTH((void)0, nanosleep(&time, &left));
    say("some time was left: %d", left.tv_sec < 8);
    use(SA_RESTART);
    pid_t child = DISTURB((void)0);
    say("clock_nanosleep: %s", error_name(clock_nanosleep(CLOCK_MONOTONIC, 0, &time, &left)));
    finish(child);
    // Until a certain time. Then nobody needs to know how much is left.
    struct timespec until;
    clock_gettime(CLOCK_MONOTONIC, &until);
    until.tv_sec += 8;
    use(SA_RESTART);
    child = DISTURB((void)0);
    say("until a time: %s", error_name(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &until, NULL)));
    finish(child);
}

TEST(poll_and_select) {
    int ends[2];
    MUST(pipe(ends));
    struct pollfd wanted = {ends[0], POLLIN, 0};
    BOTH((void)0, poll(&wanted, 1, 8000));
    use(SA_RESTART);
    pid_t child = DISTURB((void)0);
    fd_set set;
    FD_ZERO(&set);
    FD_SET(ends[0], &set);
    SHOW(select(ends[0] + 1, &set, NULL, NULL, &(struct timeval){8, 0}));
    finish(child);
    close(ends[0]);
    close(ends[1]);
}

TEST(only_waiting_for_a_signal) {
    use(SA_RESTART);
    pid_t child = DISTURB((void)0);
    SHOW(pause());
    finish(child);
    use(SA_RESTART);
    child = DISTURB((void)0);
    sigset_t none;
    sigemptyset(&none);
    SHOW(sigsuspend(&none));
    say("handled %d", handled);
    finish(child);
}

TEST(ignored_signal) {
    // A signal that is ignored does not end the waiting.
    signal(SIGUSR1, SIG_IGN);
    int ends[2];
    MUST(pipe(ends));
    pid_t child = DISTURB_IN_VAIN(MUST(write(ends[1], "x", 1)));
    char byte;
    SHOW(read(ends[0], &byte, 1));
    finish(child);
    // The same for a signal that is blocked. It comes later.
    use(0);
    sigset_t set, before;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    sigprocmask(SIG_BLOCK, &set, &before);
    child = DISTURB_IN_VAIN(MUST(write(ends[1], "x", 1)));
    SHOW(read(ends[0], &byte, 1));
    say("handled %d", handled);
    sigprocmask(SIG_SETMASK, &before, NULL);
    say("handled %d", handled);
    finish(child);
    close(ends[0]);
    close(ends[1]);
}

static int from_handler[2];

static void write_from_handler(int number UNUSED) {
    MUST(write(from_handler[1], "h", 1));
}

TEST(handler_gives_what_it_waits_for) {
    MUST(pipe(from_handler));
    struct sigaction action = {.sa_handler = write_from_handler, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGUSR1, &action, NULL));
    pid_t child = DISTURB_IN_VAIN((void)0);
    char byte = 0;
    SHOW(read(from_handler[0], &byte, 1));
    say("got %c", byte);
    finish(child);
    close(from_handler[0]);
    close(from_handler[1]);
}
