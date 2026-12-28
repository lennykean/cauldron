// Asks the kernel about network interfaces, addresses and routes through netlink, and
// prints what it says.
#pragma once
#include "net.h"

// The netlink interface of Linux, as far as these tests need it. Not every C library
// comes with the headers of the kernel.
struct Header { uint32_t length; uint16_t type, flags; uint32_t sequence, port; };
struct Link { uint8_t family, pad; uint16_t type; int32_t index; uint32_t flags, change; };
struct Addr { uint8_t family, prefix, flags, scope; uint32_t index; };
struct Route { uint8_t family, to_prefix, from_prefix, tos, table, protocol, scope, type; uint32_t flags; };
struct Attribute { uint16_t length, type; };
struct NetlinkName { sa_family_t family; uint16_t pad; uint32_t port, groups; };

enum {
    NETLINK = 16, NEW_LINK = 16, GET_LINK = 18, NEW_ADDR = 20, GET_ADDR = 22, NEW_ROUTE = 24, GET_ROUTE = 26,
    NOOP = 1, ERROR = 2, DONE = 3,
    REQUEST = 1, MULTI = 2, ACK = 4, DUMP = 0x300,
};

UNUSED static const char *flag_names(unsigned flags) {
    static const struct { unsigned bit; const char *name; } names[] = {
        {IFF_UP, "UP"}, {IFF_BROADCAST, "BROADCAST"}, {IFF_LOOPBACK, "LOOPBACK"}, {IFF_POINTOPOINT, "POINTOPOINT"},
        {IFF_RUNNING, "RUNNING"}, {IFF_MULTICAST, "MULTICAST"}, {0x10000, "LOWER_UP"},
    };
    char *text = next_text();
    int at = 0;
    text[0] = 0;
    for (int i = 0; i < COUNT(names); i++) {
        if (flags & names[i].bit) at += snprintf(text + at, 16, "%s%s", at ? " " : "", names[i].name);
        flags &= ~names[i].bit;
    }
    if (flags) snprintf(text + at, 16, " %#x", flags);
    return text;
}

UNUSED static const char *address_text(const struct sockaddr *address) {
    char *text = next_text();
    if (!address) return "none";
    if (address->sa_family == AF_INET) return inet_ntop(AF_INET, &((struct sockaddr_in *)address)->sin_addr, text, 64);
    if (address->sa_family == AF_INET6) return inet_ntop(AF_INET6, &((struct sockaddr_in6 *)address)->sin6_addr, text, 64);
    snprintf(text, 64, "family %d", address->sa_family);
    return text;
}

UNUSED static int open_netlink(void) {
    int fd = MUST(socket(NETLINK, SOCK_RAW | SOCK_CLOEXEC, 0));
    struct NetlinkName name = {.family = NETLINK};
    MUST(bind(fd, (struct sockaddr *)&name, sizeof name));
    return fd;
}

// Sends a request: a header, the body, and then maybe an attribute.
UNUSED static long ask(int fd, int type, int flags, const void *body, int size, int attribute, const void *value, int value_size) {
    union { char bytes[256]; struct Header header; } request;
    memset(&request, 0, sizeof request);
    int length = sizeof request.header + size;
    memcpy(request.bytes + sizeof request.header, body, size);
    if (attribute) {
        length = (length + 3) & ~3;
        struct Attribute head = {sizeof head + value_size, attribute};
        memcpy(request.bytes + length, &head, sizeof head);
        memcpy(request.bytes + length + sizeof head, value, value_size);
        length += head.length;
    }
    request.header = (struct Header){length, type, REQUEST | flags, 7, 0};
    struct NetlinkName to = {.family = NETLINK};
    return sendto(fd, request.bytes, length, 0, (struct sockaddr *)&to, sizeof to);
}

// Finds an attribute in a message. `at` is where the attributes begin.
UNUSED static const void *find(const char *message, int length, int at, int type, int *size) {
    while (at + (int)sizeof(struct Attribute) <= length) {
        struct Attribute head;
        memcpy(&head, message + at, sizeof head);
        if (head.length < sizeof head) break;
        if ((head.type & 0x3fff) == type) {
            *size = head.length - sizeof head;
            return message + at + sizeof head;
        }
        at += (head.length + 3) & ~3;
    }
    *size = 0;
    return NULL;
}

UNUSED static const char *address_in(const char *message, int length, int at, int type, int family) {
    int size;
    const void *data = find(message, length, at, type, &size);
    char *text = next_text();
    if (!data) return "none";
    return inet_ntop(family, data, text, 64);
}

UNUSED static uint32_t number_in(const char *message, int length, int at, int type) {
    int size;
    uint32_t number = -1;
    const void *data = find(message, length, at, type, &size);
    if (data && size >= 4) memcpy(&number, data, 4);
    return number;
}

UNUSED static void show_link(const char *message, int length) {
    struct Link link;
    memcpy(&link, message + sizeof(struct Header), sizeof link);
    int at = sizeof(struct Header) + sizeof link, size, address_size, broadcast_size;
    const char *name = find(message, length, at, 3, &size);
    const uint8_t *address = find(message, length, at, 1, &address_size);
    find(message, length, at, 2, &broadcast_size);
    say("link %d: %s, family %d, type %d, %s", link.index, name ? name : "no name", link.family, link.type, flag_names(link.flags));
    // An address that Docker made up has the second bit, one that belongs to a real card has not.
    say("mtu %u, queue %u, address of %d bytes, made up: %s, broadcast address of %d bytes", number_in(message, length, at, 4),
        number_in(message, length, at, 13), address_size, address && address[0] & 2 ? "yes" : "no", broadcast_size);
    const uint8_t *state = find(message, length, at, 16, &size);
    say("state %d, statistics: %s", state ? *state : -1, find(message, length, at, 23, &size) ? "yes" : "no");
}

UNUSED static void show_address(const char *message, int length) {
    struct Addr address;
    memcpy(&address, message + sizeof(struct Header), sizeof address);
    int at = sizeof(struct Header) + sizeof address, size;
    const char *label = find(message, length, at, 3, &size);
    say("address %s/%d, local %s, broadcast %s, label %s, on %u, scope %d, flags %#x", address_in(message, length, at, 1, address.family),
        address.prefix, address_in(message, length, at, 2, address.family), address_in(message, length, at, 4, address.family),
        label ? label : "none", address.index, address.scope, number_in(message, length, at, 8));
}

UNUSED static void show_route(const char *message, int length) {
    struct Route route;
    memcpy(&route, message + sizeof(struct Header), sizeof route);
    // Others are details: Linux also keeps a table with its own addresses.
    if (route.table != 254 && !(route.flags & 0x200)) return;
    int at = sizeof(struct Header) + sizeof route;
    say("route to %s/%d, through %s, from %s, on %u, table %d, type %d, scope %d", address_in(message, length, at, 1, route.family), route.to_prefix,
        address_in(message, length, at, 5, route.family), address_in(message, length, at, 7, route.family), number_in(message, length, at, 4),
        route.table, route.type, route.scope);
}

// Reads answers until there are no more, and shows them.
UNUSED static void show_answers(int fd) {
    static union { char bytes[65536]; struct Header header; } room;
    for (;;) {
        ssize_t got = recv(fd, room.bytes, sizeof room, MSG_DONTWAIT);
        if (got == -1) return (void)say("no more: %s", error_name(errno));
        for (ssize_t at = 0; at + (ssize_t)sizeof(struct Header) <= got;) {
            struct Header header;
            memcpy(&header, room.bytes + at, sizeof header);
            if (header.sequence != 7) say("sequence %u", header.sequence);
            if (header.port != (uint32_t)getpid()) say("for another port");
            switch (header.type) {
            case NEW_LINK: show_link(room.bytes + at, header.length); break;
            case NEW_ADDR: show_address(room.bytes + at, header.length); break;
            case NEW_ROUTE: show_route(room.bytes + at, header.length); break;
            case DONE:
                say("done, part of several: %s", header.flags & MULTI ? "yes" : "no");
                return;
            case ERROR: {
                int32_t error;
                memcpy(&error, room.bytes + at + sizeof header, 4);
                say("answer: %s", error_name(-error));
                return;
            }
            default: say("message of type %d", header.type);
            }
            if (!(header.flags & MULTI)) say("a single one");
            at += (header.length + 3) & ~3;
        }
    }
}
