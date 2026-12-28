// Passing descriptors and credentials over Unix sockets.
//
// QEMU handles control messages itself, and makes mistakes when there is too little room or a
// length is wrong.
// wrong in qemu: room_for_one_of_two send_errors
#include "unix.h"

// Sends some bytes, with descriptors.
static ssize_t send_files(int to, const char *text, const int *files, int count) {
    static char control[CMSG_SPACE(sizeof(int) * 300)];
    memset(control, 0, sizeof control);
    struct iovec data = {(char *)text, strlen(text)};
    struct msghdr message = {
        .msg_iov = &data, .msg_iovlen = 1, .msg_control = control, .msg_controllen = CMSG_SPACE(sizeof(int) * count),
    };
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    header->cmsg_level = SOL_SOCKET;
    header->cmsg_type = SCM_RIGHTS;
    header->cmsg_len = CMSG_LEN(sizeof(int) * count);
    memcpy(CMSG_DATA(header), files, sizeof(int) * count);
    return sendmsg(to, &message, MSG_NOSIGNAL);
}

// What came with the last message.
static int files[300], file_count;
static struct ucred sender;

static void close_files(void) {
    while (file_count > 0) close(files[--file_count]);
}

// Receives with `room` bytes for control messages, and shows everything that came.
static void receive(int from, size_t room, int flags) {
    static char control[CMSG_SPACE(sizeof(int) * 300)];
    char bytes[100], line[300];
    struct iovec to = {bytes, sizeof bytes};
    struct msghdr message = {.msg_iov = &to, .msg_iovlen = 1, .msg_control = control, .msg_controllen = room};
    file_count = 0;
    ssize_t got = recvmsg(from, &message, flags);
    if (got == -1) {
        say("%s", error_name(errno));
        return;
    }
    int length = snprintf(line, sizeof line, "\"%.*s\"", (int)got, bytes);
    for (struct cmsghdr *header = CMSG_FIRSTHDR(&message); header; header = CMSG_NXTHDR(&message, header)) {
        if (header->cmsg_level != SOL_SOCKET) {
            length += sprintf(line + length, ", level %d", header->cmsg_level);
        } else if (header->cmsg_type == SCM_RIGHTS) {
            file_count = (header->cmsg_len - CMSG_LEN(0)) / sizeof(int);
            memcpy(files, CMSG_DATA(header), file_count * sizeof(int));
            length += sprintf(line + length, ", %d descriptors", file_count);
        } else if (header->cmsg_type == SCM_CREDENTIALS) {
            memcpy(&sender, CMSG_DATA(header), sizeof sender);
            length += sprintf(line + length, ", credentials");
        } else {
            length += sprintf(line + length, ", type %d", header->cmsg_type);
        }
    }
    if (message.msg_flags & MSG_CTRUNC) sprintf(line + length, ", MSG_CTRUNC");
    say("%s", line);
}

enum { ROOM = 256 };

static void show_credentials(const struct ucred *who, pid_t pid) {
    say("the right process: %d, user %d, group %d", who->pid == pid, (int)who->uid, (int)who->gid);
}

static void show_peer(int fd, pid_t pid) {
    struct ucred who = {-1, -1, -1};
    socklen_t length = sizeof who;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &who, &length) == -1) say("%s", error_name(errno));
    else show_credentials(&who, pid);
}

TEST(one_file) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    write_file("file", "hello world");
    int file = MUST(open("file", O_RDONLY | O_CLOEXEC));
    char bytes[20];
    MUST(read(file, bytes, 6));
    SHOW(send_files(pair[0], "x", &file, 1));
    int lowest = MUST(dup(0));
    close(lowest);
    receive(pair[1], ROOM, 0);
    say("the lowest free number: %d, descriptor flags %d", files[0] == lowest, fcntl(files[0], F_GETFD));
    // It is the same open file, with the same position.
    say("%zd", read(files[0], bytes, sizeof bytes));
    say("%.5s", bytes);
    SHOW(read(file, bytes, sizeof bytes));
    close(file);
    SHOW(lseek(files[0], 0, SEEK_SET));
    SHOW(read(files[0], bytes, sizeof bytes));
    close_files();
    close_pair(pair);
    unlink("file");
}

TEST(several) {
    int pair[2], pipes[2], sockets[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(pipe(pipes));
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets));
    write_file("file", "from the file");
    int passed[] = {MUST(open("file", O_RDONLY)), pipes[1], sockets[1]};
    SHOW(send_files(pair[0], "three", passed, 3));
    for (int i = 0; i < 3; i++) close(passed[i]);
    receive(pair[1], ROOM, 0);
    char bytes[50];
    ssize_t got = read(files[0], bytes, sizeof bytes);
    say("%.*s", (int)got, bytes);
    MUST(write(files[1], "through the pipe", 16));
    got = read(pipes[0], bytes, sizeof bytes);
    say("%.*s", (int)got, bytes);
    MUST(write(files[2], "through the socket", 18));
    say("%s", take(sockets[0], 50, 0));
    close_files();
    say("%s", take(sockets[0], 50, 0));
    SHOW(read(pipes[0], bytes, 1));
    close(sockets[0]);
    close(pipes[0]);
    close_pair(pair);
    unlink("file");
}

TEST(close_on_exec) {
    // The flag of the sender's descriptor does not matter.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    int file = MUST(open("/dev/null", O_RDONLY | O_CLOEXEC));
    MUST(send_files(pair[0], "x", &file, 1));
    receive(pair[1], ROOM, 0);
    say("descriptor flags %d", fcntl(files[0], F_GETFD));
    close_files();
    close(file);
    file = MUST(open("/dev/null", O_RDONLY));
    MUST(send_files(pair[0], "x", &file, 1));
    receive(pair[1], ROOM, MSG_CMSG_CLOEXEC);
    say("descriptor flags %d", fcntl(files[0], F_GETFD));
    close_files();
    close(file);
    close_pair(pair);
}

// Whether nobody has the other end of this pipe any more.
static const char *is_released(int pipe) {
    return strstr(state(pipe), "HUP") ? "released" : "still open";
}

TEST(no_room) {
    // Descriptors that find no room are closed.
    int pair[2], pipes[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(pipe(pipes));
    MUST(send_files(pair[0], "one", &pipes[1], 1));
    close(pipes[1]);
    receive(pair[1], 0, 0);
    say("%s", is_released(pipes[0]));
    // Because of its alignment, this room is enough for two. Many programs do not expect that.
    say("CMSG_LEN(4) %d, CMSG_SPACE(4) %d", (int)CMSG_LEN(sizeof(int)), (int)CMSG_SPACE(sizeof(int)));
    int passed[] = {0, 1};
    MUST(send_files(pair[0], "two", passed, 2));
    receive(pair[1], CMSG_SPACE(sizeof(int)), 0);
    close_files();
    close(pipes[0]);
    close_pair(pair);
}

TEST(room_for_one_of_two) {
    int pair[2], one[2], two[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(pipe(one));
    MUST(pipe(two));
    int passed[] = {one[1], two[1]};
    MUST(send_files(pair[0], "two", passed, 2));
    close(one[1]);
    close(two[1]);
    receive(pair[1], CMSG_LEN(sizeof(int)), 0);
    say("first %s, second %s", is_released(one[0]), is_released(two[0]));
    close_files();
    close(one[0]);
    close(two[0]);
    close_pair(pair);
}

TEST(ordinary_read) {
    // read and recv take the bytes, and close what came with them.
    int pair[2], pipes[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(pipe(pipes));
    MUST(send_files(pair[0], "x", &pipes[1], 1));
    close(pipes[1]);
    say("on its way: %s", is_released(pipes[0]));
    say("%s", take(pair[1], 50, 0));
    say("after recv: %s", is_released(pipes[0]));
    close(pipes[0]);
    close_pair(pair);
}

TEST(never_received) {
    int pair[2], pipes[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(pipe(pipes));
    MUST(send_files(pair[0], "x", &pipes[1], 1));
    close(pipes[1]);
    close(pair[0]);
    say("the sender is closed: %s", is_released(pipes[0]));
    close(pair[1]);
    say("the receiver too: %s", is_released(pipes[0]));
    close(pipes[0]);
}

TEST(sender_is_gone) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    pid_t child = fork();
    if (child == 0) {
        int pipes[2];
        MUST(pipe(pipes));
        MUST(write(pipes[1], "a message in a bottle", 21));
        _exit(send_files(pair[0], "x", pipes, 2) != 1);
    }
    say("%s", outcome(child));
    close(pair[0]);
    receive(pair[1], ROOM, 0);
    char bytes[50];
    ssize_t got = read(files[0], bytes, sizeof bytes);
    say("%.*s", (int)got, bytes);
    MUST(write(files[1], "and more", 8));
    got = read(files[0], bytes, sizeof bytes);
    say("%.*s", (int)got, bytes);
    close_files();
    receive(pair[1], ROOM, 0);
    close(pair[1]);
}

TEST(listener) {
    // How a server hands its socket to the processes that do the work, or to its successor.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    pid_t worker = fork();
    if (worker == 0) {
        close(pair[0]);
        receive(pair[1], ROOM, 0);
        int client = MUST(accept(files[0], NULL, NULL));
        say("worker: %s", take(client, 50, 0));
        // And the connection goes back the same way.
        MUST(send_files(pair[1], "connection", &client, 1));
        _exit(0);
    }
    close(pair[1]);
    int server = serve("server", SOCK_STREAM);
    MUST(send_files(pair[0], "listener", &server, 1));
    close(server);
    int client = connected("server", SOCK_STREAM);
    MUST(write(client, "hello", 5));
    receive(pair[0], ROOM, 0);
    say("%s", outcome(worker));
    MUST(write(files[0], "from the first process", 22));
    close_files();
    say("%s", take(client, 50, 0));
    say("%s", take(client, 50, 0));
    close(client);
    close(pair[0]);
    unlink("server");
}

TEST(order_in_a_stream) {
    // Descriptors belong to certain bytes. One call does not read past the first bytes that have some.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, pair));
    int file = MUST(open("/dev/null", O_RDONLY));
    MUST(write(pair[0], "plain ", 6));
    MUST(send_files(pair[0], "first ", &file, 1));
    MUST(send_files(pair[0], "second ", &file, 1));
    MUST(write(pair[0], "plain", 5));
    for (int i = 0; i < 4; i++) {
        receive(pair[1], ROOM, 0);
        close_files();
    }
    // They come with the first byte, even if there are more.
    MUST(send_files(pair[0], "abc", &file, 1));
    char byte;
    char control[ROOM];
    struct iovec to = {&byte, 1};
    struct msghdr message = {.msg_iov = &to, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control};
    SHOW(recvmsg(pair[1], &message, 0));
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    say("'%c' with a descriptor: %d", byte, header && header->cmsg_type == SCM_RIGHTS);
    if (header) {
        memcpy(files, CMSG_DATA(header), sizeof(int));
        close(files[0]);
    }
    receive(pair[1], ROOM, 0);
    // In a stream, they need at least one byte to travel with.
    SHOW(send_files(pair[0], "", &file, 1));
    receive(pair[1], ROOM, 0);
    close(file);
    close_pair(pair);
}

TEST(datagrams) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, pair));
    int passed[2];
    MUST(pipe(passed));
    MUST(send_files(pair[0], "two", passed, 2));
    MUST(send_files(pair[0], "one", passed, 1));
    // Here, an empty message can have some.
    SHOW(send_files(pair[0], "", passed, 1));
    for (int i = 0; i < 4; i++) {
        receive(pair[1], ROOM, 0);
        close_files();
    }
    close_pair(passed);
    close_pair(pair);
}

TEST(send_errors) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, pair));
    int passed[] = {0, 999, -1};
    SHOW(send_files(pair[0], "x", passed, 2));
    SHOW(send_files(pair[0], "x", passed + 2, 1));
    receive(pair[1], ROOM, 0);
    // 253 is the most for one message.
    int many[254];
    for (int i = 0; i < COUNT(many); i++) many[i] = pair[0];
    SHOW(send_files(pair[0], "x", many, 254));
    SHOW(send_files(pair[0], "x", many, 253));
    receive(pair[1], CMSG_SPACE(sizeof(int) * 300), 0);
    close_files();
    struct { struct cmsghdr header; int file; } control = {
        .header = {.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = 99},
    };
    struct iovec data = {"x", 1};
    struct msghdr message = {.msg_iov = &data, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = sizeof control};
    say("unknown type: %s", result(sendmsg(pair[0], &message, 0)));
    control.header.cmsg_type = SCM_RIGHTS;
    control.header.cmsg_len = 1000;
    say("wrong length: %s", result(sendmsg(pair[0], &message, 0)));
    receive(pair[1], ROOM, 0);
    close_pair(pair);
}

TEST(without_permission) {
    // The receiver may use what it could not have opened itself.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    write_file("secret", "the secret");
    MUST(chmod("secret", 0600));
    pid_t child = fork();
    if (child == 0) {
        close(pair[0]);
        MUST(setgid(1000));
        MUST(setuid(1000));
        SHOW(open("secret", O_RDONLY));
        receive(pair[1], ROOM, 0);
        char bytes[50];
        ssize_t got = read(files[0], bytes, sizeof bytes);
        say("%.*s", (int)got, bytes);
        SHOW(write(files[0], "x", 1));
        _exit(0);
    }
    int file = MUST(open("secret", O_RDONLY));
    MUST(send_files(pair[0], "x", &file, 1));
    say("%s", outcome(child));
    close(file);
    close_pair(pair);
    unlink("secret");
}

TEST(peer_credentials) {
    // Who created a pair, and who connected. It stays the same, whatever they do later.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    show_peer(pair[0], getpid());
    close_pair(pair);
    umask(0);
    int server = serve("server", SOCK_STREAM);
    umask(022);
    Gate end = gate();
    pid_t child = fork();
    if (child == 0) {
        MUST(setgid(1000));
        MUST(setuid(1000));
        int client = connected("server", SOCK_STREAM);
        show_peer(client, getppid());
        await(end);
        _exit(0);
    }
    int client = MUST(accept(server, NULL, NULL));
    give(end);
    say("%s", outcome(child));
    show_peer(client, child);
    show_peer(server, getpid());
    close(client);
    close(server);
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    show_peer(fd, 0);
    close(fd);
    close_gate(end);
    unlink("server");
}

TEST(credentials_in_messages) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
    SHOW(option(pair[1], SOL_SOCKET, SO_PASSCRED));
    SHOW(set_option(pair[1], SOL_SOCKET, SO_PASSCRED, 1));
    SHOW(option(pair[1], SOL_SOCKET, SO_PASSCRED));
    // The kernel fills them in for every message.
    MUST(write(pair[0], "plain", 5));
    receive(pair[1], ROOM, 0);
    show_credentials(&sender, getpid());
    pid_t child = fork();
    if (child == 0) {
        MUST(setgid(1000));
        MUST(setuid(1000));
        _exit(write(pair[0], "from a child", 12) != 12);
    }
    say("%s", outcome(child));
    receive(pair[1], ROOM, 0);
    show_credentials(&sender, child);
    int file = MUST(open("/dev/null", O_RDONLY));
    MUST(send_files(pair[0], "both", &file, 1));
    receive(pair[1], ROOM, 0);
    close_files();
    MUST(write(pair[0], "no room", 7));
    receive(pair[1], 0, 0);
    MUST(set_option(pair[1], SOL_SOCKET, SO_PASSCRED, 0));
    MUST(write(pair[0], "off", 3));
    receive(pair[1], ROOM, 0);
    close(file);
    close_pair(pair);
}

static ssize_t send_credentials(int to, pid_t pid, uid_t uid, gid_t gid) {
    struct { struct cmsghdr header; struct ucred who; } control = {
        .header = {.cmsg_len = CMSG_LEN(sizeof(struct ucred)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_CREDENTIALS},
        .who = {pid, uid, gid},
    };
    struct iovec data = {"who", 3};
    struct msghdr message = {.msg_iov = &data, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = sizeof control};
    return sendmsg(to, &message, 0);
}

TEST(own_credentials) {
    // A program can say who it is, but only the truth.
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, pair));
    MUST(set_option(pair[1], SOL_SOCKET, SO_PASSCRED, 1));
    SHOW(send_credentials(pair[0], getpid(), getuid(), getgid()));
    receive(pair[1], ROOM, 0);
    show_credentials(&sender, getpid());
    pid_t child = fork();
    if (child == 0) {
        MUST(setgid(1000));
        MUST(setuid(1000));
        SHOW(send_credentials(pair[0], getpid(), 1000, 1000));
        SHOW(send_credentials(pair[0], getppid(), 1000, 1000));
        SHOW(send_credentials(pair[0], getpid(), 0, 1000));
        SHOW(send_credentials(pair[0], getpid(), 1000, 0));
        _exit(0);
    }
    say("%s", outcome(child));
    receive(pair[1], ROOM, 0);
    show_credentials(&sender, child);
    receive(pair[1], ROOM, 0);
    close_pair(pair);
}
