// What the socket tests share: addresses, connected pairs, and words for what a socket does.
//
// These programs have to run without fork and threads. A test that needs another
// process starts this program again in another role, with `start`. The child gets all
// open files that are not closed on exec.
#pragma once
#include "test.h"
#include <arpa/inet.h>
#include <net/if.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <spawn.h>
#include <sys/un.h>

typedef union {
    struct sockaddr any;
    struct sockaddr_in v4;
    struct sockaddr_in6 v6;
    struct sockaddr_un un;
    struct sockaddr_storage room;
} Address;

// --- Addresses ---------------------------------------------------------------------

UNUSED static Address ip(const char *address, int port) {
    Address to;
    memset(&to, 0, sizeof to);
    if (strchr(address, ':')) {
        to.v6.sin6_family = AF_INET6;
        to.v6.sin6_port = htons(port);
        if (inet_pton(AF_INET6, address, &to.v6.sin6_addr) != 1) say("%s is not an address", address);
    } else {
        to.v4.sin_family = AF_INET;
        to.v4.sin_port = htons(port);
        if (inet_pton(AF_INET, address, &to.v4.sin_addr) != 1) say("%s is not an address", address);
    }
    return to;
}

UNUSED static socklen_t size_of(const Address *address) {
    switch (address->any.sa_family) {
    case AF_INET: return sizeof address->v4;
    case AF_INET6: return sizeof address->v6;
    default: return sizeof address->un;
    }
}

UNUSED static int port_of(const Address *address) {
    return ntohs(address->any.sa_family == AF_INET6 ? address->v6.sin6_port : address->v4.sin_port);
}

// A socket file, or an abstract name if it begins with @. `*size` is as long as needed.
UNUSED static Address unix_name(const char *path, socklen_t *size) {
    Address to;
    memset(&to, 0, sizeof to);
    to.un.sun_family = AF_UNIX;
    size_t length = strlen(path);
    memcpy(to.un.sun_path, path, length);
    if (path[0] == '@') to.un.sun_path[0] = 0;
    *size = offsetof(struct sockaddr_un, sun_path) + length + (path[0] != '@');
    return to;
}

// Texts that several calls in one line can use.
UNUSED static char *next_text(void) {
    static char texts[16][320];
    static int next;
    return texts[next++ % 16];
}

static int known_ports[16];
static const char *known_port_names[16];
static int known_port_count;

// From here on, `text_of` shows this port with a name, because its number is different
// each time.
UNUSED static int name_port(int port, const char *name) {
    for (int i = 0; i < known_port_count; i++) {
        if (known_ports[i] != port && strcmp(known_port_names[i], name)) continue;
        known_ports[i] = port;
        known_port_names[i] = name;
        return port;
    }
    if (known_port_count < COUNT(known_ports)) {
        known_ports[known_port_count] = port;
        known_port_names[known_port_count++] = name;
    }
    return port;
}

UNUSED static const char *port_text(int port) {
    for (int i = 0; i < known_port_count; i++) {
        if (port && known_ports[i] == port) return known_port_names[i];
    }
    char *text = next_text();
    if (port >= 32768 && port <= 60999) snprintf(text, 32, "ephemeral");
    else snprintf(text, 32, "%d", port);
    return text;
}

// An address, as a call returned it.
UNUSED static const char *text_of(const Address *address, socklen_t size) {
    char *text = next_text();
    char name[INET6_ADDRSTRLEN];
    if (size == 0) return "nothing";
    if (size < sizeof(sa_family_t)) return "less than a family";
    switch (address->any.sa_family) {
    case AF_INET:
        if (size < sizeof address->v4) break;
        inet_ntop(AF_INET, &address->v4.sin_addr, name, sizeof name);
        snprintf(text, 320, "%s:%s", name, port_text(ntohs(address->v4.sin_port)));
        return text;
    case AF_INET6:
        if (size < sizeof address->v6) break;
        inet_ntop(AF_INET6, &address->v6.sin6_addr, name, sizeof name);
        snprintf(text, 320, "[%s]:%s", name, port_text(ntohs(address->v6.sin6_port)));
        return text;
    case AF_UNIX: {
        int length = (int)size - (int)offsetof(struct sockaddr_un, sun_path);
        if (length <= 0) return "unnamed";
        int at = 0;
        const unsigned char *path = (const unsigned char *)address->un.sun_path;
        if (length > (int)sizeof address->un.sun_path + 1) length = sizeof address->un.sun_path + 1;
        for (int i = 0; i < length && at < 300; i++) {
            if (path[i] >= ' ' && path[i] < 127 && path[i] != '\\') text[at++] = path[i];
            else at += snprintf(text + at, 8, "\\%d", path[i]);
        }
        text[at] = 0;
        return text;
    }
    case AF_UNSPEC: return "no family";
    }
    snprintf(text, 320, "family %d with %u bytes", address->any.sa_family, size);
    return text;
}

UNUSED static const char *own_name(int fd) {
    Address address;
    socklen_t size = sizeof address;
    memset(&address, 0, sizeof address);
    if (getsockname(fd, &address.any, &size)) return error_name(errno);
    return text_of(&address, size);
}

UNUSED static const char *peer_name(int fd) {
    Address address;
    socklen_t size = sizeof address;
    memset(&address, 0, sizeof address);
    if (getpeername(fd, &address.any, &size)) return error_name(errno);
    return text_of(&address, size);
}

UNUSED static Address own_address(int fd) {
    Address address;
    socklen_t size = sizeof address;
    memset(&address, 0, sizeof address);
    MUST(getsockname(fd, &address.any, &size));
    return address;
}

// --- What a socket does ------------------------------------------------------------

static volatile sig_atomic_t broken_pipes;

static void count_broken_pipe(UNUSED int signal) {
    broken_pipes++;
}

__attribute__((constructor)) static void handle_broken_pipes(void) {
    struct sigaction action;
    memset(&action, 0, sizeof action);
    action.sa_handler = count_broken_pipe;
    sigaction(SIGPIPE, &action, NULL);
}

// Lets what was sent arrive. On Linux this can take a moment, even on loopback.
UNUSED static void settle(void) {
    sleep_ms(3);
}

UNUSED static void set_blocking(int fd, bool blocking) {
    int flags = MUST(fcntl(fd, F_GETFL));
    MUST(fcntl(fd, F_SETFL, blocking ? flags & ~O_NONBLOCK : flags | O_NONBLOCK));
}

UNUSED static const char *event_names(int events) {
    static const struct { int bit; const char *name; } names[] = {
        {POLLIN, "IN"}, {POLLPRI, "PRI"}, {POLLOUT, "OUT"}, {POLLRDHUP, "RDHUP"}, {POLLERR, "ERR"},
        {POLLHUP, "HUP"}, {POLLNVAL, "NVAL"},
    };
    if (events == 0) return "nothing";
    char *text = next_text();
    int at = 0;
    for (int i = 0; i < COUNT(names); i++) {
        if (events & names[i].bit) at += snprintf(text + at, 16, "%s%s", at ? " " : "", names[i].name);
        events &= ~names[i].bit;
    }
    if (events) snprintf(text + at, 16, " and %#x", events);
    return text;
}

// What poll says right now.
UNUSED static const char *ready(int fd) {
    struct pollfd item = {.fd = fd, .events = POLLIN | POLLPRI | POLLOUT | POLLRDHUP};
    int count = poll(&item, 1, 0);
    return count == -1 ? error_name(errno) : event_names(item.revents);
}

// Waits until poll reports one of these.
UNUSED static bool wait_for(int fd, int events) {
    struct pollfd item = {.fd = fd, .events = events};
    int count;
    do count = poll(&item, 1, 5000);
    while (count == -1 && errno == EINTR);
    return count == 1 && item.revents & events;
}

// Bytes as text. Long ones are cut off.
UNUSED static const char *quoted(const char *data, long length) {
    if (length == -1) return error_name(errno);
    char *text = next_text();
    int at = 0;
    text[at++] = '"';
    for (long i = 0; i < length && at < 60; i++) {
        if (data[i] >= ' ' && data[i] < 127) text[at++] = data[i];
        else at += snprintf(text + at, 8, "\\%d", (unsigned char)data[i]);
    }
    if (at >= 60) at += snprintf(text + at, 40, "... (%ld bytes)", length);
    text[at++] = '"';
    text[at] = 0;
    return text;
}

// Reads what there is, at most `room` bytes.
UNUSED static const char *receive_part(int fd, size_t room, int flags) {
    char data[4096];
    if (room > sizeof data) room = sizeof data;
    ssize_t got = recv(fd, data, room, flags | MSG_DONTWAIT);
    if (got == 0) return "end";
    if (flags & MSG_TRUNC && got > (ssize_t)room) {
        char *text = next_text();
        snprintf(text, 320, "%ld bytes", (long)got);
        return text;
    }
    return quoted(data, got);
}

UNUSED static const char *receive(int fd) {
    return receive_part(fd, 4096, 0);
}

// Writes text, and says if there was a SIGPIPE.
UNUSED static const char *transmit(int fd, const char *data) {
    broken_pipes = 0;
    ssize_t sent = send(fd, data, strlen(data), MSG_DONTWAIT);
    const char *said = result(sent);
    if (!broken_pipes) return said;
    char *text = next_text();
    snprintf(text, 320, "%s and SIGPIPE", said);
    return text;
}

// SO_ERROR. Reading it clears it.
UNUSED static const char *pending_error(int fd) {
    int error = -1;
    socklen_t size = sizeof error;
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size)) return error_name(errno);
    return error_name(error);
}

UNUSED static int option(int fd, int level, int name) {
    int value = -1;
    socklen_t size = sizeof value;
    if (getsockopt(fd, level, name, &value, &size)) return -errno;
    return value;
}

UNUSED static int set_option(int fd, int level, int name, int value) {
    return setsockopt(fd, level, name, &value, sizeof value);
}

UNUSED static const char *option_text(int fd, int level, int name) {
    int value = option(fd, level, name);
    if (value < 0 && value > -200) {
        // Some options can be -1 as well.
        int again;
        socklen_t size = sizeof again;
        if (getsockopt(fd, level, name, &again, &size)) return error_name(errno);
    }
    char *text = next_text();
    snprintf(text, 32, "%d", value);
    return text;
}

// --- Connected sockets ---------------------------------------------------------------

// A listening TCP socket on a free port. `name` is what that port is called.
UNUSED static int listen_on(const char *address, const char *name, int backlog) {
    Address at = ip(address, 0);
    int fd = MUST(socket(at.any.sa_family, SOCK_STREAM | SOCK_CLOEXEC, 0));
    MUST(bind(fd, &at.any, size_of(&at)));
    MUST(listen(fd, backlog));
    at = own_address(fd);
    name_port(port_of(&at), name);
    return fd;
}

// Connects to a listening socket. `flags` can be SOCK_NONBLOCK.
UNUSED static int connect_to(int listener, int flags) {
    Address to = own_address(listener);
    int fd = MUST(socket(to.any.sa_family, SOCK_STREAM | SOCK_CLOEXEC | flags, 0));
    if (to.any.sa_family == AF_INET && to.v4.sin_addr.s_addr == 0) to.v4.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, &to.any, size_of(&to)) && errno != EINPROGRESS) say("connect: %s", error_name(errno));
    return fd;
}

typedef struct { int client, server; } Pair;

// Both ends of a TCP connection. The client's port is called "client", the other one "server".
UNUSED static Pair tcp_pair(const char *address) {
    int listener = listen_on(address, "server", 8);
    Pair pair;
    pair.client = connect_to(listener, 0);
    pair.server = MUST(accept4(listener, NULL, NULL, SOCK_CLOEXEC));
    Address client = own_address(pair.client);
    name_port(port_of(&client), "client");
    close(listener);
    return pair;
}

UNUSED static Pair unix_pair(int type) {
    int ends[2] = {-1, -1};
    MUST(socketpair(AF_UNIX, type | SOCK_CLOEXEC, 0, ends));
    return (Pair){ends[0], ends[1]};
}

UNUSED static void close_pair(Pair pair) {
    close(pair.client);
    close(pair.server);
}

// Makes the next close send a reset.
UNUSED static void reset_on_close(int fd) {
    struct linger linger = {1, 0};
    MUST(setsockopt(fd, SOL_SOCKET, SO_LINGER, &linger, sizeof linger));
}

// --- Other processes -----------------------------------------------------------------

// Starts this program in another role, with up to three arguments. It keeps `keep`
// under the same number, even if that is closed on exec here.
UNUSED static pid_t start(const char *role, int keep, const char *first, const char *second) {
    char name[64], number[16];
    snprintf(name, sizeof name, "@%s", role);
    snprintf(number, sizeof number, "%d", keep);
    char *arguments[] = {(char *)"net", name, number, (char *)first, (char *)second, NULL};
    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    // The same number twice means that the file stays open.
    if (keep >= 0) posix_spawn_file_actions_adddup2(&actions, keep, keep);
    pid_t pid = -1;
    int error = posix_spawn(&pid, self, &actions, NULL, arguments, environ);
    if (error) say("posix_spawn: %s", error_name(error));
    posix_spawn_file_actions_destroy(&actions);
    return error ? -1 : pid;
}

// The file that `start` passed on, for a role.
#define KEPT atoi(argv[0])
