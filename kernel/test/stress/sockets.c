// Sockets that many threads use at the same time: connections that come, go and break, and
// packets for a socket that forgets them.
#include "threads.h"

enum {
    NR_socket = 198, NR_bind = 200, NR_listen = 201, NR_connect = 203, NR_getsockname = 204, NR_sendto = 206,
    NR_recvfrom = 207, NR_shutdown = 210, NR_accept4 = 242,
};
enum { AF_UNSPEC, AF_UNIX, AF_INET, SOCK_STREAM = 1, SOCK_DGRAM, SHUT_RDWR = 2 };
enum { MSG_PEEK = 2, MSG_DONTWAIT = 0x40, MSG_WAITALL = 0x100, MSG_NOSIGNAL = 0x4000 };
enum { EPERM = 1, EPIPE = 32, EADDRINUSE = 98, ECONNABORTED = 103, ECONNRESET, ENOTCONN = 107, ECONNREFUSED = 111 };

#define MUST_DO(call) ({ i64 done = (call); CHECK(done >= 0, done, 0); done; })
/// For calls that a signal must not end.
#define AGAIN(me, call) ({ i64 done; while ((done = WAIT_FOR(me, call)) == -EINTR) {} done; })

typedef struct {
    u16 family;
    union {
        struct { u16 port; u8 ip[4], zero[8]; };
        /// Abstract, so it begins with a zero byte.
        char name[14];
    };
} Address;
_Static_assert(sizeof(Address) == 16, "sockaddr_in");

/// A port on loopback, or a name.
static Address address_of(u16 family, u32 which) {
    Address address = {.family = family};
    if (family == AF_INET) address.port = __builtin_bswap16((u16)(1000 + which)), address.ip[0] = 127, address.ip[3] = 1;
    else if (family == AF_UNIX) address.name[1] = (char)('a' + which);
    return address;
}

enum { BUFFER = 65536 };
static u8 buffers[MOST_THREADS][BUFFER];

static i64 send_to(i64 fd, const void *data, u32 len, u32 flags) {
    return sys(NR_sendto, fd, data, len, flags | MSG_NOSIGNAL, 0, 0);
}
static i64 receive(i64 fd, void *data, u32 len, u32 flags) { return sys(NR_recvfrom, fd, data, len, flags, 0, 0); }

/// Has only this value arrived?
static void check_values(const u8 *data, i64 len, u8 value) {
    for (i64 i = 0; i < len; i++) CHECK(data[i] == value, data[i], value);
}

// --- Servers and clients ----------------------------------------------------------------

/// A client asks with a number of bytes, and the server answers how many there were.
typedef struct { u32 len, value; } Question;
typedef struct { _Alignas(64) i64 listener; u32 is_changing; } Server;
static Server servers[MOST_THREADS];
static u16 family;

static i64 new_listener(u32 which) {
    i64 fd = MUST_DO(sys(NR_socket, family, SOCK_STREAM, 0)), result;
    Address address = address_of(family, which);
    // Threads that still use the old one keep it for a moment.
    while ((result = sys(NR_bind, fd, &address, sizeof address)) == -EADDRINUSE) {}
    CHECK(result == 0, result, which);
    MUST_DO(sys(NR_listen, fd, 1));
    return fd;
}

/// The server closes, and another one opens at once. Whoever waits in between has to know.
static void change_listener(u32 which) {
    Server *server = &servers[which];
    if (swap(&server->is_changing, 1)) return;
    i64 old = load(&server->listener);
    sys(NR_shutdown, old, SHUT_RDWR);
    close(old);
    store(&server->listener, new_listener(which));
    if (load(&stop)) sys(NR_shutdown, server->listener, SHUT_RDWR);
    store(&server->is_changing, 0);
}

static void serve(Thread *me, u32 which) {
    u8 *data = buffers[me->index];
    for (;;) {
        i64 fd = WAIT_FOR(me, sys(NR_accept4, load(&servers[which].listener), 0, 0, 0));
        if (fd < 0) {
            CHECK(fd == -EINTR || fd == -EINVAL || fd == -9, fd, which); // 9 is EBADF.
            if (fd != -EINTR && load(&stop)) return;
            continue;
        }
        Question question;
        i64 got = AGAIN(me, receive(fd, &question, sizeof question, MSG_WAITALL));
        CHECK(got == sizeof question, got, 0);
        u32 len = 0;
        while (len < question.len) {
            got = AGAIN(me, receive(fd, data, BUFFER, 0));
            CHECK(got > 0, got, len);
            check_values(data, got, (u8)question.value);
            len += (u32)got;
        }
        CHECK(len == question.len, len, question.len);
        got = AGAIN(me, send_to(fd, &len, sizeof len, 0));
        CHECK(got == sizeof len, got, 0);
        close(fd);
        me->steps++;
        if (random(me) % 32 == 0) change_listener(which);
    }
}

/// Returns false if the server went away before it accepted this.
static bool ask(Thread *me, i64 fd, u32 which) {
    Address address = address_of(family, which);
    i64 result = AGAIN(me, sys(NR_connect, fd, &address, sizeof address));
    if (result == -ECONNREFUSED || result == -ECONNRESET || result == -ECONNABORTED) return false;
    CHECK(result == 0, result, which);
    Question question = {random(me) % 8 ? random(me) % 9000 : random(me) % 500000, (u32)me->index + 1};
    result = AGAIN(me, send_to(fd, &question, sizeof question, 0));
    if (result == -EPIPE || result == -ECONNRESET) return false;
    CHECK(result == sizeof question, result, 0);
    u8 *data = buffers[me->index];
    memset(data, (u8)question.value, BUFFER);
    for (u32 sent = 0; sent < question.len; sent += (u32)result) {
        u32 len = question.len - sent < BUFFER ? question.len - sent : BUFFER;
        result = AGAIN(me, send_to(fd, data, len, 0));
        if (result == -EPIPE || result == -ECONNRESET) return false;
        CHECK(result > 0 && result <= len, result, len);
    }
    u32 answer = 0;
    result = AGAIN(me, receive(fd, &answer, sizeof answer, MSG_WAITALL));
    if (result == 0 || result == -ECONNRESET) return false;
    CHECK(result == sizeof answer && answer == question.len, result, answer);
    // The server closes after that.
    result = AGAIN(me, receive(fd, &answer, sizeof answer, 0));
    CHECK(result == 0, result, 0);
    return true;
}

static void run_connections(Thread *me) {
    if (me->index % (is_calm ? 2 : 3) == 0) return serve(me, group_of(me));
    while (!load(&stop)) {
        i64 fd = MUST_DO(sys(NR_socket, family, SOCK_STREAM, 0));
        if (ask(me, fd, group_of(me))) me->steps++;
        close(fd);
    }
}
static void prepare_servers(u16 of) {
    family = of;
    for (u32 i = 0; i < group_count(); i++) servers[i].listener = new_listener(i);
}
static void prepare_unix(void) { prepare_servers(AF_UNIX); }
static void prepare_tcp(void) { prepare_servers(AF_INET); }
static void finish_servers(void) {
    for (u32 i = 0; i < group_count(); i++) sys(NR_shutdown, load(&servers[i].listener), SHUT_RDWR);
}

// --- Connections that break -----------------------------------------------------------------

/// Two sockets that are connected to each other again and again, while others send and receive
/// with them. The numbers of the files stay the same. Everything that goes into one of these
/// has the same value.
enum { LINKS = 8 };
typedef struct { _Alignas(64) i64 listener, ends[2]; u32 is_changing; } Link;
static Link links[LINKS];

static void connect_again(u32 which) {
    Link *link = &links[which];
    Address nobody = {.family = AF_UNSPEC}, address = address_of(AF_INET, 100 + which);
    MUST_DO(sys(NR_connect, link->ends[0], &nobody, sizeof nobody));
    i64 result;
    while ((result = sys(NR_connect, link->ends[0], &address, sizeof address)) == -EINTR) {}
    CHECK(result == 0, result, which);
    i64 fd;
    while ((fd = sys(NR_accept4, link->listener, 0, 0, 0)) == -EINTR) {}
    CHECK(fd >= 0, fd, which);
    MUST_DO(sys(NR_dup3, fd, link->ends[1], 0));
    close(fd);
}

static void prepare_links(void) {
    family = AF_INET;
    for (u32 i = 0; i < LINKS; i++) {
        links[i].listener = new_listener(100 + i);
        for (int side = 0; side < 2; side++) links[i].ends[side] = MUST_DO(sys(NR_socket, AF_INET, SOCK_STREAM, 0));
        connect_again(i);
    }
}
static void run_links(Thread *me) {
    u8 *data = buffers[me->index];
    while (!load(&stop)) {
        u32 which = random(me) % (is_calm ? 1 : LINKS), action = random(me) % 16;
        Link *link = &links[which];
        i64 fd = link->ends[random(me) % 2];
        u32 len = 1 + random(me) % BUFFER;
        if (action == 0) {
            if (swap(&link->is_changing, 1)) continue;
            connect_again(which);
            store(&link->is_changing, 0);
        } else if (action < 8) {
            memset(data, (u8)(which + 1), len);
            i64 sent = send_to(fd, data, len, MSG_DONTWAIT);
            CHECK(sent > 0 || sent == -EAGAIN || sent == -EPIPE || sent == -ECONNRESET, sent, which);
        } else {
            i64 got = receive(fd, data, len, MSG_DONTWAIT | (action == 8 ? MSG_PEEK : 0));
            CHECK(got >= 0 || got == -EAGAIN || got == -ECONNRESET || got == -ENOTCONN || got == -EPIPE, got, which);
            check_values(data, got, (u8)(which + 1));
        }
        me->steps++;
    }
}

// --- Packets ------------------------------------------------------------------------------------

/// A Unix socket for each group. It forgets its packets when it has connected to another one and
/// leaves that again. Then there is room for those who wait.
static i64 receivers[MOST_THREADS];

static i64 new_receiver(u32 which) {
    i64 fd = MUST_DO(sys(NR_socket, AF_UNIX, SOCK_DGRAM, 0));
    Address address = address_of(AF_UNIX, which);
    MUST_DO(sys(NR_bind, fd, &address, sizeof address));
    return fd;
}
static void prepare_packets(void) {
    for (u32 i = 0; i < group_count(); i++) receivers[i] = new_receiver(i);
    // The other one, which stays open and never receives anything.
    new_receiver(MOST_THREADS);
}

static void send_packets(Thread *me, u32 which) {
    i64 fd = MUST_DO(sys(NR_socket, AF_UNIX, SOCK_DGRAM, 0));
    Address address = address_of(AF_UNIX, which);
    u32 number = 0;
    while (!load(&stop)) {
        i64 sent = WAIT_FOR(me, sys(NR_sendto, fd, &number, sizeof number, MSG_NOSIGNAL, &address, sizeof address));
        CHECK(sent == sizeof number || sent == -EINTR || sent == -EPERM || (sent == -EPIPE && load(&stop)), sent, which);
        if (sent > 0) number++, me->steps++;
    }
    close(fd);
}
static void receive_packets(Thread *me, u32 which) {
    Address address = address_of(AF_UNIX, MOST_THREADS), nobody = {.family = AF_UNSPEC};
    u32 last = 0;
    while (!load(&stop)) {
        u32 number;
        i64 got = WAIT_FOR(me, receive(receivers[which], &number, sizeof number, 0));
        CHECK(got == sizeof number || got == -EINTR || (got == 0 && load(&stop)), got, which);
        if (got <= 0) continue;
        CHECK(!is_calm || number >= last, number, last);
        last = number;
        me->steps++;
        work(me, 2000);
        if (random(me) % 16) continue;
        MUST_DO(sys(NR_connect, receivers[which], &address, sizeof address));
        work(me, 200);
        MUST_DO(sys(NR_connect, receivers[which], &nobody, sizeof nobody));
    }
}
static void run_packets(Thread *me) {
    if (me->index % 2) send_packets(me, group_of(me));
    else receive_packets(me, group_of(me));
}
static void finish_packets(void) {
    for (u32 i = 0; i < group_count(); i++) sys(NR_shutdown, receivers[i], SHUT_RDWR);
}

static const Test tests[] = {
    {"unix", run_connections, prepare_unix, finish_servers, 0},
    {"tcp", run_connections, prepare_tcp, finish_servers, 0},
    {"breaks", run_links, prepare_links, 0, 0},
    {"packets", run_packets, prepare_packets, finish_packets, 0},
};

EXPORTS(tests)

/// The kernel keeps its tables of ports once it has them.
EXPORT(first) void first(void) {
    family = AF_INET;
    close(new_listener(0));
}
