// signalfd: signals as something to read.
// arm64 only: a call goes on after a handler with SA_RESTART.
#include "signals.h"

#define F_GETFD 1
#define F_GETFL 3
#define F_SETFL 4

static i64 all;

static i64 set_mask(i64 fd, u64 signals, u32 flags) { return sys(NR_signalfd4, fd, &signals, 8, flags); }

static void creating(void) {
    say("--- signalfd4");
    u64 none = 0;
    SHOW(sys(NR_signalfd4, -1, BAD, 8, 0));
    SHOW(sys(NR_signalfd4, -1, BAD, 8, 1));
    SHOW(sys(NR_signalfd4, -1, BAD, 4, 0));
    const int sizes[] = {0, 4, 7, 9, 16, 128, -1};
    for (size_t i = 0; i < COUNT(sizes); i++)
        say("size %d: %s", sizes[i], result(sys(NR_signalfd4, -1, &none, sizes[i], 0)));
    const u32 flags[] = {1, 2, O_NONBLOCK | 4, ~0u};
    for (size_t i = 0; i < COUNT(flags); i++)
        say("flags %x: %s", flags[i], result(sys(NR_signalfd4, -1, &none, 8, flags[i])));
    SHOW(set_mask(-2, 0, 0));
    SHOW(set_mask(99, 0, 0));
    SHOW(set_mask(1, 0, 0));
    SHOW(set_mask(99, 0, 1));
    i64 fd = MUST(signalfd(0, O_CLOEXEC));
    say("flags %llx %llx", sys(NR_fcntl, fd, F_GETFD), sys(NR_fcntl, fd, F_GETFL));
    SHOW(set_mask(fd, ALL_SIGNALS, O_NONBLOCK) == fd);
    say("they stay: %llx %llx", sys(NR_fcntl, fd, F_GETFD), sys(NR_fcntl, fd, F_GETFL));
    SHOW(write(fd, &none, 8));
    SHOW(sys(NR_fcntl, fd, F_SETFL, O_NONBLOCK));
    SHOW(read(fd, &none, 8));
    SHOW(read(fd, &none, 0));
    SHOW(read(fd, BAD, 128));
    SHOW(close(fd));
}

static void reading(void) {
    say("--- where they come from");
    send(SIGUSR1);
    show_signals("kill", all, 1);
    send_to_me(SIGUSR1);
    show_signals("tgkill", all, 1);
    sys(NR_tkill, sys(NR_gettid), SIGUSR1);
    show_signals("tkill", all, 1);
    queue(SIGUSR1, 0x123456789abcdef0);
    show_signals("sigqueue", all, 1);
    queue_to_me(SIG_REAL_TIME, 5);
    show_signals("sigqueue to a thread", all, 1);
    alarm_after(1);
    await_signal(all);
    show_signals("setitimer", all, 1);

    say("--- in which order");
    send(SIG_REAL_TIME), send(SIGTERM), send(SIGUSR1), send(SIGHUP), send(SIGUSR2);
    send_to_me(SIGCHLD), send_to_me(SIGTERM), send_to_me(SIG_REAL_TIME);
    show_signals("one", all, 1);
    show_signals("two", all, 2);
    show_signals("the rest", all, 8);
    show_signals("over", all, 8);
    for (u64 i = 0; i < 3; i++) queue(SIG_REAL_TIME, i), queue(SIGUSR1, i), queue_to_me(SIG_REAL_TIME, 10 + i);
    show_signals("each one counts, or not", all, 8);

    say("--- into how much room");
    u8 room[600];
    send(SIGHUP), send(SIGUSR1), send(SIGUSR2);
    SHOW(read(all, room, 127));
    SHOW(read(all, room, 255));
    SHOW(read(all, room, 600));
    SHOW(read(all, room, 600));
    say("--- a bad address");
    send(SIGHUP), send(SIGUSR1);
    SHOW(read(all, BAD, 128));
    show_signals("one is lost", all, 8);
}

static void choosing(void) {
    say("--- which signals");
    i64 some = MUST(signalfd(BIT(SIGUSR1) | BIT(SIGKILL) | BIT(SIGSTOP), O_NONBLOCK));
    send(SIGUSR2), send(SIGUSR1);
    show_signals("only SIGUSR1", some, 8);
    SHOW(set_mask(some, BIT(SIGUSR2), 0) == some);
    show_signals("only SIGUSR2", some, 8);
    show_signals("nothing is left", all, 8);
    send(SIGUSR1);
    say("another signal:%s", poll_now(some, POLLIN | POLLOUT));
    say("all signals:%s", poll_now(all, POLLIN | POLLOUT));
    show_signals("all signals", all, 8);
    say("no signal:%s", poll_now(all, POLLIN | POLLOUT));

    say("--- ignored");
    set_action(SIGUSR1, SIG_IGN, 0);
    send(SIGUSR1);
    show_signals("blocked and ignored", all, 8);
    send(SIGUSR1);
    set_action(SIGUSR1, SIG_IGN, 0);
    show_signals("ignored again after that", all, 8);
    set_action(SIGUSR1, SIG_DFL, 0);
    send(SIGWINCH);
    show_signals("ignored by default", all, 8);
    send(SIGWINCH);
    set_action(SIGWINCH, SIG_DFL, 0);
    show_signals("the default after that", all, 8);

    say("--- not blocked");
    handle(SIGUSR1, 0);
    mask(SIG_UNBLOCK, BIT(SIGUSR1));
    send(SIGUSR1);
    say("caught %u", caught[SIGUSR1]);
    show_signals("nothing is left", all, 8);
    mask(SIG_BLOCK, BIT(SIGUSR1));
    MUST(close(some));
}

static void waiting(void) {
    say("--- waiting");
    i64 fd = MUST(signalfd(BIT(SIGUSR1) | BIT(SIGUSR2), 0));
    later(SIGUSR1, 20);
    SignalInfo info;
    WAITS(19, read(fd, &info, 128));
    say("signal %u", info.signal);
    later(SIGUSR2, 20);
    Pollfd file = {(i32)fd, POLLIN, 0};
    WAITS(19, sys(NR_ppoll, &file, 1, 0, 0, 8));
    show_signals("poll", fd, 8);
    // A handler ends the read, unless it was installed with SA_RESTART.
    handle(SIGALRM, 0);
    mask(SIG_UNBLOCK, BIT(SIGALRM));
    alarm_after(20);
    WAITS(19, read(fd, &info, 128));
    handle(SIGALRM, SA_RESTART);
    alarm_after(20);
    later(SIGUSR1, 40);
    WAITS(39, read(fd, &info, 128));
    say("caught %u", caught[SIGALRM]);
    mask(SIG_BLOCK, BIT(SIGALRM));

    say("--- in an epoll set");
    i64 set = MUST(epoll_create());
    MUST(epoll_ctl(set, EPOLL_CTL_ADD, fd, EPOLLIN | EPOLLOUT));
    show_events("nothing", set, 8, 0);
    later(SIGUSR1, 20);
    say("waited: %s", result(epoll_wait(set, (EpollEvent[8]){0}, 8, 5000)));
    show_events("still there", set, 8, 0);
    show_signals("read", fd, 8);
    show_events("gone", set, 8, 0);
    MUST(epoll_ctl(set, EPOLL_CTL_MOD, fd, EPOLLIN | EPOLLET));
    send(SIGUSR1);
    show_events("one", set, 8, 0);
    show_events("the same", set, 8, 0);
    send(SIGUSR2);
    show_events("another", set, 8, 0);
    send(SIGUSR2);
    show_events("that one again", set, 8, 0);
    send(SIGHUP);
    show_events("one that it is not about", set, 8, 0);
    show_signals("read", fd, 8);
    send(SIGTERM);
    show_events("one that it is not about, with nothing else", set, 8, 0);
    MUST(close(fd));
    send(SIGUSR1);
    show_events("closed", set, 8, 0);
    show_signals("the end", all, 8);
}

int main(int argc, char **argv) {
    (void)argc, (void)argv;
    mask(SIG_BLOCK, ALL_SIGNALS);
    all = MUST(signalfd(ALL_SIGNALS, O_NONBLOCK));
    creating();
    reading();
    choosing();
    waiting();
    return 0;
}
