// Unix sockets that keep the borders of messages, and what the flags of send and recv do.
// Descriptors and credentials are in unix_rights.
#include "unix.h"

// Receives one message. Shows what the call returned, the bytes, and the flags of the message.
static const char *receive(int fd, size_t room, int flags) {
    static char texts[4][150];
    static unsigned next;
    char bytes[100];
    struct iovec to = {bytes, room};
    struct msghdr message = {.msg_iov = &to, .msg_iovlen = 1};
    ssize_t got = recvmsg(fd, &message, flags);
    if (got == -1) return error_name(errno);
    char *text = texts[next++ % 4];
    int length = got < (ssize_t)room ? got : (ssize_t)room;
    snprintf(text, sizeof texts[0], "%zd \"%.*s\"%s", got, length, bytes, message.msg_flags & MSG_TRUNC ? " MSG_TRUNC" : "");
    return text;
}

static ssize_t send_to(int fd, const char *path, const char *text) {
    Name to = name(path);
    return sendto(fd, text, strlen(text), MSG_NOSIGNAL, (struct sockaddr *)&to.at, to.length);
}

// Receives one message, and shows who sent it.
static void show_with_sender(int fd) {
    char bytes[100];
    Name from = {.length = sizeof from.at};
    ssize_t got = recvfrom(fd, bytes, sizeof bytes, 0, (struct sockaddr *)&from.at, &from.length);
    if (got == -1) say("%s", error_name(errno));
    else say("\"%.*s\" from %s", (int)got, bytes, written(&from));
}

TEST(borders) {
    const struct { int type; const char *name; } types[] = {{SOCK_DGRAM, "datagram"}, {SOCK_SEQPACKET, "seqpacket"}};
    for (int i = 0; i < COUNT(types); i++) {
        int pair[2];
        MUST(socketpair(AF_UNIX, types[i].type | SOCK_NONBLOCK, 0, pair));
        say("%s", types[i].name);
        SHOW(write(pair[0], "first", 5));
        // Several parts are one message, and an empty one is a message too.
        struct iovec parts[] = {{"second ", 7}, {"message", 7}};
        SHOW(writev(pair[0], parts, COUNT(parts)));
        SHOW(send(pair[0], "", 0, 0));
        SHOW(write(pair[0], "last", 4));
        for (int j = 0; j < 5; j++) say("%s", receive(pair[1], 50, 0));
        close_pair(pair);
    }
}

TEST(too_little_room) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, pair));
    // The rest of the message is lost.
    MUST(write(pair[0], "a long message", 14));
    say("%s", receive(pair[1], 6, 0));
    say("%s", receive(pair[1], 50, 0));
    MUST(write(pair[0], "a long message", 14));
    char bytes[6];
    SHOW(read(pair[1], bytes, sizeof bytes));
    // With MSG_TRUNC, the call returns how long the message was.
    MUST(write(pair[0], "a long message", 14));
    say("%s", receive(pair[1], 6, MSG_TRUNC));
    // How programs find out how much room they need.
    MUST(write(pair[0], "a long message", 14));
    say("%s", receive(pair[1], 0, MSG_PEEK | MSG_TRUNC));
    say("%s", receive(pair[1], 50, 0));
    close_pair(pair);
}

TEST(peek) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, pair));
    MUST(write(pair[0], "one", 3));
    MUST(write(pair[0], "two", 3));
    say("%s", take(pair[1], 50, MSG_PEEK));
    say("%s", take(pair[1], 50, MSG_PEEK));
    say("%s", take(pair[1], 50, 0));
    say("%s", take(pair[1], 50, MSG_PEEK));
    close_pair(pair);
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, pair));
    say("stream");
    say("%s", take(pair[1], 50, MSG_PEEK));
    MUST(write(pair[0], "abcdef", 6));
    say("%s", take(pair[1], 3, MSG_PEEK));
    say("%s", take(pair[1], 50, MSG_PEEK));
    say("%s", take(pair[1], 2, 0));
    say("%s", take(pair[1], 50, MSG_PEEK));
    say("%s", take(pair[1], 50, 0));
    close(pair[0]);
    say("%s", take(pair[1], 50, MSG_PEEK));
    close(pair[1]);
}

TEST(without_waiting) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    say("%s", take(pair[0], 1, MSG_DONTWAIT));
    say("O_NONBLOCK %d", !!(fcntl(pair[0], F_GETFL) & O_NONBLOCK));
    static char data[1 << 20];
    ssize_t sent = send(pair[0], data, sizeof data, MSG_DONTWAIT);
    say("a part of it: %d", sent > 0 && sent < (ssize_t)sizeof data);
    while (send(pair[0], data, sizeof data, MSG_DONTWAIT) > 0) {}
    SHOW(send(pair[0], data, sizeof data, MSG_DONTWAIT));
    close_pair(pair);
}

TEST(waiting_for_all) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    pid_t parent = getpid();
    MUST(write(pair[1], "first,", 6));
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        close(pair[0]);
        await(ready);
        until_asleep(parent);
        MUST(write(pair[1], "second,", 7));
        until_asleep(parent);
        MUST(write(pair[1], "third", 5));
        _exit(0);
    }
    close(pair[1]);
    give(ready);
    say("%s", take(pair[0], 15, MSG_WAITALL));
    // The end comes before everything is there.
    say("%s", take(pair[0], 15, MSG_WAITALL));
    say("%s", take(pair[0], 15, MSG_WAITALL));
    say("%s", outcome(child));
    close(pair[0]);
    close_gate(ready);
}

TEST(seqpacket) {
    // Connections as with streams, but with borders between messages.
    int listener = serve("server", SOCK_SEQPACKET);
    int client = connected("server", SOCK_SEQPACKET);
    int accepted = MUST(accept(listener, NULL, NULL));
    MUST(write(client, "one", 3));
    MUST(write(client, "two two", 7));
    say("%s", receive(accepted, 50, 0));
    say("%s", receive(accepted, 3, 0));
    MUST(write(accepted, "answer", 6));
    say("%s", receive(client, 50, 0));
    MUST(write(client, "three", 5));
    close(client);
    say("poll: %s", state(accepted));
    say("%s", receive(accepted, 50, 0));
    say("%s", receive(accepted, 50, 0));
    SHOW(send(accepted, "x", 1, MSG_NOSIGNAL));
    close(accepted);
    close(listener);
    unlink("server");
}

TEST(datagram_server) {
    int server = serve("server", SOCK_DGRAM);
    int client = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    say("poll: %s and %s", state(server), state(client));
    SHOW(send_to(client, "server", "who am I"));
    say("poll: %s and %s", state(server), state(client));
    show_with_sender(server);
    // To get an answer, the client needs a name.
    MUST(bind_to(client, "client"));
    SHOW(send_to(client, "server", "now with a name"));
    show_with_sender(server);
    SHOW(send_to(server, "client", "answer"));
    show_with_sender(client);
    int abstract = serve("@abstract", SOCK_DGRAM);
    SHOW(send_to(abstract, "server", "from nowhere"));
    show_with_sender(server);
    close(abstract);
    close(client);
    close(server);
    unlink("client");
    unlink("server");
}

TEST(datagram_errors) {
    int fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    SHOW(write(fd, "x", 1));
    SHOW(send_to(fd, "missing", "x"));
    int stream = serve("stream", SOCK_STREAM);
    SHOW(send_to(fd, "stream", "x"));
    close(stream);
    int gone = serve("gone", SOCK_DGRAM);
    close(gone);
    SHOW(send_to(fd, "gone", "x"));
    SHOW(listen(fd, 5));
    SHOW(accept(fd, NULL, NULL));
    close(fd);
    // A message can not be larger than the buffer for sending.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
    static char data[1 << 20];
    fill(data, sizeof data, 0);
    SHOW(write(pair[0], data, sizeof data));
    SHOW(write(pair[0], data, 100000));
    memset(data, 0, sizeof data);
    ssize_t got = read(pair[1], data, sizeof data);
    say("%zd, right: %d", got, is_filled(data, 100000, 0));
    close_pair(pair);
    unlink("stream");
    unlink("gone");
}

TEST(connected_datagrams) {
    int server = serve("server", SOCK_DGRAM);
    int client = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    MUST(bind_to(client, "client"));
    SHOW(connect_to(client, "server"));
    say("peer: %s", peer_name(client));
    SHOW(write(client, "hello", 5));
    show_with_sender(server);
    // From now on, only the server can reach it.
    int other = serve("other", SOCK_DGRAM);
    SHOW(send_to(other, "client", "spam"));
    SHOW(send_to(server, "client", "welcome"));
    say("%s", take(client, 50, 0));
    // But it can send to others, and choose another server.
    SHOW(send_to(client, "other", "hi"));
    show_with_sender(other);
    SHOW(connect_to(client, "other"));
    SHOW(write(client, "you now", 7));
    show_with_sender(other);
    struct sockaddr nobody = {.sa_family = AF_UNSPEC};
    SHOW(connect(client, &nobody, sizeof nobody));
    say("peer: %s", peer_name(client));
    SHOW(write(client, "x", 1));
    close(other);
    close(client);
    close(server);
    unlink("other");
    unlink("client");
    unlink("server");
}

TEST(server_starts_again) {
    // What a program sees that writes to a log such as /dev/log.
    int server = serve("log", SOCK_DGRAM);
    int client = connected("log", SOCK_DGRAM);
    SHOW(send(client, "one", 3, MSG_NOSIGNAL));
    close(server);
    SHOW(send(client, "two", 3, MSG_NOSIGNAL));
    SHOW(send(client, "two", 3, MSG_NOSIGNAL));
    SHOW(connect_to(client, "log"));
    unlink("log");
    server = serve("log", SOCK_DGRAM);
    SHOW(connect_to(client, "log"));
    SHOW(send(client, "two", 3, MSG_NOSIGNAL));
    say("%s", take(server, 50, 0));
    close(client);
    close(server);
    unlink("log");
}

TEST(other_end_closed) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, pair));
    MUST(write(pair[0], "last", 4));
    close(pair[0]);
    say("poll: %s", state(pair[1]));
    say("%s", receive(pair[1], 50, 0));
    // Datagrams have no end. There may be another sender.
    say("%s", receive(pair[1], 50, 0));
    say("poll: %s", state(pair[1]));
    SHOW(send(pair[1], "x", 1, MSG_NOSIGNAL));
    SHOW(send(pair[1], "x", 1, MSG_NOSIGNAL));
    close(pair[1]);
}

TEST(full) {
    // A server that is slow. How many messages wait for it is a setting of the system.
    int server = serve("server", SOCK_DGRAM);
    int client = connected("server", SOCK_DGRAM);
    set_nonblocking(client, true);
    int sent = 0;
    while (sent < 100000 && send(client, "x", 1, 0) == 1) sent++;
    const char *error = error_name(errno);
    say("%s, sent some: %d, poll: %s", error, sent > 0, state(client));
    say("%s", take(server, 50, 0));
    say("poll: %s", state(client));
    SHOW(send(client, "x", 1, 0));
    SHOW(send(client, "x", 1, 0));
    // One that waits goes on when there is room.
    set_nonblocking(client, false);
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        give(ready);
        ssize_t result = send(client, "late", 4, 0);
        say("child: sent %zd", result);
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("reading");
    take(server, 50, 0);
    say("%s", outcome(child));
    while (--sent > 0) take(server, 50, 0);
    say("%s", take(server, 50, 0));
    say("%s", take(server, 50, MSG_DONTWAIT));
    close(client);
    close(server);
    close_gate(ready);
    unlink("server");
}

TEST(waiting_receiver) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        for (int i = 0; i < 2; i++) {
            give(ready);
            say("child: %s", receive(pair[1], 50, 0));
        }
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("sending");
    MUST(write(pair[0], "message", 7));
    await(ready);
    until_asleep(child);
    say("shutting down");
    MUST(shutdown(pair[1], SHUT_RD));
    say("%s", outcome(child));
    SHOW(send(pair[0], "x", 1, MSG_NOSIGNAL));
    close_pair(pair);
    close_gate(ready);
}

TEST(how_much) {
    int pair[2], waiting = -1;
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
    MUST(ioctl(pair[1], FIONREAD, &waiting));
    say("empty: %d", waiting);
    MUST(write(pair[0], "first", 5));
    MUST(write(pair[0], "and second", 10));
    // Only the next message counts.
    MUST(ioctl(pair[1], FIONREAD, &waiting));
    say("two messages: %d", waiting);
    take(pair[1], 50, 0);
    MUST(ioctl(pair[1], FIONREAD, &waiting));
    say("one left: %d", waiting);
    close_pair(pair);
}

// musl makes several calls of sendmsg out of this.
static int send_several(int fd, struct mmsghdr *messages, unsigned count, int flags) {
    return syscall(SYS_sendmmsg, fd, messages, count, flags);
}

TEST(several_at_once) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
    struct iovec out[] = {{"one", 3}, {"two two", 7}, {"three", 5}};
    struct mmsghdr messages[3] = {};
    for (int i = 0; i < 3; i++) messages[i].msg_hdr = (struct msghdr){.msg_iov = &out[i], .msg_iovlen = 1};
    SHOW(send_several(pair[0], messages, 3, 0));
    say("lengths %u %u %u", messages[0].msg_len, messages[1].msg_len, messages[2].msg_len);
    char bytes[5][5];
    struct iovec in[5];
    struct mmsghdr received[5] = {};
    for (int i = 0; i < 5; i++) {
        in[i] = (struct iovec){bytes[i], sizeof bytes[i]};
        received[i].msg_hdr = (struct msghdr){.msg_iov = &in[i], .msg_iovlen = 1};
    }
    // Takes what is there, without waiting for the rest.
    int count = recvmmsg(pair[1], received, 5, MSG_WAITFORONE, NULL);
    say("received %d", count);
    for (int i = 0; i < count; i++) {
        say("%u \"%.*s\"%s", received[i].msg_len, received[i].msg_len, bytes[i],
            received[i].msg_hdr.msg_flags & MSG_TRUNC ? " MSG_TRUNC" : "");
    }
    SHOW(recvmmsg(pair[1], received, 5, MSG_DONTWAIT, NULL));
    // Not more than asked for.
    MUST(send_several(pair[0], messages, 3, 0));
    SHOW(recvmmsg(pair[1], received, 2, 0, NULL));
    SHOW(recvmmsg(pair[1], received, 2, MSG_DONTWAIT, NULL));
    close(pair[1]);
    SHOW(send_several(pair[0], messages, 3, MSG_NOSIGNAL));
    close(pair[0]);
}

TEST(many_senders) {
    // Four processes send numbered messages to one server. None gets lost, and those of each stay in order.
    int server = serve("server", SOCK_DGRAM);
    const int each = 500;
    pid_t senders[4];
    for (int i = 0; i < COUNT(senders); i++) {
        senders[i] = fork();
        if (senders[i]) continue;
        int fd = connected("server", SOCK_DGRAM);
        for (int number = 0; number < each; number++) {
            int message[2] = {i, number};
            if (send(fd, message, sizeof message, 0) != sizeof message) _exit(1);
        }
        _exit(0);
    }
    int next[4] = {};
    bool in_order = true;
    for (int i = 0; i < each * COUNT(senders); i++) {
        int message[2] = {-1, -1};
        if (MUST(recv(server, message, sizeof message, 0)) != sizeof message || message[0] < 0 || message[0] > 3) break;
        in_order &= message[1] == next[message[0]]++;
    }
    say("received %d %d %d %d, in order: %d", next[0], next[1], next[2], next[3], in_order);
    for (int i = 0; i < COUNT(senders); i++) say("%s", outcome(senders[i]));
    close(server);
    unlink("server");
}
