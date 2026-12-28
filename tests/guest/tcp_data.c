// How data goes through a TCP connection.
#include "loopback.h"
#include <sys/sendfile.h>

TEST(flags_for_recv) {
    Connection c = connection();
    char text[20] = "";
    int waiting = -1;
    SHOW(recv(c.server, text, 10, MSG_DONTWAIT));
    MUST(write(c.client, "hello world", 11));
    wait_for(c.server, POLLIN);
    SHOW(ioctl(c.server, FIONREAD, &waiting));
    say("%d bytes are waiting", waiting);
    SHOW(recv(c.server, text, 5, MSG_PEEK));
    say("%s", text);
    SHOW(recv(c.server, text, 6, 0));
    say("%s", text);
    // Throws data away, without a buffer for it.
    SHOW(recv(c.server, NULL, 3, MSG_TRUNC));
    SHOW(recv(c.server, text, 20, 0));
    say("%.2s", text);
    close_connection(c);
}

TEST(wait_for_all) {
    Connection c = connection();
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        MUST(write(c.client, "first ", 6));
        await(ready);
        until_asleep(getppid());
        MUST(write(c.client, "second", 6));
        MUST(write(c.client, "rest", 4));
        MUST(shutdown(c.client, SHUT_WR));
        _exit(0);
    }
    char text[20] = "";
    give(ready);
    SHOW(recv(c.server, text, 12, MSG_WAITALL));
    say("%s", text);
    // At the end, there may be less.
    SHOW(recv(c.server, text, 12, MSG_WAITALL));
    say("%.4s", text);
    outcome(child);
    close_gate(ready);
    close_connection(c);
}

TEST(timeouts) {
    Connection c = connection();
    char byte;
    // The kernel counts this in steps, so it can be a few milliseconds less.
    struct timeval limit = {.tv_usec = 50000};
    MUST(setsockopt(c.server, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit));
    MUST(setsockopt(c.server, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit));
    long got;
    const char *took = WAIT_IN_TICKS(40, got = read(c.server, &byte, 1));
    say("read(c.server, &byte, 1) = %s", result(got));
    say("%s", took);
    // Nobody reads this. When there is no room left, a call returns what it could send, or the error.
    // Small buffers are full after a few calls. Large ones would grow, and take many more.
    int small = 16384;
    MUST(setsockopt(c.server, SOL_SOCKET, SO_SNDBUF, &small, sizeof small));
    MUST(setsockopt(c.client, SOL_SOCKET, SO_RCVBUF, &small, sizeof small));
    size_t sent = write_pattern(c.server, 10 << 20, 65536);
    say("%s, sent some: %d, but not everything: %d", error_name(errno), sent > 0, sent < 10 << 20);

    int server = listener("127.0.0.1");
    MUST(setsockopt(server, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit));
    took = WAIT_IN_TICKS(40, got = accept(server, NULL, NULL));
    say("accept(server, NULL, NULL) = %s", result(got));
    say("%s", took);
    close(server);
    close_connection(c);
}

TEST(full_buffers) {
    Connection c = connection();
    static char block[65536];
    set_nonblocking(c.client, true);
    set_nonblocking(c.server, true);
    size_t sent = 0, received = 0;
    // Three times: write until nothing fits any more, and read until nothing is left.
    for (int round = 0; round < 3; round++) {
        struct pollfd room = {c.client, POLLOUT, 0};
        ssize_t written;
        int polled = 1;
        for (int i = 0; polled == 1 && i < 50; i++) {
            do {
                fill(block, sizeof block, sent);
                written = write(c.client, block, sizeof block);
                if (written > 0) sent += written;
            } while (written > 0);
            // A moment later, there can be room again, because the data is on its way.
            polled = poll(&room, 1, 20);
        }
        say("write: %s, then poll waits: %d", result(written), polled == 0);
        say("room for more than 65536 bytes: %d", sent - received > 65536);
        while (received < sent) {
            wait_for(c.server, POLLIN);
            ssize_t got = read(c.server, block, sizeof block);
            if (got <= 0 || !is_filled(block, got, received)) break;
            received += got;
        }
        say("everything arrived: %d, then %s", sent == received, read_text(c.server));
        say("%s", wait_for(c.client, POLLOUT));
    }
    close_connection(c);
}

TEST(several_buffers) {
    Connection c = connection();
    char head[5] = "", tail[20] = "";
    struct iovec parts[] = {{"one ", 4}, {"", 0}, {"two ", 4}, {"three", 5}};
    struct iovec to[] = {{head, 4}, {tail, 9}};
    SHOW(writev(c.client, parts, 4));
    struct msghdr message = {.msg_iov = to, .msg_iovlen = 2};
    SHOW(recvmsg(c.server, &message, MSG_WAITALL));
    say("<%s> <%s>, flags %#x, name %u bytes", head, tail, message.msg_flags, message.msg_namelen);
    message = (struct msghdr){.msg_iov = parts, .msg_iovlen = 3};
    SHOW(sendmsg(c.server, &message, MSG_NOSIGNAL));
    MUST(recv(c.client, tail, 8, MSG_WAITALL | MSG_PEEK));
    SHOW(readv(c.client, to, 2));
    say("<%s> <%.4s>", head, tail);
    close_connection(c);
}

TEST(send_file) {
    Connection c = connection();
    int file = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    write_pattern(file, 50000, 10000);
    off_t offset = 0;
    SHOW(sendfile(c.client, file, &offset, 30000));
    say("offset %ld, position %ld", (long)offset, (long)lseek(file, 0, SEEK_CUR));
    MUST(lseek(file, 30000, SEEK_SET));
    // Without an offset, it uses the position. It stops at the end of the file.
    SHOW(sendfile(c.client, file, NULL, 5000));
    SHOW(sendfile(c.client, file, NULL, 1000000));
    say("position %ld", (long)lseek(file, 0, SEEK_CUR));
    SHOW(sendfile(c.client, file, NULL, 1000000));
    MUST(shutdown(c.client, SHUT_WR));
    say("received %zd", read_pattern(c.server, 65536));
    SHOW(sendfile(file, c.server, NULL, 10));
    close(file);
    unlink("file");
    close_connection(c);
}

TEST(tiny_writes) {
    // The receiver sees one stream, however it was cut up.
    Connection c = connection();
    char text[2000];
    say("sent %zu", write_pattern(c.client, 2000, 1));
    SHOW(write(c.client, "", 0));
    SHOW(recv(c.server, text, sizeof text, MSG_WAITALL));
    say("right: %d", is_filled(text, sizeof text, 0));
    say("%s", state(c.server));
    close_connection(c);
}

static char large[8 << 20];

TEST(one_long_write) {
    // Without O_NONBLOCK, a call only returns when it has sent everything.
    Connection c = connection();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(c.client);
        say("received %zd", read_pattern(c.server, 65536));
        _exit(0);
    }
    fill(large, 5000000, 0);
    ssize_t written = write(c.client, large, 5000000);
    close_connection(c);
    say("child: %s", outcome(child));
    say("written %s", result(written));
}

static volatile sig_atomic_t signals;
static void count_signal(UNUSED int number) { signals++; }

// Starts a process that sends a signal to this one whenever it sleeps.
static pid_t send_signals(int number) {
    pid_t child = MUST(fork());
    while (child == 0) {
        until_asleep(getppid());
        kill(getppid(), number);
        sleep_ms(5);
    }
    return child;
}

TEST(interrupted) {
    Connection c = connection();
    int server = listener("127.0.0.1");
    char byte;
    struct sigaction action = {.sa_handler = count_signal};
    MUST(sigaction(SIGUSR1, &action, NULL));
    pid_t child = send_signals(SIGUSR1);
    SHOW(read(c.server, &byte, 1));
    SHOW(accept(server, NULL, NULL));
    // Nobody reads this. A call that has sent something says how much, and forgets the signal.
    ssize_t written = write(c.client, large, sizeof large);
    say("a part was written: %d", written > 0 && written < (ssize_t)sizeof large);
    // Linux never restarts a call for a socket that has a time limit.
    action.sa_flags = SA_RESTART;
    MUST(sigaction(SIGUSR1, &action, NULL));
    struct timeval limit = {.tv_sec = 15};
    MUST(setsockopt(server, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit));
    SHOW(accept(server, NULL, NULL));
    kill(child, SIGKILL);
    outcome(child);
    close(server);
    close_connection(c);
    signal(SIGUSR1, SIG_DFL);
}

TEST(restarted) {
    Connection c = connection();
    struct sigaction action = {.sa_handler = count_signal, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGUSR1, &action, NULL));
    signals = 0;
    pid_t child = MUST(fork());
    if (child == 0) {
        for (int i = 0; i < 3; i++) {
            until_asleep(getppid());
            kill(getppid(), SIGUSR1);
            sleep_ms(5);
        }
        MUST(write(c.client, "data", 4));
        _exit(0);
    }
    say("read %s", read_text(c.server));
    say("the handler ran: %d", signals > 0);
    outcome(child);
    close_connection(c);
    signal(SIGUSR1, SIG_DFL);
}
