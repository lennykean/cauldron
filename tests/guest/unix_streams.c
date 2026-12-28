// Unix sockets as streams, as pairs without a name: both directions, waiting, and how
// connections end. Names and servers are in unix_sockets.
//
// QEMU returns nothing for SO_RCVTIMEO.
// wrong in qemu: timeouts
#include "unix.h"
#include <netinet/in.h>
#include <netinet/tcp.h>

static void on_signal(int number) {
    say("handler: %s", signal_name(number));
}

TEST(pair) {
    int pair[2];
    SHOW(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    SHOW(write(pair[0], "there", 5));
    SHOW(write(pair[1], "and back", 8));
    say("%s", take(pair[1], 50, 0));
    say("%s", take(pair[0], 50, 0));
    // A stream does not remember how the data was written.
    SHOW(write(pair[0], "one", 3));
    SHOW(write(pair[0], "two", 3));
    say("%s", take(pair[1], 4, 0));
    say("%s", take(pair[1], 50, 0));
    close_pair(pair);
}

TEST(kinds) {
    const struct { int type; const char *name; } types[] = {
        {SOCK_STREAM, "stream"}, {SOCK_DGRAM, "datagram"}, {SOCK_SEQPACKET, "seqpacket"},
    };
    for (int i = 0; i < COUNT(types); i++) {
        int pair[2];
        MUST(socketpair(AF_UNIX, types[i].type, 0, pair));
        say("%s: SO_TYPE %d, SO_DOMAIN %d, SO_PROTOCOL %d, SO_ACCEPTCONN %d, SO_ERROR %d", types[i].name,
            option(pair[0], SOL_SOCKET, SO_TYPE), option(pair[0], SOL_SOCKET, SO_DOMAIN),
            option(pair[0], SOL_SOCKET, SO_PROTOCOL), option(pair[0], SOL_SOCKET, SO_ACCEPTCONN),
            option(pair[0], SOL_SOCKET, SO_ERROR));
        close_pair(pair);
    }
    int pair[2];
    SHOW(socketpair(AF_INET, SOCK_STREAM, 0, pair));
    SHOW(socket(AF_UNIX, SOCK_RDM, 0));
    SHOW(socket(AF_UNIX, 11, 0));
    SHOW(socket(AF_UNIX, SOCK_STREAM, 6));
    SHOW(socket(99, SOCK_STREAM, 0));
}

TEST(flags) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    say("plain: descriptor flags %d, O_RDWR %d, O_NONBLOCK %d", fcntl(pair[0], F_GETFD),
        (fcntl(pair[0], F_GETFL) & O_ACCMODE) == O_RDWR, !!(fcntl(pair[0], F_GETFL) & O_NONBLOCK));
    int on = 1;
    SHOW(ioctl(pair[0], FIONBIO, &on));
    say("O_NONBLOCK %d, the other end %d", !!(fcntl(pair[0], F_GETFL) & O_NONBLOCK), !!(fcntl(pair[1], F_GETFL) & O_NONBLOCK));
    say("%s", take(pair[0], 1, 0));
    close_pair(pair);
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0, pair));
    say("with flags: descriptor flags %d, O_NONBLOCK %d", fcntl(pair[1], F_GETFD), !!(fcntl(pair[1], F_GETFL) & O_NONBLOCK));
    struct stat stat;
    MUST(fstat(pair[0], &stat));
    say("a socket: %d, permissions %o", S_ISSOCK(stat.st_mode), stat.st_mode & 07777);
    SHOW(lseek(pair[0], 0, SEEK_CUR));
    SHOW(pread(pair[0], &on, 1, 0));
    SHOW(isatty(pair[0]));
    close_pair(pair);
}

TEST(parts) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    struct iovec from[] = {{"one ", 4}, {"", 0}, {"two ", 4}, {"three", 5}};
    SHOW(writev(pair[0], from, COUNT(from)));
    char first[6], second[20];
    struct iovec to[] = {{first, sizeof first}, {second, sizeof second}};
    ssize_t got = readv(pair[1], to, COUNT(to));
    say("readv: %zd, \"%.6s\" and \"%.*s\"", got, first, (int)got - 6, second);
    struct msghdr message = {.msg_iov = from, .msg_iovlen = COUNT(from)};
    SHOW(sendmsg(pair[0], &message, 0));
    struct msghdr received = {.msg_iov = to, .msg_iovlen = COUNT(to), .msg_flags = -1};
    got = recvmsg(pair[1], &received, 0);
    say("recvmsg: %zd, \"%.6s\" and \"%.*s\"", got, first, (int)got - 6, second);
    say("flags %#x, name %d bytes, control %d bytes", received.msg_flags, received.msg_namelen, (int)received.msg_controllen);
    // Other calls for the same thing.
    SHOW(send(pair[0], "abc", 3, 0));
    SHOW(sendto(pair[0], "def", 3, 0, NULL, 0));
    struct sockaddr_un address;
    socklen_t length = sizeof address;
    got = recvfrom(pair[1], second, sizeof second, 0, (struct sockaddr *)&address, &length);
    say("recvfrom: %zd, \"%.*s\", name %d bytes", got, (int)got, second, length);
    close_pair(pair);
}

TEST(end_of_stream) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    SHOW(write(pair[0], "last words", 10));
    SHOW(close(pair[0]));
    say("%s", take(pair[1], 4, 0));
    say("%s", take(pair[1], 50, 0));
    say("%s", take(pair[1], 50, 0));
    say("%s", take(pair[1], 50, 0));
    signal(SIGPIPE, on_signal);
    SHOW(write(pair[1], "x", 1));
    SHOW(send(pair[1], "x", 1, MSG_NOSIGNAL));
    signal(SIGPIPE, SIG_DFL);
    // Without a handler, the signal ends the program.
    pid_t child = fork();
    if (child == 0) {
        write(pair[1], "x", 1);
        _exit(1);
    }
    say("%s", outcome(child));
    close(pair[1]);
}

TEST(end_with_unread_data) {
    // The other side has to know that not everything was read. Everybody notices this once.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(write(pair[0], "never read", 10));
    MUST(write(pair[1], "still there", 11));
    close(pair[1]);
    say("poll: %s", state(pair[0]));
    say("%s", take(pair[0], 50, 0));
    say("%s", take(pair[0], 50, 0));
    say("%s", take(pair[0], 50, 0));
    say("poll: %s", state(pair[0]));
    close(pair[0]);
}

TEST(duplicates) {
    // The connection ends when the last descriptor is closed, in any process.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, pair));
    int copy = MUST(dup(pair[0]));
    Gate end = gate();
    pid_t child = fork();
    if (child == 0) {
        close(copy);
        close(end.give);
        await(end);
        _exit(0);
    }
    close(pair[0]);
    say("%s", take(pair[1], 1, 0));
    close(copy);
    say("%s", take(pair[1], 1, 0));
    give(end);
    say("%s", outcome(child));
    say("%s", take(pair[1], 1, 0));
    close(pair[1]);
    close_gate(end);
}

TEST(shutdown_writing) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(write(pair[0], "all", 3));
    SHOW(shutdown(pair[0], SHUT_WR));
    say("poll: %s and %s", state(pair[0]), state(pair[1]));
    SHOW(send(pair[0], "more", 4, MSG_NOSIGNAL));
    say("%s", take(pair[1], 50, 0));
    say("%s", take(pair[1], 50, 0));
    SHOW(write(pair[1], "the answer", 10));
    say("%s", take(pair[0], 50, 0));
    SHOW(shutdown(pair[1], SHUT_WR));
    say("poll: %s and %s", state(pair[0]), state(pair[1]));
    say("%s", take(pair[0], 50, 0));
    close_pair(pair);
}

TEST(shutdown_reading) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(write(pair[1], "before", 6));
    SHOW(shutdown(pair[0], SHUT_RD));
    say("poll: %s and %s", state(pair[0]), state(pair[1]));
    say("%s", take(pair[0], 50, 0));
    say("%s", take(pair[0], 50, 0));
    SHOW(send(pair[1], "after", 5, MSG_NOSIGNAL));
    SHOW(write(pair[0], "other way", 9));
    say("%s", take(pair[1], 50, 0));
    SHOW(shutdown(pair[0], SHUT_RDWR));
    say("poll: %s and %s", state(pair[0]), state(pair[1]));
    SHOW(shutdown(pair[0], 3));
    close_pair(pair);
}

TEST(events) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    say("new: %s", state(pair[0]));
    MUST(write(pair[1], "x", 1));
    say("data: %s", state(pair[0]));
    take(pair[0], 1, 0);
    say("read: %s", state(pair[0]));
    close(pair[1]);
    say("the other end is closed: %s", state(pair[0]));
    close(pair[0]);
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    say("not connected: %s", state(fd));
    say("%s", take(fd, 1, 0));
    SHOW(send(fd, "x", 1, MSG_NOSIGNAL));
    close(fd);
}

TEST(how_much) {
    int pair[2], waiting = -1;
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    SHOW(ioctl(pair[1], FIONREAD, &waiting));
    say("%d", waiting);
    MUST(write(pair[0], "one", 3));
    MUST(write(pair[0], "two", 3));
    SHOW(ioctl(pair[1], FIONREAD, &waiting));
    say("%d", waiting);
    take(pair[1], 2, 0);
    SHOW(ioctl(pair[1], FIONREAD, &waiting));
    say("%d", waiting);
    close_pair(pair);
}

TEST(options) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    // Linux doubles the size, to have room for what it needs itself.
    SHOW(set_option(pair[0], SOL_SOCKET, SO_SNDBUF, 10000));
    SHOW(option(pair[0], SOL_SOCKET, SO_SNDBUF));
    SHOW(set_option(pair[0], SOL_SOCKET, SO_RCVBUF, 10000));
    SHOW(option(pair[0], SOL_SOCKET, SO_RCVBUF));
    // These make no difference here, but programs set them for every socket.
    SHOW(set_option(pair[0], SOL_SOCKET, SO_REUSEADDR, 1));
    SHOW(option(pair[0], SOL_SOCKET, SO_REUSEADDR));
    SHOW(set_option(pair[0], SOL_SOCKET, SO_KEEPALIVE, 1));
    SHOW(option(pair[0], SOL_SOCKET, SO_KEEPALIVE));
    SHOW(set_option(pair[0], IPPROTO_TCP, TCP_NODELAY, 1));
    SHOW(option(pair[0], IPPROTO_TCP, TCP_NODELAY));
    SHOW(set_option(pair[0], SOL_SOCKET, 9999, 1));
    SHOW(option(pair[0], SOL_SOCKET, 9999));
    SHOW(set_option(pair[0], SOL_SOCKET, SO_TYPE, 1));
    char byte = 1;
    SHOW(setsockopt(pair[0], SOL_SOCKET, SO_KEEPALIVE, &byte, 1));
    close_pair(pair);
    int file = MUST(open("/dev/null", O_RDWR));
    SHOW(option(file, SOL_SOCKET, SO_TYPE));
    say("%s", take(file, 1, 0));
    SHOW(shutdown(file, SHUT_WR));
    close(file);
    SHOW(option(file, SOL_SOCKET, SO_TYPE));
}

TEST(waiting_to_read) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        close(pair[0]);
        for (int i = 0; i < 2; i++) {
            give(ready);
            say("child: %s", take(pair[1], 50, 0));
        }
        _exit(0);
    }
    close(pair[1]);
    await(ready);
    until_asleep(child);
    say("writing");
    MUST(write(pair[0], "x", 1));
    await(ready);
    until_asleep(child);
    say("closing");
    close(pair[0]);
    say("%s", outcome(child));
    close_gate(ready);
}

TEST(waiting_to_write) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    Gate ready = gate();
    const size_t total = 1 << 20;
    pid_t child = fork();
    if (child == 0) {
        close(pair[0]);
        // More than fits, in one call. It returns when everything is written.
        char *data = malloc(total);
        fill(data, total, 0);
        give(ready);
        ssize_t written = write(pair[1], data, total);
        say("child: wrote %zd", written);
        _exit(0);
    }
    close(pair[1]);
    await(ready);
    until_asleep(child);
    say("reading");
    say("read %zd", read_pattern(pair[0], 50000));
    say("%s", outcome(child));
    close(pair[0]);
    close_gate(ready);
}

TEST(full) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, pair));
    // How much fits is Linux's own business. But then it says so, and poll agrees.
    static char data[1 << 20];
    fill(data, sizeof data, 0);
    ssize_t written = write(pair[0], data, sizeof data);
    say("a part of it: %d", written > 0 && written < (ssize_t)sizeof data);
    size_t total = written;
    while ((written = write(pair[0], data, 1000)) > 0) total += written;
    say("%s, poll: %s", result(written), state(pair[0]));
    static char buffer[1 << 16];
    ssize_t got;
    while ((got = read(pair[1], buffer, sizeof buffer)) > 0) total -= got;
    say("%s, left: %zu, poll: %s", result(got), total, state(pair[0]));
    SHOW(write(pair[0], data, 1000));
    close_pair(pair);
}

TEST(timeouts) {
    // Linux counts these in its ticks, so they may be over a little earlier.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    struct timeval limit = {0, 30000};
    SHOW(setsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit));
    SHOW(setsockopt(pair[0], SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit));
    const char *error;
    const char *took = WAIT_IN_TICKS(28, error = take(pair[0], 1, 0));
    say("%s, %s", error, took);
    static char data[1 << 20];
    ssize_t written;
    took = WAIT_IN_TICKS(28, {
        // Makes room again, if this is not the first time.
        while (recv(pair[1], data, sizeof data, MSG_DONTWAIT) > 0) {}
        written = write(pair[0], data, sizeof data);
    });
    say("a part of it: %d, %s", written > 0 && written < (ssize_t)sizeof data, took);
    took = WAIT_IN_TICKS(28, error = result(write(pair[0], data, sizeof data)));
    say("%s, %s", error, took);
    struct timeval value = {9, 9};
    socklen_t length = sizeof value;
    SHOW(getsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &value, &length));
    say("%ld s %ld us, %d bytes", (long)value.tv_sec, (long)value.tv_usec, length);
    MUST(getsockopt(pair[1], SOL_SOCKET, SO_RCVTIMEO, &value, &length));
    say("not set: %ld s %ld us", (long)value.tv_sec, (long)value.tv_usec);
    close_pair(pair);
}

TEST(interrupted) {
    // With a limit for the time, a call never starts again.
    const struct { const char *name; int flag, limit; } ways[] = {
        {"no flag", 0, 0}, {"SA_RESTART", SA_RESTART, 0}, {"SA_RESTART and SO_RCVTIMEO", SA_RESTART, 15},
    };
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    pid_t parent = getpid();
    for (int i = 0; i < COUNT(ways); i++) {
        struct sigaction action = {.sa_handler = on_signal, .sa_flags = ways[i].flag};
        MUST(sigaction(SIGUSR1, &action, NULL));
        struct timeval limit = {ways[i].limit, 0};
        MUST(setsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit));
        Gate ready = gate();
        pid_t child = fork();
        if (child == 0) {
            await(ready);
            until_asleep(parent);
            kill(parent, SIGUSR1);
            if (ways[i].flag && !ways[i].limit) {
                until_asleep(parent);
                MUST(write(pair[1], "data", 4));
            }
            _exit(0);
        }
        give(ready);
        say("%s: %s", ways[i].name, take(pair[0], 50, 0));
        outcome(child);
        close_gate(ready);
    }
    signal(SIGUSR1, SIG_DFL);
    close_pair(pair);
}

TEST(both_ways_at_once) {
    // 4 MB in each direction, with parts of different sizes.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    const size_t total = 4 << 20;
    pid_t writers[2], reader;
    for (int i = 0; i < 2; i++) {
        writers[i] = fork();
        if (writers[i]) continue;
        size_t written = write_pattern(pair[i], total, i ? 65536 : 10000);
        shutdown(pair[i], SHUT_WR);
        _exit(written != total);
    }
    reader = fork();
    if (reader == 0) _exit(read_pattern(pair[0], 5000) != (ssize_t)total);
    say("read %zd", read_pattern(pair[1], 65536));
    say("the other reader: %s", outcome(reader));
    for (int i = 0; i < 2; i++) say("writer: %s", outcome(writers[i]));
    close_pair(pair);
}
