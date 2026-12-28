// Connections that carry a lot of data, in one direction or in both.
// limit: 60
#include "loopback.h"
#include <sys/sendfile.h>

// One end of a connection that sends and receives at the same time.
typedef struct { int fd; size_t sent, received; bool ended, wrong; } End;

// Does what is possible without waiting. Both directions carry the pattern, from different places.
static void exchange(End *end, size_t total, size_t from, size_t to) {
    static unsigned char block[65536];
    while (end->sent < total) {
        size_t length = total - end->sent < sizeof block ? total - end->sent : sizeof block;
        fill(block, length, to + end->sent);
        ssize_t written = send(end->fd, block, length, MSG_NOSIGNAL);
        if (written <= 0) break;
        end->sent += written;
        if (end->sent == total) MUST(shutdown(end->fd, SHUT_WR));
    }
    while (!end->ended) {
        ssize_t got = recv(end->fd, block, sizeof block, 0);
        if (got == -1) break;
        if (got == 0) end->ended = true;
        if (!is_filled(block, got, from + end->received)) end->wrong = true;
        end->received += got;
    }
}

TEST(both_directions_at_once) {
    // 10 MB each way, in one process that never waits for one of them only.
    enum { TOTAL = 10000000, OTHER = 123456789 };
    Connection c = connection();
    End ends[2] = {{.fd = c.client}, {.fd = c.server}};
    set_nonblocking(c.client, true);
    set_nonblocking(c.server, true);
    while (!ends[0].ended || !ends[1].ended) {
        struct pollfd both[2];
        for (int i = 0; i < 2; i++) {
            short wanted = (ends[i].ended ? 0 : POLLIN) | (ends[i].sent < TOTAL ? POLLOUT : 0);
            both[i] = (struct pollfd){wanted ? ends[i].fd : -1, wanted, 0};
        }
        if (poll(both, 2, 10000) <= 0) break;
        exchange(&ends[0], TOTAL, OTHER, 0);
        exchange(&ends[1], TOTAL, 0, OTHER);
    }
    for (int i = 0; i < 2; i++) {
        say("sent %zu, received %zu, right: %d", ends[i].sent, ends[i].received, !ends[i].wrong);
    }
    close_connection(c);
}

static void *send_in_thread(void *fd) {
    size_t sent = write_pattern((intptr_t)fd, 10000000, 65536);
    MUST(shutdown((intptr_t)fd, SHUT_WR));
    return (void *)sent;
}

// Sends 10 MB with another thread while this one receives as much.
static const char *send_and_receive(int fd) {
    static char text[60];
    pthread_t sender;
    void *sent;
    pthread_create(&sender, NULL, send_in_thread, (void *)(intptr_t)fd);
    ssize_t received = read_pattern(fd, 50000);
    pthread_join(sender, &sent);
    snprintf(text, sizeof text, "sent %zu, received %zd", (size_t)sent, received);
    return text;
}

TEST(between_processes) {
    Connection c = connection();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(c.client);
        say("server %s", send_and_receive(c.server));
        _exit(0);
    }
    close(c.server);
    const char *text = send_and_receive(c.client);
    say("%s", outcome(child));
    say("client %s", text);
    close(c.client);
}

TEST(slow_reader) {
    // The writer has to wait until the reader wants more.
    Connection c = connection();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(c.server);
        size_t written = write_pattern(c.client, 6000000, 65536);
        close(c.client);
        _exit(written == 6000000 ? 0 : 1);
    }
    close(c.client);
    until_asleep(child);
    say("it waits: %d", waitpid(child, NULL, WNOHANG) == 0);
    say("read %zd", read_pattern(c.server, 3000));
    say("writer: %s", outcome(child));
    close(c.server);
}

TEST(large_file) {
    // Like nginx: sendfile, until the socket is full, then wait for room.
    enum { SIZE = 5000000 };
    int file = MUST(open("large", O_RDWR | O_CREAT | O_TRUNC, 0644));
    write_pattern(file, SIZE, 65536);
    Connection c = connection();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(c.client);
        say("received %zd", read_pattern(c.server, 65536));
        _exit(0);
    }
    close(c.server);
    set_nonblocking(c.client, true);
    off_t offset = 0;
    while (offset < SIZE) {
        ssize_t sent = sendfile(c.client, file, &offset, SIZE - offset);
        if (sent > 0) continue;
        if (sent == 0 || errno != EAGAIN) break;
        poll(&(struct pollfd){c.client, POLLOUT, 0}, 1, 10000);
    }
    close(c.client);
    say("%s", outcome(child));
    say("sent %ld", (long)offset);
    close(file);
    unlink("large");
}

// Moves everything from one connection to another one without looking at it. Returns how much.
static size_t splice_all(int from, int to, const int pipe[2]) {
    size_t total = 0;
    for (;;) {
        ssize_t got = splice(from, NULL, pipe[1], NULL, 1 << 20, SPLICE_F_MOVE);
        if (got <= 0) return total;
        for (ssize_t left = got; left > 0;) {
            ssize_t put = splice(pipe[0], NULL, to, NULL, left, SPLICE_F_MOVE);
            if (put <= 0) return total;
            left -= put;
            total += put;
        }
    }
}

TEST(proxy) {
    // Go does this in io.Copy between two connections, HAProxy when it can.
    Connection front = connection(), back = connection();
    int ends[2];
    MUST(pipe2(ends, O_CLOEXEC));
    pid_t sender = MUST(fork());
    if (sender == 0) {
        write_pattern(front.client, 3000000, 10000);
        _exit(0);
    }
    close(front.client);
    pid_t proxy = MUST(fork());
    if (proxy == 0) {
        close(back.server);
        size_t moved = splice_all(front.server, back.client, ends);
        _exit(moved == 3000000 ? 0 : 1);
    }
    close(front.server);
    close(back.client);
    say("received %zd", read_pattern(back.server, 65536));
    say("proxy: %s", outcome(proxy));
    outcome(sender);
    close(back.server);
    close(ends[0]);
    close(ends[1]);
}

TEST(answer_before_the_end) {
    // A server that refuses a large request must read the rest of it. Otherwise the
    // client gets a reset instead of the answer.
    Connection c = connection();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(c.client);
        char head[100], rest[20000];
        MUST(recv(c.server, head, sizeof head, MSG_WAITALL));
        MUST(send(c.server, "413 too large", 13, MSG_NOSIGNAL));
        MUST(shutdown(c.server, SHUT_WR));
        while (read(c.server, rest, sizeof rest) > 0) {}
        _exit(0);
    }
    close(c.server);
    say("sent %zu", write_pattern(c.client, 5000000, 65536));
    MUST(shutdown(c.client, SHUT_WR));
    say("read %s", read_text(c.client));
    say("read %s", read_text(c.client));
    say("server: %s", outcome(child));
    close(c.client);
}
