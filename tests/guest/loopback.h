// For programs about sockets with addresses: TCP and UDP over the loopback interface.
#pragma once
#include "events.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>

typedef union {
    struct sockaddr any;
    struct sockaddr_in v4;
    struct sockaddr_in6 v6;
    struct sockaddr_storage room;
} Address;

// For example ("127.0.0.1", 80) or ("::1", 0).
UNUSED static Address address(const char *text, int port) {
    Address made = {0};
    if (strchr(text, ':')) {
        made.v6.sin6_family = AF_INET6;
        made.v6.sin6_port = htons(port);
        CHECK(inet_pton(AF_INET6, text, &made.v6.sin6_addr) == 1);
    } else {
        made.v4.sin_family = AF_INET;
        made.v4.sin_port = htons(port);
        CHECK(inet_pton(AF_INET, text, &made.v4.sin_addr) == 1);
    }
    return made;
}

UNUSED static socklen_t address_size(const Address *of) {
    return of->any.sa_family == AF_INET6 ? sizeof of->v6 : sizeof of->v4;
}

UNUSED static int port_of(const Address *of) {
    return ntohs(of->any.sa_family == AF_INET6 ? of->v6.sin6_port : of->v4.sin_port);
}

// The address as text, without the port, because ports are different in each run.
UNUSED static const char *address_text(const Address *of) {
    static char texts[8][INET6_ADDRSTRLEN];
    static unsigned next;
    char *text = texts[next++ % 8];
    bool v6 = of->any.sa_family == AF_INET6;
    if (!v6 && of->any.sa_family != AF_INET) snprintf(text, sizeof texts[0], "family %d", of->any.sa_family);
    else inet_ntop(of->any.sa_family, v6 ? (void *)&of->v6.sin6_addr : (void *)&of->v4.sin_addr, text, sizeof texts[0]);
    return text;
}

UNUSED static Address own_address(int fd) {
    Address own = {0};
    socklen_t size = sizeof own;
    MUST(getsockname(fd, &own.any, &size));
    CHECK(size == address_size(&own));
    return own;
}

UNUSED static Address peer_address(int fd) {
    Address peer = {0};
    socklen_t size = sizeof peer;
    MUST(getpeername(fd, &peer.any, &size));
    CHECK(size == address_size(&peer));
    return peer;
}

UNUSED static bool same_address(Address a, Address b) {
    return a.any.sa_family == b.any.sa_family && port_of(&a) == port_of(&b)
        && !strcmp(address_text(&a), address_text(&b));
}

// A socket that is bound to an address. Port 0 means any free one.
UNUSED static int bound(const char *text, int type, int port) {
    Address to = address(text, port);
    int fd = MUST(socket(to.any.sa_family, type | SOCK_CLOEXEC, 0));
    MUST(bind(fd, &to.any, address_size(&to)));
    return fd;
}

UNUSED static int listener(const char *text) {
    int fd = bound(text, SOCK_STREAM, 0);
    MUST(listen(fd, 128));
    return fd;
}

UNUSED static int connected_to(Address to) {
    int fd = MUST(socket(to.any.sa_family, SOCK_STREAM | SOCK_CLOEXEC, 0));
    MUST(connect(fd, &to.any, address_size(&to)));
    return fd;
}

// The two ends of a new TCP connection.
typedef struct { int client, server; } Connection;

UNUSED static Connection connection(void) {
    int from = listener("127.0.0.1");
    Connection made;
    made.client = connected_to(own_address(from));
    made.server = MUST(accept4(from, NULL, NULL, SOCK_CLOEXEC));
    close(from);
    return made;
}

UNUSED static void close_connection(Connection old) {
    close(old.client);
    close(old.server);
}

// Waits until poll reports all of these events, for at most five seconds, and returns
// everything that it reports. The end of a connection takes a moment to arrive.
UNUSED static const char *wait_for(int fd, short wanted) {
    struct pollfd one = {fd, POLLIN | POLLPRI | POLLOUT | POLLRDHUP, 0};
    SOON(poll(&one, 1, 0) == 1 && (one.revents & wanted) == wanted);
    return events((unsigned short)one.revents);
}

// Reads once, and returns the data in quotes, "the end", or the error.
UNUSED static const char *read_text(int fd) {
    static char texts[4][120];
    static unsigned next;
    char *text = texts[next++ % 4];
    ssize_t got = read(fd, text + 1, sizeof texts[0] - 3);
    if (got == -1) return error_name(errno);
    if (got == 0) return "the end";
    text[0] = text[got + 1] = '"';
    text[got + 2] = 0;
    return text;
}

UNUSED static int option(int fd, int level, int name) {
    int value = -1;
    socklen_t size = sizeof value;
    return getsockopt(fd, level, name, &value, &size) ? -1 : value;
}

UNUSED static int set_option(int fd, int level, int name, int value) {
    return setsockopt(fd, level, name, &value, sizeof value);
}

// What went wrong with a connection since the last question.
UNUSED static const char *socket_error(int fd) {
    return error_name(option(fd, SOL_SOCKET, SO_ERROR));
}
