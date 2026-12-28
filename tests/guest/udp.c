// UDP on the loopback address, for IPv4 and IPv6. The container has no other network.
// Options, broadcast, multicast and what comes with a message are in udp_options.
#include "udp.h"

TEST(exchange) {
    int server = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    Address at = own_address(server);
    say("server: %s, has a port: %d", host_of(&at), port_of(&at) > 0);
    Address own = own_address(client);
    say("client: %s, port %d", host_of(&own), port_of(&own));
    SHOW(send_to(client, "question", at));
    // Sending gave it a port.
    own = own_address(client);
    say("client: %s, has a port: %d", host_of(&own), port_of(&own) > 0);
    Address from = {};
    say("%s", receive(server, &from, 0));
    say("from %s, the client's port: %d", host_of(&from), port_of(&from) == port_of(&own));
    SHOW(send_to(server, "answer", from));
    say("%s", receive(client, &from, 0));
    say("from the server, every byte is right: %d", same(&from, &at));
    close(client);
    close(server);
}

TEST(kinds) {
    int fd = udp_socket("127.0.0.1");
    say("SO_TYPE %d, SO_DOMAIN %d, SO_PROTOCOL %d, SO_ERROR %d", option(fd, SOL_SOCKET, SO_TYPE),
        option(fd, SOL_SOCKET, SO_DOMAIN), option(fd, SOL_SOCKET, SO_PROTOCOL), option(fd, SOL_SOCKET, SO_ERROR));
    close(fd);
    fd = MUST(socket(AF_INET6, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, IPPROTO_UDP));
    say("SO_DOMAIN %d, SO_PROTOCOL %d, O_NONBLOCK %d, descriptor flags %d", option(fd, SOL_SOCKET, SO_DOMAIN),
        option(fd, SOL_SOCKET, SO_PROTOCOL), !!(fcntl(fd, F_GETFL) & O_NONBLOCK), fcntl(fd, F_GETFD));
    say("%s", receive(fd, NULL, 0));
    close(fd);
    SHOW(socket(AF_INET, SOCK_DGRAM, IPPROTO_TCP));
    SHOW(socket(AF_INET, SOCK_STREAM, IPPROTO_UDP));
}

TEST(borders) {
    int server = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    MUST(connect_to(client, own_address(server)));
    SHOW(send(client, "first", 5, 0));
    struct iovec parts[] = {{"second ", 7}, {"message", 7}};
    SHOW(writev(client, parts, COUNT(parts)));
    SHOW(send(client, "", 0, 0));
    SHOW(write(client, "last", 4));
    for (int i = 0; i < 4; i++) say("%s", receive(server, NULL, 0));
    say("%s", receive(server, NULL, MSG_DONTWAIT));
    close(client);
    close(server);
}

TEST(too_little_room) {
    int server = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    MUST(connect_to(client, own_address(server)));
    MUST(write(client, "a long message", 14));
    MUST(write(client, "next", 4));
    soon(server, POLLIN);
    // How programs find out how long the message is. FIONREAD counts only the first one.
    int waiting = -1;
    MUST(ioctl(server, FIONREAD, &waiting));
    say("FIONREAD %d", waiting);
    char bytes[6];
    SHOW(recv(server, bytes, sizeof bytes, MSG_PEEK | MSG_TRUNC));
    struct iovec to = {bytes, sizeof bytes};
    struct msghdr message = {.msg_iov = &to, .msg_iovlen = 1};
    SHOW(recvmsg(server, &message, 0));
    say("%.6s, MSG_TRUNC %d", bytes, !!(message.msg_flags & MSG_TRUNC));
    // The rest of it is lost.
    say("%s", receive(server, NULL, 0));
    MUST(ioctl(server, FIONREAD, &waiting));
    say("FIONREAD %d", waiting);
    close(client);
    close(server);
}

TEST(events) {
    int server = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    say("%s", state(server));
    MUST(send_to(client, "x", own_address(server)));
    say("%s", soon(server, POLLIN));
    receive(server, NULL, 0);
    say("%s", state(server));
    // The other end can not close anything.
    close(client);
    say("%s", state(server));
    close(server);
}

TEST(connected) {
    int server = bound("127.0.0.1"), other = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    SHOW(connect_to(client, own_address(server)));
    Address own = own_address(client), peer = {}, at = own_address(server);
    say("client: %s, has a port: %d", host_of(&own), port_of(&own) > 0);
    socklen_t length = sizeof peer;
    MUST(getpeername(client, &peer.any, &length));
    say("peer: %s, the server's port: %d", host_of(&peer), port_of(&peer) == port_of(&at));
    SHOW(send(client, "hello", 5, 0));
    say("%s", receive(server, NULL, 0));
    // Only messages from the server arrive.
    SHOW(send_to(other, "spam", own));
    SHOW(send_to(server, "for you", own));
    say("%s", receive(client, NULL, 0));
    // But it can send to others, and choose another server.
    SHOW(send_to(client, "aside", own_address(other)));
    Address from;
    say("%s", receive(other, &from, 0));
    SHOW(connect_to(client, own_address(other)));
    say("the same port: %d", port_of(&own) == port_of(&from));
    SHOW(write(client, "you now", 7));
    say("%s", receive(other, NULL, 0));
    // Without a server again. getaddrinfo does this to compare addresses.
    Address nobody = {.any.sa_family = AF_UNSPEC};
    SHOW(connect_to(client, nobody));
    own = own_address(client);
    say("client: %s, port %d", host_of(&own), port_of(&own));
    SHOW(getpeername(client, &peer.any, &length));
    SHOW(write(client, "x", 1));
    close(client);
    close(other);
    close(server);
}

TEST(nobody_there) {
    int gone = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    Address nobody = own_address(gone);
    close(gone);
    // Without a connection, a program does not learn that nobody is there.
    SHOW(send_to(client, "x", nobody));
    SHOW(send_to(client, "x", nobody));
    say("%s", receive(client, NULL, MSG_DONTWAIT));
    close(client);
    // With one, the next call returns the error, once.
    client = udp_socket("127.0.0.1");
    MUST(connect_to(client, nobody));
    SHOW(send(client, "x", 1, 0));
    say("poll: %s", soon(client, 0));
    say("%s", receive(client, NULL, 0));
    say("%s", receive(client, NULL, MSG_DONTWAIT));
    SHOW(send(client, "x", 1, 0));
    soon(client, 0);
    SHOW(send(client, "x", 1, 0));
    SHOW(send(client, "x", 1, 0));
    soon(client, 0);
    say("SO_ERROR: %s", error_name(option(client, SOL_SOCKET, SO_ERROR)));
    say("SO_ERROR: %s", error_name(option(client, SOL_SOCKET, SO_ERROR)));
    close(client);
}

TEST(send_errors) {
    int fd = udp_socket("127.0.0.1");
    say("no address: %s", result(send(fd, "x", 1, 0)));
    say("port 0: %s", result(send_to(fd, "x", address("127.0.0.1", 0))));
    say("IPv6 address: %s", result(send_to(fd, "x", address("::1", 9))));
    Address to = address("127.0.0.1", 9);
    say("short address: %s", result(sendto(fd, "x", 1, 0, &to.any, 8)));
    say("no network: %s", result(send_to(fd, "x", address("192.0.2.1", 9))));
    say("connect without network: %s", result(connect_to(fd, address("192.0.2.1", 9))));
    say("getpeername: %s", result(getpeername(fd, &to.any, &(socklen_t){sizeof to})));
    say("listen: %s", result(listen(fd, 5)));
    say("accept: %s", result(accept(fd, NULL, NULL)));
    say("shutdown: %s", result(shutdown(fd, SHUT_RDWR)));
    close(fd);
    fd = udp_socket("::1");
    say("IPv6 without network: %s", result(send_to(fd, "x", address("2001:db8::1", 9))));
    say("connect: %s", result(connect_to(fd, address("2001:db8::1", 9))));
    close(fd);
}

TEST(binding) {
    int one = bound("127.0.0.1"), other = udp_socket("127.0.0.1");
    Address at = own_address(one);
    int port = port_of(&at);
    say("the same address: %s", result(bind_to(other, "127.0.0.1", port)));
    say("all addresses: %s", result(bind_to(other, "0.0.0.0", port)));
    say("the same port on another address: %s", result(bind_to(other, "127.0.0.2", port)));
    say("twice: %s", result(bind_to(other, "127.0.0.3", 0)));
    // Each gets its own messages.
    int client = udp_socket("127.0.0.1");
    MUST(send_to(client, "for the other one", address("127.0.0.2", port)));
    MUST(send_to(client, "for the first one", address("127.0.0.1", port)));
    say("%s", receive(one, NULL, 0));
    say("%s", receive(other, NULL, 0));
    close(client);
    close(one);
    close(other);
    one = udp_socket("127.0.0.1");
    say("not our address: %s", result(bind_to(one, "192.0.2.1", 0)));
    say("the port is free again: %s", result(bind_to(one, "127.0.0.1", port)));
    close(one);
}

TEST(ipv6) {
    int server = bound("::1"), client = udp_socket("::1");
    Address at = own_address(server), from = {};
    say("server: %s, scope %u, flow %u", host_of(&at), at.v6.sin6_scope_id, at.v6.sin6_flowinfo);
    SHOW(send_to(client, "question", at));
    say("%s", receive(server, &from, 0));
    say("from %s", host_of(&from));
    SHOW(send_to(server, "answer", from));
    say("%s", receive(client, &from, 0));
    say("from the server, every byte is right: %d", same(&from, &at));
    close(client);
    close(server);
}

TEST(both_families) {
    // A socket for IPv6 also takes IPv4, unless it is told not to.
    int server = bound("::");
    say("IPV6_V6ONLY %d", option(server, IPPROTO_IPV6, IPV6_V6ONLY));
    Address at = own_address(server), from = {};
    int port = port_of(&at);
    int old = udp_socket("127.0.0.1"), new = udp_socket("::1");
    SHOW(send_to(old, "IPv4", address("127.0.0.1", port)));
    say("%s", receive(server, &from, 0));
    say("from %s", host_of(&from));
    SHOW(send_to(server, "answer", from));
    say("%s", receive(old, &from, 0));
    say("from %s", host_of(&from));
    SHOW(send_to(new, "IPv6", address("::1", port)));
    say("%s", receive(server, &from, 0));
    say("from %s", host_of(&from));
    int late = udp_socket("127.0.0.1");
    say("the port for IPv4: %s", result(bind_to(late, "0.0.0.0", port)));
    close(server);
    server = udp_socket("::1");
    SHOW(set_option(server, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    MUST(bind_to(server, "::", port));
    say("the port for IPv4: %s", result(bind_to(late, "0.0.0.0", port)));
    say("sending to IPv4: %s", result(send_to(server, "x", address("::ffff:127.0.0.1", port))));
    close(late);
    close(old);
    close(new);
    close(server);
}

TEST(largest) {
    static char data[1 << 16], got[1 << 16];
    const struct { const char *host; int most; } families[] = {{"127.0.0.1", 65507}, {"::1", 65527}};
    for (int i = 0; i < COUNT(families); i++) {
        int server = bound(families[i].host), client = udp_socket(families[i].host);
        MUST(connect_to(client, own_address(server)));
        fill(data, sizeof data, 0);
        memset(got, 0, sizeof got);
        SHOW(send(client, data, families[i].most + 1, 0));
        SHOW(send(client, data, families[i].most, 0));
        ssize_t length = recv(server, got, sizeof got, 0);
        say("%zd, right: %d", length, is_filled(got, families[i].most, 0));
        close(client);
        close(server);
    }
}

TEST(timeouts) {
    int fd = bound("127.0.0.1");
    fd_set set;
    FD_ZERO(&set);
    FD_SET(fd, &set);
    struct timeval limit = {0, 30000};
    int64_t start = now_ms();
    int ready = select(fd + 1, &set, NULL, NULL, &limit);
    say("select: %d, %s", ready, waited(start, 30));
    limit = (struct timeval){0, 30000};
    MUST(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit));
    const char *error;
    const char *took = WAIT_IN_TICKS(28, error = receive(fd, NULL, 0));
    say("SO_RCVTIMEO: %s, %s", error, took);
    close(fd);
}

TEST(waiting) {
    int server = bound("127.0.0.1");
    Address at = own_address(server);
    // It talks to itself. The end of a wait without a message only works with a connection.
    MUST(connect_to(server, at));
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        for (int i = 0; i < 2; i++) {
            give(ready);
            say("child: %s", receive(server, NULL, 0));
        }
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("sending");
    MUST(write(server, "to itself", 9));
    await(ready);
    until_asleep(child);
    say("shutting down");
    MUST(shutdown(server, SHUT_RD));
    say("%s", outcome(child));
    close(server);
    close_gate(ready);
}

TEST(nobody_reads) {
    // Sending does not wait. What finds no room is lost, and nobody is told.
    int server = udp_socket("127.0.0.1"), client = udp_socket("127.0.0.1");
    MUST(set_option(server, SOL_SOCKET, SO_RCVBUF, 5000));
    MUST(bind_to(server, "127.0.0.1", 0));
    MUST(connect_to(client, own_address(server)));
    char message[1000] = "";
    int sent = 0, received = 0;
    for (int i = 0; i < 200; i++) {
        snprintf(message, sizeof message, "%d", i);
        sent += send(client, message, sizeof message, 0) == sizeof message;
    }
    say("sent %d", sent);
    // The first ones are there.
    say("%s", soon(server, POLLIN));
    bool in_order = true;
    while (recv(server, message, sizeof message, MSG_DONTWAIT) == sizeof message) in_order &= atoi(message) == received++;
    say("received some: %d, not all: %d, the first ones: %d", received > 0, received < sent, in_order);
    // After that, there is room again.
    MUST(write(client, "more", 4));
    say("%s", receive(server, NULL, 0));
    close(client);
    close(server);
}

TEST(several_at_once) {
    int server = bound("127.0.0.1"), clients[2] = {bound("127.0.0.1"), bound("127.0.0.1")};
    Address at = own_address(server);
    struct iovec out[] = {{"A", 1}, {"AAAA", 4}};
    struct mmsghdr messages[3] = {};
    for (int i = 0; i < 2; i++) {
        messages[i].msg_hdr = (struct msghdr){.msg_name = &at, .msg_namelen = size_of(&at), .msg_iov = &out[i], .msg_iovlen = 1};
    }
    SHOW(syscall(SYS_sendmmsg, clients[0], messages, 2, 0));
    say("lengths %u %u", messages[0].msg_len, messages[1].msg_len);
    MUST(send_to(clients[1], "B", at));
    char bytes[3][10];
    Address from[3] = {};
    struct iovec in[3];
    for (int i = 0; i < 3; i++) {
        in[i] = (struct iovec){bytes[i], sizeof bytes[i]};
        messages[i].msg_hdr = (struct msghdr){.msg_name = &from[i], .msg_namelen = sizeof from[i], .msg_iov = &in[i], .msg_iovlen = 1};
    }
    SHOW(recvmmsg(server, messages, 3, 0, NULL));
    Address first = own_address(clients[0]), second = own_address(clients[1]);
    for (int i = 0; i < 3; i++) {
        say("\"%.*s\", name %d bytes, from client %s", messages[i].msg_len, bytes[i], messages[i].msg_hdr.msg_namelen,
            same(&from[i], &first) ? "A" : same(&from[i], &second) ? "B" : "?");
    }
    close(clients[0]);
    close(clients[1]);
    close(server);
}

// The way musl asks for a name: one socket for all questions and all servers.
TEST(resolver_of_musl) {
    int servers[3] = {bound("127.0.0.1"), bound("127.0.0.2"), bound("127.0.0.3")};
    Address at[3];
    for (int i = 0; i < 3; i++) at[i] = own_address(servers[i]);
    // Nobody is at the third one.
    close(servers[2]);
    int fd = MUST(socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0));
    Address own = address("0.0.0.0", 0);
    MUST(bind(fd, &own.any, sizeof own.v4));
    const char *questions[] = {"A?", "AAAA?"};
    for (int i = 0; i < 2; i++) {
        for (int j = 0; j < 3; j++) {
            ssize_t sent = sendto(fd, questions[i], strlen(questions[i]), MSG_NOSIGNAL, &at[j].any, sizeof at[j].v4);
            say("%s to server %d: %s", questions[i], j, result(sent));
        }
    }
    struct pollfd one = {fd, POLLIN, 0};
    int64_t start = now_ms();
    int ready = poll(&one, 1, 30);
    say("no answer yet: %d, %s", ready, waited(start, 30));
    // The second server answers, but in the other order.
    Address from = {};
    say("%s", receive(servers[1], &from, 0));
    say("%s", receive(servers[1], &from, 0));
    say("asked from %s", host_of(&from));
    SHOW(send_to(servers[1], "AAAA!", from));
    SHOW(send_to(servers[1], "A!", from));
    for (int i = 0; i < 2; i++) {
        SHOW(poll(&one, 1, 5000));
        say("%s", receive(fd, &from, 0));
        say("from server 1: %d", same(&from, &at[1]));
    }
    say("%s", receive(fd, &from, 0));
    close(fd);
    close(servers[0]);
    close(servers[1]);
}

// The way glibc asks: connected to one server, both questions at once.
TEST(resolver_of_glibc) {
    int gone = bound("127.0.0.1"), server = bound("127.0.0.1");
    Address nobody = own_address(gone);
    close(gone);
    struct iovec questions[] = {{"A?", 2}, {"AAAA?", 5}};
    struct mmsghdr messages[2] = {};
    for (int i = 0; i < 2; i++) messages[i].msg_hdr = (struct msghdr){.msg_iov = &questions[i], .msg_iovlen = 1};
    for (int i = 0; i < 2; i++) {
        int fd = MUST(socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, IPPROTO_IP));
        MUST(set_option(fd, IPPROTO_IP, IP_RECVERR, 1));
        MUST(connect_to(fd, i == 0 ? nobody : own_address(server)));
        struct pollfd one = {fd, POLLOUT, 0};
        int ready = poll(&one, 1, 0);
        say("poll: %d %s", ready, events(one.revents));
        long sent = syscall(SYS_sendmmsg, fd, messages, 2, MSG_NOSIGNAL);
        if (i == 0) {
            // It notices at once that nobody is there, perhaps already after the first question.
            one.events = POLLIN;
            MUST(poll(&one, 1, 5000));
            say("sent: %d, poll: %s", sent > 0, events(one.revents & POLLERR));
            close(fd);
            continue;
        }
        say("sent %ld: %u and %u bytes", sent, messages[0].msg_len, messages[1].msg_len);
        Address from = {};
        say("%s", receive(server, &from, 0));
        say("%s", receive(server, &from, 0));
        MUST(send_to(server, "A! and AAAA!", from));
        one.events = POLLIN;
        ready = poll(&one, 1, 5000);
        say("poll: %d %s", ready, events(one.revents));
        int waiting = -1;
        MUST(ioctl(fd, FIONREAD, &waiting));
        say("FIONREAD %d", waiting);
        say("%s", receive(fd, &from, 0));
        close(fd);
    }
    close(server);
}
