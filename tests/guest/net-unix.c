// Unix sockets: names in the file system and abstract ones, the three types, passing
// open files and credentials, and what happens at the end.
#include "net.h"
#include <sys/epoll.h>

// --- Pairs ------------------------------------------------------------------------------------

TEST(pair_errors) {
    int ends[2];
    SHOW(socketpair(AF_INET, SOCK_STREAM, 0, ends));
    SHOW(socketpair(AF_INET6, SOCK_DGRAM, 0, ends));
    SHOW(socketpair(AF_UNIX, 77, 0, ends));
    SHOW(socketpair(AF_UNIX, SOCK_RDM, 0, ends));
    SHOW(socketpair(AF_UNIX, SOCK_STREAM, 5, ends));
    SHOW(socketpair(200, SOCK_STREAM, 0, ends));
    SHOW(socketpair(AF_UNIX, SOCK_STREAM | 0x100000, 0, ends));
    // The protocol may also be the family.
    SHOW(socketpair(AF_UNIX, SOCK_STREAM, AF_UNIX, ends));
    close(ends[0]);
    close(ends[1]);
    SHOW(socketpair(AF_UNIX, SOCK_RAW, 0, ends));
    say("SO_TYPE of a raw one: %d", option(ends[0], SOL_SOCKET, SO_TYPE));
    close(ends[0]);
    close(ends[1]);
    SHOW(socket(AF_UNIX, SOCK_RDM, 0));
    SHOW(socket(AF_UNIX, SOCK_STREAM, 7));
}

TEST(pair_flags) {
    int ends[2] = {-1, -1};
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0, ends));
    for (int i = 0; i < 2; i++) {
        say("non-blocking: %d, closed on exec: %d, access %d", !!(MUST(fcntl(ends[i], F_GETFL)) & O_NONBLOCK),
            !!(MUST(fcntl(ends[i], F_GETFD)) & FD_CLOEXEC), MUST(fcntl(ends[i], F_GETFL)) & O_ACCMODE);
    }
    say("names: %s, %s", own_name(ends[0]), peer_name(ends[0]));
    say("domain %d, protocol %d, listens %d", option(ends[0], SOL_SOCKET, SO_DOMAIN),
        option(ends[0], SOL_SOCKET, SO_PROTOCOL), option(ends[0], SOL_SOCKET, SO_ACCEPTCONN));
    close(ends[0]);
    close(ends[1]);
}

TEST(pair_exchange) {
    static const struct { const char *name; int type; } types[] = {
        {"stream", SOCK_STREAM}, {"datagram", SOCK_DGRAM}, {"seqpacket", SOCK_SEQPACKET},
    };
    for (int i = 0; i < COUNT(types); i++) {
        Pair pair = unix_pair(types[i].type);
        say("%s: %s", types[i].name, ready(pair.client));
        say("send: %s", transmit(pair.client, "one "));
        say("send: %s", transmit(pair.client, "two"));
        say("poll: %s", ready(pair.server));
        say("receive: %s", receive_part(pair.server, 2, 0));
        say("receive: %s", receive(pair.server));
        say("receive: %s", receive(pair.server));
        say("send: %s", transmit(pair.server, "back"));
        char data[8];
        ssize_t got = read(pair.client, data, sizeof data);
        say("read: %s", quoted(data, got));
        close_pair(pair);
    }
}

// --- The end of a connection --------------------------------------------------------------------

static const struct { const char *name; int type; } connected_types[] = {
    {"stream", SOCK_STREAM}, {"seqpacket", SOCK_SEQPACKET},
};

TEST(clean_close) {
    for (int i = 0; i < COUNT(connected_types); i++) {
        say("%s", connected_types[i].name);
        Pair pair = unix_pair(connected_types[i].type);
        MUST(send(pair.client, "last", 4, 0));
        close(pair.client);
        say("poll: %s", ready(pair.server));
        say("receive: %s", receive(pair.server));
        say("poll: %s", ready(pair.server));
        say("receive: %s", receive(pair.server));
        say("SO_ERROR: %s", pending_error(pair.server));
        say("first send: %s", transmit(pair.server, "x"));
        say("second send: %s", transmit(pair.server, "x"));
        say("receive: %s", receive(pair.server));
        say("poll: %s", ready(pair.server));
        say("names: %s, %s", own_name(pair.server), peer_name(pair.server));
        close(pair.server);
    }
}

TEST(close_with_unread_data) {
    for (int i = 0; i < COUNT(connected_types); i++) {
        say("%s", connected_types[i].name);
        Pair pair = unix_pair(connected_types[i].type);
        MUST(send(pair.server, "for the client", 14, 0));
        MUST(send(pair.client, "for the server", 14, 0));
        close(pair.client);
        say("poll: %s", ready(pair.server));
        say("receive: %s", receive(pair.server));
        say("receive: %s", receive(pair.server));
        say("receive: %s", receive(pair.server));
        say("poll: %s", ready(pair.server));
        say("send: %s", transmit(pair.server, "x"));
        close(pair.server);
    }
}

TEST(send_after_close_with_unread_data) {
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(send(pair.server, "for the client", 14, 0));
    close(pair.client);
    say("send: %s", transmit(pair.server, "x"));
    say("SO_ERROR: %s", pending_error(pair.server));
    say("receive: %s", receive(pair.server));
    close(pair.server);
}

TEST(half_closed) {
    for (int i = 0; i < COUNT(connected_types); i++) {
        say("%s", connected_types[i].name);
        Pair pair = unix_pair(connected_types[i].type);
        MUST(send(pair.client, "question", 8, 0));
        SHOW(shutdown(pair.client, SHUT_WR));
        say("client: %s", ready(pair.client));
        say("server: %s", ready(pair.server));
        say("client sends: %s", transmit(pair.client, "x"));
        say("server receives: %s", receive(pair.server));
        say("server receives: %s", receive(pair.server));
        say("server sends: %s", transmit(pair.server, "answer"));
        say("client receives: %s", receive(pair.client));
        SHOW(shutdown(pair.server, SHUT_WR));
        say("client: %s", ready(pair.client));
        say("client receives: %s", receive(pair.client));
        SHOW(shutdown(pair.client, SHUT_RDWR));
        close_pair(pair);
    }
}

TEST(half_closed_for_reading) {
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(send(pair.server, "before", 6, 0));
    SHOW(shutdown(pair.client, SHUT_RD));
    say("client: %s", ready(pair.client));
    say("server: %s", ready(pair.server));
    say("client receives: %s", receive(pair.client));
    say("client receives: %s", receive(pair.client));
    say("server sends: %s", transmit(pair.server, "after"));
    say("client sends: %s", transmit(pair.client, "still"));
    say("server receives: %s", receive(pair.server));
    close_pair(pair);
}

TEST(shut_down_in_both_directions) {
    for (int type = SOCK_STREAM; type <= SOCK_DGRAM; type++) {
        say("%s", type == SOCK_STREAM ? "stream" : "datagram");
        Pair pair = unix_pair(type);
        MUST(send(pair.server, "before", 6, 0));
        SHOW(shutdown(pair.client, SHUT_RDWR));
        say("client: %s", ready(pair.client));
        say("server: %s", ready(pair.server));
        say("client receives: %s", receive(pair.client));
        say("client receives: %s", receive(pair.client));
        say("client sends: %s", transmit(pair.client, "x"));
        say("server receives: %s", receive(pair.server));
        say("server sends: %s", transmit(pair.server, "x"));
        close_pair(pair);
    }
}

TEST(shutdown_errors) {
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(shutdown(fd, SHUT_WR));
    SHOW(shutdown(fd, 3));
    say("poll: %s", ready(fd));
    say("send: %s", transmit(fd, "x"));
    say("receive: %s", receive(fd));
    close(fd);
}

TEST(datagram_pair_loses_an_end) {
    Pair pair = unix_pair(SOCK_DGRAM);
    MUST(send(pair.client, "last", 4, 0));
    close(pair.client);
    say("poll: %s", ready(pair.server));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    say("send: %s", transmit(pair.server, "x"));
    say("send: %s", transmit(pair.server, "x"));
    say("peer name: %s", peer_name(pair.server));
    say("poll: %s", ready(pair.server));
    close(pair.server);

    say("with unread data:");
    pair = unix_pair(SOCK_DGRAM);
    MUST(send(pair.server, "unread", 6, 0));
    close(pair.client);
    say("poll: %s", ready(pair.server));
    say("SO_ERROR: %s", pending_error(pair.server));
    say("receive: %s", receive(pair.server));
    close(pair.server);
}

// --- Not connected -------------------------------------------------------------------------------

TEST(new_sockets) {
    static const struct { const char *name; int type; } types[] = {
        {"stream", SOCK_STREAM}, {"datagram", SOCK_DGRAM}, {"seqpacket", SOCK_SEQPACKET},
    };
    for (int i = 0; i < COUNT(types); i++) {
        int fd = MUST(socket(AF_UNIX, types[i].type, 0));
        say("%s: %s", types[i].name, ready(fd));
        say("names: %s, %s", own_name(fd), peer_name(fd));
        say("send: %s", transmit(fd, "x"));
        say("receive: %s", receive(fd));
        SHOW(accept(fd, NULL, NULL));
        SHOW(listen(fd, 1));
        close(fd);
    }
}

// --- Names in the file system ----------------------------------------------------------------------

// Binds a new socket. Returns -1 if that does not work.
static int bound(int type, const char *path) {
    socklen_t size;
    Address at = unix_name(path, &size);
    int fd = MUST(socket(AF_UNIX, type | SOCK_CLOEXEC, 0));
    if (bind(fd, &at.any, size) == 0) return fd;
    int error = errno;
    close(fd);
    errno = error;
    return -1;
}

static int listening(int type, const char *path, int backlog) {
    int fd = MUST(bound(type, path));
    MUST(listen(fd, backlog));
    return fd;
}

// Connects a new socket. Returns -1 if that does not work.
static int connected(int type, const char *path) {
    socklen_t size;
    Address to = unix_name(path, &size);
    int fd = MUST(socket(AF_UNIX, type | SOCK_CLOEXEC, 0));
    if (connect(fd, &to.any, size) == 0) return fd;
    int error = errno;
    close(fd);
    errno = error;
    return -1;
}

TEST(connect_by_path) {
    int listener = listening(SOCK_STREAM, "server", 4);
    say("listener: %s, poll %s, listens %d", own_name(listener), ready(listener), option(listener, SOL_SOCKET, SO_ACCEPTCONN));
    int client = MUST(connected(SOCK_STREAM, "server"));
    say("listener with a client: %s", ready(listener));
    say("client: %s to %s", own_name(client), peer_name(client));
    // It works before anybody accepts.
    say("send: %s", transmit(client, "early"));
    Address peer;
    memset(&peer, 0xee, sizeof peer);
    socklen_t size = sizeof peer;
    int server = MUST(accept(listener, &peer.any, &size));
    say("accept: %s, size %u", text_of(&peer, size), size);
    say("server: %s to %s", own_name(server), peer_name(server));
    say("receive: %s", receive(server));
    say("send: %s", transmit(server, "back"));
    say("receive: %s", receive(client));
    close(client);
    close(server);
    close(listener);
    unlink("server");
}

TEST(connect_with_a_name) {
    int listener = listening(SOCK_STREAM, "server", 4);
    int client = MUST(bound(SOCK_STREAM, "client"));
    socklen_t size;
    Address to = unix_name("server", &size);
    SHOW(connect(client, &to.any, size));
    Address peer;
    size = sizeof peer;
    int server = MUST(accept(listener, &peer.any, &size));
    say("accept: %s, size %u", text_of(&peer, size), size);
    say("server: %s to %s", own_name(server), peer_name(server));
    SHOW(connect(client, &to.any, 10));
    close(client);
    close(server);
    close(listener);
    unlink("server");
    unlink("client");
}

TEST(name_lengths) {
    // The size may or may not count a zero at the end.
    Address at;
    memset(&at, 0, sizeof at);
    at.un.sun_family = AF_UNIX;
    strcpy(at.un.sun_path, "abcdef");
    int fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    SHOW(bind(fd, &at.any, 2 + 3));
    socklen_t size = sizeof at;
    MUST(getsockname(fd, &at.any, &size));
    say("%s, size %u", text_of(&at, size), size);
    SHOW(access("abc", F_OK));
    close(fd);
    unlink("abc");

    fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    memset(at.un.sun_path, 0, sizeof at.un.sun_path);
    strcpy(at.un.sun_path, "abcdef");
    SHOW(bind(fd, &at.any, sizeof at.un));
    size = sizeof at;
    MUST(getsockname(fd, &at.any, &size));
    say("%s, size %u", text_of(&at, size), size);
    unsigned char bytes[8];
    memset(bytes, 0xee, sizeof bytes);
    size = 5;
    SHOW(getsockname(fd, (struct sockaddr *)bytes, &size));
    say("in 5 bytes: size %u, %c%c%c, then %#x", size, bytes[2], bytes[3], bytes[4], bytes[5]);
    close(fd);
    unlink("abcdef");

    fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    memset(at.un.sun_path, 'x', sizeof at.un.sun_path);
    SHOW(bind(fd, &at.any, sizeof at.un));
    size = sizeof at;
    MUST(getsockname(fd, &at.any, &size));
    say("all 108 bytes: size %u", size);
    close(fd);
    char path[109];
    memset(path, 'x', 108);
    path[108] = 0;
    SHOW(unlink(path));
    fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    // Never try the sizes 0 and 1 here: they crash the kernel of the VM (Ubuntu's AppArmor
    // subtracts two from the size and reads far too much), and everybody uses that VM.
    SHOW(bind(fd, &at.any, sizeof at.un + 1));
    SHOW(bind(fd, NULL, 10));
    at.any.sa_family = AF_INET;
    SHOW(bind(fd, &at.any, 16));
    close(fd);
}

TEST(bind_errors) {
    write_file("file", "");
    mkdir("folder", 0755);
    static const char *paths[] = {"file", "folder", "missing/name", "file/name", "folder/", ".", "/proc/no-socket-here"};
    for (int i = 0; i < COUNT(paths); i++) {
        int fd = bound(SOCK_STREAM, paths[i]);
        say("%s: %s", paths[i], fd == -1 ? error_name(errno) : "works");
        if (fd != -1) close(fd);
    }
    int fd = MUST(bound(SOCK_STREAM, "first"));
    socklen_t size;
    Address at = unix_name("second", &size);
    SHOW(bind(fd, &at.any, size));
    at = unix_name("first", &size);
    SHOW(bind(fd, &at.any, size));
    say("again: %s", bound(SOCK_STREAM, "first") == -1 ? error_name(errno) : "works");
    close(fd);
    // The file stays, and is in the way.
    say("after close: %s", bound(SOCK_STREAM, "first") == -1 ? error_name(errno) : "works");
    symlink("target", "link");
    say("through a link: %s", bound(SOCK_STREAM, "link") == -1 ? error_name(errno) : "works");
    unlink("first");
    unlink("link");
    unlink("file");
    rmdir("folder");
}

TEST(connect_errors) {
    write_file("file", "");
    mkdir("folder", 0755);
    int datagram = MUST(bound(SOCK_DGRAM, "datagram"));
    int quiet = MUST(bound(SOCK_STREAM, "quiet"));
    int gone = MUST(bound(SOCK_STREAM, "gone"));
    close(gone);
    static const struct { const char *name; int type; const char *path; } cases[] = {
        {"missing", SOCK_STREAM, "missing"},
        {"a folder that is missing", SOCK_STREAM, "missing/name"},
        {"an ordinary file", SOCK_STREAM, "file"},
        {"a folder", SOCK_STREAM, "folder"},
        {"nobody has it open any more", SOCK_STREAM, "gone"},
        {"does not listen", SOCK_STREAM, "quiet"},
        {"a datagram socket", SOCK_STREAM, "datagram"},
        {"a stream socket from a datagram one", SOCK_DGRAM, "quiet"},
        {"a seqpacket from a datagram socket", SOCK_SEQPACKET, "datagram"},
        {"a seqpacket to a stream socket", SOCK_SEQPACKET, "quiet"},
        {"an abstract name", SOCK_STREAM, "@net-unix nobody"},
    };
    for (int i = 0; i < COUNT(cases); i++) {
        int fd = connected(cases[i].type, cases[i].path);
        say("%s: %s", cases[i].name, fd == -1 ? error_name(errno) : "works");
        if (fd != -1) close(fd);
    }
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    socklen_t size;
    Address to = unix_name("quiet", &size);
    SHOW(connect(fd, &to.any, 2));
    SHOW(connect(fd, &to.any, sizeof to.un + 1));
    to.any.sa_family = AF_INET;
    SHOW(connect(fd, &to.any, 16));
    to.any.sa_family = AF_UNSPEC;
    SHOW(connect(fd, &to.any, 16));
    say("SO_ERROR: %s", pending_error(fd));
    close(fd);
    Pair pair = unix_pair(SOCK_STREAM);
    to = unix_name("quiet", &size);
    SHOW(connect(pair.client, &to.any, size));
    MUST(listen(quiet, 1));
    SHOW(connect(pair.client, &to.any, size));
    SHOW(connect(quiet, &to.any, size));
    close_pair(pair);
    close(datagram);
    close(quiet);
    unlink("datagram");
    unlink("quiet");
    unlink("gone");
    unlink("file");
    rmdir("folder");
}

TEST(socket_files) {
    umask(027);
    int listener = listening(SOCK_STREAM, "server", 4);
    umask(022);
    struct stat stat;
    MUST(lstat("server", &stat));
    say("mode %o, size %ld, links %ld", stat.st_mode, (long)stat.st_size, (long)stat.st_nlink);
    struct stat open_one;
    MUST(fstat(listener, &open_one));
    say("fstat: mode %o, the same number: %s", open_one.st_mode, open_one.st_ino == stat.st_ino ? "yes" : "no");
    SHOW(open("server", O_RDWR));
    SHOW(open("server", O_PATH) == -1 ? -1 : 0);
    // The name leads to the socket, wherever it goes.
    MUST(rename("server", "moved"));
    int client = connected(SOCK_STREAM, "moved");
    say("after renaming: %s", client == -1 ? error_name(errno) : "works");
    close(client);
    MUST(link("moved", "second"));
    client = connected(SOCK_STREAM, "second");
    say("by a second name: %s", client == -1 ? error_name(errno) : "works");
    close(client);
    MUST(symlink("moved", "link"));
    client = connected(SOCK_STREAM, "link");
    say("through a link: %s", client == -1 ? error_name(errno) : "works");
    close(client);
    say("the listener still has its name: %s", own_name(listener));
    unlink("moved");
    unlink("second");
    unlink("link");
    // Without a name, nobody can find it, but it goes on.
    SHOW(connected(SOCK_STREAM, "moved"));
    say("listener: %s", ready(listener));
    close(listener);
}

TEST(replace_a_server) {
    int first = listening(SOCK_STREAM, "server", 4);
    int early = MUST(connected(SOCK_STREAM, "server"));
    MUST(unlink("server"));
    int second = listening(SOCK_STREAM, "server", 4);
    int late = MUST(connected(SOCK_STREAM, "server"));
    say("first: %s, second: %s", ready(first), ready(second));
    close(accept(first, NULL, NULL));
    close(accept(second, NULL, NULL));
    say("first: %s, second: %s", ready(first), ready(second));
    close(early);
    close(late);
    close(first);
    close(second);
    unlink("server");
}

TEST(change_the_mode) {
    // The socket file has rights like any other file.
    int listener = listening(SOCK_STREAM, "server", 4);
    SHOW(chmod("server", 0));
    struct stat stat;
    MUST(lstat("server", &stat));
    say("mode %o", stat.st_mode);
    int client = connected(SOCK_STREAM, "server");
    say("as root: %s", client == -1 ? error_name(errno) : "works");
    close(client);
    close(listener);
    unlink("server");
}

// Runs as another user, and says what it may do.
ROLE(visit) {
    MUST(setgid(1000));
    MUST(setuid(1000));
    for (int i = 1; i < argc; i++) {
        int fd = connected(SOCK_STREAM, argv[i]);
        say("%s: %s", argv[i], fd == -1 ? error_name(errno) : "works");
        if (fd != -1) close(fd);
    }
    say("bind: %s", bound(SOCK_STREAM, "mine") == -1 ? error_name(errno) : "works");
    say("bind in a folder for all: %s", bound(SOCK_STREAM, "folder/mine") == -1 ? error_name(errno) : "works");
    struct stat stat;
    if (lstat("folder/mine", &stat) == 0) say("owner %d:%d, mode %o", stat.st_uid, stat.st_gid, stat.st_mode);
    return 0;
}

TEST(rights_of_others) {
    int closed = listening(SOCK_STREAM, "closed", 4);
    int open_one = listening(SOCK_STREAM, "open", 4);
    MUST(chmod("closed", 0755));
    MUST(chmod("open", 0666));
    MUST(mkdir("folder", 0755));
    MUST(chmod("folder", 0777));
    // The current folder is in /tmp, where everybody may go.
    say("%s", outcome(start("visit", open_one, "closed", "open")));
    close(closed);
    close(open_one);
    unlink("closed");
    unlink("open");
    unlink("folder/mine");
    rmdir("folder");
}

// --- Abstract names ----------------------------------------------------------------------------------

TEST(abstract_names) {
    int listener = listening(SOCK_STREAM, "@net-unix abstract", 4);
    say("own name: %s", own_name(listener));
    int client = connected(SOCK_STREAM, "@net-unix abstract");
    say("connect: %s, to %s", client == -1 ? error_name(errno) : "works", peer_name(client));
    close(client);
    say("again: %s", bound(SOCK_STREAM, "@net-unix abstract") == -1 ? error_name(errno) : "works");
    int other = bound(SOCK_DGRAM, "@net-unix abstract");
    say("with another type: %s", other == -1 ? error_name(errno) : "works");
    if (other != -1) close(other);
    // Every byte counts, also zeros at the end.
    socklen_t size;
    Address at = unix_name("@net-unix abstract", &size);
    int longer = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(bind(longer, &at.any, size + 1));
    say("own name: %s", own_name(longer));
    close(longer);
    SHOW(access("net-unix abstract", F_OK));
    close(listener);
    say("after close: %s", connected(SOCK_STREAM, "@net-unix abstract") == -1 ? error_name(errno) : "works");
    listener = bound(SOCK_STREAM, "@net-unix abstract");
    say("bind after close: %s", listener == -1 ? error_name(errno) : "works");
    close(listener);
}

TEST(automatic_names) {
    int fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    Address at;
    memset(&at, 0, sizeof at);
    at.any.sa_family = AF_UNIX;
    SHOW(bind(fd, &at.any, sizeof(sa_family_t)));
    socklen_t size = sizeof at;
    MUST(getsockname(fd, &at.any, &size));
    int digits = 0;
    for (int i = 1; i < 6; i++) digits += !!strchr("0123456789abcdef", at.un.sun_path[i]);
    say("size %u, begins with %d, hexadecimal digits %d", size, at.un.sun_path[0], digits);
    int other = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    SHOW(connect(other, &at.any, size));
    say("send: %s", transmit(other, "x"));
    say("receive: %s", receive(fd));
    // A second name is an error, but asking for an automatic one again is not.
    Address again;
    memset(&again, 0, sizeof again);
    again.any.sa_family = AF_UNIX;
    SHOW(bind(fd, &again.any, sizeof(sa_family_t)));
    close(other);
    close(fd);
}

TEST(names_for_credentials) {
    // A socket that wants credentials gets a name when it connects or sends.
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    int fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    say("before: %s", own_name(fd));
    MUST(set_option(fd, SOL_SOCKET, SO_PASSCRED, 1));
    say("after the option: %s", own_name(fd));
    socklen_t size;
    Address to = unix_name("receiver", &size);
    SHOW(connect(fd, &to.any, size));
    Address own;
    size = sizeof own;
    MUST(getsockname(fd, &own.any, &size));
    say("after connect: size %u, begins with %d", size, own.un.sun_path[0]);
    close(fd);
    close(receiver);
    unlink("receiver");
}

// --- Listening -----------------------------------------------------------------------------------------

TEST(full_backlog) {
    int listener = listening(SOCK_STREAM, "server", 1);
    socklen_t size;
    Address to = unix_name("server", &size);
    int clients[4];
    for (int i = 0; i < 4; i++) {
        clients[i] = MUST(socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0));
        SHOW(connect(clients[i], &to.any, size));
    }
    say("the last client: %s", ready(clients[3]));
    close(accept(listener, NULL, NULL));
    SHOW(connect(clients[3], &to.any, size));
    // A larger backlog counts at once.
    SHOW(connect(clients[2], &to.any, size));
    MUST(listen(listener, 5));
    SHOW(connect(clients[2], &to.any, size));
    for (int i = 0; i < 4; i++) close(clients[i]);
    close(listener);
    unlink("server");
}

ROLE(connect) {
    int fd = connected(SOCK_STREAM, argv[1]);
    say("the client: %s", error_name(fd == -1 ? errno : 0));
    return 0;
}

TEST(larger_backlog) {
    // Somebody who waits for a place gets one.
    int listener = listening(SOCK_STREAM, "server", 0);
    int first = MUST(connected(SOCK_STREAM, "server"));
    pid_t child = start("connect", -1, "server", NULL);
    sleep_ms(80);
    MUST(listen(listener, 5));
    say("%s", outcome(child));
    close(first);
    close(listener);
    unlink("server");
}

TEST(connect_with_a_timeout) {
    int listener = listening(SOCK_STREAM, "server", 0);
    int first = MUST(connected(SOCK_STREAM, "server"));
    int second = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    struct timeval timeout = {0, 40000};
    MUST(setsockopt(second, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout));
    socklen_t size;
    Address to = unix_name("server", &size);
    int64_t start = now_ms();
    SHOW(connect(second, &to.any, size));
    say("waited: %s", now_ms() - start >= 30 ? "yes" : "no");
    close(first);
    close(second);
    close(listener);
    unlink("server");
}

TEST(listener_closes_with_waiting_clients) {
    int listener = listening(SOCK_STREAM, "server", 4);
    int client = MUST(connected(SOCK_STREAM, "server"));
    say("send: %s", transmit(client, "x"));
    int quiet = MUST(connected(SOCK_STREAM, "server"));
    close(listener);
    say("poll: %s", ready(client));
    say("receive: %s", receive(client));
    say("receive: %s", receive(client));
    say("send: %s", transmit(client, "x"));
    say("the one that sent nothing: %s", receive(quiet));
    close(client);
    close(quiet);
    unlink("server");
}

TEST(listener_shuts_down) {
    int listener = listening(SOCK_STREAM, "server", 4);
    int waiting = MUST(connected(SOCK_STREAM, "server"));
    SHOW(shutdown(listener, SHUT_RD));
    say("poll: %s", ready(listener));
    SHOW(connected(SOCK_STREAM, "server"));
    // Those that are already there can still be accepted.
    set_blocking(listener, false);
    int server = accept(listener, NULL, NULL);
    say("accept: %s", server == -1 ? error_name(errno) : "works");
    if (server != -1) close(server);
    SHOW(accept(listener, NULL, NULL));
    close(waiting);
    close(listener);
    unlink("server");
}

TEST(listen_errors) {
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(listen(fd, 1));
    close(fd);
    Pair pair = unix_pair(SOCK_STREAM);
    SHOW(listen(pair.client, 1));
    close_pair(pair);
    fd = MUST(bound(SOCK_DGRAM, "datagram"));
    SHOW(listen(fd, 1));
    close(fd);
    unlink("datagram");
}

TEST(accept_flags) {
    int listener = listening(SOCK_STREAM, "server", 4);
    set_blocking(listener, false);
    SHOW(accept(listener, NULL, NULL));
    for (int i = 0; i < 2; i++) {
        int client = MUST(connected(SOCK_STREAM, "server"));
        int fd = MUST(accept4(listener, NULL, NULL, i ? SOCK_NONBLOCK | SOCK_CLOEXEC : 0));
        say("non-blocking: %d, closed on exec: %d", !!(MUST(fcntl(fd, F_GETFL)) & O_NONBLOCK),
            !!(MUST(fcntl(fd, F_GETFD)) & FD_CLOEXEC));
        close(fd);
        close(client);
    }
    close(listener);
    unlink("server");
}

TEST(seqpacket_server) {
    int listener = listening(SOCK_SEQPACKET, "server", 4);
    int client = MUST(connected(SOCK_SEQPACKET, "server"));
    int server = MUST(accept(listener, NULL, NULL));
    say("client: %s to %s", own_name(client), peer_name(client));
    MUST(send(client, "one", 3, 0));
    MUST(send(client, "", 0, 0));
    MUST(send(client, "three", 5, 0));
    say("receive: %s", receive_part(server, 2, 0));
    char data[8];
    SHOW(recv(server, data, sizeof data, 0));
    say("receive: %s", receive(server));
    // A destination is an error on a connected one.
    socklen_t size;
    Address to = unix_name("server", &size);
    SHOW(sendto(client, "x", 1, 0, &to.any, size));
    close(client);
    say("receive: %s", receive(server));
    close(server);
    close(listener);
    unlink("server");
}

// --- Datagrams --------------------------------------------------------------------------------------------

TEST(datagrams) {
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    int named = MUST(bound(SOCK_DGRAM, "sender"));
    int unnamed = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    socklen_t size;
    Address to = unix_name("receiver", &size);
    SHOW(sendto(named, "from a name", 11, 0, &to.any, size));
    SHOW(sendto(unnamed, "from nobody", 11, 0, &to.any, size));
    SHOW(sendto(unnamed, "", 0, 0, &to.any, size));
    say("poll: %s", ready(receiver));
    for (int i = 0; i < 3; i++) {
        char data[32];
        Address from;
        memset(&from, 0, sizeof from);
        socklen_t from_size = sizeof from;
        ssize_t got = recvfrom(receiver, data, sizeof data, 0, &from.any, &from_size);
        say("%s from %s, size %u", quoted(data, got), text_of(&from, from_size), from_size);
    }
    say("receive: %s", receive(receiver));
    say("send without a destination: %s", transmit(unnamed, "x"));
    to = unix_name("missing", &size);
    SHOW(sendto(unnamed, "x", 1, 0, &to.any, size));
    write_file("file", "");
    to = unix_name("file", &size);
    SHOW(sendto(unnamed, "x", 1, 0, &to.any, size));
    int stream = listening(SOCK_STREAM, "stream", 1);
    to = unix_name("stream", &size);
    SHOW(sendto(unnamed, "x", 1, 0, &to.any, size));
    close(stream);
    close(receiver);
    to = unix_name("receiver", &size);
    SHOW(sendto(unnamed, "x", 1, 0, &to.any, size));
    close(named);
    close(unnamed);
    unlink("receiver");
    unlink("sender");
    unlink("stream");
    unlink("file");
}

TEST(connected_datagrams) {
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    int friend = MUST(bound(SOCK_DGRAM, "friend"));
    int stranger = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    socklen_t size;
    Address to = unix_name("friend", &size);
    // It only takes packets from its peer now.
    SHOW(connect(receiver, &to.any, size));
    say("peer name: %s", peer_name(receiver));
    to = unix_name("receiver", &size);
    SHOW(sendto(stranger, "x", 1, 0, &to.any, size));
    SHOW(sendto(friend, "hello", 5, 0, &to.any, size));
    say("receive: %s", receive(receiver));
    SHOW(connect(stranger, &to.any, size));
    // Back to everybody.
    Address none;
    memset(&none, 0, sizeof none);
    none.any.sa_family = AF_UNSPEC;
    SHOW(connect(receiver, &none.any, sizeof(sa_family_t)));
    say("peer name: %s", peer_name(receiver));
    SHOW(sendto(stranger, "x", 1, 0, &to.any, size));
    say("receive: %s", receive(receiver));
    // Another destination than the peer.
    SHOW(connect(stranger, &to.any, size));
    to = unix_name("friend", &size);
    SHOW(sendto(stranger, "to the friend", 13, 0, &to.any, size));
    say("receive: %s", receive(friend));
    close(receiver);
    say("send to a closed one: %s", transmit(stranger, "x"));
    say("send again: %s", transmit(stranger, "x"));
    close(friend);
    close(stranger);
    unlink("receiver");
    unlink("friend");
}

TEST(cut_off_datagrams) {
    Pair pair = unix_pair(SOCK_DGRAM);
    for (int i = 0; i < 4; i++) MUST(send(pair.client, "abcdef", 6, 0));
    say("receive: %s", receive_part(pair.server, 3, 0));
    char data[3];
    SHOW(recv(pair.server, data, 3, MSG_TRUNC));
    struct iovec to = {data, 3};
    struct msghdr message = {.msg_iov = &to, .msg_iovlen = 1};
    SHOW(recvmsg(pair.server, &message, 0));
    say("cut off: %s", message.msg_flags & MSG_TRUNC ? "yes" : "no");
    SHOW(recv(pair.server, data, 0, MSG_PEEK | MSG_TRUNC));
    say("receive: %s", receive(pair.server));
    close_pair(pair);
}

TEST(datagram_queue) {
    // The queue holds ten packets, plus one. That only counts for senders that are not
    // the peer of the receiver.
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    int sender = MUST(socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0));
    socklen_t size;
    Address to = unix_name("receiver", &size);
    int count = 0;
    while (count < 1000 && sendto(sender, "x", 1, 0, &to.any, size) == 1) count++;
    say("%d packets, then %s", count, error_name(errno));
    // An unconnected sender does not know who is full.
    say("poll of the sender: %s", ready(sender));
    MUST(connect(sender, &to.any, size));
    say("poll when connected: %s", ready(sender));
    say("send: %s", transmit(sender, "x"));
    receive(receiver);
    say("poll after one was read: %s", ready(sender));
    say("send: %s", transmit(sender, "x"));
    close(sender);
    close(receiver);
    unlink("receiver");

    Pair pair = unix_pair(SOCK_DGRAM);
    set_blocking(pair.client, false);
    count = 0;
    while (count < 1000 && send(pair.client, "x", 1, 0) == 1) count++;
    // Here only the send buffer is a limit.
    say("in a pair: more than 100 packets: %s, then %s", count > 100 && count < 1000 ? "yes" : "no", error_name(errno));
    say("poll: %s", ready(pair.client));
    close_pair(pair);
}

ROLE(send_one) {
    ssize_t sent = send(KEPT, "x", 1, 0);
    say("the sender: %s", result(sent));
    return 0;
}

// Fills the queue of the receiver. Returns how many packets that took.
static int fill(int sender) {
    int count = 0;
    while (count < 1000 && send(sender, "x", 1, MSG_DONTWAIT) == 1) count++;
    return count;
}

// Connects to the socket with this name, or to nobody.
static int turn_to(int fd, const char *name) {
    Address none = {.any.sa_family = AF_UNSPEC};
    if (!name) return connect(fd, &none.any, sizeof(sa_family_t));
    socklen_t size;
    Address to = unix_name(name, &size);
    return connect(fd, &to.any, size);
}

TEST(receiver_turns_away) {
    // A socket that connects to somebody else forgets what it has not read. Whoever waits for
    // room in its queue has to know.
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    int friend = MUST(bound(SOCK_DGRAM, "friend"));
    int stranger = MUST(bound(SOCK_DGRAM, "stranger"));
    int sender = MUST(connected(SOCK_DGRAM, "receiver"));
    int set = MUST(epoll_create1(EPOLL_CLOEXEC));
    struct epoll_event event = {.events = EPOLLOUT};
    MUST(epoll_ctl(set, EPOLL_CTL_ADD, sender, &event));
    say("%d packets, then %d events", fill(sender), epoll_wait(set, &event, 1, 0));
    SHOW(turn_to(receiver, "friend"));
    say("the first peer: %d events", epoll_wait(set, &event, 1, 0));
    SHOW(turn_to(receiver, NULL));
    say("without a peer: %d events", epoll_wait(set, &event, 1, 0));
    say("receive: %s", receive(receiver));
    // The same with a call that waits. It fails if the receiver has another peer by then.
    static const char *names[] = {NULL, "stranger"};
    for (int i = 0; i < COUNT(names); i++) {
        fill(sender);
        pid_t child = start("send_one", sender, NULL, NULL);
        sleep_ms(80);
        MUST(turn_to(receiver, "friend"));
        MUST(turn_to(receiver, names[i]));
        say("%s, receive: %s", outcome(child), receive(receiver));
        MUST(turn_to(receiver, NULL));
    }
    close(set);
    close(sender);
    close(stranger);
    close(friend);
    close(receiver);
    unlink("receiver");
    unlink("friend");
    unlink("stranger");
}

// Fills the queue, and shuts the receiver down while another process waits for room there.
static void shut_down_full(int sender, int receiver) {
    fill(sender);
    pid_t child = start("send_one", sender, NULL, NULL);
    sleep_ms(80);
    SHOW(shutdown(receiver, SHUT_RD));
    say("%s", outcome(child));
    say("another try: %s", transmit(sender, "x"));
    say("poll: %s, receive: %s", ready(sender), receive(receiver));
}

TEST(receiver_shuts_down) {
    // The queue stays full, but nobody has to wait for that.
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    int sender = MUST(connected(SOCK_DGRAM, "receiver"));
    shut_down_full(sender, receiver);
    close(sender);
    close(receiver);
    unlink("receiver");
    Pair pair = unix_pair(SOCK_DGRAM);
    shut_down_full(pair.client, pair.server);
    close_pair(pair);
}

TEST(peer_turns_away) {
    // The other end gets an error, but only if something was lost.
    int friend = MUST(bound(SOCK_DGRAM, "friend"));
    Pair pair = unix_pair(SOCK_DGRAM);
    MUST(turn_to(pair.server, "friend"));
    say("with nothing unread: %s", pending_error(pair.client));
    close_pair(pair);
    pair = unix_pair(SOCK_DGRAM);
    fill(pair.client);
    pid_t child = start("send_one", pair.client, NULL, NULL);
    sleep_ms(80);
    MUST(turn_to(pair.server, "friend"));
    say("%s", outcome(child));
    say("after that: %s", pending_error(pair.client));
    close_pair(pair);
    // Another thread or process ends the direction while a call waits.
    pair = unix_pair(SOCK_DGRAM);
    fill(pair.client);
    child = start("send_one", pair.client, NULL, NULL);
    sleep_ms(80);
    MUST(shutdown(pair.client, SHUT_WR));
    say("%s", outcome(child));
    close_pair(pair);
    // Connecting to the same one again changes nothing.
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    MUST(turn_to(receiver, "friend"));
    MUST(turn_to(friend, "receiver"));
    MUST(send(friend, "x", 1, 0));
    MUST(turn_to(receiver, "friend"));
    say("receive: %s, SO_ERROR: %s", receive(receiver), pending_error(friend));
    close(receiver);
    close(friend);
    unlink("receiver");
    unlink("friend");
}

TEST(large_datagrams) {
    Pair pair = unix_pair(SOCK_DGRAM);
    static char block[300000], data[300000];
    memset(block, 'a', sizeof block);
    set_blocking(pair.client, false);
    SHOW(send(pair.client, block, 100000, 0));
    SHOW(recv(pair.server, data, sizeof data, 0));
    say("the same: %s", memcmp(block, data, 100000) ? "no" : "yes");
    // More than the send buffer can hold.
    SHOW(send(pair.client, block, sizeof block, 0));
    close_pair(pair);
}

// --- Streams ------------------------------------------------------------------------------------------------

TEST(peek) {
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(send(pair.client, "abc", 3, 0));
    MUST(send(pair.client, "def", 3, 0));
    say("peek: %s", receive_part(pair.server, 2, MSG_PEEK));
    say("peek: %s", receive_part(pair.server, 5, MSG_PEEK));
    say("receive: %s", receive_part(pair.server, 4, 0));
    say("peek: %s", receive_part(pair.server, 10, MSG_PEEK));
    // Unlike TCP, this does not throw anything away.
    say("with MSG_TRUNC: %s", receive_part(pair.server, 1, MSG_TRUNC));
    say("receive: %s", receive(pair.server));
    close_pair(pair);
}

TEST(wait_for_all) {
    Pair pair = unix_pair(SOCK_STREAM);
    char data[16];
    MUST(send(pair.client, "abc", 3, 0));
    MUST(send(pair.client, "def", 3, 0));
    ssize_t got = recv(pair.server, data, 5, MSG_WAITALL);
    say("receive: %s", quoted(data, got));
    MUST(shutdown(pair.client, SHUT_WR));
    got = recv(pair.server, data, 5, MSG_WAITALL);
    say("receive until the end: %s", quoted(data, got));
    close_pair(pair);
}

TEST(vectors) {
    Pair pair = unix_pair(SOCK_SEQPACKET);
    struct iovec from[] = {{(char *)"one", 3}, {(char *)"", 0}, {(char *)"three", 5}};
    SHOW(writev(pair.client, from, 3));
    char a[2], b[3], c[100];
    struct iovec to[] = {{a, sizeof a}, {b, sizeof b}, {c, sizeof c}};
    struct msghdr message = {.msg_iov = to, .msg_iovlen = 3};
    ssize_t got = recvmsg(pair.server, &message, 0);
    say("recvmsg: %s, parts %s %s %s", result(got), quoted(a, 2), quoted(b, 3), quoted(c, got - 5));
    say("end of record: %s", message.msg_flags & MSG_EOR ? "yes" : "no");
    close_pair(pair);
}

TEST(zero_bytes) {
    Pair pair = unix_pair(SOCK_STREAM);
    char data[4];
    SHOW(send(pair.client, "", 0, 0));
    say("poll: %s", ready(pair.server));
    SHOW(recv(pair.server, data, 0, MSG_DONTWAIT));
    MUST(send(pair.client, "x", 1, 0));
    SHOW(recv(pair.server, data, 0, MSG_DONTWAIT));
    say("receive: %s", receive(pair.server));
    close_pair(pair);
    pair = unix_pair(SOCK_DGRAM);
    SHOW(send(pair.client, "", 0, 0));
    say("poll: %s", ready(pair.server));
    SHOW(recv(pair.server, data, 0, MSG_DONTWAIT));
    say("poll: %s", ready(pair.server));
    close_pair(pair);
}

TEST(full_buffers) {
    Pair pair = unix_pair(SOCK_STREAM);
    set_blocking(pair.client, false);
    static char block[1000];
    long total = 0;
    for (ssize_t sent; (sent = send(pair.client, block, sizeof block, 0)) > 0;) total += sent;
    say("then: %s", error_name(errno));
    say("more than 50 KB: %s, less than 500 KB: %s", total > 50000 ? "yes" : "no", total < 500000 ? "yes" : "no");
    say("poll: %s", ready(pair.client));
    int unread = -1;
    MUST(ioctl(pair.server, FIONREAD, &unread));
    say("FIONREAD is what was sent: %s", unread == total ? "yes" : "no");
    static char data[65536];
    recv(pair.server, data, 1000, 0);
    say("poll after a small read: %s", ready(pair.client));
    while (recv(pair.server, data, sizeof data, MSG_DONTWAIT) > 0) {}
    say("poll when empty: %s", ready(pair.client));
    close_pair(pair);

    // One large write is taken in parts.
    pair = unix_pair(SOCK_STREAM);
    set_blocking(pair.client, false);
    static char large[2000000];
    ssize_t sent = send(pair.client, large, sizeof large, 0);
    say("a part of a large one: %s", sent > 50000 && sent < 2000000 ? "yes" : "no");
    close_pair(pair);
}

TEST(sizes) {
    static const struct { const char *name; int type; } types[] = {{"stream", SOCK_STREAM}, {"datagram", SOCK_DGRAM}};
    for (int i = 0; i < COUNT(types); i++) {
        Pair pair = unix_pair(types[i].type);
        int count = -1;
        SHOW(ioctl(pair.server, FIONREAD, &count));
        say("%s: %d", types[i].name, count);
        MUST(send(pair.client, "abc", 3, 0));
        MUST(send(pair.client, "defgh", 5, 0));
        MUST(ioctl(pair.server, FIONREAD, &count));
        say("%d", count);
        receive_part(pair.server, 2, 0);
        MUST(ioctl(pair.server, FIONREAD, &count));
        say("after reading two bytes: %d", count);
        MUST(ioctl(pair.client, TIOCOUTQ, &count));
        say("something is on its way: %s", count > 0 ? "yes" : "no");
        while (recv(pair.server, (char[16]){0}, 16, MSG_DONTWAIT) > 0) {}
        MUST(ioctl(pair.client, TIOCOUTQ, &count));
        say("when all is read: %d", count);
        close_pair(pair);
    }
    int listener = listening(SOCK_STREAM, "server", 1);
    int count;
    SHOW(ioctl(listener, FIONREAD, &count));
    close(listener);
    unlink("server");
}

// --- Passing open files -------------------------------------------------------------------------------------

// Sends a message with these files. A count of 0 leaves out the control message.
static ssize_t send_files(int socket, const char *data, const int *files, int count) {
    union {
        char room[CMSG_SPACE(300 * sizeof(int))];
        struct cmsghdr align;
    } control;
    memset(&control, 0, sizeof control);
    struct iovec part = {(char *)data, strlen(data)};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
    if (count) {
        message.msg_control = control.room;
        message.msg_controllen = CMSG_SPACE(count * sizeof(int));
        struct cmsghdr *header = CMSG_FIRSTHDR(&message);
        header->cmsg_level = SOL_SOCKET;
        header->cmsg_type = SCM_RIGHTS;
        header->cmsg_len = CMSG_LEN(count * sizeof(int));
        memcpy(CMSG_DATA(header), files, count * sizeof(int));
    }
    return sendmsg(socket, &message, 0);
}

typedef struct {
    ssize_t got;
    char data[64];
    int flags;
    int count;
    int files[300];
    socklen_t control_size;
    bool has_credentials;
    struct ucred credentials;
} Received;

// Receives a message with room for this many files. -1 means no room for control messages.
static Received receive_files(int socket, size_t size, int room_for, int flags) {
    union {
        char room[CMSG_SPACE(300 * sizeof(int)) + CMSG_SPACE(sizeof(struct ucred))];
        struct cmsghdr align;
    } control;
    memset(&control, 0, sizeof control);
    Received received;
    memset(&received, 0, sizeof received);
    struct iovec part = {received.data, size};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
    if (room_for >= 0) {
        message.msg_control = control.room;
        message.msg_controllen = room_for == 0 ? sizeof control.room : CMSG_LEN(room_for * sizeof(int));
    }
    received.got = recvmsg(socket, &message, flags | MSG_DONTWAIT);
    int error = errno;
    received.flags = message.msg_flags;
    received.control_size = message.msg_controllen;
    if (received.got >= 0 && room_for >= 0) {
        for (struct cmsghdr *header = CMSG_FIRSTHDR(&message); header; header = CMSG_NXTHDR(&message, header)) {
            if (header->cmsg_level != SOL_SOCKET) continue;
            if (header->cmsg_type == SCM_RIGHTS) {
                received.count = (header->cmsg_len - CMSG_LEN(0)) / sizeof(int);
                memcpy(received.files, CMSG_DATA(header), received.count * sizeof(int));
            } else if (header->cmsg_type == SCM_CREDENTIALS) {
                received.has_credentials = true;
                memcpy(&received.credentials, CMSG_DATA(header), sizeof received.credentials);
            }
        }
    }
    errno = error;
    return received;
}

static void show_files(const char *what, const Received *received) {
    say("%s: %s, %d files%s%s", what, quoted(received->data, received->got), received->count,
        received->flags & MSG_CTRUNC ? ", control data cut off" : "", received->flags & MSG_TRUNC ? ", data cut off" : "");
}

static void close_files(const Received *received) {
    for (int i = 0; i < received->count; i++) close(received->files[i]);
}

TEST(pass_a_file) {
    static const struct { const char *name; int type; } types[] = {
        {"stream", SOCK_STREAM}, {"datagram", SOCK_DGRAM}, {"seqpacket", SOCK_SEQPACKET},
    };
    for (int i = 0; i < COUNT(types); i++) {
        Pair pair = unix_pair(types[i].type);
        int ends[2];
        MUST(pipe(ends));
        MUST(send_files(pair.client, "take it", &ends[1], 1));
        close(ends[1]);
        // The pipe stays open while the message is on its way.
        set_blocking(ends[0], false);
        char byte;
        say("%s: %s", types[i].name, result(read(ends[0], &byte, 1)));
        Received received = receive_files(pair.server, 64, 0, 0);
        show_files("receive", &received);
        say("closed on exec: %d, a new number: %s", !!(MUST(fcntl(received.files[0], F_GETFD)) & FD_CLOEXEC),
            received.files[0] >= 0 ? "yes" : "no");
        MUST(write(received.files[0], "!", 1));
        SHOW(read(ends[0], &byte, 1));
        close_files(&received);
        SHOW(read(ends[0], &byte, 1));
        close(ends[0]);
        close_pair(pair);
    }
}

TEST(pass_files_with_flags) {
    Pair pair = unix_pair(SOCK_STREAM);
    int file = MUST(open("/dev/null", O_RDONLY));
    MUST(send_files(pair.client, "a", &file, 1));
    Received received = receive_files(pair.server, 1, 0, MSG_CMSG_CLOEXEC);
    show_files("receive", &received);
    say("closed on exec: %d", !!(MUST(fcntl(received.files[0], F_GETFD)) & FD_CLOEXEC));
    say("flags: %s", received.flags & MSG_CMSG_CLOEXEC ? "MSG_CMSG_CLOEXEC" : "none");
    close_files(&received);
    close(file);
    close_pair(pair);
}

TEST(pass_several_files) {
    Pair pair = unix_pair(SOCK_STREAM);
    int files[3] = {0, 1, MUST(open("/dev/null", O_RDONLY))};
    MUST(send_files(pair.client, "three", files, 3));
    Received received = receive_files(pair.server, 64, 0, 0);
    show_files("receive", &received);
    // They get the lowest free numbers, in order.
    say("in order: %s", received.files[0] < received.files[1] && received.files[1] < received.files[2] ? "yes" : "no");
    struct stat first, last;
    MUST(fstat(files[2], &first));
    MUST(fstat(received.files[2], &last));
    say("the same file: %s", first.st_ino == last.st_ino && first.st_dev == last.st_dev ? "yes" : "no");
    close_files(&received);
    close(files[2]);
    close_pair(pair);
}

TEST(too_little_room_for_files) {
    static const int rooms[] = {2, 1, -1};
    for (int i = 0; i < COUNT(rooms); i++) {
        Pair pair = unix_pair(SOCK_STREAM);
        int ends[2];
        MUST(pipe2(ends, O_NONBLOCK));
        int files[3] = {ends[1], ends[1], ends[1]};
        MUST(send_files(pair.client, "three", files, 3));
        close(ends[1]);
        Received received = receive_files(pair.server, 64, rooms[i], 0);
        say("room for %d", rooms[i]);
        show_files("receive", &received);
        close_files(&received);
        // The ones that did not fit are closed.
        char byte;
        SHOW(read(ends[0], &byte, 1));
        close(ends[0]);
        close_pair(pair);
    }
    say("with an ordinary read:");
    Pair pair = unix_pair(SOCK_STREAM);
    int ends[2];
    MUST(pipe2(ends, O_NONBLOCK));
    MUST(send_files(pair.client, "x", &ends[1], 1));
    close(ends[1]);
    char byte;
    SHOW(read(pair.server, &byte, 1));
    SHOW(read(ends[0], &byte, 1));
    close(ends[0]);
    close_pair(pair);
}

TEST(files_and_boundaries) {
    // A read never goes on from one set of files to the next.
    Pair pair = unix_pair(SOCK_STREAM);
    int file = MUST(open("/dev/null", O_RDONLY));
    MUST(send(pair.client, "plain1", 6, 0));
    MUST(send_files(pair.client, "file1", &file, 1));
    MUST(send(pair.client, "plain2", 6, 0));
    MUST(send_files(pair.client, "file2", &file, 1));
    MUST(send_files(pair.client, "file3", &file, 1));
    for (int i = 0; i < 5; i++) {
        Received received = receive_files(pair.server, 64, 0, 0);
        show_files("receive", &received);
        close_files(&received);
    }
    say("in small parts:");
    MUST(send_files(pair.client, "abcdef", &file, 1));
    for (int i = 0; i < 2; i++) {
        Received received = receive_files(pair.server, 3, 0, 0);
        show_files("receive", &received);
        close_files(&received);
    }
    say("with ordinary reads:");
    MUST(send(pair.client, "plain1", 6, 0));
    MUST(send_files(pair.client, "file1", &file, 1));
    MUST(send(pair.client, "plain2", 6, 0));
    for (int i = 0; i < 3; i++) say("receive: %s", receive(pair.server));
    close(file);
    close_pair(pair);
}

TEST(peek_at_files) {
    Pair pair = unix_pair(SOCK_STREAM);
    int file = MUST(open("/dev/null", O_RDONLY));
    MUST(send_files(pair.client, "abc", &file, 1));
    for (int i = 0; i < 2; i++) {
        Received received = receive_files(pair.server, 64, 0, i ? 0 : MSG_PEEK);
        show_files(i ? "receive" : "peek", &received);
        close_files(&received);
    }
    close(file);
    close_pair(pair);
}

TEST(files_without_data) {
    int file = MUST(open("/dev/null", O_RDONLY));
    Pair pair = unix_pair(SOCK_STREAM);
    say("stream: %s", result(send_files(pair.client, "", &file, 1)));
    Received received = receive_files(pair.server, 64, 0, 0);
    say("receive: %s, %d files", result(received.got), received.count);
    close_pair(pair);
    pair = unix_pair(SOCK_DGRAM);
    say("datagram: %s", result(send_files(pair.client, "", &file, 1)));
    received = receive_files(pair.server, 64, 0, 0);
    say("receive: %s, %d files", result(received.got), received.count);
    close_files(&received);
    close_pair(pair);
    close(file);
}

TEST(bad_files) {
    Pair pair = unix_pair(SOCK_STREAM);
    int files[254];
    for (int i = 0; i < COUNT(files); i++) files[i] = 1;
    say("254 files: %s", result(send_files(pair.client, "x", files, 254)));
    say("253 files: %s", result(send_files(pair.client, "x", files, 253)));
    Received received = receive_files(pair.server, 64, 0, 0);
    show_files("receive", &received);
    close_files(&received);
    files[1] = 999;
    say("a number that is not open: %s", result(send_files(pair.client, "x", files, 2)));
    files[1] = -1;
    say("-1: %s", result(send_files(pair.client, "x", files, 2)));
    say("receive: %s", receive(pair.server));
    close_pair(pair);
}

TEST(bad_control_messages) {
    Pair pair = unix_pair(SOCK_STREAM);
    union {
        char room[64];
        struct cmsghdr align;
    } control;
    static const struct { const char *name; int level, type; size_t length; } cases[] = {
        {"an unknown type", SOL_SOCKET, 77, CMSG_LEN(4)},
        {"another level", IPPROTO_IP, SCM_RIGHTS, CMSG_LEN(4)},
        {"longer than the buffer", SOL_SOCKET, SCM_RIGHTS, 1000},
        {"shorter than its header", SOL_SOCKET, SCM_RIGHTS, 3},
        {"no files", SOL_SOCKET, SCM_RIGHTS, CMSG_LEN(0)},
        {"short credentials", SOL_SOCKET, SCM_CREDENTIALS, CMSG_LEN(4)},
    };
    for (int i = 0; i < COUNT(cases); i++) {
        memset(&control, 0, sizeof control);
        struct iovec part = {(char *)"x", 1};
        struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control.room,
            .msg_controllen = CMSG_SPACE(4)};
        struct cmsghdr *header = CMSG_FIRSTHDR(&message);
        header->cmsg_level = cases[i].level;
        header->cmsg_type = cases[i].type;
        header->cmsg_len = cases[i].length;
        say("%s: %s", cases[i].name, result(sendmsg(pair.client, &message, 0)));
        receive(pair.server);
    }
    close_pair(pair);
}

TEST(unread_files_are_closed) {
    int ends[2];
    MUST(pipe2(ends, O_NONBLOCK));
    char byte;
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(send_files(pair.client, "x", &ends[1], 1));
    close(ends[1]);
    close(pair.client);
    SHOW(read(ends[0], &byte, 1));
    close(pair.server);
    SHOW(read(ends[0], &byte, 1));
    close(ends[0]);
}

TEST(sockets_through_sockets) {
    // A socket on its way through itself. Nobody can ever receive it.
    Pair pair = unix_pair(SOCK_STREAM);
    int ends[2];
    MUST(pipe2(ends, O_NONBLOCK));
    int files[2] = {pair.server, ends[1]};
    MUST(send_files(pair.client, "x", files, 2));
    close(ends[1]);
    close_pair(pair);
    // Linux finds such garbage when a socket is closed the next time.
    char byte;
    say("the pipe was closed: %s", SOON(({ close(MUST(socket(AF_UNIX, SOCK_STREAM, 0))); read(ends[0], &byte, 1) == 0; })) ? "yes" : "no");
    close(ends[0]);

    say("a pair passes a pair:");
    Pair outer = unix_pair(SOCK_STREAM), inner = unix_pair(SOCK_STREAM);
    MUST(send(inner.client, "inside", 6, 0));
    MUST(send_files(outer.client, "x", &inner.server, 1));
    close_pair(inner);
    Received received = receive_files(outer.server, 64, 0, 0);
    show_files("receive", &received);
    say("receive: %s", receive(received.files[0]));
    say("receive: %s", receive(received.files[0]));
    close_files(&received);
    close_pair(outer);
}

// Linux looks for sockets that nobody can receive any more when one is closed, or a moment later.
static void look_for_garbage(void) {
    for (int i = 0; i < 20; i++) {
        close(MUST(socket(AF_UNIX, SOCK_STREAM, 0)));
        sleep_ms(2);
    }
}

static bool ends_soon(int pipe) {
    char byte;
    return SOON(({ close(MUST(socket(AF_UNIX, SOCK_STREAM, 0))); read(pipe, &byte, 1) == 0; }));
}

TEST(sockets_in_each_other) {
    int ends[2];
    char byte;
    MUST(pipe2(ends, O_NONBLOCK));
    Pair first = unix_pair(SOCK_STREAM), second = unix_pair(SOCK_DGRAM);
    MUST(send_files(first.client, "to the first", (int[]){second.server, ends[1]}, 2));
    MUST(send_files(second.client, "to the second", &first.server, 1));
    close(ends[1]);
    close(first.client);
    close(second.client);
    close(first.server);
    look_for_garbage();
    // One of them is still open, and with it the way to everything.
    say("the pipe: %s", result(read(ends[0], &byte, 1)));
    Received received = receive_files(second.server, 64, 1, 0);
    show_files("receive", &received);
    look_for_garbage();
    Received inner = receive_files(received.files[0], 64, 2, 0);
    show_files("receive", &inner);
    look_for_garbage();
    say("the pipe: %s", result(read(ends[0], &byte, 1)));
    close_files(&inner);
    say("the pipe: %s", result(read(ends[0], &byte, 1)));
    close_files(&received);
    close(second.server);
    close(ends[0]);
}

TEST(sockets_in_a_ring) {
    // Each of the three waits in the next one, and one has a pipe with it.
    int ends[2];
    MUST(pipe2(ends, O_NONBLOCK));
    Pair ring[3];
    for (int i = 0; i < 3; i++) ring[i] = unix_pair(i == 1 ? SOCK_DGRAM : i == 2 ? SOCK_SEQPACKET : SOCK_STREAM);
    for (int i = 0; i < 3; i++) {
        MUST(send_files(ring[i].client, "x", (int[]){ring[(i + 1) % 3].server, ends[1]}, i == 0 ? 2 : 1));
    }
    close(ends[1]);
    for (int i = 0; i < 3; i++) close_pair(ring[i]);
    say("the pipe was closed: %s", ends_soon(ends[0]) ? "yes" : "no");
    close(ends[0]);
}

TEST(the_other_side_of_garbage) {
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(send(pair.server, "before", 6, 0));
    MUST(send_files(pair.client, "x", &pair.server, 1));
    close(pair.server);
    say("it ends: %s", SOON(({ close(MUST(socket(AF_UNIX, SOCK_STREAM, 0))); wait_for(pair.client, POLLHUP) || strstr(ready(pair.client), "HUP"); })) ? "yes" : "no");
    say("poll: %s", ready(pair.client));
    say("receive: %s", receive(pair.client));
    say("receive: %s", receive(pair.client));
    say("send: %s", transmit(pair.client, "x"));
    close(pair.client);
}

ROLE(use_a_file) {
    // Gets a file from another process, and writes to it.
    Received received = {.got = -1};
    wait_for(KEPT, POLLIN);
    received = receive_files(KEPT, 64, 0, 0);
    if (received.count != 1) return 1;
    MUST(write(received.files[0], "from the child", 14));
    return 0;
}

TEST(pass_to_another_process) {
    Pair pair = unix_pair(SOCK_STREAM);
    int file = MUST(open("shared", O_RDWR | O_CREAT, 0600));
    pid_t child = start("use_a_file", pair.server, NULL, NULL);
    MUST(send_files(pair.client, "x", &file, 1));
    say("%s", outcome(child));
    // Both share the position in the file.
    say("position %ld", (long)MUST(lseek(file, 0, SEEK_CUR)));
    say("contents: %s", read_file("shared"));
    close(file);
    unlink("shared");
    close_pair(pair);
}

// --- Credentials -------------------------------------------------------------------------------------------

static const char *show_credentials(const struct ucred *credentials) {
    char *text = next_text();
    snprintf(text, 320, "%s, uid %d, gid %d", credentials->pid == 0 ? "no process" :
        credentials->pid == getpid() ? "own process" : "another process",
        (int)credentials->uid, (int)credentials->gid);
    return text;
}

static const char *peer_credentials(int fd) {
    struct ucred credentials;
    memset(&credentials, 0, sizeof credentials);
    socklen_t size = sizeof credentials;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &size)) return error_name(errno);
    return show_credentials(&credentials);
}

TEST(credentials_of_the_peer) {
    Pair pair = unix_pair(SOCK_STREAM);
    say("pair: %s", peer_credentials(pair.client));
    close_pair(pair);
    pair = unix_pair(SOCK_DGRAM);
    say("datagram pair: %s", peer_credentials(pair.client));
    close_pair(pair);
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    say("not connected: %s", peer_credentials(fd));
    close(fd);
    int listener = listening(SOCK_STREAM, "server", 1);
    say("listener: %s", peer_credentials(listener));
    int client = MUST(connected(SOCK_STREAM, "server"));
    int server = MUST(accept(listener, NULL, NULL));
    say("client: %s", peer_credentials(client));
    say("server: %s", peer_credentials(server));
    close(client);
    say("after the client closed: %s", peer_credentials(server));
    close(server);
    close(listener);
    unlink("server");
    fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    say("TCP: %s", peer_credentials(fd));
    close(fd);
}

static ssize_t send_credentials(int socket, struct ucred credentials) {
    union {
        char room[CMSG_SPACE(sizeof credentials)];
        struct cmsghdr align;
    } control;
    memset(&control, 0, sizeof control);
    struct iovec part = {(char *)"x", 1};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control.room,
        .msg_controllen = sizeof control.room};
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    header->cmsg_level = SOL_SOCKET;
    header->cmsg_type = SCM_CREDENTIALS;
    header->cmsg_len = CMSG_LEN(sizeof credentials);
    memcpy(CMSG_DATA(header), &credentials, sizeof credentials);
    return sendmsg(socket, &message, 0);
}

TEST(credentials_in_messages) {
    Pair pair = unix_pair(SOCK_DGRAM);
    struct ucred own = {getpid(), getuid(), getgid()};
    // Without the option, they are not shown.
    MUST(send_credentials(pair.client, own));
    Received received = receive_files(pair.server, 64, 0, 0);
    say("without the option: %s", received.has_credentials ? "shown" : "not shown");
    MUST(set_option(pair.server, SOL_SOCKET, SO_PASSCRED, 1));
    MUST(send(pair.client, "plain", 5, 0));
    received = receive_files(pair.server, 64, 0, 0);
    say("added by the kernel: %s", received.has_credentials ? show_credentials(&received.credentials) : "nothing");
    MUST(send_credentials(pair.client, own));
    received = receive_files(pair.server, 64, 0, 0);
    say("sent: %s", received.has_credentials ? show_credentials(&received.credentials) : "nothing");
    struct ucred other = {1, 0, 0};
    if (getpid() != 1) say("another process: %s", result(send_credentials(pair.client, other)));
    other = (struct ucred){getpid(), 1000, 1000};
    say("another user: %s", result(send_credentials(pair.client, other)));
    received = receive_files(pair.server, 64, 0, 0);
    say("sent: %s", received.has_credentials ? show_credentials(&received.credentials) : "nothing");
    other = (struct ucred){99999, 0, 0};
    say("a process that does not exist: %s", result(send_credentials(pair.client, other)));
    close_pair(pair);
}

TEST(credentials_come_with_files) {
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(set_option(pair.server, SOL_SOCKET, SO_PASSCRED, 1));
    int file = MUST(open("/dev/null", O_RDONLY));
    MUST(send_files(pair.client, "x", &file, 1));
    Received received = receive_files(pair.server, 64, 0, 0);
    show_files("receive", &received);
    say("credentials: %s", received.has_credentials ? show_credentials(&received.credentials) : "nothing");
    close_files(&received);
    close(file);
    close_pair(pair);
}

ROLE(write_too) {
    MUST(write(KEPT, "child", 5));
    return 0;
}

TEST(writers_are_kept_apart) {
    // With SO_PASSCRED, a read does not go on to what another process wrote.
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(set_option(pair.server, SOL_SOCKET, SO_PASSCRED, 1));
    MUST(send(pair.client, "parent", 6, 0));
    MUST(send(pair.client, " too", 4, 0));
    MUST(waitpid(start("write_too", pair.client, NULL, NULL), NULL, 0));
    for (int i = 0; i < 2; i++) {
        Received received = receive_files(pair.server, 64, 0, 0);
        say("%s from %s", quoted(received.data, received.got), show_credentials(&received.credentials));
    }
    close_pair(pair);
}

// --- Other processes and time --------------------------------------------------------------------------------

ROLE(be_the_client) {
    int fd = MUST(connected(SOCK_STREAM, argv[1]));
    MUST(write(fd, "question", 8));
    char data[16];
    ssize_t got = read(fd, data, sizeof data);
    return got == 6 && !memcmp(data, "answer", 6) ? 7 : 1;
}

TEST(client_in_another_process) {
    int listener = listening(SOCK_STREAM, "server", 1);
    pid_t child = start("be_the_client", listener, "server", NULL);
    int fd = MUST(accept(listener, NULL, NULL));
    say("peer: %s", ({ struct ucred peer; socklen_t size = sizeof peer;
        MUST(getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &size)); peer.pid == child; }) ? "the child" : "somebody else");
    char data[16];
    ssize_t got = read(fd, data, sizeof data);
    say("receive: %s", quoted(data, got));
    MUST(write(fd, "answer", 6));
    say("%s", outcome(child));
    close(fd);
    close(listener);
    unlink("server");
}

ROLE(fill) {
    static char block[1000000];
    memset(block, 'z', sizeof block);
    ssize_t sent = write(KEPT, block, sizeof block);
    return sent == sizeof block ? 0 : 1;
}

TEST(large_write) {
    Pair pair = unix_pair(SOCK_STREAM);
    pid_t child = start("fill", pair.client, NULL, NULL);
    close(pair.client);
    static char data[30001];
    long total = 0, wrong = 0;
    for (ssize_t got; (got = read(pair.server, data, sizeof data)) > 0; total += got) {
        for (ssize_t i = 0; i < got; i++) wrong += data[i] != 'z';
    }
    say("%ld bytes, %ld wrong, %s", total, wrong, outcome(child));
    close(pair.server);
}

ROLE(read_later) {
    sleep_ms(60);
    char byte;
    MUST(recv(KEPT, &byte, 1, 0));
    return 0;
}

TEST(wait_for_room) {
    // A blocking sender waits until there is room for its packet.
    int receiver = MUST(bound(SOCK_DGRAM, "receiver"));
    int sender = MUST(connected(SOCK_DGRAM, "receiver"));
    for (int i = 0; i < 11; i++) MUST(send(sender, "x", 1, MSG_DONTWAIT));
    SHOW(send(sender, "x", 1, MSG_DONTWAIT));
    int64_t begin = now_ms();
    pid_t child = start("read_later", receiver, NULL, NULL);
    SHOW(send(sender, "x", 1, 0));
    say("waited: %s", now_ms() - begin > 30 ? "yes" : "no");
    say("%s", outcome(child));
    close(sender);
    close(receiver);
    unlink("receiver");
}

TEST(timeouts) {
    Pair pair = unix_pair(SOCK_STREAM);
    struct timeval timeout = {0, 40000};
    MUST(setsockopt(pair.server, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    char byte;
    int64_t begin = now_ms();
    SHOW(read(pair.server, &byte, 1));
    say("waited: %s", now_ms() - begin >= 30 ? "yes" : "no");
    close_pair(pair);
    int listener = listening(SOCK_STREAM, "server", 1);
    MUST(setsockopt(listener, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    begin = now_ms();
    SHOW(accept(listener, NULL, NULL));
    say("waited: %s", now_ms() - begin >= 30 ? "yes" : "no");
    close(listener);
    unlink("server");
}

TEST(urgent_data) {
    // Unix sockets have it as well since Linux 5.15.
    Pair pair = unix_pair(SOCK_STREAM);
    SHOW(recv(pair.server, &(char){0}, 1, MSG_OOB | MSG_DONTWAIT));
    MUST(send(pair.client, "ab", 2, 0));
    SHOW(send(pair.client, "X", 1, MSG_OOB));
    say("poll: %s", ready(pair.server));
    char urgent = '-';
    SHOW(recv(pair.server, &urgent, 1, MSG_OOB));
    say("urgent: %c", urgent);
    say("receive: %s", receive(pair.server));
    close_pair(pair);
    pair = unix_pair(SOCK_DGRAM);
    SHOW(send(pair.client, "X", 1, MSG_OOB));
    close_pair(pair);
}

TEST(urgent_data_in_the_way) {
    Pair pair = unix_pair(SOCK_STREAM);
    MUST(send(pair.client, "abX", 3, MSG_OOB));
    MUST(send(pair.client, "cd", 2, 0));
    say("receive: %s", receive(pair.server));
    int mark = -1;
    MUST(ioctl(pair.server, SIOCATMARK, &mark));
    say("at the mark: %d", mark);
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    SHOW(recv(pair.server, &(char){0}, 1, MSG_OOB));
    MUST(set_option(pair.server, SOL_SOCKET, SO_OOBINLINE, 1));
    MUST(send(pair.client, "abX", 3, MSG_OOB));
    MUST(send(pair.client, "cd", 2, 0));
    SHOW(recv(pair.server, &(char){0}, 1, MSG_OOB));
    say("receive: %s", receive(pair.server));
    say("receive: %s", receive(pair.server));
    say("poll: %s", ready(pair.server));
    SHOW(send(pair.client, "", 0, MSG_OOB));
    close_pair(pair);
}
