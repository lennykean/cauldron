// For the programs about UDP.
#pragma once
#include "events.h"
#include <arpa/inet.h>
#include <net/if.h>
#include <netinet/in.h>

typedef union {
    struct sockaddr any;
    struct sockaddr_in v4;
    struct sockaddr_in6 v6;
} Address;

UNUSED static socklen_t size_of(const Address *address) {
    return address->any.sa_family == AF_INET6 ? sizeof address->v6 : sizeof address->v4;
}

UNUSED static Address address(const char *host, int port) {
    Address address = {};
    if (strchr(host, ':')) {
        address.v6 = (struct sockaddr_in6){.sin6_family = AF_INET6, .sin6_port = htons(port)};
        MUST(inet_pton(AF_INET6, host, &address.v6.sin6_addr));
    } else {
        address.v4 = (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(port)};
        MUST(inet_pton(AF_INET, host, &address.v4.sin_addr));
    }
    return address;
}

UNUSED static int port_of(const Address *address) {
    return ntohs(address->any.sa_family == AF_INET6 ? address->v6.sin6_port : address->v4.sin_port);
}

UNUSED static const char *host_of(const Address *address) {
    static char texts[4][INET6_ADDRSTRLEN];
    static unsigned next;
    char *text = texts[next++ % 4];
    if (address->any.sa_family == AF_INET6) inet_ntop(AF_INET6, &address->v6.sin6_addr, text, sizeof texts[0]);
    else if (address->any.sa_family == AF_INET) inet_ntop(AF_INET, &address->v4.sin_addr, text, sizeof texts[0]);
    else snprintf(text, sizeof texts[0], "family %d", address->any.sa_family);
    return text;
}

// Every byte has to be the same, also those that mean nothing. musl compares like this.
UNUSED static bool same(const Address *one, const Address *other) {
    return one->any.sa_family == other->any.sa_family && !memcmp(one, other, size_of(one));
}

UNUSED static Address own_address(int fd) {
    Address address = {};
    socklen_t length = sizeof address;
    MUST(getsockname(fd, &address.any, &length));
    return address;
}

UNUSED static int udp_socket(const char *host) {
    return MUST(socket(strchr(host, ':') ? AF_INET6 : AF_INET, SOCK_DGRAM, 0));
}

UNUSED static int bind_to(int fd, const char *host, int port) {
    Address to = address(host, port);
    return bind(fd, &to.any, size_of(&to));
}

// A socket that is bound to this address and a free port.
UNUSED static int bound(const char *host) {
    int fd = udp_socket(host);
    MUST(bind_to(fd, host, 0));
    return fd;
}

UNUSED static int connect_to(int fd, Address to) {
    return connect(fd, &to.any, size_of(&to));
}

UNUSED static ssize_t send_to(int fd, const char *text, Address to) {
    return sendto(fd, text, strlen(text), 0, &to.any, size_of(&to));
}

// Waits for one message. Returns it as text, or the error, and says who sent it.
UNUSED static const char *receive(int fd, Address *from, int flags) {
    static char texts[4][120];
    static unsigned next;
    char bytes[100];
    Address sender = {};
    socklen_t length = sizeof sender;
    ssize_t got = recvfrom(fd, bytes, sizeof bytes, flags, &sender.any, &length);
    if (got == -1) return error_name(errno);
    if (from) *from = sender;
    char *text = texts[next++ % 4];
    snprintf(text, sizeof texts[0], "\"%.*s\"", (int)got, bytes);
    return text;
}

// Even on the loopback address, a message may need a moment to arrive.
// Waits for one of these events, and returns everything that poll says then.
UNUSED static const char *soon(int fd, int wanted) {
    struct pollfd one = {fd, wanted, 0};
    MUST(poll(&one, 1, 5000));
    return state(fd);
}

UNUSED static int option(int fd, int level, int name) {
    int value = -1;
    socklen_t length = sizeof value;
    return getsockopt(fd, level, name, &value, &length) == -1 ? -1 : value;
}

UNUSED static int set_option(int fd, int level, int name, int value) {
    return setsockopt(fd, level, name, &value, sizeof value);
}
