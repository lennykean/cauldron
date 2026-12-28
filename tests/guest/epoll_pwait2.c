// epoll_pwait2, which takes nanoseconds.
// QEMU does not know the call.
// wrong in qemu: timeouts forever signal_mask
#include "events.h"

// Older C libraries have no function for it.
static int wait_for(int epoll, struct epoll_event *found, struct timespec *time, sigset_t *mask) {
    return syscall(SYS_epoll_pwait2, epoll, found, 1, time, mask, 8);
}

static int pipe_from, pipe_to;

static int new_epoll(void) {
    int ends[2], epoll = MUST(epoll_create1(EPOLL_CLOEXEC));
    MUST(pipe2(ends, O_CLOEXEC));
    pipe_from = ends[0], pipe_to = ends[1];
    struct epoll_event event = {.events = EPOLLIN};
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, pipe_from, &event));
    return epoll;
}

static void close_all(int epoll) {
    close(epoll), close(pipe_from), close(pipe_to);
}

TEST(timeouts) {
    int epoll = new_epoll();
    struct epoll_event found;
    struct timespec time = {0, 30000000};
    int64_t start = now_ms();
    int count = wait_for(epoll, &found, &time, NULL);
    say("30 ms: %s, %s", result(count), waited(start, 30));
    time = (struct timespec){0, 0};
    say("0: %s", result(wait_for(epoll, &found, &time, NULL)));
    time = (struct timespec){0, -1};
    say("a wrong time: %s", result(wait_for(epoll, &found, &time, NULL)));
    time = (struct timespec){0, 1000000000};
    say("another one: %s", result(wait_for(epoll, &found, &time, NULL)));
    close_all(epoll);
}

TEST(forever) {
    // Without a time, it waits until something happens.
    int epoll = new_epoll();
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        MUST(write(pipe_to, "x", 1));
        _exit(0);
    }
    struct epoll_event found;
    int count = wait_for(epoll, &found, NULL, NULL);
    say("%s, %s", result(count), events(found.events));
    say("%s", outcome(child));
    close_all(epoll);
}

static volatile sig_atomic_t signals;

static void count_signal(int) {
    signals++;
}

TEST(signal_mask) {
    struct sigaction action = {.sa_handler = count_signal, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGUSR1, &action, NULL));
    sigset_t blocked, before;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGUSR1);
    MUST(sigprocmask(SIG_BLOCK, &blocked, &before));
    signals = 0;
    raise(SIGUSR1);
    int epoll = new_epoll();
    struct epoll_event found;
    struct timespec time = {0, 0};
    int count = wait_for(epoll, &found, &time, NULL);
    say("blocked: %s, %d signals", result(count), signals);
    count = wait_for(epoll, &found, NULL, &before);
    say("not blocked: %s, %d signals", result(count), signals);
    MUST(sigprocmask(SIG_SETMASK, &before, NULL));
    signal(SIGUSR1, SIG_DFL);
    close_all(epoll);
}
