// Connections and packets whose other end is JavaScript. world.ts plays the world outside, and
// says at which port what happens. The container is 172.18.0.2, and its gateway 172.18.0.1.
#include "net.h"
#include <netinet/ip_icmp.h>

#define SITE "93.184.216.34"

static int64_t started;

// The CRC of what a pattern test sends or receives. Both sides count the same way.
static uint32_t add_up(uint32_t sum, const unsigned char *data, size_t length) {
    for (size_t i = 0; i < length; i++) sum = (sum << 5 | sum >> 27) ^ data[i];
    return sum;
}

static int go_to(const char *address, int port) {
    Address to = ip(address, port);
    int fd = MUST(socket(to.any.sa_family, SOCK_STREAM, 0));
    if (connect(fd, &to.any, size_of(&to)) == 0) return fd;
    int error = errno;
    close(fd);
    errno = error;
    return -1;
}

// Reads until the end, as text.
static const char *read_all(int fd) {
    static char text[4096];
    size_t length = 0;
    ssize_t got;
    while ((got = read(fd, text + length, sizeof text - 1 - length)) > 0) length += got;
    text[length] = 0;
    return got < 0 ? error_name(errno) : text;
}

// The other side is JavaScript in another thread. If the PC is busy, it takes a while.
static void let_world_answer(void) {
    sleep_ms(50);
}

TEST(question_and_answer) {
    int fd = MUST(go_to(SITE, 80));
    say("own name: %s", own_name(fd));
    say("peer name: %s", peer_name(fd));
    SHOW(write(fd, "hello ", 6));
    SHOW(write(fd, "world", 5));
    SHOW(shutdown(fd, SHUT_WR));
    say("answer: %s", read_all(fd));
    close(fd);
}

TEST(answers_that_are_errors) {
    SHOW(go_to(SITE, 81));
    SHOW(go_to(SITE, 82));
    SHOW(go_to(SITE, 88));
    SHOW(go_to("192.0.2.1", 80));
}

TEST(no_answer) {
    Address to = ip(SITE, 83);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    SHOW(connect(fd, &to.any, size_of(&to)));
    struct pollfd item = {.fd = fd, .events = POLLOUT};
    SHOW(poll(&item, 1, 50));
    close(fd);
    let_world_answer();
    // Tells how often somebody gave up.
    fd = MUST(go_to(SITE, 90));
    say("given up: %s", read_all(fd));
    close(fd);
}

TEST(connect_without_waiting) {
    Address to = ip(SITE, 80);
    int fd = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
    SHOW(connect(fd, &to.any, size_of(&to)));
    struct pollfd item = {.fd = fd, .events = POLLOUT};
    SHOW(poll(&item, 1, 2000));
    int error = -1;
    MUST(getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &(socklen_t){sizeof error}));
    say("SO_ERROR: %s", error_name(error));
    close(fd);
}

TEST(reset_by_the_other_side) {
    int fd = MUST(go_to(SITE, 84));
    MUST(write(fd, "x", 1));
    char byte;
    SHOW(read(fd, &byte, 1));
    SHOW(send(fd, "y", 1, MSG_NOSIGNAL));
    close(fd);
}

TEST(download) {
    int fd = MUST(go_to(SITE, 85));
    static unsigned char data[100000];
    uint32_t sum = 0;
    long total = 0;
    for (ssize_t got; (got = read(fd, data, sizeof data)) > 0; total += got) sum = add_up(sum, data, got);
    say("%ld bytes, %08x", total, sum);
    close(fd);
}

TEST(upload) {
    int fd = MUST(go_to(SITE, 86));
    static unsigned char data[300000];
    uint32_t sum = 0;
    long total = 0;
    for (int i = 0; i < 30; i++) {
        for (int j = 0; j < COUNT(data); j++) data[j] = i * 7 + j;
        sum = add_up(sum, data, sizeof data);
        ssize_t sent = write(fd, data, sizeof data);
        if (sent != sizeof data) say("write: %s", result(sent));
        total += sent;
    }
    MUST(shutdown(fd, SHUT_WR));
    char own[100];
    snprintf(own, sizeof own, "%ld bytes, %08x", total, sum);
    say("%s", own);
    say("the same there: %s", strcmp(read_all(fd), own) ? "no" : "yes");
    close(fd);
}

TEST(the_other_side_does_not_read) {
    int fd = MUST(go_to(SITE, 87));
    MUST(fcntl(fd, F_SETFL, O_NONBLOCK));
    static char block[65536];
    long total = 0;
    ssize_t sent;
    while ((sent = write(fd, block, sizeof block)) > 0 && total < 100000000) total += sent;
    SHOW(sent);
    say("some, but not everything: %s", total > 65536 && total < 10000000 ? "yes" : "no");
    close(fd);
}

TEST(many_at_the_same_time) {
    int fds[100];
    for (int i = 0; i < COUNT(fds); i++) {
        fds[i] = MUST(go_to(SITE, 80));
        char text[20];
        MUST(write(fds[i], text, snprintf(text, sizeof text, "number %d", i)));
        MUST(shutdown(fds[i], SHUT_WR));
    }
    int right = 0;
    for (int i = 0; i < COUNT(fds); i++) {
        char text[20];
        snprintf(text, sizeof text, "NUMBER %d", i);
        right += !strcmp(read_all(fds[i]), text);
        close(fds[i]);
    }
    say("%d right answers", right);
}

// --- Packets ---------------------------------------------------------------------------------

TEST(packets) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address to = ip(SITE, 7), from;
    SHOW(sendto(fd, "one", 3, 0, &to.any, size_of(&to)));
    char data[100];
    socklen_t size = sizeof from;
    ssize_t got = recvfrom(fd, data, sizeof data, 0, &from.any, &size);
    say("receive: %.*s from %s", (int)got, data, text_of(&from, size));
    MUST(connect(fd, &to.any, size_of(&to)));
    SHOW(send(fd, "two", 3, 0));
    got = recv(fd, data, sizeof data, 0);
    say("receive: %.*s", (int)got, data);
    to = ip(SITE, 1);
    MUST(connect(fd, &to.any, size_of(&to)));
    SHOW(send(fd, "three", 5, 0));
    SHOW(recv(fd, data, sizeof data, 0));
    close(fd);
}

TEST(name_lookups) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address to = ip("127.0.0.11", 53), from;
    MUST(sendto(fd, "query", 5, 0, &to.any, size_of(&to)));
    char data[100];
    socklen_t size = sizeof from;
    ssize_t got = recvfrom(fd, data, sizeof data, 0, &from.any, &size);
    say("over UDP: %.*s from %s", (int)got, data, text_of(&from, size));
    close(fd);
    fd = MUST(go_to("127.0.0.11", 53));
    // Two messages, and the second one in two parts.
    MUST(write(fd, "\0\5query\0\6an", 11));
    let_world_answer();
    MUST(write(fd, "other", 5));
    MUST(shutdown(fd, SHUT_WR));
    size_t length = 0;
    while ((got = read(fd, data + length, sizeof data - length)) > 0) length += got;
    say("over TCP: %d bytes: %.*s, %.*s", (int)length, data[1], data + 2, data[3 + data[1]], data + 4 + data[1]);
    close(fd);
}

static const char *ping(const char *address) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP));
    struct timeval timeout = {0, 200000};
    MUST(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    Address to = ip(address, 0);
    struct { struct icmphdr header; char data[8]; } echo = {{.type = ICMP_ECHO, .un.echo.sequence = htons(3)}, "payload"};
    MUST(sendto(fd, &echo, sizeof echo, 0, &to.any, size_of(&to)));
    memset(&echo, 0, sizeof echo);
    ssize_t got = recv(fd, &echo, sizeof echo, 0);
    const char *text = result(got);
    if (got > 0 && (echo.header.type || strcmp(echo.data, "payload"))) text = "a wrong answer";
    close(fd);
    return text;
}

TEST(pings) {
    say("a site: %s", ping(SITE));
    say("nobody: %s", ping("93.184.216.35"));
    say("the gateway: %s", ping("172.18.0.1"));
    say("this container: %s", ping("172.18.0.2"));
}

// --- From the outside --------------------------------------------------------------------------

TEST(visitors) {
    int listener = listen_on("0.0.0.0", "server", 10);
    // world.ts connects as soon as it sees a port.
    int fd = MUST(accept(listener, NULL, NULL));
    say("own name: %s", own_name(fd));
    Address peer;
    socklen_t size = sizeof peer;
    MUST(getpeername(fd, &peer.any, &size));
    char name[64];
    inet_ntop(AF_INET, &peer.v4.sin_addr, name, sizeof name);
    say("the visitor comes from %s", name);
    say("it says: %s", read_all(fd));
    MUST(write(fd, "welcome", 7));
    close(fd);
    let_world_answer();
    close(listener);
    let_world_answer();
    fd = MUST(go_to(SITE, 91));
    say("%s", read_all(fd));
    close(fd);
}

TEST(packets_from_the_outside) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address own = ip("0.0.0.0", 5353), from;
    MUST(bind(fd, &own.any, size_of(&own)));
    // This asks world.ts to send something to the port.
    close(MUST(go_to(SITE, 92)));
    char data[100];
    socklen_t size = sizeof from;
    ssize_t got = recvfrom(fd, data, sizeof data, 0, &from.any, &size);
    char name[64];
    inet_ntop(AF_INET, &from.v4.sin_addr, name, sizeof name);
    say("receive: %.*s from %s", (int)got, data, name);
    MUST(sendto(fd, "back", 4, 0, &from.any, size));
    let_world_answer();
    int other = MUST(go_to(SITE, 91));
    say("%s", read_all(other));
    close(other);
    close(fd);
}

// --- Unix sockets ------------------------------------------------------------------------------

static int open_api(void) {
    socklen_t size;
    Address to = unix_name("/var/run/docker.sock", &size);
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    if (connect(fd, &to.any, size) == 0) return fd;
    int error = errno;
    close(fd);
    errno = error;
    return -1;
}

TEST(api) {
    struct stat stat;
    MUST(lstat("/var/run/docker.sock", &stat));
    say("mode %o, owner %d:%d", stat.st_mode, stat.st_uid, stat.st_gid);
    int fd = MUST(open_api());
    say("peer name: %s", peer_name(fd));
    struct ucred peer;
    MUST(getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &(socklen_t){sizeof peer}));
    say("the server is %d, %d:%d", peer.pid, peer.uid, peer.gid);
    MUST(write(fd, "GET /_ping", 10));
    MUST(shutdown(fd, SHUT_WR));
    say("answer: %s", read_all(fd));
    close(fd);
}

TEST(api_is_closed) {
    close(MUST(go_to(SITE, 93))); // This closes it.
    let_world_answer();
    SHOW(open_api());
    SHOW(access("/var/run/docker.sock", F_OK));
    close(MUST(go_to(SITE, 94))); // And this opens it again.
    let_world_answer();
    int fd = MUST(open_api());
    MUST(shutdown(fd, SHUT_WR));
    say("answer: %s", read_all(fd));
    close(fd);
}

// --- Looking at it -----------------------------------------------------------------------------

// What world.ts sees, and what has changed since the last time.
static void show_connections(const char *when) {
    int fd = MUST(go_to(SITE, 98));
    MUST(shutdown(fd, SHUT_WR));
    say("%s:\n%s", when, read_all(fd));
    close(fd);
}

static void send_and_read(int from, int to, size_t length) {
    static char data[100000];
    MUST(send(from, data, length, 0));
    for (ssize_t got; length > 0; length -= got) got = MUST(recv(to, data, length, 0));
}

TEST(connections) {
    // The kernel only takes notes since somebody has asked.
    show_connections("at first");

    int site = MUST(go_to(SITE, 97));
    send_and_read(site, site, 3000);
    int listener = listen_on("127.0.0.1", "server", 10);
    int inside = MUST(connect_to(listener, 0));
    show_connections("a site, and a connection inside that nobody has accepted");

    int accepted = MUST(accept(listener, NULL, NULL));
    send_and_read(inside, accepted, 50000);
    send_and_read(accepted, inside, 7);
    int api = MUST(open_api());
    MUST(write(api, "12345", 5));
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    show_connections("accepted, and a Unix socket");

    close(accepted);
    show_connections("one side is closed");
    close(inside);
    // The site closes its side as soon as it knows that nothing more will come.
    MUST(shutdown(site, SHUT_WR));
    read_all(site);
    close(site);
    let_world_answer();
    show_connections("both sides are closed");

    close(listener);
    SHOW(go_to("127.0.0.1", 9));
    SHOW(go_to(SITE, 81));
    int udp = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address to = ip(SITE, 7);
    MUST(connect(udp, &to.any, size_of(&to)));
    for (int i = 0; i < 3; i++) send_and_read(udp, udp, 100);
    int refused = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    to = ip(SITE, 1);
    MUST(connect(refused, &to.any, size_of(&to)));
    MUST(send(refused, "hello", 5, 0));
    SHOW(recv(refused, &to, size_of(&to), 0));
    show_connections("two that were refused, and packets");
    close(refused);
    close(udp);

    // The server for names is outside, and pings are no connections.
    int question = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    to = ip("127.0.0.11", 53);
    MUST(connect(question, &to.any, size_of(&to)));
    MUST(send(question, "query", 5, 0));
    char answer[100];
    MUST(recv(question, answer, sizeof answer, 0));
    say("ping: %s", ping(SITE));
    show_connections("a name lookup, and a ping");
    close(question);

    // This asks world.ts to send something from the PC to a published port.
    int server = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    to = ip("0.0.0.0", 5353);
    MUST(bind(server, &to.any, size_of(&to)));
    close(MUST(go_to(SITE, 92)));
    MUST(recv(server, answer, sizeof answer, 0));
    let_world_answer();
    show_connections("a packet from the PC");
    close(server);
    close(api);
    close(pair[0]);
    close(pair[1]);
}

// --- Speed -------------------------------------------------------------------------------------

// Not a test: how fast data gets through. Run with a name.
TEST(speed) {
    if (!getenv("SPEED")) return;
    static char block[1 << 20];
    for (int port = 95; port <= 96; port++) {
        int fd = MUST(go_to(SITE, port));
        started = now_ms();
        long total = 0;
        if (port == 95) for (ssize_t got; (got = read(fd, block, sizeof block)) > 0; total += got);
        else {
            for (int i = 0; i < 1000; i++) total += write(fd, block, sizeof block);
            MUST(shutdown(fd, SHUT_WR));
            read_all(fd);
        }
        int64_t time = now_ms() - started;
        say("%s: %ld MB in %d ms", port == 95 ? "download" : "upload", total >> 20, (int)time);
        close(fd);
    }
    int fd = MUST(go_to(SITE, 97));
    started = now_ms();
    for (int i = 0; i < 2000; i++) {
        MUST(write(fd, "x", 1));
        MUST(read(fd, block, 1));
    }
    say("there and back: %d us", (int)((now_ms() - started) / 2));
    close(fd);
}
