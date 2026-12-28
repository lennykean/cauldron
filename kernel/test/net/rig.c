// Checks what the socket tests need besides sockets: this folder, and the parts of the kernel
// that every program uses. If this fails, look here before you look at sockets.
#include "test.h"
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <spawn.h>
#include <sys/epoll.h>
#include <sys/signalfd.h>
#include <sys/un.h>

// Starts this program again in another role, with `fd` open.
static pid_t start(const char *role, int fd) {
    char number[16];
    snprintf(number, sizeof number, "%d", fd);
    char *arguments[] = {(char *)"rig", (char *)role, number, NULL};
    pid_t pid = -1;
    int error = posix_spawn(&pid, self, NULL, NULL, arguments, environ);
    if (error) say("posix_spawn: %s", error_name(error));
    return pid;
}

TEST(output) {
    say("%s, %d, %.3f", "text", -5, 1.5);
    SHOW(write(1, "one call\n", 9));
    struct iovec parts[] = {{(char *)"several ", 8}, {(char *)"parts\n", 6}};
    SHOW(writev(1, parts, 2));
}

ROLE(answer) {
    int fd = atoi(argv[0]);
    say("in the child: %d argument", argc);
    MUST(write(fd, "hello", 5));
    return 7;
}

TEST(child) {
    int ends[2];
    MUST(pipe(ends));
    pid_t pid = start("@answer", ends[1]);
    close(ends[1]);
    char text[10] = "";
    SHOW(read(ends[0], text, sizeof text - 1));
    say("%s, %s", text, outcome(pid));
    SHOW(read(ends[0], text, sizeof text));
    close(ends[0]);
}

ROLE(break) {
    *(volatile int *)(uintptr_t)0xfffffff0 = 1;
    return 0;
}

TEST(broken_child) {
    say("%s", outcome(start("@break", -1)));
}

TEST(waiting) {
    int ends[2];
    MUST(pipe(ends));
    struct pollfd item = {.fd = ends[0], .events = POLLIN};
    int64_t start = now_ms();
    SHOW(poll(&item, 1, 30));
    say("waited: %d", now_ms() - start >= 29);
    MUST(write(ends[1], "x", 1));
    SHOW(poll(&item, 1, -1));
    say("events %#x", item.revents);
    fd_set set;
    FD_ZERO(&set);
    FD_SET(ends[0], &set);
    struct timeval limit = {1, 0};
    SHOW(select(ends[0] + 1, &set, NULL, NULL, &limit));
    close(ends[0]);
    close(ends[1]);
}

static volatile int handled;

static void on_signal(UNUSED int number) {
    handled++;
}

// Sends signals to the parent, and then a byte.
static int disturb(int fd, int times) {
    for (int i = 0; i < times; i++) {
        sleep_ms(20);
        kill(getppid(), SIGUSR1);
    }
    sleep_ms(20);
    MUST(write(fd, "x", 1));
    return 0;
}

ROLE(disturb) {
    return disturb(atoi(argv[0]), 3);
}

ROLE(disturb_for_long) {
    return disturb(atoi(argv[0]), 400);
}

// Waits for the byte. This program may not get to run for a while, so the result must not depend on
// how many signals there were, and on whether the first of them came before the call.
static pid_t read_with_signals(const char *role, int flags) {
    int ends[2];
    char byte;
    struct sigaction action = {.sa_handler = on_signal, .sa_flags = flags};
    MUST(sigaction(SIGUSR1, &action, NULL));
    MUST(pipe(ends));
    handled = 0;
    pid_t pid = start(role, ends[1]);
    const char *got = result(read(ends[0], &byte, 1));
    say("read: %s, a handler ran: %s", got, handled ? "yes" : "no");
    struct sigaction ignore = {.sa_handler = SIG_IGN};
    MUST(sigaction(SIGUSR1, &ignore, &action));
    say("the handler was there: %d, flags %#x", action.sa_handler == on_signal, action.sa_flags & SA_RESTART);
    close(ends[0]);
    close(ends[1]);
    return pid;
}

// A handler interrupts a call that waits, or lets it go on.
TEST(interrupted) {
    pid_t pid = read_with_signals("@disturb_for_long", 0);
    kill(pid, SIGKILL);
    say("%s", outcome(pid));
}

TEST(restarted) {
    say("%s", outcome(read_with_signals("@disturb", SA_RESTART)));
}

// Structures that go to the kernel as they are must have the size that they have on arm64. For those
// in layouts.h, the tests can also see it.
TEST(layouts) {
#define SIZE(type) say(#type ": %d", (int)sizeof(type))
    SIZE(struct timeval);
    SIZE(struct timespec);
    SIZE(struct itimerval);
    SIZE(struct itimerspec);
    SIZE(struct pollfd);
    SIZE(fd_set);
    SIZE(struct epoll_event);
    SIZE(struct signalfd_siginfo);
    SIZE(struct sockaddr_storage);
    SIZE(struct sockaddr_un);
    SIZE(struct linger);
    SIZE(struct ucred);
    SIZE(struct tcp_info);
    SIZE(struct ip_mreqn);
    SIZE(struct ipv6_mreq);
    SIZE(struct in_pktinfo);
    SIZE(struct in6_pktinfo);
    SIZE(struct cmsghdr);
    say("control messages: %d %d", (int)CMSG_LEN(4), (int)CMSG_SPACE(4));
    say("options: %d %d %d", SO_RCVTIMEO, SO_SNDTIMEO, SO_TIMESTAMP);
}
