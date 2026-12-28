// Two containers in one Docker network. The server and the client are roles of this
// program, and both print what they see. ../pair.ts starts them.
// only: pair
//
//   net-pair @server OWN_ADDRESS
//   net-pair @client OWN_ADDRESS SERVER_ADDRESS MISSING_ADDRESS SERVER_NAME
#include "netlink.h"
#include <ifaddrs.h>
#include <netdb.h>
#include <netinet/ip_icmp.h>

enum { TALK = 7001, RESET = 7002, LOCAL = 7003, LAST = 7004, PACKETS = 7005, NOBODY = 7009 };

static int listen_at(const char *address, int port) {
    Address at = ip(address, port);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0));
    MUST(set_option(fd, SOL_SOCKET, SO_REUSEADDR, 1));
    MUST(bind(fd, &at.any, 16));
    MUST(listen(fd, 8));
    return fd;
}

// What the container knows about its network.
static void show_network(void) {
    struct ifaddrs *all;
    MUST(getifaddrs(&all));
    for (struct ifaddrs *one = all; one; one = one->ifa_next) {
        if (!one->ifa_addr || (one->ifa_addr->sa_family != AF_INET && one->ifa_addr->sa_family != AF_INET6)) continue;
        say("%s: %s, address %s, mask %s, broadcast %s", one->ifa_name, flag_names(one->ifa_flags), address_text(one->ifa_addr),
            address_text(one->ifa_netmask), one->ifa_flags & IFF_BROADCAST ? address_text(one->ifa_broadaddr) : "none");
    }
    freeifaddrs(all);
    int fd = open_netlink();
    struct Link link = {0};
    MUST(ask(fd, GET_LINK, DUMP, &link, sizeof link, 0, NULL, 0));
    show_answers(fd);
    struct Addr address = {.family = AF_INET};
    MUST(ask(fd, GET_ADDR, DUMP, &address, sizeof address, 0, NULL, 0));
    show_answers(fd);
    struct Route route = {.family = AF_INET};
    MUST(ask(fd, GET_ROUTE, DUMP, &route, sizeof route, 0, NULL, 0));
    show_answers(fd);
    close(fd);
}

// --- The server ---------------------------------------------------------------------------------------------

ROLE(server) {
    int talk = listen_at("0.0.0.0", TALK), reset = listen_at(argv[0], RESET), local = listen_at("127.0.0.1", LOCAL);
    int last = listen_at("0.0.0.0", LAST), packets = MUST(socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0));
    Address at = ip("0.0.0.0", PACKETS);
    MUST(bind(packets, &at.any, 16));
    struct pollfd items[] = {{talk, POLLIN, 0}, {reset, POLLIN, 0}, {local, POLLIN, 0}, {last, POLLIN, 0}, {packets, POLLIN, 0}};
    alarm(60);
    // It joins its second network after it has started, and before there is a client.
    while (!wait_for(reset, POLLIN)) {}
    say("[network]");
    show_network();
    say("[serving]");
    for (;;) {
        if (poll(items, COUNT(items), -1) < 1) continue;
        char data[2000];
        if (items[0].revents) {
            // Says what it sees, and then sends everything back until the client is done.
            Address peer;
            socklen_t size = sizeof peer;
            int fd = MUST(accept(talk, &peer.any, &size));
            name_port(port_of(&peer), "client");
            say("accept: %s, own name %s", text_of(&peer, size), own_name(fd));
            for (ssize_t got; (got = read(fd, data, sizeof data)) > 0;) MUST(write(fd, data, got));
            close(fd);
        }
        if (items[1].revents) {
            // Not before the client has said something: otherwise its connect may already fail.
            int fd = MUST(accept(reset, NULL, NULL));
            read(fd, data, 1);
            reset_on_close(fd);
            close(fd);
        }
        if (items[2].revents) say("somebody came in through 127.0.0.1");
        if (items[4].revents) {
            Address from;
            socklen_t size = sizeof from;
            ssize_t got = recvfrom(packets, data, sizeof data, 0, &from.any, &size);
            name_port(port_of(&from), "client");
            say("packet: %s from %s", quoted(data, got), text_of(&from, size));
            MUST(sendto(packets, data, got, 0, &from.any, size));
        }
        if (items[3].revents) {
            // The container ends with this process, while the connection is open.
            int fd = MUST(accept(last, NULL, NULL));
            MUST(write(fd, "bye", 3));
            say("the end");
            return 0;
        }
    }
}

// --- The client ---------------------------------------------------------------------------------------------

static int connect_at(const char *address, int port) {
    Address to = ip(address, port);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0));
    if (connect(fd, &to.any, 16) == 0) return fd;
    int error = errno;
    close(fd);
    errno = error;
    return -1;
}

// Receives until there is a certain number of bytes.
static const char *receive_all(int fd, size_t size) {
    static char data[2000];
    return quoted(data, recv(fd, data, size, MSG_WAITALL));
}

static void talk_to(const char *server) {
    say("[talk]");
    int fd = connect_at(server, TALK);
    Address own = own_address(fd);
    name_port(port_of(&own), "client");
    say("%s to %s", own_name(fd), peer_name(fd));
    say("IP_MTU %s, TCP_MAXSEG %s", option_text(fd, IPPROTO_IP, IP_MTU), option_text(fd, IPPROTO_TCP, TCP_MAXSEG));
    MUST(write(fd, "hello", 5));
    say("receive: %s", receive_all(fd, 5));
    MUST(shutdown(fd, SHUT_WR));
    say("receive: %s", receive_all(fd, 5));
    close(fd);
}

static void send_much_to(const char *server) {
    say("[much]");
    int fd = connect_at(server, TALK);
    Address own = own_address(fd);
    name_port(port_of(&own), "client");
    set_blocking(fd, false);
    static char block[50000];
    long sent = 0, received = 0, wrong = 0, total = 5000000;
    while (received < total) {
        struct pollfd item = {fd, POLLIN | (sent < total ? POLLOUT : 0), 0};
        if (poll(&item, 1, 5000) < 1) break;
        if (item.revents & POLLOUT) {
            long size = total - sent < (long)sizeof block ? total - sent : (long)sizeof block;
            for (long i = 0; i < size; i++) block[i] = (sent + i) % 251;
            ssize_t now = write(fd, block, size);
            if (now > 0) sent += now;
        }
        if (item.revents & POLLIN) {
            ssize_t got = read(fd, block, sizeof block);
            if (got <= 0) break;
            for (ssize_t i = 0; i < got; i++) wrong += (unsigned char)block[i] != (received + i) % 251;
            received += got;
        }
    }
    say("sent %ld, received %ld, wrong %ld", sent, received, wrong);
    close(fd);
}

static void show_failures(const char *own, const char *server, const char *missing) {
    say("[failures]");
    int fd = MUST(connect_at(server, RESET));
    MUST(write(fd, "x", 1));
    wait_for(fd, POLLIN);
    say("a reset: %s", receive(fd));
    close(fd);
    say("nobody listens: %s", connect_at(server, NOBODY) == -1 ? error_name(errno) : "works");
    say("somebody listens, but only on 127.0.0.1: %s", connect_at(server, LOCAL) == -1 ? error_name(errno) : "works");
    say("nobody has the address: %s", connect_at(missing, TALK) == -1 ? error_name(errno) : "works");

    Address to = ip(missing, TALK);
    fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, 16));
    say("without waiting: %s", wait_for(fd, POLLOUT) ? ready(fd) : "still trying");
    say("SO_ERROR: %s", pending_error(fd));
    close(fd);

    say("[own_address]");
    int listener = listen_at(own, 0);
    Address at = own_address(listener);
    name_port(port_of(&at), "own");
    fd = connect_at(own, port_of(&at));
    say("through its own address: %s to %s", fd == -1 ? error_name(errno) : own_name(fd), peer_name(fd));
    close(fd);
    say("the same port on 127.0.0.1: %s", connect_at("127.0.0.1", port_of(&at)) == -1 ? error_name(errno) : "works");
    close(listener);
    at = ip(server, 0);
    fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    say("bind to the address of the server: %s", result(bind(fd, &at.any, 16)));
    // From 127.0.0.1, nobody gets out.
    at = ip("127.0.0.1", 0);
    MUST(bind(fd, &at.any, 16));
    to = ip(server, TALK);
    set_blocking(fd, false);
    int connected = connect(fd, &to.any, 16);
    say("from 127.0.0.1 to the server: %s", result(connected));
    close(fd);
}

static void send_packets(const char *server, const char *missing) {
    say("[packets]");
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address to = ip(server, PACKETS);
    MUST(sendto(fd, "one", 3, 0, &to.any, 16));
    Address own = own_address(fd);
    name_port(port_of(&own), "client");
    say("own name: %s", own_name(fd));
    char data[2000];
    Address from;
    socklen_t size = sizeof from;
    wait_for(fd, POLLIN);
    ssize_t got = recvfrom(fd, data, sizeof data, 0, &from.any, &size);
    say("receive: %s from %s", quoted(data, got), text_of(&from, size));
    MUST(connect(fd, &to.any, 16));
    say("connected: %s to %s", own_name(fd), peer_name(fd));
    // Larger than what fits in one packet of the network.
    static char large[1900];
    memset(large, 'l', sizeof large);
    MUST(send(fd, large, sizeof large, 0));
    wait_for(fd, POLLIN);
    SHOW(recv(fd, data, sizeof data, 0));
    close(fd);

    fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    to = ip(server, NOBODY);
    MUST(connect(fd, &to.any, 16));
    MUST(send(fd, "x", 1, 0));
    wait_for(fd, POLLERR);
    say("nobody listens: %s", receive(fd));
    // Linux finds out after three seconds, but only tells those who ask for all errors.
    to = ip(missing, PACKETS);
    MUST(connect(fd, &to.any, 16));
    say("nobody has the address: %s", transmit(fd, "x"));
    say("an error within five seconds: %s", wait_for(fd, POLLERR) ? "yes" : "no");
    say("receive: %s", receive(fd));
    MUST(set_option(fd, IPPROTO_IP, IP_RECVERR, 1));
    say("with IP_RECVERR: %s", transmit(fd, "x"));
    say("an error within five seconds: %s", wait_for(fd, POLLERR) ? "yes" : "no");
    say("receive: %s", receive(fd));
    close(fd);
}

static void ping(const char *server) {
    say("[ping]");
    struct { uint8_t type, code; uint16_t checksum, id, sequence; char data[8]; } echo = {8, 0, 0, 0, htons(1), "payload"};
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP));
    MUST(set_option(fd, IPPROTO_IP, IP_RECVTTL, 1));
    Address to = ip(server, 0);
    MUST(sendto(fd, &echo, sizeof echo, 0, &to.any, 16));
    wait_for(fd, POLLIN);
    memset(&echo, 0, sizeof echo);
    struct iovec part = {&echo, sizeof echo};
    union { char room[128]; struct cmsghdr align; } control;
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control.room, .msg_controllen = sizeof control.room};
    SHOW(recvmsg(fd, &message, 0));
    int ttl = -1;
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    if (header) memcpy(&ttl, CMSG_DATA(header), 4);
    say("type %d, sequence %d, data %s, ttl %d", echo.type, ntohs(echo.sequence), echo.data, ttl);
    close(fd);
}

static void find_names(const char *name) {
    say("[names]");
    struct addrinfo wish = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *found = NULL;
    int error = getaddrinfo(name, NULL, &wish, &found);
    say("the server: %s", error ? gai_strerror(error) : address_text(found->ai_addr));
    if (found) freeaddrinfo(found);
    char own[256];
    MUST(gethostname(own, sizeof own));
    found = NULL;
    error = getaddrinfo(own, NULL, &wish, &found);
    say("itself: %s", error ? gai_strerror(error) : address_text(found->ai_addr));
    if (found) freeaddrinfo(found);
}

ROLE(client) {
    const char *own = argv[0], *server = argv[1], *missing = argv[2], *name = argv[3];
    alarm(60);
    // The server may need a moment.
    int fd = -1;
    for (int64_t end = now_ms() + 20000; now_ms() < end && fd == -1; sleep_ms(20)) fd = connect_at(server, RESET);
    if (fd == -1) return say("The server does not answer: %s", error_name(errno)), 1;
    close(fd);

    say("[network]");
    show_network();
    talk_to(server);
    send_much_to(server);
    show_failures(own, server, missing);
    send_packets(server, missing);
    ping(server);
    find_names(name);

    say("[the_server_ends]");
    fd = connect_at(server, LAST);
    say("receive: %s", receive_all(fd, 3));
    wait_for(fd, POLLRDHUP);
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    close(fd);
    return 0;
}
