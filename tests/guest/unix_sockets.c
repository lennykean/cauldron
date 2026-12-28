// Unix sockets with names: servers, clients, files, abstract names, and waiting connections.
// The data itself is in unix_streams.
#include "unix.h"

TEST(server) {
    int listener = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(bind_to(listener, "server"));
    SHOW(listen(listener, 5));
    say("SO_ACCEPTCONN %d", option(listener, SOL_SOCKET, SO_ACCEPTCONN));
    say("poll: %s", state(listener));
    // Connecting does not wait for accept, and neither does writing.
    int client = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(connect_to(client, "server"));
    SHOW(write(client, "question", 8));
    say("poll: %s", state(listener));
    int accepted = MUST(accept(listener, NULL, NULL));
    say("poll: %s", state(listener));
    say("%s", take(accepted, 50, 0));
    SHOW(write(accepted, "answer", 6));
    say("%s", take(client, 50, 0));
    close(client);
    say("%s", take(accepted, 50, 0));
    close(accepted);
    close(listener);
    SHOW(unlink("server"));
}

TEST(names) {
    int listener = serve("server", SOCK_STREAM);
    int client = connected("server", SOCK_STREAM);
    Name from = {.length = sizeof from.at};
    int accepted = MUST(accept(listener, (struct sockaddr *)&from.at, &from.length));
    say("accepted from: %s", written(&from));
    say("listener: %s, peer: %s", own_name(listener), peer_name(listener));
    say("client: %s, peer: %s", own_name(client), peer_name(client));
    say("accepted: %s, peer: %s", own_name(accepted), peer_name(accepted));
    close(client);
    say("accepted, when the client is gone: %s", peer_name(accepted));
    close(accepted);

    client = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    MUST(bind_to(client, "client"));
    MUST(connect_to(client, "server"));
    from.length = sizeof from.at;
    accepted = MUST(accept(listener, (struct sockaddr *)&from.at, &from.length));
    say("accepted from: %s", written(&from));
    say("accepted: %s, peer: %s", own_name(accepted), peer_name(accepted));
    // The length says how long the name is, even if there is less room for it.
    Name small = {.length = 5};
    memset(small.at.sun_path, '.', 10);
    SHOW(getsockname(client, (struct sockaddr *)&small.at, &small.length));
    say("length %d, bytes %.10s", small.length, small.at.sun_path);
    close(accepted);
    close(client);
    close(listener);
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    say("pair: %s, peer: %s", own_name(pair[0]), peer_name(pair[0]));
    close_pair(pair);
    unlink("server");
    unlink("client");
}

TEST(abstract_names) {
    int listener = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(bind_to(listener, "@cauldron"));
    MUST(listen(listener, 5));
    say("%s", own_name(listener));
    int client = connected("@cauldron", SOCK_STREAM);
    say("peer: %s", peer_name(client));
    SHOW(access("@cauldron", F_OK));
    close(client);
    int other = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(bind_to(other, "@cauldron"));
    SHOW(connect_to(other, "@cauldro"));
    // The name is free as soon as the socket is closed.
    close(listener);
    SHOW(connect_to(other, "@cauldron"));
    SHOW(bind_to(other, "@cauldron"));
    close(other);
    // Every byte of the length counts, also zeros.
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    Name zeros = {.at = {AF_UNIX, "\0a\0b\0"}, .length = 7};
    SHOW(bind(fd, (struct sockaddr *)&zeros.at, zeros.length));
    say("%s", own_name(fd));
    close(fd);
    // Without a name, the kernel chooses one.
    fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    Name chosen = {.at.sun_family = AF_UNIX, .length = sizeof(sa_family_t)};
    SHOW(bind(fd, (struct sockaddr *)&chosen.at, chosen.length));
    chosen.length = sizeof chosen.at;
    MUST(getsockname(fd, (struct sockaddr *)&chosen.at, &chosen.length));
    say("length %d, digits: %d", chosen.length, (int)strspn(chosen.at.sun_path + 1, "0123456789abcdef"));
    close(fd);
}

TEST(bind_errors) {
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(bind_to(fd, "missing/socket"));
    write_file("file", "");
    SHOW(bind_to(fd, "file"));
    SHOW(bind_to(fd, "file/socket"));
    SHOW(bind_to(fd, "taken"));
    SHOW(bind_to(fd, "another"));
    int other = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(bind_to(other, "taken"));
    // The file stays when nobody uses it any more. Servers have to remove it.
    close(fd);
    SHOW(bind_to(other, "taken"));
    SHOW(unlink("taken"));
    SHOW(bind_to(other, "taken"));
    close(other);
    // 108 bytes are the longest name. It needs no zero at the end.
    fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    Name longest = {.at.sun_family = AF_UNIX, .length = sizeof longest.at};
    memset(longest.at.sun_path, 'n', sizeof longest.at.sun_path);
    SHOW(bind(fd, (struct sockaddr *)&longest.at, longest.length + 1));
    SHOW(bind(fd, (struct sockaddr *)&longest.at, longest.length));
    char path[109] = "";
    memset(path, 'n', 108);
    SHOW(unlink(path));
    close(fd);
    fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    Name internet = name("socket");
    internet.at.sun_family = AF_INET;
    SHOW(bind(fd, (struct sockaddr *)&internet.at, internet.length));
    SHOW(listen(fd, 5));
    close(fd);
    unlink("file");
    unlink("taken");
}

TEST(socket_file) {
    umask(027);
    int listener = serve("server", SOCK_STREAM);
    umask(022);
    struct stat stat;
    SHOW(lstat("server", &stat));
    say("a socket: %d, permissions %o, size %ld", S_ISSOCK(stat.st_mode), stat.st_mode & 07777, (long)stat.st_size);
    SHOW(open("server", O_RDWR));
    SHOW(chmod("server", 0600));
    // The file stands for the socket under any name.
    MUST(symlink("server", "link"));
    MUST(mkdir("folder", 0755));
    SHOW(rename("server", "folder/moved"));
    int client = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(connect_to(client, "link"));
    unlink("link");
    MUST(symlink("folder/moved", "link"));
    SHOW(connect_to(client, "link"));
    say("%s", own_name(listener));
    // Without the file, connections go on, but there are no new ones.
    SHOW(unlink("folder/moved"));
    SHOW(write(client, "x", 1));
    int late = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(connect_to(late, "folder/moved"));
    close(late);
    close(client);
    close(listener);
    unlink("link");
    rmdir("folder");
}

TEST(replaced_server) {
    // A new server takes the place of an old one, without a moment in which there is none.
    int old = serve("server", SOCK_STREAM);
    int first = connected("server", SOCK_STREAM);
    int new = serve("server.new", SOCK_STREAM);
    SHOW(rename("server.new", "server"));
    say("old: %s, new: %s", state(old), state(new));
    int second = connected("server", SOCK_STREAM);
    say("old: %s, new: %s", state(old), state(new));
    // Whoever came earlier still belongs to the old one.
    int accepted = MUST(accept(old, NULL, NULL));
    MUST(write(first, "early", 5));
    say("%s", take(accepted, 50, 0));
    close(accepted);
    close(first);
    close(second);
    close(old);
    close(new);
    unlink("server");
}

TEST(connect_errors) {
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(connect_to(fd, "nothing"));
    SHOW(connect_to(fd, "@nobody"));
    write_file("file", "");
    say("an ordinary file: %s", result(connect_to(fd, "file")));
    int server = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    MUST(bind_to(server, "server"));
    say("a server that does not listen yet: %s", result(connect_to(fd, "server")));
    MUST(listen(server, 5));
    // The same socket can try again.
    say("now it does: %s", result(connect_to(fd, "server")));
    say("once more: %s", result(connect_to(fd, "server")));
    close(fd);
    fd = MUST(socket(AF_UNIX, SOCK_DGRAM, 0));
    say("with a datagram socket: %s", result(connect_to(fd, "server")));
    close(fd);
    fd = MUST(socket(AF_UNIX, SOCK_SEQPACKET, 0));
    say("with a seqpacket socket: %s", result(connect_to(fd, "server")));
    close(fd);
    say("the server to itself: %s", result(connect_to(server, "server")));
    close(server);
    fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    say("the server is gone, its file is not: %s", result(connect_to(fd, "server")));
    say("accept without listen: %s", result(accept(fd, NULL, NULL)));
    close(fd);
    unlink("server");
    unlink("file");
}

TEST(accepting) {
    int listener = serve("server", SOCK_STREAM | SOCK_NONBLOCK);
    SHOW(accept(listener, NULL, NULL));
    int client = connected("server", SOCK_STREAM);
    int accepted = MUST(accept(listener, NULL, NULL));
    say("accept: O_NONBLOCK %d, descriptor flags %d", !!(fcntl(accepted, F_GETFL) & O_NONBLOCK), fcntl(accepted, F_GETFD));
    close(client);
    close(accepted);
    client = connected("server", SOCK_STREAM);
    accepted = MUST(accept4(listener, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC));
    say("accept4: O_NONBLOCK %d, descriptor flags %d", !!(fcntl(accepted, F_GETFL) & O_NONBLOCK), fcntl(accepted, F_GETFD));
    close(client);
    close(accepted);
    SHOW(accept4(listener, NULL, NULL, 1));
    // Connections wait in order, also those that have already ended.
    for (int i = 0; i < 3; i++) {
        client = connected("server", SOCK_STREAM);
        MUST(write(client, &"abc"[i], 1));
        close(client);
    }
    for (int i = 0; i < 3; i++) {
        accepted = MUST(accept(listener, NULL, NULL));
        say("%s", take(accepted, 50, 0));
        say("%s", take(accepted, 50, 0));
        close(accepted);
    }
    SHOW(accept(listener, NULL, NULL));
    close(listener);
    unlink("server");
}

TEST(backlog) {
    int listener = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    MUST(bind_to(listener, "server"));
    MUST(listen(listener, 1));
    int clients[4];
    for (int i = 0; i < 3; i++) {
        clients[i] = MUST(socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0));
        SHOW(connect_to(clients[i], "server"));
    }
    // One that waits gets its turn when another one is accepted.
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        int waiting = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
        give(ready);
        int result = connect_to(waiting, "server");
        say("the waiting client: %d", result);
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("accepting one");
    close(MUST(accept(listener, NULL, NULL)));
    say("%s", outcome(child));
    for (int i = 0; i < 3; i++) close(clients[i]);
    close_gate(ready);
    close(listener);
    unlink("server");
}

TEST(closed_listener) {
    int listener = serve("server", SOCK_STREAM);
    int client = connected("server", SOCK_STREAM);
    MUST(write(client, "hello?", 6));
    // Nobody will ever accept this connection.
    close(listener);
    say("poll: %s", state(client));
    say("%s", take(client, 50, 0));
    say("%s", take(client, 50, 0));
    SHOW(send(client, "x", 1, MSG_NOSIGNAL));
    close(client);
    unlink("server");
}

TEST(waiting_to_accept) {
    int listener = serve("server", SOCK_STREAM);
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        give(ready);
        int accepted = MUST(accept(listener, NULL, NULL));
        say("%s", take(accepted, 50, 0));
        // This wakes up when the listener is shut down. Programs end a thread like this.
        give(ready);
        SHOW(accept(listener, NULL, NULL));
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("connecting");
    int client = connected("server", SOCK_STREAM);
    MUST(write(client, "here I am", 9));
    await(ready);
    until_asleep(child);
    say("shutting down");
    MUST(shutdown(listener, SHUT_RD));
    say("%s", outcome(child));
    int late = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    SHOW(connect_to(late, "server"));
    close(late);
    close(client);
    close(listener);
    close_gate(ready);
    unlink("server");
}

TEST(several_servers) {
    // Processes that accept from the same socket, as in Postgres or a server that forks first.
    int listener = serve("server", SOCK_STREAM);
    pid_t servers[3];
    for (int i = 0; i < COUNT(servers); i++) {
        servers[i] = fork();
        if (servers[i]) continue;
        for (;;) {
            int fd = MUST(accept(listener, NULL, NULL));
            int number = 0;
            MUST(read(fd, &number, sizeof number));
            if (number == 0) _exit(0);
            number *= 2;
            MUST(write(fd, &number, sizeof number));
            close(fd);
        }
    }
    int sum = 0;
    for (int i = 1; i <= 30; i++) {
        int fd = connected("server", SOCK_STREAM);
        int number = i;
        MUST(write(fd, &number, sizeof number));
        MUST(read(fd, &number, sizeof number));
        sum += number;
        close(fd);
    }
    say("sum of the answers: %d", sum);
    for (int i = 0, zero = 0; i < COUNT(servers); i++) {
        int fd = connected("server", SOCK_STREAM);
        MUST(write(fd, &zero, sizeof zero));
        close(fd);
    }
    for (int i = 0; i < COUNT(servers); i++) say("%s", outcome(servers[i]));
    close(listener);
    unlink("server");
}
