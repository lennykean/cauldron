// When epoll reports a socket, and above all when it reports it again. Event loops with
// edge triggering, like those of nginx, Go, libuv and Tokio, hang if one report is missing.
// epoll with other files, threads and signals is in other tests.
#include "net.h"
#include <sys/epoll.h>

static int open_epoll(void) {
    return MUST(epoll_create1(EPOLL_CLOEXEC));
}

static void watch(int epoll, int fd, uint32_t events) {
    struct epoll_event event = {.events = events, .data.fd = fd};
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event));
}

static void change(int epoll, int fd, uint32_t events) {
    struct epoll_event event = {.events = events, .data.fd = fd};
    MUST(epoll_ctl(epoll, EPOLL_CTL_MOD, fd, &event));
}

// What epoll reports at this moment, for one watched socket.
static const char *reported(int epoll) {
    struct epoll_event events[4];
    settle();
    int count = epoll_wait(epoll, events, 4, 0);
    if (count == -1) return error_name(errno);
    if (count == 0) return "nothing";
    if (count > 1) return "more than one";
    return event_names(events[0].events);
}

typedef struct { const char *name; Pair pair; } Named;

// The same test for a TCP connection and a pair of Unix sockets.
#define FOR_BOTH(it) \
    for (Named it = {"TCP", tcp_pair("127.0.0.1")}; it.name; \
        close_pair(it.pair), it = it.name[0] == 'T' ? (Named){"Unix", unix_pair(SOCK_STREAM)} : (Named){0})

TEST(level_triggered) {
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, EPOLLIN);
        say("%s: %s", it.name, reported(epoll));
        MUST(send(it.pair.client, "abcd", 4, 0));
        say("with data: %s", reported(epoll));
        say("again: %s", reported(epoll));
        receive_part(it.pair.server, 2, 0);
        say("after reading a part: %s", reported(epoll));
        receive(it.pair.server);
        say("after reading everything: %s", reported(epoll));
        close(epoll);
    }
}

TEST(new_data) {
    // Every arrival is reported, also if there is still something to read.
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, EPOLLIN | EPOLLET);
        MUST(send(it.pair.client, "ab", 2, 0));
        say("%s: %s", it.name, reported(epoll));
        say("again: %s", reported(epoll));
        MUST(send(it.pair.client, "cd", 2, 0));
        say("more data, with some left: %s", reported(epoll));
        receive_part(it.pair.server, 1, 0);
        say("after reading a part: %s", reported(epoll));
        receive(it.pair.server);
        say("after reading everything: %s", reported(epoll));
        MUST(send(it.pair.client, "ef", 2, 0));
        MUST(send(it.pair.client, "gh", 2, 0));
        say("two arrivals: %s", reported(epoll));
        say("again: %s", reported(epoll));
        close(epoll);
    }
}

TEST(both_directions) {
    // How nginx and Go watch a connection. OUT comes along with every other event.
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET);
        say("%s, new: %s", it.name, reported(epoll));
        say("again: %s", reported(epoll));
        MUST(send(it.pair.client, "ab", 2, 0));
        say("data arrives: %s", reported(epoll));
        receive(it.pair.server);
        say("after reading it: %s", reported(epoll));
        MUST(shutdown(it.pair.client, SHUT_WR));
        say("the other side ends: %s", reported(epoll));
        say("again: %s", reported(epoll));
        close(epoll);
    }
}

TEST(the_other_side_reads) {
    // The buffer was never full. A Unix socket reports that there is room all the same.
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, EPOLLIN | EPOLLOUT | EPOLLET);
        say("%s, new: %s", it.name, reported(epoll));
        MUST(send(it.pair.server, "ab", 2, 0));
        say("after a send: %s", reported(epoll));
        receive(it.pair.client);
        say("after the other side read it: %s", reported(epoll));
        close(epoll);
    }
}

TEST(room_again) {
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, EPOLLOUT | EPOLLET);
        say("%s, new: %s", it.name, reported(epoll));
        static char block[65536];
        while (send(it.pair.server, block, sizeof block, MSG_DONTWAIT) > 0) {}
        say("full: %s", error_name(errno));
        // Until the other side reads, there is no news. TCP may still move data around.
        reported(epoll);
        say("nothing is read: %s", reported(epoll));
        struct epoll_event event;
        int found = 0;
        for (int64_t end = now_ms() + 3000; !found && now_ms() < end;) {
            while (recv(it.pair.client, block, sizeof block, MSG_DONTWAIT) > 0) {}
            found = epoll_wait(epoll, &event, 1, 10);
        }
        say("everything is read: %s", found == 1 ? event_names(event.events) : "nothing");
        say("send: %s", result(send(it.pair.server, block, 100, MSG_DONTWAIT)));
        close(epoll);
    }
}

TEST(added_late) {
    // What is already true is reported when the socket is added, and again after a change.
    FOR_BOTH(it) {
        int epoll = open_epoll();
        MUST(send(it.pair.client, "ab", 2, 0));
        settle();
        watch(epoll, it.pair.server, EPOLLIN | EPOLLET);
        say("%s: %s", it.name, reported(epoll));
        say("again: %s", reported(epoll));
        change(epoll, it.pair.server, EPOLLIN | EPOLLET);
        say("after changing nothing: %s", reported(epoll));
        change(epoll, it.pair.server, EPOLLOUT | EPOLLET);
        say("only for OUT: %s", reported(epoll));
        MUST(send(it.pair.client, "cd", 2, 0));
        say("data arrives: %s", reported(epoll));
        close(epoll);
    }
}

TEST(one_shot) {
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, EPOLLIN | EPOLLONESHOT);
        MUST(send(it.pair.client, "ab", 2, 0));
        say("%s: %s", it.name, reported(epoll));
        MUST(send(it.pair.client, "cd", 2, 0));
        say("more data: %s", reported(epoll));
        close(it.pair.client);
        it.pair.client = -1;
        say("the other side closes: %s", reported(epoll));
        change(epoll, it.pair.server, EPOLLIN | EPOLLRDHUP | EPOLLONESHOT);
        say("asked again: %s", reported(epoll));
        close(epoll);
    }
}

TEST(the_other_side_closes) {
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, EPOLLIN | EPOLLRDHUP | EPOLLET);
        MUST(send(it.pair.client, "last", 4, 0));
        close(it.pair.client);
        it.pair.client = -1;
        say("%s: %s", it.name, reported(epoll));
        say("receive: %s", receive(it.pair.server));
        say("receive: %s", receive(it.pair.server));
        say("again: %s", reported(epoll));
        // The answer to this is a reset, on TCP.
        say("send: %s", transmit(it.pair.server, "x"));
        say("after sending: %s", reported(epoll));
        close(epoll);
    }
}

TEST(without_asking) {
    // ERR and HUP are always reported, RDHUP only if somebody asks.
    FOR_BOTH(it) {
        int epoll = open_epoll();
        watch(epoll, it.pair.server, 0);
        say("%s: %s", it.name, reported(epoll));
        MUST(send(it.pair.client, "ab", 2, 0));
        say("data arrives: %s", reported(epoll));
        MUST(shutdown(it.pair.client, SHUT_WR));
        say("the other side ends: %s", reported(epoll));
        MUST(shutdown(it.pair.server, SHUT_WR));
        say("both sides end: %s", reported(epoll));
        close(epoll);
    }
}

TEST(reset) {
    Pair pair = tcp_pair("127.0.0.1");
    int epoll = open_epoll();
    watch(epoll, pair.server, EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET);
    reported(epoll);
    reset_on_close(pair.client);
    close(pair.client);
    say("reset: %s", reported(epoll));
    say("again: %s", reported(epoll));
    say("receive: %s", receive(pair.server));
    say("after reading the error: %s", reported(epoll));
    close(epoll);
    close(pair.server);
}

TEST(connecting) {
    int listener = listen_on("127.0.0.1", "server", 4);
    Address to = own_address(listener);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    int epoll = open_epoll();
    watch(epoll, fd, EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET);
    // libuv and others add it before they connect.
    say("not connected yet: %s", reported(epoll));
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("connected: %s", reported(epoll));
    say("again: %s", reported(epoll));
    say("SO_ERROR: %s", pending_error(fd));
    close(fd);

    fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    watch(epoll, fd, EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET);
    reported(epoll);
    to = ip("127.0.0.1", 1);
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("refused: %s", reported(epoll));
    say("SO_ERROR: %s", pending_error(fd));
    say("again: %s", reported(epoll));
    close(fd);
    close(epoll);
    close(listener);
}

TEST(listener) {
    // Two clients can come with one report. Who accepts only one of them waits forever.
    int listener = listen_on("127.0.0.1", "server", 8);
    set_blocking(listener, false);
    int epoll = open_epoll();
    watch(epoll, listener, EPOLLIN | EPOLLET);
    say("new: %s", reported(epoll));
    int clients[3];
    for (int i = 0; i < 2; i++) clients[i] = connect_to(listener, 0);
    say("two clients: %s", reported(epoll));
    close(MUST(accept(listener, NULL, NULL)));
    say("after accepting one: %s", reported(epoll));
    clients[2] = connect_to(listener, 0);
    say("a third client: %s", reported(epoll));
    close(MUST(accept(listener, NULL, NULL)));
    close(MUST(accept(listener, NULL, NULL)));
    SHOW(accept(listener, NULL, NULL));
    say("after accepting all: %s", reported(epoll));
    for (int i = 0; i < 3; i++) close(clients[i]);
    close(epoll);
    close(listener);
}

TEST(accepted_with_data) {
    // The request is often there before the server watches the new connection.
    int listener = listen_on("127.0.0.1", "server", 8);
    int client = connect_to(listener, 0);
    MUST(send(client, "GET /", 5, 0));
    settle();
    int server = MUST(accept4(listener, NULL, NULL, SOCK_NONBLOCK));
    int epoll = open_epoll();
    watch(epoll, server, EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET);
    say("first report: %s", reported(epoll));
    say("again: %s", reported(epoll));
    close(epoll);
    close(server);
    close(client);
    close(listener);
}

TEST(packets) {
    int server = MUST(socket(AF_INET, SOCK_DGRAM, 0)), client = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address at = ip("127.0.0.1", 0);
    MUST(bind(server, &at.any, 16));
    at = own_address(server);
    MUST(connect(client, &at.any, 16));
    int epoll = open_epoll();
    watch(epoll, server, EPOLLIN | EPOLLOUT | EPOLLET);
    say("new: %s", reported(epoll));
    MUST(send(client, "one", 3, 0));
    MUST(send(client, "two", 3, 0));
    say("two packets: %s", reported(epoll));
    say("receive: %s", receive(server));
    say("after reading one: %s", reported(epoll));
    MUST(send(client, "three", 5, 0));
    say("a third one: %s", reported(epoll));
    close(epoll);
    epoll = open_epoll();
    watch(epoll, client, EPOLLIN | EPOLLOUT | EPOLLET);
    reported(epoll);
    close(server);
    MUST(send(client, "lost", 4, 0));
    say("nobody is there any more: %s", reported(epoll));
    say("receive: %s", receive(client));
    say("after reading the error: %s", reported(epoll));
    close(epoll);
    close(client);
}

TEST(full_unix_receiver) {
    // The sender waits for room in the queue of somebody else.
    socklen_t size;
    Address at = unix_name("receiver", &size);
    int receiver = MUST(socket(AF_UNIX, SOCK_DGRAM, 0)), sender = MUST(socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0));
    MUST(bind(receiver, &at.any, size));
    MUST(connect(sender, &at.any, size));
    int epoll = open_epoll();
    watch(epoll, sender, EPOLLOUT | EPOLLET);
    say("new: %s", reported(epoll));
    while (send(sender, "x", 1, 0) == 1) {}
    say("full: %s, %s", error_name(errno), reported(epoll));
    receive(receiver);
    say("after one was read: %s", reported(epoll));
    say("send: %s", transmit(sender, "x"));
    close(epoll);
    close(sender);
    close(receiver);
    unlink("receiver");
}
