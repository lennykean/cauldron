// The options and ioctls that programs use for TCP sockets, and what they read back.
// wrong in qemu: defaults read_back time_limits congestion_control
#include "loopback.h"

typedef struct { int level, name; const char *text; int value; } Option;
#define O(level, name, value) {level, name, #name, value}

// What servers and clients really set, each with a value to try.
static const Option options[] = {
    O(SOL_SOCKET, SO_REUSEADDR, 1), O(SOL_SOCKET, SO_REUSEPORT, 1), O(SOL_SOCKET, SO_KEEPALIVE, 1),
    O(SOL_SOCKET, SO_BROADCAST, 1), O(SOL_SOCKET, SO_OOBINLINE, 1), O(SOL_SOCKET, SO_PRIORITY, 6),
    O(SOL_SOCKET, SO_RCVLOWAT, 100), O(SOL_SOCKET, SO_TIMESTAMP, 1),
    O(IPPROTO_TCP, TCP_NODELAY, 1), O(IPPROTO_TCP, TCP_CORK, 1), O(IPPROTO_TCP, TCP_KEEPIDLE, 60),
    O(IPPROTO_TCP, TCP_KEEPINTVL, 15), O(IPPROTO_TCP, TCP_KEEPCNT, 4), O(IPPROTO_TCP, TCP_SYNCNT, 3),
    O(IPPROTO_TCP, TCP_LINGER2, 10), O(IPPROTO_TCP, TCP_USER_TIMEOUT, 30000), O(IPPROTO_TCP, TCP_QUICKACK, 0),
    O(IPPROTO_TCP, TCP_NOTSENT_LOWAT, 16384), O(IPPROTO_TCP, TCP_DEFER_ACCEPT, 1), O(IPPROTO_TCP, TCP_FASTOPEN, 5),
    O(IPPROTO_IP, IP_TOS, 0x10), O(IPPROTO_IP, IP_TTL, 5), O(IPPROTO_IP, IP_MTU_DISCOVER, IP_PMTUDISC_DO),
    O(IPPROTO_IP, IP_BIND_ADDRESS_NO_PORT, 1),
};

TEST(kinds) {
    static const struct { const char *name; int family, type, protocol; } kinds[] = {
        {"TCP", AF_INET, SOCK_STREAM, 0}, {"TCP in IPv6", AF_INET6, SOCK_STREAM, IPPROTO_TCP},
        {"UDP", AF_INET, SOCK_DGRAM, 0}, {"UDP in IPv6", AF_INET6, SOCK_DGRAM, IPPROTO_UDP},
    };
    for (int i = 0; i < COUNT(kinds); i++) {
        int fd = MUST(socket(kinds[i].family, kinds[i].type | SOCK_CLOEXEC | SOCK_NONBLOCK, kinds[i].protocol));
        say("%s: type %d, domain %d, protocol %d, listens %d, error %d", kinds[i].name,
            option(fd, SOL_SOCKET, SO_TYPE), option(fd, SOL_SOCKET, SO_DOMAIN), option(fd, SOL_SOCKET, SO_PROTOCOL),
            option(fd, SOL_SOCKET, SO_ACCEPTCONN), option(fd, SOL_SOCKET, SO_ERROR));
        close(fd);
    }
    int fd = listener("127.0.0.1");
    say("listener: listens %d", option(fd, SOL_SOCKET, SO_ACCEPTCONN));
    SHOW(set_option(fd, SOL_SOCKET, SO_TYPE, SOCK_DGRAM));
    close(fd);
}

TEST(unknown_kinds) {
    // Libraries try something new first, and go on with TCP if the kernel does not know it.
    SHOW(socket(AF_INET, SOCK_STREAM, 200));
    SHOW(socket(AF_INET, SOCK_STREAM, IPPROTO_UDP));
    SHOW(socket(AF_INET, SOCK_DGRAM, IPPROTO_TCP));
    SHOW(socket(AF_INET, 77, 0));
    SHOW(socket(200, SOCK_STREAM, 0));
}

TEST(defaults) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    for (int i = 0; i < COUNT(options); i++) {
        int value = option(fd, options[i].level, options[i].name);
        say("%s = %s", options[i].text, value == -1 ? error_name(errno) : result(value));
    }
    close(fd);
}

TEST(read_back) {
    for (int i = 0; i < COUNT(options); i++) {
        int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
        int failed = set_option(fd, options[i].level, options[i].name, options[i].value);
        if (failed) say("%s: %s", options[i].text, error_name(errno));
        else say("%s = %s", options[i].text, result(option(fd, options[i].level, options[i].name)));
        close(fd);
    }
}

TEST(switches) {
    // Any number but 0 means on.
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    static const Option switches[] = {
        O(SOL_SOCKET, SO_REUSEADDR, 5), O(SOL_SOCKET, SO_KEEPALIVE, -7), O(IPPROTO_TCP, TCP_NODELAY, 100),
        O(IPPROTO_TCP, TCP_CORK, 2),
    };
    for (int i = 0; i < COUNT(switches); i++) {
        MUST(set_option(fd, switches[i].level, switches[i].name, switches[i].value));
        int on = option(fd, switches[i].level, switches[i].name);
        MUST(set_option(fd, switches[i].level, switches[i].name, 0));
        say("%s: on %d, off %d", switches[i].text, on, option(fd, switches[i].level, switches[i].name));
    }
    close(fd);
}

TEST(ipv6_options) {
    int fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    static const Option own[] = {
        O(IPPROTO_IPV6, IPV6_V6ONLY, 1), O(IPPROTO_IPV6, IPV6_TCLASS, 0x10), O(IPPROTO_IPV6, IPV6_UNICAST_HOPS, 5),
        O(IPPROTO_TCP, TCP_NODELAY, 1), O(IPPROTO_IP, IP_TOS, 0x10),
    };
    for (int i = 0; i < COUNT(own); i++) {
        int before = option(fd, own[i].level, own[i].name);
        int failed = set_option(fd, own[i].level, own[i].name, own[i].value);
        say("%s: %d, set = %s, then %d", own[i].text, before, result(failed), option(fd, own[i].level, own[i].name));
    }
    close(fd);
    fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(set_option(fd, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    close(fd);
}

TEST(buffers) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    say("at first: SO_RCVBUF %d, SO_SNDBUF %d", option(fd, SOL_SOCKET, SO_RCVBUF), option(fd, SOL_SOCKET, SO_SNDBUF));
    // Linux doubles what one asks for, because it counts its own structures too.
    SHOW(set_option(fd, SOL_SOCKET, SO_RCVBUF, 50000));
    SHOW(option(fd, SOL_SOCKET, SO_RCVBUF));
    SHOW(set_option(fd, SOL_SOCKET, SO_SNDBUF, 50000));
    SHOW(option(fd, SOL_SOCKET, SO_SNDBUF));
    // Too much is not an error. One gets what is allowed.
    SHOW(set_option(fd, SOL_SOCKET, SO_RCVBUF, 100 << 20));
    SHOW(option(fd, SOL_SOCKET, SO_RCVBUF));
    SHOW(set_option(fd, SOL_SOCKET, SO_SNDBUF, 100 << 20));
    SHOW(option(fd, SOL_SOCKET, SO_SNDBUF));
    SHOW(set_option(fd, SOL_SOCKET, SO_RCVBUFFORCE, 1 << 20));
    close(fd);
}

TEST(linger) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    struct linger value = {7, 7};
    socklen_t size = sizeof value;
    MUST(getsockopt(fd, SOL_SOCKET, SO_LINGER, &value, &size));
    say("on %d, %d seconds, %u bytes", value.l_onoff, value.l_linger, size);
    value = (struct linger){1, 30};
    SHOW(setsockopt(fd, SOL_SOCKET, SO_LINGER, &value, sizeof value));
    MUST(getsockopt(fd, SOL_SOCKET, SO_LINGER, &value, &size));
    say("on %d, %d seconds", value.l_onoff, value.l_linger);
    SHOW(setsockopt(fd, SOL_SOCKET, SO_LINGER, &value, 4));
    close(fd);
}

TEST(time_limits) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    static const Option limits[] = {O(SOL_SOCKET, SO_RCVTIMEO, 0), O(SOL_SOCKET, SO_SNDTIMEO, 0)};
    for (int i = 0; i < COUNT(limits); i++) {
        struct timeval value = {9, 9};
        socklen_t size = sizeof value;
        MUST(getsockopt(fd, SOL_SOCKET, limits[i].name, &value, &size));
        say("%s: %ld s %ld us, %u bytes", limits[i].text, (long)value.tv_sec, (long)value.tv_usec, size);
        value = (struct timeval){2, 500000};
        MUST(setsockopt(fd, SOL_SOCKET, limits[i].name, &value, sizeof value));
        MUST(getsockopt(fd, SOL_SOCKET, limits[i].name, &value, &size));
        say("%s: %ld s %ld us", limits[i].text, (long)value.tv_sec, (long)value.tv_usec);
        value = (struct timeval){1, 1000000};
        say("too many microseconds: %s", result(setsockopt(fd, SOL_SOCKET, limits[i].name, &value, sizeof value)));
        say("too short: %s", result(setsockopt(fd, SOL_SOCKET, limits[i].name, &value, 4)));
    }
    close(fd);
}

TEST(wrong_options) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    int value = 1;
    char room[16];
    socklen_t size = sizeof room;
    SHOW(set_option(fd, SOL_SOCKET, 9999, 1));
    SHOW(option(fd, SOL_SOCKET, 9999));
    SHOW(set_option(fd, IPPROTO_TCP, 9999, 1));
    SHOW(option(fd, IPPROTO_TCP, 9999));
    SHOW(set_option(fd, 9999, 1, 1));
    SHOW(setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &value, 1));
    SHOW(setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &value, 0));
    // Above 4 GB, because our machine does not notice every lower address where nothing is mapped.
    SHOW(setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, (void *)(1LL << 40), sizeof value));
    SHOW(set_option(fd, IPPROTO_TCP, TCP_KEEPIDLE, 0));
    SHOW(set_option(fd, IPPROTO_TCP, TCP_KEEPCNT, 128));
    SHOW(set_option(fd, IPPROTO_TCP, TCP_USER_TIMEOUT, -1));
    SHOW(set_option(fd, IPPROTO_IP, IP_TTL, 256));
    // The kernel says how much of the room it used.
    SHOW(getsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, room, &size));
    say("%u bytes", size);
    size = -1;
    SHOW(getsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, room, &size));
    close(fd);
    SHOW(set_option(fd, SOL_SOCKET, SO_KEEPALIVE, 1));
    int file = MUST(open("/dev/null", O_RDONLY));
    SHOW(set_option(file, SOL_SOCKET, SO_KEEPALIVE, 1));
    SHOW(option(file, SOL_SOCKET, SO_ERROR));
    close(file);
}

TEST(inherited) {
    // An accepted connection has the options of its listener.
    int server = listener("127.0.0.1");
    static const Option own[] = {
        O(SOL_SOCKET, SO_REUSEADDR, 1), O(SOL_SOCKET, SO_KEEPALIVE, 1), O(IPPROTO_TCP, TCP_NODELAY, 1),
        O(IPPROTO_TCP, TCP_KEEPIDLE, 33), O(IPPROTO_TCP, TCP_USER_TIMEOUT, 5000), O(SOL_SOCKET, SO_RCVBUF, 40000),
    };
    for (int i = 0; i < COUNT(own); i++) MUST(set_option(server, own[i].level, own[i].name, own[i].value));
    struct linger linger = {1, 3};
    MUST(setsockopt(server, SOL_SOCKET, SO_LINGER, &linger, sizeof linger));
    int client = connected_to(own_address(server)), accepted = MUST(accept(server, NULL, NULL));
    for (int i = 0; i < COUNT(own); i++) {
        say("%s = %d", own[i].text, option(accepted, own[i].level, own[i].name));
    }
    socklen_t size = sizeof linger;
    linger = (struct linger){0};
    MUST(getsockopt(accepted, SOL_SOCKET, SO_LINGER, &linger, &size));
    say("SO_LINGER = %d, %d", linger.l_onoff, linger.l_linger);
    say("SO_ACCEPTCONN = %d", option(accepted, SOL_SOCKET, SO_ACCEPTCONN));
    close(client);
    close(accepted);
    close(server);
}

TEST(low_water_mark) {
    // poll does not report data before there is as much as SO_RCVLOWAT says.
    Connection c = connection();
    MUST(set_option(c.server, SOL_SOCKET, SO_RCVLOWAT, 10));
    MUST(write(c.client, "12345", 5));
    int waiting = 0;
    SOON(ioctl(c.server, FIONREAD, &waiting) == 0 && waiting == 5);
    say("%d bytes: %s", waiting, state(c.server));
    MUST(write(c.client, "67890", 5));
    say("5 more: %s", wait_for(c.server, POLLIN));
    say("read %s", read_text(c.server));
    close_connection(c);
}

TEST(cork) {
    // nginx sends the header and the file in one go like this.
    Connection c = connection();
    MUST(set_option(c.client, IPPROTO_TCP, TCP_CORK, 1));
    MUST(write(c.client, "header, ", 8));
    MUST(write(c.client, "body", 4));
    MUST(set_option(c.client, IPPROTO_TCP, TCP_CORK, 0));
    char text[40] = "";
    SHOW(recv(c.server, text, 12, MSG_WAITALL));
    say("%s", text);
    MUST(send(c.client, "more, ", 6, MSG_MORE));
    MUST(send(c.client, "done", 4, 0));
    SHOW(recv(c.server, text, 10, MSG_WAITALL));
    say("%.10s", text);
    close_connection(c);
}

TEST(congestion_control) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    char name[16] = "";
    socklen_t size = sizeof name;
    SHOW(getsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, name, &size));
    say("%s", name);
    SHOW(setsockopt(fd, IPPROTO_TCP, TCP_CONGESTION, "nonsense", 8));
    close(fd);
}

TEST(ioctls) {
    Connection c = connection();
    int on = 1, off = 0, count = -1;
    struct winsize window;
    // Python, nginx and libuv use this instead of fcntl.
    SHOW(ioctl(c.client, FIONBIO, &on));
    say("nonblocking: %d, %s", !!(fcntl(c.client, F_GETFL) & O_NONBLOCK), read_text(c.client));
    SHOW(ioctl(c.client, FIONBIO, &off));
    say("nonblocking: %d", !!(fcntl(c.client, F_GETFL) & O_NONBLOCK));
    SHOW(ioctl(c.client, FIOCLEX));
    say("close on exec: %d", fcntl(c.client, F_GETFD));
    SHOW(ioctl(c.client, FIONCLEX));
    say("close on exec: %d", fcntl(c.client, F_GETFD));
    MUST(write(c.client, "12345", 5));
    wait_for(c.server, POLLIN);
    SHOW(ioctl(c.server, FIONREAD, &count));
    say("%d bytes to read", count);
    SOON(ioctl(c.client, TIOCOUTQ, &count) == 0 && count == 0);
    say("%d bytes on their way", count);
    SHOW(isatty(c.client));
    SHOW(ioctl(c.client, TIOCGWINSZ, &window));
    close_connection(c);
}

TEST(as_a_file) {
    Connection c = connection();
    struct stat about;
    char path[64], target[64] = "", byte;
    SHOW(fstat(c.client, &about));
    say("a socket: %d, permissions %o, size %ld, links %ld, owner %d", S_ISSOCK(about.st_mode), about.st_mode & 07777,
        (long)about.st_size, (long)about.st_nlink, about.st_uid);
    snprintf(path, sizeof path, "/proc/self/fd/%d", c.client);
    MUST(readlink(path, target, sizeof target - 1));
    say("its name is socket:[NUMBER]: %d", atol(target + 8) == (long)about.st_ino && !strncmp(target, "socket:[", 8));
    SHOW(open(path, O_RDWR));
    SHOW(lseek(c.client, 0, SEEK_CUR));
    SHOW(pread(c.client, &byte, 1, 0));
    SHOW(ftruncate(c.client, 0));
    SHOW(fsync(c.client));
    // Copies share the connection and its flags.
    int copy = MUST(dup(c.client));
    set_nonblocking(copy, true);
    say("nonblocking: %d", !!(fcntl(c.client, F_GETFL) & O_NONBLOCK));
    close(c.client);
    say("%s", state(c.server));
    close(copy);
    say("%s", wait_for(c.server, POLLIN | POLLRDHUP));
    close(c.server);
}
