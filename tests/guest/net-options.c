// Socket options of all kinds of sockets: what they are at first, odd values and sizes,
// and which ones are refused.
#include "net.h"

#ifndef SO_PEEK_OFF
#define SO_PEEK_OFF 42
#endif
#ifndef SO_COOKIE
#define SO_COOKIE 57
#endif
#ifndef SO_BINDTOIFINDEX
#define SO_BINDTOIFINDEX 62
#endif

enum { TCP4, TCP6, UDP4, UDP6, STREAM, DATAGRAM, KINDS };

static const char *const kind_names[KINDS] = {"tcp4", "tcp6", "udp4", "udp6", "unix", "unixgram"};

static int open_kind(int kind) {
    static const int families[KINDS] = {AF_INET, AF_INET6, AF_INET, AF_INET6, AF_UNIX, AF_UNIX};
    static const int types[KINDS] = {SOCK_STREAM, SOCK_STREAM, SOCK_DGRAM, SOCK_DGRAM, SOCK_STREAM, SOCK_DGRAM};
    return MUST(socket(families[kind], types[kind] | SOCK_CLOEXEC, 0));
}

TEST(creation) {
    static const struct { const char *text; int family, type, protocol; } cases[] = {
        {"TCP by its number", AF_INET, SOCK_STREAM, IPPROTO_TCP},
        {"UDP by its number", AF_INET, SOCK_DGRAM, IPPROTO_UDP},
        {"seqpacket", AF_INET, SOCK_SEQPACKET, 0},
        {"raw without a protocol", AF_INET, SOCK_RAW, 0},
        {"type 0", AF_INET, 0, 0},
        {"type 11", AF_INET, 11, 0},
        {"unknown flags", AF_INET, SOCK_STREAM | 0x10000, 0},
        {"protocol -1", AF_INET, SOCK_STREAM, -1},
        {"protocol 300", AF_INET, SOCK_STREAM, 300},
        {"family 0", 0, SOCK_STREAM, 0},
        {"family -1", -1, SOCK_STREAM, 0},
        {"family 46", 46, SOCK_STREAM, 0},
        {"netlink for routes", 16, SOCK_RAW, 0},
        {"netlink stream", 16, SOCK_STREAM, 0},
        {"netlink 99", 16, SOCK_RAW, 99},
    };
    for (int i = 0; i < COUNT(cases); i++) {
        int fd = socket(cases[i].family, cases[i].type, cases[i].protocol);
        say("%s: %s", cases[i].text, fd == -1 ? error_name(errno) : "works");
        if (fd != -1) close(fd);
    }
}

TEST(flags_at_creation) {
    static const int flags[] = {0, SOCK_NONBLOCK, SOCK_CLOEXEC, SOCK_NONBLOCK | SOCK_CLOEXEC};
    for (int i = 0; i < COUNT(flags); i++) {
        int fd = MUST(socket(AF_INET, SOCK_DGRAM | flags[i], 0));
        say("non-blocking %d, closed on exec %d", !!(MUST(fcntl(fd, F_GETFL)) & O_NONBLOCK), !!(MUST(fcntl(fd, F_GETFD)) & FD_CLOEXEC));
        close(fd);
    }
}

typedef struct { const char *text; int level, name; } Name;

// One line for each option, with its value for each kind of socket.
static void show_defaults(const Name *names, int count) {
    int fds[KINDS];
    for (int kind = 0; kind < KINDS; kind++) fds[kind] = open_kind(kind);
    for (int i = 0; i < count; i++) {
        char line[400];
        int at = snprintf(line, sizeof line, "%s:", names[i].text);
        for (int kind = 0; kind < KINDS; kind++) {
            at += snprintf(line + at, sizeof line - at, " %s %s%s", kind_names[kind], option_text(fds[kind], names[i].level, names[i].name),
                kind == KINDS - 1 ? "" : ",");
        }
        say("%s", line);
    }
    for (int kind = 0; kind < KINDS; kind++) close(fds[kind]);
}

TEST(general_defaults) {
    static const Name names[] = {
        {"SO_TYPE", SOL_SOCKET, SO_TYPE}, {"SO_DOMAIN", SOL_SOCKET, SO_DOMAIN}, {"SO_PROTOCOL", SOL_SOCKET, SO_PROTOCOL},
        {"SO_ACCEPTCONN", SOL_SOCKET, SO_ACCEPTCONN}, {"SO_ERROR", SOL_SOCKET, SO_ERROR},
        {"SO_REUSEADDR", SOL_SOCKET, SO_REUSEADDR}, {"SO_REUSEPORT", SOL_SOCKET, SO_REUSEPORT},
        {"SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE}, {"SO_BROADCAST", SOL_SOCKET, SO_BROADCAST},
        {"SO_OOBINLINE", SOL_SOCKET, SO_OOBINLINE}, {"SO_DONTROUTE", SOL_SOCKET, SO_DONTROUTE},
        {"SO_SNDBUF", SOL_SOCKET, SO_SNDBUF}, {"SO_RCVBUF", SOL_SOCKET, SO_RCVBUF},
        {"SO_SNDLOWAT", SOL_SOCKET, SO_SNDLOWAT}, {"SO_RCVLOWAT", SOL_SOCKET, SO_RCVLOWAT},
        {"SO_PRIORITY", SOL_SOCKET, SO_PRIORITY}, {"SO_PASSCRED", SOL_SOCKET, SO_PASSCRED},
        {"SO_TIMESTAMP", SOL_SOCKET, SO_TIMESTAMP}, {"SO_BINDTOIFINDEX", SOL_SOCKET, SO_BINDTOIFINDEX},
        {"SO_PEEK_OFF", SOL_SOCKET, SO_PEEK_OFF},
    };
    show_defaults(names, COUNT(names));
}

TEST(internet_defaults) {
    static const Name names[] = {
        {"IP_TTL", IPPROTO_IP, IP_TTL}, {"IP_TOS", IPPROTO_IP, IP_TOS}, {"IP_RECVERR", IPPROTO_IP, IP_RECVERR},
        {"IP_PKTINFO", IPPROTO_IP, IP_PKTINFO}, {"IP_MTU_DISCOVER", IPPROTO_IP, IP_MTU_DISCOVER},
        {"IP_MTU", IPPROTO_IP, IP_MTU}, {"IP_FREEBIND", IPPROTO_IP, IP_FREEBIND},
        {"IP_MULTICAST_TTL", IPPROTO_IP, IP_MULTICAST_TTL}, {"IP_MULTICAST_LOOP", IPPROTO_IP, IP_MULTICAST_LOOP},
        {"IPV6_V6ONLY", IPPROTO_IPV6, IPV6_V6ONLY}, {"IPV6_UNICAST_HOPS", IPPROTO_IPV6, IPV6_UNICAST_HOPS},
        {"IPV6_MULTICAST_HOPS", IPPROTO_IPV6, IPV6_MULTICAST_HOPS}, {"IPV6_MULTICAST_LOOP", IPPROTO_IPV6, IPV6_MULTICAST_LOOP},
        {"IPV6_TCLASS", IPPROTO_IPV6, IPV6_TCLASS}, {"IPV6_RECVPKTINFO", IPPROTO_IPV6, IPV6_RECVPKTINFO},
        {"IPV6_RECVERR", IPPROTO_IPV6, IPV6_RECVERR},
        {"TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY}, {"TCP_MAXSEG", IPPROTO_TCP, TCP_MAXSEG},
        {"TCP_KEEPIDLE", IPPROTO_TCP, TCP_KEEPIDLE},
    };
    show_defaults(names, COUNT(names));
}

TEST(any_number_is_true) {
    static const Name names[] = {
        {"SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE}, {"SO_REUSEADDR", SOL_SOCKET, SO_REUSEADDR},
        {"TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY}, {"IPV6_V6ONLY", IPPROTO_IPV6, IPV6_V6ONLY},
    };
    int fd = open_kind(TCP6);
    for (int i = 0; i < COUNT(names); i++) {
        MUST(set_option(fd, names[i].level, names[i].name, 5));
        int five = option(fd, names[i].level, names[i].name);
        MUST(set_option(fd, names[i].level, names[i].name, -1));
        int minus = option(fd, names[i].level, names[i].name);
        MUST(set_option(fd, names[i].level, names[i].name, 0));
        say("%s: 5 gives %d, -1 gives %d, 0 gives %d", names[i].text, five, minus, option(fd, names[i].level, names[i].name));
    }
    close(fd);
}

TEST(sizes_when_reading) {
    static const Name names[] = {
        {"SO_TYPE", SOL_SOCKET, SO_TYPE}, {"TCP_KEEPCNT", IPPROTO_TCP, TCP_KEEPCNT},
        {"IP_TTL", IPPROTO_IP, IP_TTL}, {"IPV6_UNICAST_HOPS", IPPROTO_IPV6, IPV6_UNICAST_HOPS},
    };
    static const int sizes[] = {0, 1, 2, 4, 8, -1};
    int fd = open_kind(TCP6);
    for (int i = 0; i < COUNT(names); i++) {
        for (int j = 0; j < COUNT(sizes); j++) {
            if (sizes[j] < 0 && names[i].level == IPPROTO_IPV6) continue; // Linux forgot to look.
            unsigned char value[8];
            memset(value, 0xee, sizeof value);
            socklen_t size = sizes[j];
            long got = getsockopt(fd, names[i].level, names[i].name, value, &size);
            if (got) say("%s with size %d: %s", names[i].text, sizes[j], result(got));
            else say("%s with size %d: size %d, bytes %x %x %x %x %x", names[i].text, sizes[j], (int)size, value[0], value[1], value[2], value[3], value[4]);
        }
    }
    int value;
    SHOW(getsockopt(fd, SOL_SOCKET, SO_TYPE, &value, NULL));
    SHOW(getsockopt(fd, SOL_SOCKET, SO_TYPE, NULL, &(socklen_t){4}));
    close(fd);
}

TEST(sizes_when_writing) {
    int fd = open_kind(TCP4);
    int64_t value = 1;
    static const Name names[] = {
        {"SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE}, {"TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY},
        {"IP_TTL", IPPROTO_IP, IP_TTL}, {"IP_TOS", IPPROTO_IP, IP_TOS},
    };
    for (int i = 0; i < COUNT(names); i++) {
        char line[200];
        int at = snprintf(line, sizeof line, "%s:", names[i].text);
        for (int size = 0; size <= 8; size = size ? size * 2 : 1) {
            at += snprintf(line + at, sizeof line - at, " %d bytes %s%s", size,
                result(setsockopt(fd, names[i].level, names[i].name, &value, size)), size == 8 ? "" : ",");
        }
        say("%s", line);
    }
    close(fd);
}

TEST(buffer_sizes) {
    static const int sizes[] = {0, 1, 1000, 5000, 212992, 1 << 30, -1};
    static const int kinds[] = {TCP4, UDP4, STREAM};
    for (int i = 0; i < COUNT(kinds); i++) {
        int fd = open_kind(kinds[i]);
        for (int j = 0; j < COUNT(sizes); j++) {
            MUST(set_option(fd, SOL_SOCKET, SO_SNDBUF, sizes[j]));
            MUST(set_option(fd, SOL_SOCKET, SO_RCVBUF, sizes[j]));
            say("%s %d: send %d, receive %d", kind_names[kinds[i]], sizes[j], option(fd, SOL_SOCKET, SO_SNDBUF), option(fd, SOL_SOCKET, SO_RCVBUF));
        }
        close(fd);
    }
}

// Sets values one after the other, and shows what became of each.
static void show_range(int fd, const char *text, int level, int name, const int *values, int count) {
    char line[400];
    int at = snprintf(line, sizeof line, "%s:", text);
    for (int i = 0; i < count; i++) {
        if (set_option(fd, level, name, values[i])) at += snprintf(line + at, sizeof line - at, " %d %s", values[i], error_name(errno));
        else at += snprintf(line + at, sizeof line - at, " %d gives %s", values[i], option_text(fd, level, name));
        if (i < count - 1) at += snprintf(line + at, sizeof line - at, ",");
    }
    say("%s", line);
}

#define RANGE(fd, level, name, ...) do { \
    static const int values[] = {__VA_ARGS__}; \
    show_range(fd, #name, level, name, values, COUNT(values)); } while (0)

TEST(ranges) {
    int fd = open_kind(TCP4);
    RANGE(fd, IPPROTO_TCP, TCP_KEEPIDLE, -1, 0, 1, 32767, 32768);
    RANGE(fd, IPPROTO_TCP, TCP_KEEPINTVL, 0, 1, 32767, 32768);
    RANGE(fd, IPPROTO_TCP, TCP_KEEPCNT, 0, 1, 127, 128);
    RANGE(fd, IPPROTO_TCP, TCP_SYNCNT, 0, 1, 127, 128);
    RANGE(fd, IPPROTO_TCP, TCP_USER_TIMEOUT, -1, 0, 1, 100000);
    RANGE(fd, IPPROTO_TCP, TCP_LINGER2, -5, 0, 10, 100000);
    RANGE(fd, IPPROTO_TCP, TCP_DEFER_ACCEPT, 0, 1);
    RANGE(fd, IPPROTO_TCP, TCP_MAXSEG, 0, 87, 88, 1460, 32767, 32768);
    RANGE(fd, SOL_SOCKET, SO_RCVLOWAT, 0, 1, 100);
    RANGE(fd, SOL_SOCKET, SO_PRIORITY, -1, 0, 6, 7);
    RANGE(fd, IPPROTO_IP, IP_TTL, -1, 0, 1, 255, 256);
    RANGE(fd, IPPROTO_IP, IP_TOS, 0, 3, 16, 184, 256, 300);
    close(fd);
    fd = open_kind(UDP4);
    RANGE(fd, IPPROTO_IP, IP_TOS, 3, 256, 300);
    RANGE(fd, IPPROTO_IP, IP_MULTICAST_TTL, -1, 0, 1, 255, 256);
    RANGE(fd, IPPROTO_IP, IP_MTU_DISCOVER, -1, 0, 1, 2, 3, 4, 5, 6);
    close(fd);
    fd = open_kind(TCP6);
    RANGE(fd, IPPROTO_IPV6, IPV6_UNICAST_HOPS, -2, -1, 0, 1, 255, 256);
    RANGE(fd, IPPROTO_IPV6, IPV6_TCLASS, -2, -1, 0, 16, 255, 256);
    close(fd);
}

TEST(timeouts) {
    int fd = open_kind(UDP4);
    static const struct timeval values[] = {{0, 0}, {1, 500000}, {0, 999999}, {0, 1000000}, {0, -1}, {-1, 0}, {1000000000, 0}};
    for (int i = 0; i < COUNT(values); i++) {
        long set = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &values[i], sizeof values[i]);
        struct timeval now = {-7, -7};
        socklen_t size = sizeof now;
        MUST(getsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &now, &size));
        say("%ld s %ld us: %s, then %ld s %ld us", (long)values[i].tv_sec, (long)values[i].tv_usec, result(set), (long)now.tv_sec, (long)now.tv_usec);
    }
    // Less than Linux can measure becomes the least that it can.
    struct timeval little = {0, 1};
    MUST(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &little, sizeof little));
    socklen_t size = sizeof little;
    MUST(getsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &little, &size));
    say("1 us: at least that and at most 10 ms: %s", little.tv_sec == 0 && little.tv_usec >= 1 && little.tv_usec <= 10000 ? "yes" : "no");
    // A negative time means not to wait at all.
    Address at = ip("127.0.0.1", 0);
    MUST(bind(fd, &at.any, 16));
    MUST(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &(struct timeval){-1, 0}, sizeof little));
    char byte;
    SHOW(recv(fd, &byte, 1, 0));
    close(fd);
}

TEST(wrong_level) {
    static const Name names[] = {
        {"TCP_NODELAY", IPPROTO_TCP, TCP_NODELAY}, {"IP_TTL", IPPROTO_IP, IP_TTL},
        {"IPV6_V6ONLY", IPPROTO_IPV6, IPV6_V6ONLY}, {"level 12345", 12345, 1},
        {"SOL_SOCKET 9999", SOL_SOCKET, 9999}, {"SO_KEEPALIVE", SOL_SOCKET, SO_KEEPALIVE},
        {"SO_REUSEPORT", SOL_SOCKET, SO_REUSEPORT}, {"SO_BROADCAST", SOL_SOCKET, SO_BROADCAST},
        {"SO_PASSCRED", SOL_SOCKET, SO_PASSCRED},
    };
    for (int i = 0; i < COUNT(names); i++) {
        char line[400];
        int at = snprintf(line, sizeof line, "%s:", names[i].text);
        for (int kind = 0; kind < KINDS; kind++) {
            int fd = open_kind(kind);
            at += snprintf(line + at, sizeof line - at, " %s %s%s", kind_names[kind], result(set_option(fd, names[i].level, names[i].name, 1)),
                kind == KINDS - 1 ? "" : ",");
            close(fd);
        }
        say("%s", line);
    }
}

TEST(only_for_reading) {
    int fd = open_kind(TCP4);
    static const Name names[] = {
        {"SO_TYPE", SOL_SOCKET, SO_TYPE}, {"SO_DOMAIN", SOL_SOCKET, SO_DOMAIN}, {"SO_PROTOCOL", SOL_SOCKET, SO_PROTOCOL},
        {"SO_ERROR", SOL_SOCKET, SO_ERROR}, {"SO_ACCEPTCONN", SOL_SOCKET, SO_ACCEPTCONN},
        {"SO_SNDLOWAT", SOL_SOCKET, SO_SNDLOWAT}, {"SO_PEERCRED", SOL_SOCKET, SO_PEERCRED},
        {"SO_COOKIE", SOL_SOCKET, SO_COOKIE}, {"TCP_INFO", IPPROTO_TCP, TCP_INFO}, {"IP_MTU", IPPROTO_IP, IP_MTU},
    };
    for (int i = 0; i < COUNT(names); i++) say("%s: %s", names[i].text, result(set_option(fd, names[i].level, names[i].name, 1)));
    close(fd);
}

TEST(what_a_container_may_not) {
    // Root in a container has CAP_NET_RAW, which is enough for some, but not CAP_NET_ADMIN.
    int fd = open_kind(TCP4);
    static const struct { const char *text; int level, name, value; } names[] = {
        {"SO_RCVBUFFORCE", SOL_SOCKET, 33, 100000}, {"SO_SNDBUFFORCE", SOL_SOCKET, 32, 100000},
        {"SO_MARK", SOL_SOCKET, 36, 1}, {"SO_DEBUG", SOL_SOCKET, SO_DEBUG, 1}, {"SO_BUSY_POLL", SOL_SOCKET, 46, 50},
        {"IP_TRANSPARENT", IPPROTO_IP, 19, 1}, {"TCP_REPAIR", IPPROTO_TCP, 19, 1}, {"IP_FREEBIND", IPPROTO_IP, IP_FREEBIND, 1},
    };
    for (int i = 0; i < COUNT(names); i++) say("%s: %s", names[i].text, result(set_option(fd, names[i].level, names[i].name, names[i].value)));
    close(fd);
}

TEST(bind_to_an_interface) {
    int fd = open_kind(TCP4);
    char name[16] = "";
    socklen_t size = sizeof name;
    SHOW(getsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, name, &size));
    say("at first: size %u", size);
    SHOW(setsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, "nonsense", 9));
    SHOW(setsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, "lo", 3));
    size = sizeof name;
    SHOW(getsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, name, &size));
    say("then: %s, size %u, index %d", name, size, option(fd, SOL_SOCKET, SO_BINDTOIFINDEX));
    size = 2;
    SHOW(getsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, name, &size));
    SHOW(setsockopt(fd, SOL_SOCKET, SO_BINDTODEVICE, "", 0));
    say("index %d", option(fd, SOL_SOCKET, SO_BINDTOIFINDEX));
    close(fd);
}

TEST(only_ipv6_after_bind) {
    int fd = open_kind(TCP6);
    SHOW(set_option(fd, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    SHOW(set_option(fd, IPPROTO_IPV6, IPV6_V6ONLY, 0));
    Address at = ip("::", 0);
    MUST(bind(fd, &at.any, 28));
    SHOW(set_option(fd, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    close(fd);
}

TEST(congestion_control) {
    int fd = open_kind(TCP4);
    char name[16];
    socklen_t size = sizeof name;
    MUST(getsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, name, &size));
    say("%s, size %u", name, size);
    SHOW(setsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, "reno", 4));
    size = sizeof name;
    MUST(getsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, name, &size));
    say("%s, size %u", name, size);
    size = 3;
    memset(name, 0, sizeof name);
    SHOW(getsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, name, &size));
    say("%s, size %u", name, size);
    SHOW(setsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, "", 0));
    close(fd);
}

TEST(path_size) {
    Pair pair = tcp_pair("127.0.0.1");
    say("IP_MTU of a connection: %s", option_text(pair.client, IPPROTO_IP, IP_MTU));
    close_pair(pair);
    int fd = open_kind(UDP4);
    Address to = ip("127.0.0.1", 9);
    MUST(connect(fd, &to.any, 16));
    say("IP_MTU of UDP: %s", option_text(fd, IPPROTO_IP, IP_MTU));
    close(fd);
}

TEST(peek_goes_on) {
    // With SO_PEEK_OFF, each look goes on where the last one ended.
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(send(pair.client, "abcdef", 6, 0));
    SHOW(set_option(pair.server, SOL_SOCKET, SO_PEEK_OFF, 1));
    say("peek: %s", receive_part(pair.server, 2, MSG_PEEK));
    say("peek: %s", receive_part(pair.server, 2, MSG_PEEK));
    say("now at %d", option(pair.server, SOL_SOCKET, SO_PEEK_OFF));
    say("receive: %s", receive_part(pair.server, 2, 0));
    say("now at %d", option(pair.server, SOL_SOCKET, SO_PEEK_OFF));
    SHOW(set_option(pair.server, SOL_SOCKET, SO_PEEK_OFF, -1));
    say("peek: %s", receive_part(pair.server, 2, MSG_PEEK));
    close_pair(pair);
}

TEST(cookies) {
    // A number that no other socket ever has.
    uint64_t numbers[3] = {0};
    int fds[2] = {open_kind(TCP4), open_kind(STREAM)};
    for (int i = 0; i < 3; i++) {
        socklen_t size = 8;
        MUST(getsockopt(fds[i % 2], SOL_SOCKET, SO_COOKIE, &numbers[i], &size));
    }
    say("not zero: %s, different: %s, always the same: %s", numbers[0] ? "yes" : "no", numbers[0] != numbers[1] ? "yes" : "no",
        numbers[0] == numbers[2] ? "yes" : "no");
    socklen_t size = 4;
    SHOW(getsockopt(fds[0], SOL_SOCKET, SO_COOKIE, numbers, &size));
    close(fds[0]);
    close(fds[1]);
}
