// TCP connections over the loopback interface: how they begin and how they end.
#include "loopback.h"

TEST(connect_and_accept) {
    int server = MUST(socket(AF_INET, SOCK_STREAM, 0));
    Address any = address("127.0.0.1", 0);
    SHOW(bind(server, &any.any, sizeof any.v4));
    SHOW(listen(server, 5));
    Address here = own_address(server);
    say("listens on %s, and got a port: %d", address_text(&here), port_of(&here) > 0);

    int client = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(client, &here.any, sizeof here.v4));
    Address from;
    socklen_t size = sizeof from;
    int accepted = MUST(accept(server, &from.any, &size));
    say("accepted a connection from %s, %u bytes", address_text(&from), size);
    say("the client's own address: %d", same_address(from, own_address(client)));
    say("the client's peer is the listener: %d", same_address(peer_address(client), here));
    say("the accepted one has the listener's address: %d", same_address(own_address(accepted), here));
    say("and its peer is the client: %d", same_address(peer_address(accepted), from));

    SHOW(write(client, "question", 8));
    say("server reads %s", read_text(accepted));
    SHOW(write(accepted, "answer", 6));
    say("client reads %s", read_text(client));
    close(client);
    say("server reads %s", read_text(accepted));
    say("and again %s", read_text(accepted));
    close(accepted);
    close(server);
}

TEST(accept_flags) {
    int server = listener("127.0.0.1");
    // What the listener has is not inherited.
    set_nonblocking(server, true);
    int first = connected_to(own_address(server)), second = connected_to(own_address(server));
    wait_for(server, POLLIN);
    int plain = MUST(accept(server, NULL, NULL));
    wait_for(server, POLLIN);
    int with_flags = MUST(accept4(server, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC));
    say("accept: nonblocking %d, close on exec %d", !!(fcntl(plain, F_GETFL) & O_NONBLOCK), fcntl(plain, F_GETFD));
    say("accept4: nonblocking %d, close on exec %d", !!(fcntl(with_flags, F_GETFL) & O_NONBLOCK), fcntl(with_flags, F_GETFD));
    say("read and write: %d", (fcntl(plain, F_GETFL) & O_ACCMODE) == O_RDWR);
    SHOW(accept4(server, NULL, NULL, 1));
    close(first);
    close(second);
    close(plain);
    close(with_flags);
    close(server);
}

TEST(not_connected) {
    char byte;
    Address peer;
    socklen_t size = sizeof peer;
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    say("%s", state(fd));
    SHOW(read(fd, &byte, 1));
    SHOW(send(fd, "x", 1, MSG_NOSIGNAL));
    SHOW(shutdown(fd, SHUT_RDWR));
    SHOW(getpeername(fd, &peer.any, &size));
    SHOW(accept(fd, NULL, NULL));
    Address own = own_address(fd);
    say("%s, port %d", address_text(&own), port_of(&own));
    // listen() without bind() takes a free port on all addresses.
    SHOW(listen(fd, 1));
    own = own_address(fd);
    say("%s, with a port: %d", address_text(&own), port_of(&own) > 0);
    say("%s", state(fd));
    close(fd);
}

TEST(refused) {
    // Nobody else can have this port, and nobody listens.
    int other = bound("127.0.0.1", SOCK_STREAM, 0);
    Address nobody = own_address(other);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &nobody.any, sizeof nobody.v4));
    say("SO_ERROR %s, %s", socket_error(fd), state(fd));
    // The same socket can try again.
    SHOW(connect(fd, &nobody.any, sizeof nobody.v4));
    MUST(listen(other, 1));
    SHOW(connect(fd, &nobody.any, sizeof nobody.v4));
    close(fd);
    close(other);
}

TEST(connect_without_waiting) {
    int server = listener("127.0.0.1");
    Address there = own_address(server);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &there.any, sizeof there.v4));
    say("%s", wait_for(fd, POLLOUT));
    say("SO_ERROR %s", socket_error(fd));
    // Some programs ask by calling connect again.
    SHOW(connect(fd, &there.any, sizeof there.v4));
    SHOW(connect(fd, &there.any, sizeof there.v4));
    close(fd);
    close(server);
}

TEST(refused_without_waiting) {
    int other = bound("127.0.0.1", SOCK_STREAM, 0);
    Address nobody = own_address(other);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &nobody.any, sizeof nobody.v4));
    say("%s", wait_for(fd, POLLERR | POLLHUP));
    say("SO_ERROR %s", socket_error(fd));
    say("SO_ERROR %s, %s", socket_error(fd), state(fd));
    close(fd);

    // Without a look at SO_ERROR, the next call reports it.
    fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    connect(fd, &nobody.any, sizeof nobody.v4);
    wait_for(fd, POLLERR | POLLHUP);
    say("read %s", read_text(fd));
    say("SO_ERROR %s", socket_error(fd));
    close(fd);
    close(other);
}

TEST(accept_order) {
    int server = listener("127.0.0.1");
    set_nonblocking(server, true);
    SHOW(accept(server, NULL, NULL));
    say("%s", state(server));
    // They are connected, and can send, before anybody accepts them.
    int clients[3];
    for (int i = 0; i < 3; i++) {
        clients[i] = connected_to(own_address(server));
        MUST(write(clients[i], &"abc"[i], 1));
    }
    say("%s", wait_for(server, POLLIN));
    for (int i = 0; i < 3; i++) {
        wait_for(server, POLLIN);
        int fd = MUST(accept(server, NULL, NULL));
        say("%s", read_text(fd));
        close(fd);
    }
    SHOW(accept(server, NULL, NULL));
    say("%s", state(server));
    for (int i = 0; i < 3; i++) close(clients[i]);
    close(server);
}

TEST(accept_waits) {
    int server = listener("127.0.0.1");
    pid_t child = MUST(fork());
    if (child == 0) {
        until_asleep(getppid());
        int fd = connected_to(own_address(server));
        until_asleep(getppid());
        MUST(write(fd, "late", 4));
        _exit(0);
    }
    int fd = MUST(accept(server, NULL, NULL));
    say("read %s", read_text(fd));
    say("child: %s", outcome(child));
    close(fd);
    close(server);
}

TEST(half_close) {
    Connection c = connection();
    MUST(write(c.client, "request", 7));
    SHOW(shutdown(c.client, SHUT_WR));
    say("server: %s", wait_for(c.server, POLLIN | POLLRDHUP));
    say("server reads %s", read_text(c.server));
    say("server reads %s", read_text(c.server));
    say("client: %s", state(c.client));
    SHOW(send(c.client, "more", 4, MSG_NOSIGNAL));
    // The other direction still works.
    SHOW(write(c.server, "answer", 6));
    say("client reads %s", read_text(c.client));
    SHOW(shutdown(c.server, SHUT_WR));
    say("client: %s", wait_for(c.client, POLLIN | POLLHUP));
    say("client reads %s", read_text(c.client));
    say("server: %s", wait_for(c.server, POLLHUP));
    close_connection(c);
}

TEST(shutdown_wakes_reader) {
    Connection c = connection();
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        give(ready);
        say("reader gets %s", read_text(c.client));
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    MUST(shutdown(c.client, SHUT_RDWR));
    say("reader: %s", outcome(child));
    say("the other side reads %s", read_text(c.server));
    close_gate(ready);
    close_connection(c);
}

TEST(shutdown_wakes_accept) {
    int server = listener("127.0.0.1");
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        give(ready);
        SHOW(accept(server, NULL, NULL));
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    MUST(shutdown(server, SHUT_RDWR));
    say("child: %s", outcome(child));
    close_gate(ready);
    close(server);
}

TEST(reset) {
    // This is how a program drops a connection without a proper end.
    Connection c = connection();
    struct linger now = {.l_onoff = 1, .l_linger = 0};
    MUST(setsockopt(c.client, SOL_SOCKET, SO_LINGER, &now, sizeof now));
    MUST(write(c.client, "last", 4));
    wait_for(c.server, POLLIN);
    close(c.client);
    say("%s", wait_for(c.server, POLLERR | POLLHUP));
    // What had arrived before can still be read. The error comes once.
    say("read %s", read_text(c.server));
    say("read %s", read_text(c.server));
    say("read %s", read_text(c.server));
    SHOW(send(c.server, "x", 1, MSG_NOSIGNAL));
    say("%s", state(c.server));
    Address peer;
    socklen_t size = sizeof peer;
    SHOW(getpeername(c.server, &peer.any, &size));
    close(c.server);
}

TEST(reset_by_unread_data) {
    Connection c = connection();
    MUST(write(c.client, "nobody reads this", 17));
    wait_for(c.server, POLLIN);
    close(c.server);
    say("%s", wait_for(c.client, POLLERR | POLLHUP));
    say("SO_ERROR %s", socket_error(c.client));
    say("read %s", read_text(c.client));
    close(c.client);
}

TEST(write_after_the_end) {
    Connection c = connection();
    MUST(write(c.server, "bye", 3));
    close(c.server);
    say("%s", wait_for(c.client, POLLIN | POLLRDHUP));
    // Nobody can know yet that the other side does not even read any more.
    SHOW(send(c.client, "first", 5, MSG_NOSIGNAL));
    say("%s", wait_for(c.client, POLLERR | POLLHUP));
    SHOW(send(c.client, "second", 6, MSG_NOSIGNAL));
    say("read %s", read_text(c.client));
    say("read %s", read_text(c.client));
    close(c.client);
}

static volatile sig_atomic_t signals;
static void count_signal(UNUSED int number) { signals++; }

TEST(broken_pipe) {
    Connection c = connection();
    MUST(shutdown(c.client, SHUT_WR));
    pid_t child = MUST(fork());
    if (child == 0) {
        write(c.client, "x", 1);
        _exit(0);
    }
    say("%s", outcome(child));
    signals = 0;
    signal(SIGPIPE, count_signal);
    SHOW(write(c.client, "x", 1));
    say("%d signals", (int)signals);
    SHOW(send(c.client, "x", 1, MSG_NOSIGNAL));
    say("%d signals", (int)signals);
    signal(SIGPIPE, SIG_DFL);
    close_connection(c);
}

TEST(gone_before_accept) {
    int server = listener("127.0.0.1");
    int fd = connected_to(own_address(server));
    MUST(write(fd, "last words", 10));
    close(fd);
    int accepted = MUST(accept(server, NULL, NULL));
    say("read %s", read_text(accepted));
    say("read %s", read_text(accepted));
    close(accepted);
    close(server);
}

TEST(listener_closes) {
    // Whoever is still in the queue loses the connection.
    int server = listener("127.0.0.1");
    int fd = connected_to(own_address(server));
    say("%s", state(fd));
    close(server);
    say("%s", wait_for(fd, POLLERR | POLLHUP));
    say("read %s", read_text(fd));
    close(fd);
}

static struct tcp_info info_of(int fd) {
    struct tcp_info info = {0};
    socklen_t size = sizeof info;
    MUST(getsockopt(fd, IPPROTO_TCP, TCP_INFO, &info, &size));
    return info;
}

TEST(full_queue) {
    int server = bound("127.0.0.1", SOCK_STREAM, 0);
    Address there = own_address(server);
    // A queue of 1 has room for 2.
    MUST(listen(server, 1));
    int first = connected_to(there), second = connected_to(there);
    // For a listener, this is the length of the queue.
    SOON(info_of(server).tcpi_unacked == 2);
    int third = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(third, &there.any, sizeof there.v4));
    // It is not refused, but has to wait.
    struct pollfd one = {third, POLLOUT, 0};
    say("after a while: %s", poll(&one, 1, 100) == 0 ? "still waiting" : events(one.revents));
    SHOW(connect(third, &there.any, sizeof there.v4));
    close(MUST(accept(server, NULL, NULL)));
    say("after an accept: %s", wait_for(third, POLLOUT));
    say("SO_ERROR %s", socket_error(third));
    close(first);
    close(second);
    close(third);
    close(server);
}

static const char *tcp_state(int fd) {
    static const char *names[] = {
        "0", "ESTABLISHED", "SYN_SENT", "SYN_RECV", "FIN_WAIT1", "FIN_WAIT2", "TIME_WAIT", "CLOSE", "CLOSE_WAIT",
        "LAST_ACK", "LISTEN", "CLOSING",
    };
    unsigned number = info_of(fd).tcpi_state;
    return number < (unsigned)COUNT(names) ? names[number] : "unknown";
}

TEST(states) {
    // Redis looks at this to see whether a client that waits is still there.
    int server = MUST(socket(AF_INET, SOCK_STREAM, 0));
    say("new: %s", tcp_state(server));
    MUST(listen(server, 1));
    say("listening: %s", tcp_state(server));
    close(server);
    Connection c = connection();
    say("connected: %s and %s", tcp_state(c.client), tcp_state(c.server));
    MUST(shutdown(c.client, SHUT_WR));
    SOON(info_of(c.client).tcpi_state == TCP_FIN_WAIT2);
    say("one side has ended: %s and %s", tcp_state(c.client), tcp_state(c.server));
    MUST(shutdown(c.server, SHUT_WR));
    SOON(info_of(c.client).tcpi_state == TCP_CLOSE && info_of(c.server).tcpi_state == TCP_CLOSE);
    say("both have: %s and %s", tcp_state(c.client), tcp_state(c.server));
    close_connection(c);
}

TEST(shared_by_fork) {
    // The connection ends when the last process closes it.
    Connection c = connection();
    Gate go = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        await(go);
        MUST(write(c.client, "from the child", 14));
        _exit(0);
    }
    close(c.client);
    say("%s", state(c.server));
    give(go);
    say("read %s", read_text(c.server));
    say("read %s", read_text(c.server));
    say("child: %s", outcome(child));
    // shutdown() ends it for everybody.
    c = connection();
    child = MUST(fork());
    if (child == 0) {
        MUST(shutdown(c.client, SHUT_WR));
        _exit(0);
    }
    outcome(child);
    say("read %s", read_text(c.server));
    SHOW(send(c.client, "x", 1, MSG_NOSIGNAL));
    close_gate(go);
    close_connection(c);
}
