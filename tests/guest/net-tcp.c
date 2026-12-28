// TCP on loopback: connecting, accepting, and what each side sees when the other one
// goes away.
#include "net.h"
#include <sys/epoll.h>

// --- Connecting ------------------------------------------------------------------------

// The address of a port where nobody listens. It is not one that the kernel chooses by
// itself: then a new server could get it, or the client, which would connect to itself.
static Address closed_port(const char *address) {
    return ip(address, 1);
}

TEST(refused) {
    Address to = closed_port("127.0.0.1");
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("poll: %s", ready(fd));
    say("SO_ERROR: %s", pending_error(fd));
    say("own name: %s", own_name(fd));
    say("peer name: %s", peer_name(fd));
    say("receive: %s", receive(fd));
    say("send: %s", transmit(fd, "x"));
    SHOW(connect(fd, &to.any, size_of(&to)));
    close(fd);
}

TEST(refused_then_connected) {
    Address to = closed_port("127.0.0.1");
    int listener = listen_on("127.0.0.1", "server", 1);
    Address other = own_address(listener);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    SHOW(connect(fd, &other.any, size_of(&other)));
    say("peer name: %s", peer_name(fd));
    close(fd);
    close(listener);
}

TEST(refused_later) {
    Address to = closed_port("127.0.0.1");
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    settle();
    say("poll: %s", ready(fd));
    say("SO_ERROR: %s", pending_error(fd));
    say("SO_ERROR again: %s", pending_error(fd));
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    say("send: %s", transmit(fd, "x"));
    SHOW(connect(fd, &to.any, size_of(&to)));
    settle();
    say("receive: %s", receive(fd));
    say("receive: %s", receive(fd));
    close(fd);
}

TEST(refused_later_and_connect_again) {
    Address to = closed_port("127.0.0.1");
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    settle();
    SHOW(connect(fd, &to.any, size_of(&to)));
    SHOW(connect(fd, &to.any, size_of(&to)));
    settle();
    say("send: %s", transmit(fd, "x"));
    say("send: %s", transmit(fd, "x"));
    close(fd);
}

TEST(refused_on_ipv6) {
    Address to = closed_port("::1");
    int fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    close(fd);
}

TEST(connect_without_waiting) {
    int listener = listen_on("127.0.0.1", "server", 1);
    Address to = own_address(listener);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    settle();
    say("poll: %s", ready(fd));
    say("SO_ERROR: %s", pending_error(fd));
    say("peer name: %s", peer_name(fd));
    SHOW(connect(fd, &to.any, size_of(&to)));
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("send: %s", transmit(fd, "hello"));
    int server = MUST(accept(listener, NULL, NULL));
    settle();
    say("receive: %s", receive(server));
    close(fd);
    close(server);
    close(listener);
}

TEST(connect_and_send_at_once) {
    int listener = listen_on("127.0.0.1", "server", 1);
    Address to = own_address(listener);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("send: %s", transmit(fd, "early"));
    say("receive: %s", receive(fd));
    close(fd);
    close(listener);
}

TEST(connect_twice) {
    int listener = listen_on("127.0.0.1", "server", 1);
    Address to = own_address(listener);
    Address other = closed_port("127.0.0.1");
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    SHOW(connect(fd, &to.any, size_of(&to)));
    SHOW(connect(fd, &other.any, size_of(&other)));
    say("peer name: %s", peer_name(fd));
    close(fd);
    close(listener);
}

TEST(connect_to_itself) {
    // This happens by accident, when a client looks for a server that is not there yet.
    Address own = ip("127.0.0.1", 0);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    MUST(bind(fd, &own.any, size_of(&own)));
    own = own_address(fd);
    name_port(port_of(&own), "own");
    SHOW(connect(fd, &own.any, size_of(&own)));
    say("names: %s, %s", own_name(fd), peer_name(fd));
    say("send: %s", transmit(fd, "me"));
    settle();
    say("receive: %s", receive(fd));
    MUST(shutdown(fd, SHUT_WR));
    settle();
    say("receive: %s", receive(fd));
    close(fd);
}

TEST(connect_to_any_address) {
    int listener = listen_on("0.0.0.0", "server", 1);
    Address to = own_address(listener);
    say("listening on %s", text_of(&to, size_of(&to)));
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("peer name: %s", peer_name(fd));
    int server = MUST(accept(listener, NULL, NULL));
    say("own name of the other end: %s", own_name(server));
    close(fd);
    close(server);
    close(listener);
}

TEST(connect_to_bad_addresses) {
    int listener = listen_on("127.0.0.1", "server", 1);
    Address to = own_address(listener);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, 0));
    SHOW(connect(fd, &to.any, 1));
    SHOW(connect(fd, &to.any, 8));
    SHOW(connect(fd, &to.any, 15));
    SHOW(connect(fd, &to.any, -1));
    SHOW(connect(fd, &to.any, sizeof(struct sockaddr_storage) + 1));
    SHOW(connect(fd, NULL, 16));
    Address wrong = to;
    wrong.any.sa_family = AF_UNIX;
    SHOW(connect(fd, &wrong.any, 16));
    wrong.any.sa_family = AF_INET6;
    SHOW(connect(fd, &wrong.any, 28));
    wrong = ip("127.0.0.1", 0);
    SHOW(connect(fd, &wrong.any, 16));
    // More than needed is fine.
    SHOW(connect(fd, &to.any, 28));
    close(fd);

    fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    say("with an IPv6 socket:");
    SHOW(connect(fd, &to.any, 16));
    SHOW(connect(fd, &to.any, 28));
    wrong = ip("::1", 1);
    SHOW(connect(fd, &wrong.any, 23));
    SHOW(connect(fd, &wrong.any, 24));
    close(fd);
    close(listener);
}

TEST(connect_without_a_network) {
    // The container of this test only has loopback.
    Address to = ip("192.0.2.1", 80);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    close(fd);
    fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("poll: %s", ready(fd));
    say("SO_ERROR: %s", pending_error(fd));
    close(fd);
    to = ip("2001:db8::1", 80);
    fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    close(fd);
}

TEST(connect_from_a_chosen_address) {
    int listener = listen_on("0.0.0.0", "server", 1);
    Address to = own_address(listener);
    Address from = ip("127.0.0.9", 0);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(bind(fd, &from.any, size_of(&from)));
    to.v4.sin_addr.s_addr = inet_addr("127.0.0.7");
    SHOW(connect(fd, &to.any, size_of(&to)));
    from = own_address(fd);
    name_port(port_of(&from), "client");
    Address peer;
    socklen_t size = sizeof peer;
    int server = MUST(accept(listener, &peer.any, &size));
    say("accept: %s", text_of(&peer, size));
    say("client: %s to %s", own_name(fd), peer_name(fd));
    say("server: %s to %s", own_name(server), peer_name(server));
    close(fd);
    close(server);
    close(listener);
}

TEST(disconnect) {
    int listener = listen_on("127.0.0.1", "server", 4);
    Address to = own_address(listener);
    int fd = connect_to(listener, 0);
    int server = MUST(accept(listener, NULL, NULL));
    Address none;
    memset(&none, 0, sizeof none);
    none.any.sa_family = AF_UNSPEC;
    SHOW(connect(fd, &none.any, sizeof none.v4));
    settle();
    say("poll: %s", ready(fd));
    say("own name: %s", own_name(fd));
    say("peer name: %s", peer_name(fd));
    say("receive: %s", receive(fd));
    say("the other end:");
    say("poll: %s", ready(server));
    say("receive: %s", receive(server));
    // The same socket can connect again.
    SHOW(connect(fd, &to.any, size_of(&to)));
    say("peer name: %s", peer_name(fd));
    close(fd);
    close(server);
    close(listener);
}

// --- Names ---------------------------------------------------------------------------------

TEST(names) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    say("new: %s, %s", own_name(fd), peer_name(fd));
    Address at = ip("127.0.0.1", 0);
    MUST(bind(fd, &at.any, size_of(&at)));
    say("bound: %s, %s", own_name(fd), peer_name(fd));
    MUST(listen(fd, 1));
    say("listening: %s, %s", own_name(fd), peer_name(fd));
    close(fd);
    fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    say("new: %s, %s", own_name(fd), peer_name(fd));
    close(fd);

    Pair pair = tcp_pair("127.0.0.1");
    say("client: %s to %s", own_name(pair.client), peer_name(pair.client));
    say("server: %s to %s", own_name(pair.server), peer_name(pair.server));
    MUST(shutdown(pair.client, SHUT_RDWR));
    settle();
    say("after shutdown: %s to %s", own_name(pair.client), peer_name(pair.client));
    close(pair.server);
    settle();
    say("after the other end closed too: %s to %s", own_name(pair.client), peer_name(pair.client));
    close(pair.client);

    pair = tcp_pair("127.0.0.1");
    reset_on_close(pair.server);
    close(pair.server);
    settle();
    say("after a reset: %s to %s", own_name(pair.client), peer_name(pair.client));
    close(pair.client);
}

TEST(names_in_small_buffers) {
    Pair pair = tcp_pair("127.0.0.1");
    struct { socklen_t room; } rooms[] = {{0}, {1}, {4}, {16}, {100}};
    for (int i = 0; i < COUNT(rooms); i++) {
        unsigned char bytes[128];
        memset(bytes, 0xee, sizeof bytes);
        socklen_t size = rooms[i].room;
        long got = getpeername(pair.client, (struct sockaddr *)bytes, &size);
        int written = 0;
        while (written < 100 && bytes[written] != 0xee) written++;
        // The last eight bytes of the structure are zeros.
        say("%u bytes: %s, size %u, %s", rooms[i].room, result(got), size,
            written == (int)(rooms[i].room < 16 ? rooms[i].room : 16) ? "wrote what fits" : "wrote something else");
    }
    Address address;
    socklen_t size = -1;
    SHOW(getsockname(pair.client, &address.any, &size));
    SHOW(getsockname(pair.client, &address.any, NULL));
    size = 16;
    SHOW(getsockname(pair.client, NULL, &size));
    SHOW(getsockname(-1, &address.any, &size));
    SHOW(getsockname(0, &address.any, &size));
    close_pair(pair);
}

// --- Binding and listening -------------------------------------------------------------------

TEST(bind_errors) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    Address at = ip("192.0.2.1", 0);
    SHOW(bind(fd, &at.any, size_of(&at)));
    at = ip("127.0.0.1", 0);
    SHOW(bind(fd, &at.any, 15));
    SHOW(bind(fd, &at.any, 0));
    SHOW(bind(fd, NULL, 16));
    at.any.sa_family = AF_UNIX;
    SHOW(bind(fd, &at.any, 16));
    at.any.sa_family = AF_INET6;
    SHOW(bind(fd, &at.any, 28));
    // Old programs do not set the family.
    at.any.sa_family = AF_UNSPEC;
    SHOW(bind(fd, &at.any, 16));
    at = ip("0.0.0.0", 0);
    at.any.sa_family = AF_UNSPEC;
    SHOW(bind(fd, &at.any, 16));
    say("own name: %s", own_name(fd));
    at = ip("127.0.0.1", 0);
    SHOW(bind(fd, &at.any, 16));
    close(fd);

    fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    at = ip("127.0.0.1", 0);
    SHOW(bind(fd, &at.any, 16));
    SHOW(bind(fd, &at.any, 28));
    at = ip("::ffff:127.0.0.1", 0);
    SHOW(bind(fd, &at.any, 28));
    say("own name: %s", own_name(fd));
    close(fd);

    Pair pair = tcp_pair("127.0.0.1");
    at = ip("127.0.0.1", 0);
    SHOW(bind(pair.client, &at.any, 16));
    close_pair(pair);
}

// Whether a second socket can have the same port. Each line has the address and options of
// the first and of the second one. A: SO_REUSEADDR, P: SO_REUSEPORT, 6: IPV6_V6ONLY,
// L: it listens.
static int open_as(const char *how, int *port) {
    char address[64], options[8] = "";
    sscanf(how, "%63s %7s", address, options);
    Address at = ip(address, *port);
    int fd = MUST(socket(at.any.sa_family, SOCK_STREAM, 0));
    if (strchr(options, 'A')) MUST(set_option(fd, SOL_SOCKET, SO_REUSEADDR, 1));
    if (strchr(options, 'P')) MUST(set_option(fd, SOL_SOCKET, SO_REUSEPORT, 1));
    if (strchr(options, '6')) MUST(set_option(fd, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    if (bind(fd, &at.any, size_of(&at)) == 0 && (!strchr(options, 'L') || listen(fd, 1) == 0)) {
        at = own_address(fd);
        *port = port_of(&at);
        return fd;
    }
    int error = errno;
    close(fd);
    errno = error;
    return -1;
}

TEST(bind_conflicts) {
    static const char *cases[][2] = {
        {"127.0.0.1", "127.0.0.1"},
        {"127.0.0.1 A", "127.0.0.1"},
        {"127.0.0.1", "127.0.0.1 A"},
        {"127.0.0.1 A", "127.0.0.1 A"},
        {"127.0.0.1 AL", "127.0.0.1 A"},
        {"127.0.0.1 AL", "127.0.0.1 AL"},
        {"127.0.0.1 A", "127.0.0.1 AL"},
        {"127.0.0.1 P", "127.0.0.1 P"},
        {"127.0.0.1 PL", "127.0.0.1 PL"},
        {"127.0.0.1 PL", "127.0.0.1 L"},
        {"127.0.0.1 PL", "127.0.0.1 AL"},
        {"127.0.0.1 APL", "127.0.0.1 APL"},
        {"127.0.0.1 APL", "127.0.0.1 PL"},
        {"127.0.0.1", "127.0.0.2"},
        {"127.0.0.1 L", "127.0.0.2 L"},
        {"127.0.0.1", "0.0.0.0"},
        {"127.0.0.1 AL", "0.0.0.0 AL"},
        {"127.0.0.1 PL", "0.0.0.0 PL"},
        {"0.0.0.0", "127.0.0.1"},
        {"0.0.0.0 A", "127.0.0.1 A"},
        {"0.0.0.0 AL", "127.0.0.1 AL"},
        {"::", "0.0.0.0"},
        {":: A", "0.0.0.0 A"},
        {":: AL", "0.0.0.0 AL"},
        {":: PL", "0.0.0.0 PL"},
        {":: 6L", "0.0.0.0 L"},
        {"0.0.0.0 L", ":: 6L"},
        {"0.0.0.0 L", ":: L"},
        {"0.0.0.0", "::"},
        {"127.0.0.1 L", ":: L"},
        {"127.0.0.1 L", ":: 6L"},
        {":: L", "127.0.0.1 L"},
        {":: L", "::1 L"},
        {":: 6L", "::1 L"},
        {"::1 L", "127.0.0.1 L"},
        {"::1 L", "0.0.0.0 L"},
        {"::ffff:127.0.0.1 L", "127.0.0.1 L"},
        {"::ffff:127.0.0.1 L", "::1 L"},
    };
    for (int i = 0; i < COUNT(cases); i++) {
        int port = 0;
        int first = MUST(open_as(cases[i][0], &port));
        int second = open_as(cases[i][1], &port);
        say("%-22s %-16s %s", cases[i][0], cases[i][1], second == -1 ? error_name(errno) : "works");
        if (second != -1) close(second);
        close(first);
    }
}

TEST(bind_after_a_restart) {
    // The server ends, but a connection that it accepted is still open.
    for (int reuse = 0; reuse < 2; reuse++) {
        int listener = MUST(socket(AF_INET, SOCK_STREAM, 0));
        MUST(set_option(listener, SOL_SOCKET, SO_REUSEADDR, reuse));
        Address at = ip("127.0.0.1", 0);
        MUST(bind(listener, &at.any, size_of(&at)));
        MUST(listen(listener, 1));
        at = own_address(listener);
        int client = connect_to(listener, 0);
        int server = MUST(accept(listener, NULL, NULL));
        close(listener);
        listener = MUST(socket(AF_INET, SOCK_STREAM, 0));
        MUST(set_option(listener, SOL_SOCKET, SO_REUSEADDR, reuse));
        say("SO_REUSEADDR %d", reuse);
        SHOW(bind(listener, &at.any, size_of(&at)));
        // The client goes first, so that nothing of the server is left.
        close(client);
        settle();
        close(server);
        settle();
        close(listener);
    }
}

TEST(ephemeral_ports) {
    int fds[20], ports[20];
    int outside = 0, same = 0;
    for (int i = 0; i < 20; i++) {
        Address at = ip("127.0.0.1", 0);
        fds[i] = MUST(socket(AF_INET, SOCK_STREAM, 0));
        MUST(bind(fds[i], &at.any, size_of(&at)));
        at = own_address(fds[i]);
        ports[i] = port_of(&at);
        outside += ports[i] < 32768 || ports[i] > 60999;
        for (int j = 0; j < i; j++) same += ports[i] == ports[j];
    }
    say("outside of the range: %d, twice: %d", outside, same);
    for (int i = 0; i < 20; i++) close(fds[i]);
}

TEST(listen_without_bind) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(listen(fd, 1));
    say("own name: %s", own_name(fd));
    int client = connect_to(fd, 0);
    int server = MUST(accept(fd, NULL, NULL));
    say("it works: %s", transmit(client, "x"));
    close(server);
    close(client);
    close(fd);
}

TEST(listen_errors) {
    int listener = listen_on("127.0.0.1", "server", 1);
    SHOW(listen(listener, 5));
    SHOW(listen(listener, -1));
    SHOW(listen(-1, 1));
    SHOW(listen(1, 1));
    int client = connect_to(listener, 0);
    SHOW(listen(client, 1));
    close(client);
    int datagram = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    SHOW(listen(datagram, 1));
    close(datagram);
    Address to = own_address(listener);
    SHOW(connect(listener, &to.any, size_of(&to)));
    say("accept still works: %s", poll(&(struct pollfd){.fd = listener, .events = POLLIN}, 1, 1000) == 1 ? "yes" : "no");
    close(listener);
}

TEST(dual_stack) {
    int listener = listen_on("::", "server", 4);
    int port = port_of(&(Address){.v6 = own_address(listener).v6});
    Address to = ip("127.0.0.1", port);
    int client = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(client, &to.any, size_of(&to)));
    Address from = own_address(client), peer;
    name_port(port_of(&from), "client");
    socklen_t size = sizeof peer;
    int server = MUST(accept(listener, &peer.any, &size));
    say("accept: %s, size %u", text_of(&peer, size), size);
    say("server: %s to %s", own_name(server), peer_name(server));
    say("client: %s to %s", own_name(client), peer_name(client));
    close(server);
    close(client);

    to = ip("::1", port);
    client = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    SHOW(connect(client, &to.any, size_of(&to)));
    say("client: %s", peer_name(client));
    close(client);
    close(MUST(accept(listener, NULL, NULL)));
    close(listener);

    say("an IPv6 socket to an IPv4 server:");
    listener = listen_on("127.0.0.1", "server", 4);
    port = port_of(&(Address){.v4 = own_address(listener).v4});
    to = ip("::ffff:127.0.0.1", port);
    client = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    SHOW(connect(client, &to.any, size_of(&to)));
    from = own_address(client);
    name_port(port_of(&from), "client");
    say("client: %s to %s", own_name(client), peer_name(client));
    size = sizeof peer;
    server = MUST(accept(listener, &peer.any, &size));
    say("accept: %s", text_of(&peer, size));
    close(server);
    close(client);
    to = ip("::1", port);
    client = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    SHOW(connect(client, &to.any, size_of(&to)));
    close(client);
    close(listener);
}

TEST(only_ipv6) {
    int port = 0;
    int listener = MUST(open_as(":: 6L", &port));
    Address to = ip("127.0.0.1", port);
    int client = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(client, &to.any, size_of(&to)));
    close(client);
    client = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    MUST(set_option(client, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    to = ip("::ffff:127.0.0.1", port);
    SHOW(connect(client, &to.any, size_of(&to)));
    close(client);
    close(listener);
}

TEST(reuse_port_shares_the_work) {
    int port = 0, listeners[3], counts[3] = {0};
    for (int i = 0; i < 3; i++) {
        listeners[i] = MUST(open_as("127.0.0.1 PL", &port));
        MUST(listen(listeners[i], 200));
        set_blocking(listeners[i], false);
    }
    Address to = ip("127.0.0.1", port);
    int clients[150];
    for (int i = 0; i < 150; i++) {
        clients[i] = MUST(socket(AF_INET, SOCK_STREAM, 0));
        MUST(connect(clients[i], &to.any, size_of(&to)));
    }
    settle();
    int total = 0;
    for (int i = 0; i < 3; i++) {
        for (int fd; (fd = accept(listeners[i], NULL, NULL)) != -1; close(fd)) counts[i]++, total++;
    }
    say("%d accepted, each has some: %s", total, counts[0] > 10 && counts[1] > 10 && counts[2] > 10 ? "yes" : "no");
    for (int i = 0; i < 150; i++) close(clients[i]);
    for (int i = 0; i < 3; i++) close(listeners[i]);
}

// --- Accepting --------------------------------------------------------------------------------

TEST(accept_errors) {
    Address address;
    socklen_t size = sizeof address;
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(accept(fd, NULL, NULL));
    close(fd);
    fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    SHOW(accept(fd, NULL, NULL));
    close(fd);
    SHOW(accept(-1, NULL, NULL));
    fd = MUST(open("/dev/null", O_RDONLY));
    SHOW(accept(fd, NULL, NULL));
    close(fd);

    int listener = listen_on("127.0.0.1", "server", 4);
    set_blocking(listener, false);
    SHOW(accept(listener, NULL, NULL));
    SHOW(accept4(listener, NULL, NULL, 1));
    size = -1;
    SHOW(accept(listener, &address.any, &size));
    say("poll: %s", ready(listener));
    int client = connect_to(listener, 0);
    settle();
    say("poll with a client: %s", ready(listener));
    size = -1;
    SHOW(accept(listener, &address.any, &size));
    // That client is lost now.
    size = sizeof address;
    SHOW(accept(listener, &address.any, &size));
    close(client);
    say("send to it: %s", transmit(listener, "x"));
    say("receive: %s", receive(listener));
    close(listener);
}

TEST(accept_flags) {
    int listener = listen_on("127.0.0.1", "server", 4);
    set_blocking(listener, false);
    static const int flags[] = {0, SOCK_NONBLOCK, SOCK_CLOEXEC, SOCK_NONBLOCK | SOCK_CLOEXEC};
    for (int i = 0; i < COUNT(flags); i++) {
        int client = connect_to(listener, 0);
        wait_for(listener, POLLIN);
        int fd = MUST(accept4(listener, NULL, NULL, flags[i]));
        say("non-blocking: %d, closed on exec: %d, access %d", !!(MUST(fcntl(fd, F_GETFL)) & O_NONBLOCK),
            !!(MUST(fcntl(fd, F_GETFD)) & FD_CLOEXEC), MUST(fcntl(fd, F_GETFL)) & O_ACCMODE);
        close(fd);
        close(client);
    }
    close(listener);
}

TEST(accept_inherits_options) {
    int listener = listen_on("127.0.0.1", "server", 4);
    int plain = MUST(socket(AF_INET, SOCK_STREAM, 0));
    static const struct { const char *text; int level, name, value; } options[] = {
        {"TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY, 1},
        {"TCP_KEEPIDLE", IPPROTO_TCP, TCP_KEEPIDLE, 77},
        {"TCP_KEEPINTVL", IPPROTO_TCP, TCP_KEEPINTVL, 7},
        {"TCP_KEEPCNT", IPPROTO_TCP, TCP_KEEPCNT, 3},
        {"TCP_USER_TIMEOUT", IPPROTO_TCP, TCP_USER_TIMEOUT, 5000},
        {"SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE, 1},
        {"SO_REUSEADDR", SOL_SOCKET, SO_REUSEADDR, 1},
        {"SO_REUSEPORT", SOL_SOCKET, SO_REUSEPORT, 1},
        {"SO_RCVBUF", SOL_SOCKET, SO_RCVBUF, 20000},
        {"SO_SNDBUF", SOL_SOCKET, SO_SNDBUF, 20000},
        {"SO_RCVLOWAT", SOL_SOCKET, SO_RCVLOWAT, 5},
        {"SO_PRIORITY", SOL_SOCKET, SO_PRIORITY, 3},
        {"SO_OOBINLINE", SOL_SOCKET, SO_OOBINLINE, 1},
        {"IP_TOS", IPPROTO_IP, IP_TOS, 16},
        {"IP_TTL", IPPROTO_IP, IP_TTL, 42},
    };
    int before[COUNT(options)];
    for (int i = 0; i < COUNT(options); i++) {
        before[i] = option(plain, options[i].level, options[i].name);
        MUST(set_option(listener, options[i].level, options[i].name, options[i].value));
    }
    struct timeval timeout = {3, 0};
    MUST(setsockopt(listener, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    struct linger linger = {1, 9};
    MUST(setsockopt(listener, SOL_SOCKET, SO_LINGER, &linger, sizeof linger));
    int client = connect_to(listener, 0);
    int server = MUST(accept(listener, NULL, NULL));
    for (int i = 0; i < COUNT(options); i++) {
        int now = option(server, options[i].level, options[i].name);
        int own = option(listener, options[i].level, options[i].name);
        say("%s: %s", options[i].text, now == own && now != before[i] ? "inherited" : now == before[i] ? "default" : "something else");
    }
    socklen_t size = sizeof timeout;
    MUST(getsockopt(server, SOL_SOCKET, SO_RCVTIMEO, &timeout, &size));
    say("SO_RCVTIMEO: %ld", (long)timeout.tv_sec);
    size = sizeof linger;
    MUST(getsockopt(server, SOL_SOCKET, SO_LINGER, &linger, &size));
    say("SO_LINGER: %d %d", linger.l_onoff, linger.l_linger);
    close(plain);
    close(server);
    close(client);
    close(listener);
}

TEST(accept_after_the_client_left) {
    int listener = listen_on("127.0.0.1", "server", 4);
    int client = connect_to(listener, 0);
    say("send: %s", transmit(client, "bye"));
    close(client);
    settle();
    Address peer;
    socklen_t size = sizeof peer;
    int server = MUST(accept(listener, &peer.any, &size));
    say("accept: %s", text_of(&peer, size));
    say("poll: %s", ready(server));
    say("receive: %s", receive(server));
    say("receive: %s", receive(server));
    close(server);

    say("with a reset:");
    client = connect_to(listener, 0);
    say("send: %s", transmit(client, "bye"));
    reset_on_close(client);
    close(client);
    settle();
    size = sizeof peer;
    say("poll of the listener: %s", ready(listener));
    server = MUST(accept(listener, &peer.any, &size));
    say("accept: %s", text_of(&peer, size));
    say("poll: %s", ready(server));
    say("peer name: %s", peer_name(server));
    say("receive: %s", receive(server));
    say("receive: %s", receive(server));
    say("receive: %s", receive(server));
    close(server);
    close(listener);
}

TEST(listener_closes_with_waiting_clients) {
    int listener = listen_on("127.0.0.1", "server", 4);
    int client = connect_to(listener, 0);
    say("send: %s", transmit(client, "hello"));
    close(listener);
    settle();
    say("poll: %s", ready(client));
    say("receive: %s", receive(client));
    say("receive: %s", receive(client));
    say("send: %s", transmit(client, "x"));
    close(client);
}

TEST(full_backlog) {
    int listener = listen_on("127.0.0.1", "server", 1);
    Address to = own_address(listener);
    int clients[4];
    for (int i = 0; i < 4; i++) {
        clients[i] = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
        SHOW(connect(clients[i], &to.any, size_of(&to)));
        settle();
    }
    for (int i = 0; i < 4; i++) say("client %d: %s", i, ready(clients[i]));
    say("the one that waits:");
    SHOW(connect(clients[2], &to.any, size_of(&to)));
    say("SO_ERROR: %s", pending_error(clients[2]));
    say("receive: %s", receive(clients[2]));
    say("send: %s", transmit(clients[2], "x"));
    say("own name: %s, peer name: %s", own_name(clients[2]), peer_name(clients[2]));
    // Once there is room, it goes on. On Linux, that is when the client tries again.
    for (int i = 0; i < 4; i++) {
        wait_for(listener, POLLIN);
        int fd = accept(listener, NULL, NULL);
        say("accept %d: %s", i, fd == -1 ? error_name(errno) : "works");
        close(fd);
    }
    for (int i = 0; i < 4; i++) close(clients[i]);
    close(listener);
}

TEST(smallest_backlog) {
    int listener = listen_on("127.0.0.1", "server", 0);
    Address to = own_address(listener);
    int clients[2];
    for (int i = 0; i < 2; i++) {
        clients[i] = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
        MUST(connect(clients[i], &to.any, size_of(&to)) == -1 && errno == EINPROGRESS ? 0 : -1);
        settle();
        say("client %d: %s", i, ready(clients[i]));
    }
    close(clients[0]);
    close(clients[1]);
    close(listener);
}

TEST(listener_closes_with_a_full_backlog) {
    int listener = listen_on("127.0.0.1", "server", 0);
    Address to = own_address(listener);
    int clients[2];
    for (int i = 0; i < 2; i++) {
        clients[i] = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
        connect(clients[i], &to.any, size_of(&to));
        settle();
    }
    close(listener);
    // The second one never got through.
    wait_for(clients[1], POLLIN | POLLOUT);
    for (int i = 0; i < 2; i++) {
        say("client %d: %s", i, ready(clients[i]));
        say("SO_ERROR: %s", pending_error(clients[i]));
    }
    close(clients[0]);
    close(clients[1]);
}

// --- Passing data -----------------------------------------------------------------------------

TEST(exchange) {
    Pair pair = tcp_pair("127.0.0.1");
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("send: %s", transmit(pair.client, "one "));
    say("send: %s", transmit(pair.client, "two"));
    settle();
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive_part(pair.server, 2, 0));
    say("receive: %s", receive(pair.server));
    say("send: %s", transmit(pair.server, "three"));
    settle();
    char data[16];
    SHOW(read(pair.client, data, 3));
    SHOW(read(pair.client, data, sizeof data));
    SHOW(write(pair.client, "four", 4));
    settle();
    say("receive: %s", receive(pair.server));
    close_pair(pair);
}

TEST(nothing_to_send) {
    Pair pair = tcp_pair("127.0.0.1");
    char data[4];
    SHOW(send(pair.client, "", 0, 0));
    SHOW(write(pair.client, "", 0));
    settle();
    say("poll: %s", ready(pair.server));
    SHOW(recv(pair.server, data, 0, MSG_DONTWAIT));
    SHOW(read(pair.server, data, 0));
    MUST(send(pair.client, "x", 1, 0));
    settle();
    SHOW(recv(pair.server, data, 0, MSG_DONTWAIT));
    say("receive: %s", receive(pair.server));
    close_pair(pair);
}

TEST(not_connected) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    char data[4];
    say("poll: %s", ready(fd));
    say("send: %s", transmit(fd, "x"));
    say("receive: %s", receive(fd));
    SHOW(read(fd, data, 1));
    SHOW(write(fd, "x", 1));
    SHOW(shutdown(fd, SHUT_WR));
    say("SO_ERROR: %s", pending_error(fd));
    Address at = ip("127.0.0.1", 0);
    MUST(bind(fd, &at.any, size_of(&at)));
    say("bound: %s", ready(fd));
    say("receive: %s", receive(fd));
    // A destination does not help.
    broken_pipes = 0;
    SHOW(sendto(fd, "x", 1, MSG_NOSIGNAL, &at.any, 16));
    SHOW(broken_pipes);
    close(fd);
}

TEST(peek) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "abcdef", 6, 0));
    settle();
    say("peek: %s", receive_part(pair.server, 3, MSG_PEEK));
    say("peek: %s", receive_part(pair.server, 10, MSG_PEEK));
    say("receive: %s", receive_part(pair.server, 2, 0));
    say("peek: %s", receive_part(pair.server, 10, MSG_PEEK));
    say("receive: %s", receive(pair.server));
    say("peek: %s", receive_part(pair.server, 10, MSG_PEEK));
    close(pair.client);
    settle();
    say("peek: %s", receive_part(pair.server, 10, MSG_PEEK));
    close(pair.server);
}

TEST(throw_away) {
    // With TCP, MSG_TRUNC means to throw the data away instead of copying it.
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "abcdef", 6, 0));
    settle();
    char data[8] = "-------";
    SHOW(recv(pair.server, data, 4, MSG_TRUNC | MSG_DONTWAIT));
    say("the buffer: %s", data);
    say("receive: %s", receive(pair.server));
    MUST(send(pair.client, "gh", 2, 0));
    settle();
    SHOW(recv(pair.server, NULL, 100, MSG_TRUNC | MSG_DONTWAIT));
    SHOW(recv(pair.server, NULL, 100, MSG_TRUNC | MSG_DONTWAIT));
    close_pair(pair);
}

TEST(wait_for_all) {
    Pair pair = tcp_pair("127.0.0.1");
    char data[16];
    MUST(send(pair.client, "abcdef", 6, 0));
    settle();
    ssize_t got = recv(pair.server, data, 4, MSG_WAITALL);
    say("receive: %s", quoted(data, got));
    got = recv(pair.server, data, 4, MSG_WAITALL | MSG_DONTWAIT);
    say("receive without waiting: %s", quoted(data, got));
    MUST(send(pair.client, "xy", 2, 0));
    MUST(shutdown(pair.client, SHUT_WR));
    got = recv(pair.server, data, 4, MSG_WAITALL);
    say("receive until the end: %s", quoted(data, got));
    // A timeout ends it as well.
    MUST(send(pair.server, "123", 3, 0));
    struct timeval timeout = {0, 40000};
    MUST(setsockopt(pair.client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    int64_t start = now_ms();
    got = recv(pair.client, data, 8, MSG_WAITALL);
    say("receive until a timeout: %s, waited: %s", quoted(data, got), now_ms() - start >= 30 ? "yes" : "no");
    close_pair(pair);
}

TEST(low_water_mark) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(set_option(pair.server, SOL_SOCKET, SO_RCVLOWAT, 4));
    MUST(send(pair.client, "ab", 2, 0));
    settle();
    say("poll with 2 of 4 bytes: %s", ready(pair.server));
    say("peek: %s", receive_part(pair.server, 10, MSG_PEEK));
    MUST(send(pair.client, "cd", 2, 0));
    settle();
    say("poll with 4 of 4 bytes: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    MUST(send(pair.client, "ef", 2, 0));
    close(pair.client);
    settle();
    say("poll at the end: %s", ready(pair.server));
    close(pair.server);
}

TEST(vectors) {
    Pair pair = tcp_pair("127.0.0.1");
    struct iovec from[] = {{(char *)"one", 3}, {(char *)"", 0}, {NULL, 0}, {(char *)"three", 5}};
    SHOW(writev(pair.client, from, 4));
    struct msghdr message = {.msg_iov = from, .msg_iovlen = 4};
    SHOW(sendmsg(pair.client, &message, 0));
    settle();
    char a[2], b[5], c[100];
    struct iovec to[] = {{a, sizeof a}, {b, sizeof b}, {c, sizeof c}};
    Address address;
    memset(&address, 0xee, sizeof address);
    message = (struct msghdr){.msg_iov = to, .msg_iovlen = 3, .msg_name = &address, .msg_namelen = 16, .msg_flags = 0x7fff};
    ssize_t got = recvmsg(pair.server, &message, 0);
    say("recvmsg: %s, parts %s %s %s", result(got), quoted(a, 2), quoted(b, 5), quoted(c, got - 7));
    say("name: %s, flags %#x", text_of(&address, message.msg_namelen), message.msg_flags);
    message.msg_iovlen = 0;
    SHOW(sendmsg(pair.client, &message, 0));
    message.msg_iovlen = 1025;
    SHOW(sendmsg(pair.client, &message, 0));
    struct iovec bad[] = {{(char *)"ab", 2}, {(char *)16, 2}};
    message = (struct msghdr){.msg_iov = bad, .msg_iovlen = 2};
    SHOW(sendmsg(pair.client, &message, 0));
    settle();
    say("receive: %s", receive(pair.server));
    close_pair(pair);
}

TEST(several_messages) {
    Pair pair = tcp_pair("127.0.0.1");
    struct iovec parts[] = {{(char *)"ab", 2}, {(char *)"cde", 3}, {(char *)"f", 1}};
    struct mmsghdr out[3];
    memset(out, 0, sizeof out);
    for (int i = 0; i < 3; i++) out[i].msg_hdr = (struct msghdr){.msg_iov = &parts[i], .msg_iovlen = 1};
    SHOW(sendmmsg(pair.client, out, 3, 0));
    say("lengths %u %u %u", out[0].msg_len, out[1].msg_len, out[2].msg_len);
    settle();
    char data[3][4];
    struct iovec to[3];
    struct mmsghdr in[3];
    memset(in, 0, sizeof in);
    for (int i = 0; i < 3; i++) {
        to[i] = (struct iovec){data[i], 4};
        in[i].msg_hdr = (struct msghdr){.msg_iov = &to[i], .msg_iovlen = 1};
    }
    int got = recvmmsg(pair.server, in, 3, MSG_DONTWAIT, NULL);
    say("recvmmsg: %s, lengths %u %u", result(got), in[0].msg_len, in[1].msg_len);
    SHOW(recvmmsg(pair.server, in, 3, MSG_DONTWAIT, NULL));
    SHOW(sendmmsg(pair.client, out, 0, 0));
    close_pair(pair);
}

TEST(full_buffers) {
    Pair pair = tcp_pair("127.0.0.1");
    set_blocking(pair.client, false);
    static char block[10000];
    long total = 0;
    for (ssize_t sent; (sent = send(pair.client, block, sizeof block, 0)) > 0;) total += sent;
    say("then: %s", error_name(errno));
    say("more than 100 KB: %s", total > 100000 ? "yes" : "no");
    settle();
    say("poll: %s", ready(pair.client));
    say("SIOCOUTQ and FIONREAD are plausible: %s", ({
        int unsent = -1, unread = -1;
        MUST(ioctl(pair.client, TIOCOUTQ, &unsent));
        MUST(ioctl(pair.server, FIONREAD, &unread));
        // What has arrived may not be confirmed yet, and then counts twice.
        unsent >= 0 && unread > 0 && unsent + unread >= total; }) ? "yes" : "no");
    static char data[65536];
    long received = 0;
    while (received < total) {
        ssize_t got = recv(pair.server, data, sizeof data, MSG_DONTWAIT);
        if (got > 0) received += got;
        else if (!wait_for(pair.server, POLLIN)) break;
    }
    say("everything arrived: %s", received == total ? "yes" : "no");
    settle();
    say("poll: %s", ready(pair.client));
    close_pair(pair);
}

TEST(small_buffers) {
    // Programs ask for small buffers, but they always get enough for a while.
    int listener = listen_on("127.0.0.1", "server", 1);
    MUST(set_option(listener, SOL_SOCKET, SO_RCVBUF, 4096));
    int client = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    MUST(set_option(client, SOL_SOCKET, SO_SNDBUF, 4096));
    Address to = own_address(listener);
    connect(client, &to.any, size_of(&to));
    int server = MUST(accept(listener, NULL, NULL));
    wait_for(client, POLLOUT);
    static char block[1000];
    long total = 0;
    for (int i = 0; i < 5; i++) {
        for (ssize_t sent; (sent = send(client, block, sizeof block, 0)) > 0;) total += sent;
        settle();
    }
    say("between 2 and 100 KB: %s", total > 2000 && total < 100000 ? "yes" : "no");
    close(client);
    close(server);
    close(listener);
}

TEST(sizes) {
    Pair pair = tcp_pair("127.0.0.1");
    int count = -1;
    SHOW(ioctl(pair.server, FIONREAD, &count));
    say("%d", count);
    MUST(send(pair.client, "abcdef", 6, 0));
    settle();
    SHOW(ioctl(pair.server, FIONREAD, &count));
    say("%d", count);
    receive_part(pair.server, 2, 0);
    MUST(ioctl(pair.server, FIONREAD, &count));
    say("%d", count);
    // What the other side has is no longer counted.
    MUST(ioctl(pair.client, TIOCOUTQ, &count));
    say("unsent: %d", count);
    close(pair.client);
    settle();
    MUST(ioctl(pair.server, FIONREAD, &count));
    say("after the end: %d", count);
    close(pair.server);
    int listener = listen_on("127.0.0.1", "server", 1);
    SHOW(ioctl(listener, FIONREAD, &count));
    SHOW(ioctl(listener, TIOCOUTQ, &count));
    close(listener);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(ioctl(fd, FIONREAD, &count));
    say("%d", count);
    SHOW(ioctl(fd, 0x12345, &count));
    SHOW(ioctl(fd, TCGETS, &count));
    SHOW(ioctl(fd, FIONREAD, NULL));
    close(fd);
}

TEST(urgent_data) {
    Pair pair = tcp_pair("127.0.0.1");
    SHOW(recv(pair.server, &(char){0}, 1, MSG_OOB | MSG_DONTWAIT));
    SHOW(send(pair.client, "abc", 3, 0));
    SHOW(send(pair.client, "X", 1, MSG_OOB));
    SHOW(send(pair.client, "def", 3, 0));
    settle();
    say("poll: %s", ready(pair.server));
    int mark = -1;
    MUST(ioctl(pair.server, SIOCATMARK, &mark));
    say("at the mark: %d", mark);
    say("receive: %s", receive(pair.server));
    MUST(ioctl(pair.server, SIOCATMARK, &mark));
    say("at the mark: %d", mark);
    char urgent = '-';
    SHOW(recv(pair.server, &urgent, 1, MSG_OOB));
    say("urgent: %c", urgent);
    SHOW(recv(pair.server, &urgent, 1, MSG_OOB));
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    close_pair(pair);
}

static int at_mark(int fd) {
    int mark = -1;
    MUST(ioctl(fd, SIOCATMARK, &mark));
    return mark;
}

static int waiting_bytes(int fd) {
    int count = -1;
    MUST(ioctl(fd, FIONREAD, &count));
    return count;
}

TEST(urgent_data_in_line) {
    // With SO_OOBINLINE, it is data like any other. But no call goes on over its beginning.
    Pair pair = tcp_pair("127.0.0.1");
    MUST(set_option(pair.server, SOL_SOCKET, SO_OOBINLINE, 1));
    SHOW(send(pair.client, "abcX", 4, MSG_OOB));
    SHOW(send(pair.client, "def", 3, 0));
    settle();
    say("poll: %s", ready(pair.server));
    say("waiting: %d", waiting_bytes(pair.server));
    SHOW(recv(pair.server, &(char){0}, 1, MSG_OOB));
    say("receive: %s", receive(pair.server));
    say("at the mark: %d, poll: %s", at_mark(pair.server), ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("at the mark: %d, poll: %s", at_mark(pair.server), ready(pair.server));
    close_pair(pair);
}

TEST(urgent_data_that_nobody_takes) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "abX", 3, MSG_OOB));
    settle();
    say("waiting: %d, poll: %s", waiting_bytes(pair.server), ready(pair.server));
    say("receive: %s", receive(pair.server));
    // Only the urgent byte is left.
    say("waiting: %d, at the mark: %d, poll: %s", waiting_bytes(pair.server), at_mark(pair.server), ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("at the mark: %d, poll: %s", at_mark(pair.server), ready(pair.server));
    MUST(send(pair.client, "cd", 2, 0));
    settle();
    say("at the mark: %d, poll: %s", at_mark(pair.server), ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("at the mark: %d, poll: %s", at_mark(pair.server), ready(pair.server));
    SHOW(recv(pair.server, &(char){0}, 1, MSG_OOB));
    close_pair(pair);
}

TEST(two_urgent_bytes) {
    // Linux knows only the last one. The one before becomes a part of the data.
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "abX", 3, MSG_OOB));
    settle();
    MUST(send(pair.client, "cdY", 3, MSG_OOB));
    settle();
    char urgent = '-';
    SHOW(recv(pair.server, &urgent, 1, MSG_OOB));
    say("urgent: %c", urgent);
    MUST(send(pair.client, "ef", 2, 0));
    settle();
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    // If the reader is right before the first one, that is left out.
    MUST(send(pair.client, "X", 1, MSG_OOB));
    settle();
    MUST(send(pair.client, "Y", 1, MSG_OOB));
    MUST(send(pair.client, "gh", 2, 0));
    settle();
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    close_pair(pair);
}

TEST(urgent_data_in_other_calls) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "abX", 3, MSG_OOB));
    MUST(send(pair.client, "cd", 2, 0));
    settle();
    fd_set urgent_ones;
    FD_ZERO(&urgent_ones);
    FD_SET(pair.server, &urgent_ones);
    SHOW(select(pair.server + 1, NULL, NULL, &urgent_ones, &(struct timeval){0, 0}));
    int epoll = MUST(epoll_create1(0));
    struct epoll_event event = {.events = EPOLLPRI | EPOLLET}, found = {0};
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, pair.server, &event));
    SHOW(epoll_wait(epoll, &found, 1, 0));
    say("epoll: %s", event_names(found.events));
    char data[8];
    say("look: %s", receive_part(pair.server, 8, MSG_PEEK));
    say("look at the urgent byte: %s", receive_part(pair.server, 8, MSG_PEEK | MSG_OOB));
    SHOW(recv(pair.server, data, 0, MSG_OOB | MSG_PEEK));
    struct iovec piece = {data, sizeof data};
    struct msghdr message = {.msg_iov = &piece, .msg_iovlen = 1};
    SHOW(recvmsg(pair.server, &message, MSG_OOB));
    say("%s, flags %#x", quoted(data, 1), message.msg_flags);
    // This one wants four bytes, and gets what comes before the mark.
    SHOW(recv(pair.server, data, 4, MSG_WAITALL));
    say("look: %s", receive_part(pair.server, 8, MSG_PEEK));
    say("at the mark: %d", at_mark(pair.server));
    say("read: %s", quoted(data, MUST(read(pair.server, data, sizeof data))));
    close(epoll);
    close_pair(pair);
}

TEST(urgent_data_at_the_end) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "abX", 3, MSG_OOB));
    close(pair.client);
    settle();
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive_part(pair.server, 1, MSG_OOB));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    close(pair.server);
    pair = tcp_pair("127.0.0.1");
    MUST(shutdown(pair.client, SHUT_WR));
    SHOW(send(pair.client, "X", 1, MSG_OOB | MSG_NOSIGNAL));
    close_pair(pair);
}

static volatile sig_atomic_t urgent_signals;

static void note_urgent(int signal, siginfo_t *info, UNUSED void *context) {
    if (signal == SIGURG && info->si_code == SI_KERNEL && info->si_pid == 0) urgent_signals++;
}

TEST(signal_for_urgent_data) {
    struct sigaction action = {.sa_sigaction = note_urgent, .sa_flags = SA_SIGINFO | SA_RESTART}, before;
    MUST(sigaction(SIGURG, &action, &before));
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "X", 1, MSG_OOB));
    settle();
    say("without an owner: %d", (int)urgent_signals);
    SHOW(fcntl(pair.server, F_SETOWN, getpid()));
    MUST(send(pair.client, "X", 1, MSG_OOB));
    settle();
    say("a process: %d", (int)urgent_signals);
    MUST(send(pair.client, "abc", 3, 0));
    settle();
    say("other data: %d", (int)urgent_signals);
    SHOW(fcntl(pair.server, F_SETOWN, -getpgrp()));
    MUST(send(pair.client, "X", 1, MSG_OOB));
    settle();
    say("a group: %d", (int)urgent_signals);
    struct f_owner_ex owner = {F_OWNER_TID, gettid()};
    SHOW(fcntl(pair.server, F_SETOWN_EX, &owner));
    MUST(send(pair.client, "X", 1, MSG_OOB));
    settle();
    say("a thread: %d", (int)urgent_signals);
    int nobody = 0, itself = getpid(), found = 0;
    SHOW(ioctl(pair.server, FIOSETOWN, &nobody));
    MUST(send(pair.client, "X", 1, MSG_OOB));
    settle();
    say("nobody: %d", (int)urgent_signals);
    SHOW(ioctl(pair.server, SIOCSPGRP, &itself));
    SHOW(ioctl(pair.server, SIOCGPGRP, &found));
    say("the owner is this process: %d", found == getpid() && fcntl(pair.server, F_GETOWN) == getpid());
    MUST(send(pair.client, "X", 1, MSG_OOB));
    settle();
    say("a process again: %d", (int)urgent_signals);
    close_pair(pair);
    MUST(sigaction(SIGURG, &before, NULL));
}

TEST(more_will_follow) {
    // With MSG_MORE, Linux waits a moment for the rest. Nothing may get lost.
    Pair pair = tcp_pair("127.0.0.1");
    SHOW(send(pair.client, "ab", 2, MSG_MORE));
    SHOW(send(pair.client, "cd", 2, 0));
    settle();
    say("receive: %s", receive(pair.server));
    SHOW(send(pair.client, "ef", 2, MSG_MORE));
    say("arrives by itself: %s", wait_for(pair.server, POLLIN) ? "yes" : "no");
    say("receive: %s", receive(pair.server));
    MUST(set_option(pair.client, IPPROTO_TCP, TCP_CORK, 1));
    SHOW(send(pair.client, "gh", 2, 0));
    MUST(set_option(pair.client, IPPROTO_TCP, TCP_CORK, 0));
    settle();
    say("receive: %s", receive(pair.server));
    close_pair(pair);
}

// --- The end of a connection ------------------------------------------------------------------

TEST(clean_close) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "last", 4, 0));
    close(pair.client);
    settle();
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    say("SO_ERROR: %s", pending_error(pair.server));
    say("first send: %s", transmit(pair.server, "x"));
    settle();
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("second send: %s", transmit(pair.server, "x"));
    say("poll: %s", ready(pair.server));
    say("third send: %s", transmit(pair.server, "x"));
    say("SO_ERROR: %s", pending_error(pair.server));
    say("receive: %s", receive(pair.server));
    close(pair.server);
}

TEST(send_after_close_and_look_at_the_error) {
    Pair pair = tcp_pair("127.0.0.1");
    close(pair.client);
    settle();
    say("first send: %s", transmit(pair.server, "x"));
    settle();
    say("SO_ERROR: %s", pending_error(pair.server));
    say("SO_ERROR: %s", pending_error(pair.server));
    say("poll: %s", ready(pair.server));
    say("second send: %s", transmit(pair.server, "x"));
    say("with MSG_NOSIGNAL: %s", result(send(pair.server, "x", 1, MSG_NOSIGNAL)));
    say("peer name: %s", peer_name(pair.server));
    close(pair.server);
}

TEST(close_with_unread_data) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.server, "for the client", 14, 0));
    MUST(send(pair.client, "for the server", 14, 0));
    settle();
    close(pair.client);
    settle();
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("send: %s", transmit(pair.server, "x"));
    close(pair.server);
}

TEST(send_after_a_reset) {
    Pair pair = tcp_pair("127.0.0.1");
    reset_on_close(pair.client);
    close(pair.client);
    settle();
    say("poll: %s", ready(pair.server));
    say("first send: %s", transmit(pair.server, "x"));
    say("second send: %s", transmit(pair.server, "x"));
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    close(pair.server);
}

TEST(error_after_a_reset) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "lost?", 5, 0));
    settle();
    reset_on_close(pair.client);
    close(pair.client);
    settle();
    say("SO_ERROR: %s", pending_error(pair.server));
    say("SO_ERROR: %s", pending_error(pair.server));
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    SHOW(shutdown(pair.server, SHUT_WR));
    close(pair.server);
}

TEST(reset_after_the_end) {
    // The client ends its side first, and then does not want the answer.
    Pair pair = tcp_pair("127.0.0.1");
    MUST(shutdown(pair.client, SHUT_WR));
    settle();
    say("receive: %s", receive(pair.server));
    MUST(send(pair.server, "answer", 6, 0));
    settle();
    close(pair.client);
    settle();
    say("poll: %s", ready(pair.server));
    say("SO_ERROR: %s", pending_error(pair.server));
    say("send: %s", transmit(pair.server, "x"));
    close(pair.server);
}

TEST(half_closed_for_writing) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "question", 8, 0));
    SHOW(shutdown(pair.client, SHUT_WR));
    settle();
    say("client: %s", ready(pair.client));
    say("server: %s", ready(pair.server));
    say("client sends: %s", transmit(pair.client, "x"));
    say("server receives: %s", receive(pair.server));
    say("server receives: %s", receive(pair.server));
    say("server sends: %s", transmit(pair.server, "answer"));
    settle();
    say("client: %s", ready(pair.client));
    say("client receives: %s", receive(pair.client));
    SHOW(shutdown(pair.client, SHUT_WR));
    close(pair.server);
    settle();
    say("client: %s", ready(pair.client));
    say("client receives: %s", receive(pair.client));
    SHOW(shutdown(pair.client, SHUT_WR));
    SHOW(shutdown(pair.client, SHUT_RD));
    close(pair.client);
}

TEST(half_closed_for_reading) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.server, "before", 6, 0));
    settle();
    SHOW(shutdown(pair.client, SHUT_RD));
    settle();
    say("client: %s", ready(pair.client));
    say("server: %s", ready(pair.server));
    say("client receives: %s", receive(pair.client));
    say("client receives: %s", receive(pair.client));
    say("server sends: %s", transmit(pair.server, "after"));
    settle();
    say("client: %s", ready(pair.client));
    say("client receives: %s", receive(pair.client));
    say("client receives: %s", receive(pair.client));
    say("client sends: %s", transmit(pair.client, "still"));
    settle();
    say("server receives: %s", receive(pair.server));
    say("server: %s", ready(pair.server));
    close_pair(pair);
}

TEST(shut_down_in_both_directions) {
    Pair pair = tcp_pair("127.0.0.1");
    SHOW(shutdown(pair.client, SHUT_RDWR));
    settle();
    say("client: %s", ready(pair.client));
    say("server: %s", ready(pair.server));
    say("client receives: %s", receive(pair.client));
    say("client sends: %s", transmit(pair.client, "x"));
    say("server receives: %s", receive(pair.server));
    say("server sends: %s", transmit(pair.server, "hello"));
    settle();
    say("server: %s", ready(pair.server));
    say("client: %s", ready(pair.client));
    say("client receives: %s", receive(pair.client));
    say("server sends: %s", transmit(pair.server, "again"));
    SHOW(shutdown(pair.client, SHUT_RDWR));
    close_pair(pair);
}

TEST(both_ends_shut_down) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(shutdown(pair.client, SHUT_WR));
    MUST(shutdown(pair.server, SHUT_WR));
    settle();
    say("client: %s", ready(pair.client));
    say("server: %s", ready(pair.server));
    say("client receives: %s", receive(pair.client));
    say("server receives: %s", receive(pair.server));
    say("client: %s", ready(pair.client));
    say("client sends: %s", transmit(pair.client, "x"));
    say("SO_ERROR: %s %s", pending_error(pair.client), pending_error(pair.server));
    close_pair(pair);
}

TEST(shutdown_errors) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(shutdown(fd, SHUT_RD));
    SHOW(shutdown(fd, SHUT_RDWR));
    SHOW(shutdown(fd, 3));
    SHOW(shutdown(fd, -1));
    say("poll: %s", ready(fd));
    close(fd);
    SHOW(shutdown(-1, SHUT_RD));
    SHOW(shutdown(1, SHUT_RD));
    Pair pair = tcp_pair("127.0.0.1");
    SHOW(shutdown(pair.client, 3));
    close_pair(pair);
}

TEST(shutdown_of_a_listener) {
    // It only keeps its port if somebody chose that port.
    Address to = ip("127.0.0.1", 8080);
    int listener = MUST(socket(AF_INET, SOCK_STREAM, 0));
    MUST(bind(listener, &to.any, size_of(&to)));
    MUST(listen(listener, 2));
    int waiting = connect_to(listener, 0);
    SHOW(shutdown(listener, SHUT_WR));
    say("poll: %s", ready(listener));
    SHOW(shutdown(listener, SHUT_RD));
    settle();
    say("poll: %s", ready(listener));
    set_blocking(listener, false);
    SHOW(accept(listener, NULL, NULL));
    say("the waiting client: %s", ready(waiting));
    int client = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(client, &to.any, size_of(&to)));
    SHOW(listen(listener, 2));
    SHOW(connect(client, &to.any, size_of(&to)));
    close(client);
    close(waiting);
    close(listener);
}

TEST(linger) {
    // Waits until the data has arrived, which is at once.
    Pair pair = tcp_pair("127.0.0.1");
    struct linger linger = {1, 5};
    MUST(setsockopt(pair.client, SOL_SOCKET, SO_LINGER, &linger, sizeof linger));
    MUST(send(pair.client, "data", 4, 0));
    int64_t start = now_ms();
    SHOW(close(pair.client));
    say("quick: %s", now_ms() - start < 1000 ? "yes" : "no");
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    close(pair.server);
}

TEST(copies_keep_it_open) {
    Pair pair = tcp_pair("127.0.0.1");
    int copy = MUST(dup(pair.client));
    close(pair.client);
    settle();
    say("server: %s", ready(pair.server));
    say("send: %s", transmit(copy, "x"));
    // Shutdown works for all copies.
    MUST(shutdown(copy, SHUT_WR));
    settle();
    say("server: %s", ready(pair.server));
    close(copy);
    close(pair.server);
}

// --- States -----------------------------------------------------------------------------------

static const char *state(int fd) {
    static const char *names[] = {"0", "ESTABLISHED", "SYN_SENT", "SYN_RECV", "FIN_WAIT1", "FIN_WAIT2", "TIME_WAIT",
        "CLOSE", "CLOSE_WAIT", "LAST_ACK", "LISTEN", "CLOSING"};
    unsigned char bytes[256] = {0};
    socklen_t size = sizeof bytes;
    if (getsockopt(fd, IPPROTO_TCP, TCP_INFO, bytes, &size)) return error_name(errno);
    return bytes[0] < COUNT(names) ? names[bytes[0]] : "unknown";
}

TEST(states) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    say("new: %s", state(fd));
    close(fd);
    int listener = listen_on("127.0.0.1", "server", 4);
    say("listening: %s", state(listener));
    close(listener);
    Pair pair = tcp_pair("127.0.0.1");
    say("connected: %s %s", state(pair.client), state(pair.server));
    MUST(shutdown(pair.client, SHUT_WR));
    // Linux takes its time to confirm the end.
    SOON(!strcmp(state(pair.client), "FIN_WAIT2"));
    say("half closed: %s %s", state(pair.client), state(pair.server));
    MUST(shutdown(pair.server, SHUT_WR));
    SOON(!strcmp(state(pair.server), "CLOSE"));
    say("both: %s %s", state(pair.client), state(pair.server));
    close_pair(pair);
    pair = tcp_pair("127.0.0.1");
    reset_on_close(pair.client);
    close(pair.client);
    settle();
    say("reset: %s", state(pair.server));
    close(pair.server);
}

TEST(connection_information) {
    Pair pair = tcp_pair("127.0.0.1");
    MUST(send(pair.client, "hello", 5, 0));
    settle();
    struct tcp_info info;
    memset(&info, 0, sizeof info);
    socklen_t size = sizeof info;
    SHOW(getsockopt(pair.client, IPPROTO_TCP, TCP_INFO, &info, &size));
    say("size: %s", size > 100 ? "plausible" : "too small");
    say("rtt: %s", info.tcpi_rtt > 0 && info.tcpi_rtt < 1000000 ? "plausible" : "wrong");
    say("mss: %s", info.tcpi_snd_mss >= 500 && info.tcpi_snd_mss <= 65535 ? "plausible" : "wrong");
    say("window: %s", info.tcpi_snd_cwnd > 0 ? "plausible" : "wrong");
    say("retransmits: %d", info.tcpi_retransmits);
    size = 8;
    SHOW(getsockopt(pair.client, IPPROTO_TCP, TCP_INFO, &info, &size));
    say("size: %u", size);
    close_pair(pair);
}

// --- Time and other processes -------------------------------------------------------------------

TEST(timeouts) {
    Pair pair = tcp_pair("127.0.0.1");
    struct timeval timeout = {0, 40000};
    MUST(setsockopt(pair.client, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    char byte;
    int64_t start = now_ms();
    SHOW(recv(pair.client, &byte, 1, 0));
    int64_t waited = now_ms() - start;
    say("waited: %s", waited >= 30 && waited < 1000 ? "yes" : "no");
    start = now_ms();
    SHOW(read(pair.client, &byte, 1));
    say("waited: %s", now_ms() - start >= 30 ? "yes" : "no");

    MUST(setsockopt(pair.client, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout));
    // Not a round number, or it could be exactly what fits.
    static char block[1000003];
    int partial = 0, calls = 0;
    ssize_t sent;
    start = now_ms();
    while ((sent = send(pair.client, block, sizeof block, 0)) > 0 && calls++ < 100) partial += sent < (ssize_t)sizeof block;
    say("send: %s, after a part: %s", result(sent), partial ? "yes" : "no");
    say("waited: %s", now_ms() - start >= 30 ? "yes" : "no");
    close_pair(pair);

    int listener = listen_on("127.0.0.1", "server", 0);
    MUST(setsockopt(listener, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    start = now_ms();
    SHOW(accept(listener, NULL, NULL));
    say("waited: %s", now_ms() - start >= 30 ? "yes" : "no");
    int first = connect_to(listener, 0);
    int second = MUST(socket(AF_INET, SOCK_STREAM, 0));
    MUST(setsockopt(second, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout));
    Address to = own_address(listener);
    start = now_ms();
    SHOW(connect(second, &to.any, size_of(&to)));
    say("waited: %s", now_ms() - start >= 30 ? "yes" : "no");
    close(first);
    close(second);
    close(listener);
}

// Answers in capital letters until the client ends its side.
ROLE(answer) {
    int listener = KEPT;
    int fd = MUST(accept(listener, NULL, NULL));
    char data[64];
    for (ssize_t got; (got = read(fd, data, sizeof data)) > 0;) {
        for (int i = 0; i < got; i++) if (data[i] >= 'a' && data[i] <= 'z') data[i] -= 32;
        MUST(write(fd, data, got));
    }
    MUST(write(fd, "!", 1));
    return 0;
}

TEST(server_in_another_process) {
    int listener = listen_on("127.0.0.1", "server", 1);
    pid_t child = start("answer", listener, NULL, NULL);
    int fd = connect_to(listener, 0);
    close(listener);
    char data[64];
    for (int i = 0; i < 3; i++) {
        MUST(write(fd, "hello", 5));
        ssize_t got = recv(fd, data, 5, MSG_WAITALL);
        say("receive: %s", quoted(data, got));
    }
    MUST(shutdown(fd, SHUT_WR));
    ssize_t got = read(fd, data, sizeof data);
    say("receive: %s", quoted(data, got));
    SHOW(read(fd, data, sizeof data));
    say("%s", outcome(child));
    close(fd);
}

ROLE(do_later) {
    int fd = KEPT;
    sleep_ms(60);
    if (!strcmp(argv[1], "send")) {
        MUST(send(fd, "late", 4, 0));
        sleep_ms(60); // So that the end does not come right with it.
    }
    if (!strcmp(argv[1], "shutdown")) MUST(shutdown(fd, SHUT_WR));
    if (!strcmp(argv[1], "reset")) reset_on_close(fd);
    if (!strcmp(argv[1], "signal")) MUST(kill(getppid(), SIGUSR1));
    return 0;
}

TEST(wait_for_another_process) {
    static const char *actions[] = {"send", "shutdown", "reset", "exit"};
    for (int i = 0; i < COUNT(actions); i++) {
        Pair pair = tcp_pair("127.0.0.1");
        int64_t begin = now_ms();
        pid_t child = start("do_later", pair.client, actions[i], NULL);
        close(pair.client);
        char data[8];
        ssize_t got = read(pair.server, data, sizeof data);
        say("%s: %s, waited: %s", actions[i], quoted(data, got), now_ms() - begin > 30 ? "yes" : "no");
        MUST(waitpid(child, NULL, 0));
        close(pair.server);
    }
}

TEST(poll_waits_for_another_process) {
    static const char *actions[] = {"send", "shutdown", "reset", "exit"};
    for (int i = 0; i < COUNT(actions); i++) {
        Pair pair = tcp_pair("127.0.0.1");
        pid_t child = start("do_later", pair.client, actions[i], NULL);
        close(pair.client);
        struct pollfd item = {.fd = pair.server, .events = POLLIN | POLLRDHUP};
        int count = poll(&item, 1, 5000);
        say("%s: %s, %s", actions[i], result(count), event_names(item.revents));
        MUST(waitpid(child, NULL, 0));
        close(pair.server);
    }
}

static volatile sig_atomic_t signals;

static void count_signal(UNUSED int signal) {
    signals++;
}

TEST(interrupted_by_a_signal) {
    struct sigaction action, before;
    memset(&action, 0, sizeof action);
    action.sa_handler = count_signal;
    for (int restart = 0; restart < 2; restart++) {
        action.sa_flags = restart ? SA_RESTART : 0;
        MUST(sigaction(SIGUSR1, &action, &before));
        Pair pair = tcp_pair("127.0.0.1");
        // So that a call that goes on ends some time.
        struct timeval none = {0, 0}, timeout = {5, 0};
        char byte;
        signals = 0;
        pid_t child = start("do_later", pair.client, "signal", NULL);
        MUST(setsockopt(pair.server, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
        say("SA_RESTART %d, with a timeout: %s, signals %d", restart, result(read(pair.server, &byte, 1)), (int)signals);
        MUST(waitpid(child, NULL, 0));
        MUST(setsockopt(pair.server, SOL_SOCKET, SO_RCVTIMEO, &none, sizeof none));
        signals = 0;
        child = start("signal_and_send", pair.client, NULL, NULL);
        say("SA_RESTART %d, without: %s, signals %d", restart, result(read(pair.server, &byte, 1)), (int)signals);
        MUST(waitpid(child, NULL, 0));
        close_pair(pair);
        MUST(sigaction(SIGUSR1, &before, NULL));
    }
}

ROLE(signal_and_send) {
    int fd = KEPT;
    sleep_ms(60);
    MUST(kill(getppid(), SIGUSR1));
    sleep_ms(60);
    MUST(send(fd, "x", 1, 0));
    return 0;
}

ROLE(connect_and_write) {
    int listener = KEPT;
    int fd = connect_to(listener, 0);
    close(listener);
    static char block[200000];
    long total = 0;
    for (int i = 0; i < 20; i++) {
        memset(block, 'a' + i, sizeof block);
        ssize_t sent = write(fd, block, sizeof block);
        if (sent != sizeof block) say("write: %s", result(sent));
        total += sent;
    }
    return total == 4000000 ? 0 : 1;
}

TEST(large_transfer) {
    // The writer has to wait for the reader many times.
    int listener = listen_on("127.0.0.1", "server", 1);
    pid_t child = start("connect_and_write", listener, NULL, NULL);
    int fd = MUST(accept(listener, NULL, NULL));
    close(listener);
    static char data[70001];
    long total = 0, wrong = 0;
    for (ssize_t got; (got = read(fd, data, sizeof data)) > 0; total += got) {
        for (ssize_t i = 0; i < got; i++) wrong += data[i] != 'a' + (total + i) / 200000;
    }
    say("%ld bytes, %ld wrong", total, wrong);
    say("%s", outcome(child));
    close(fd);
}

// --- Sockets as files -----------------------------------------------------------------------------

TEST(as_a_file) {
    Pair pair = tcp_pair("127.0.0.1");
    struct stat stat;
    MUST(fstat(pair.client, &stat));
    say("mode %o, size %ld, links %ld, block size %ld", stat.st_mode, (long)stat.st_size, (long)stat.st_nlink, (long)stat.st_blksize);
    struct stat other;
    MUST(fstat(pair.server, &other));
    say("another number than the other end: %s, same device: %s", stat.st_ino != other.st_ino ? "yes" : "no",
        stat.st_dev == other.st_dev ? "yes" : "no");
    char data[4];
    SHOW(lseek(pair.client, 0, SEEK_CUR));
    SHOW(pread(pair.client, data, 1, 0));
    SHOW(pwrite(pair.client, "x", 1, 0));
    SHOW(ftruncate(pair.client, 0));
    SHOW(fsync(pair.client));
    say("access %d", MUST(fcntl(pair.client, F_GETFL)) & O_ACCMODE);
    int on = 1;
    // Without it, the read would wait forever.
    if (MUST(ioctl(pair.client, FIONBIO, &on)) == 0) {
        say("non-blocking: %s, %s", MUST(fcntl(pair.client, F_GETFL)) & O_NONBLOCK ? "yes" : "no",
            result(read(pair.client, data, 1)));
    }
    close_pair(pair);
}
