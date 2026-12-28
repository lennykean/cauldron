// Servers and their clients, built the way real ones are.
// limit: 60
#include "loopback.h"
#include <strings.h>

// Reads a connection line by line.
typedef struct { int fd; int next, end; char data[1000]; } Reader;

static int next_byte(Reader *from) {
    if (from->next == from->end) {
        ssize_t got = read(from->fd, from->data, sizeof from->data);
        if (got <= 0) return -1;
        from->next = 0;
        from->end = got;
    }
    return (unsigned char)from->data[from->next++];
}

// Returns false at the end of the connection.
static bool read_line(Reader *from, char *line, int size) {
    int length = 0;
    for (int byte; (byte = next_byte(from)) != '\n';) {
        if (byte == -1) return false;
        if (byte != '\r' && length < size - 1) line[length++] = byte;
    }
    line[length] = 0;
    return true;
}

static void send_text(int fd, const char *text) {
    size_t length = strlen(text);
    CHECK(send(fd, text, length, MSG_NOSIGNAL) == (ssize_t)length);
}

// Answers the requests of one connection.
static void answer_http(int fd) {
    Reader from = {.fd = fd};
    char request[200], line[200], body[200], answer[600];
    for (bool go_on = true; go_on && read_line(&from, request, sizeof request);) {
        int length = 0;
        while (read_line(&from, line, sizeof line) && *line) {
            if (!strcasecmp(line, "Connection: close")) go_on = false;
            if (!strncasecmp(line, "Content-Length: ", 16)) length = atoi(line + 16);
        }
        for (int i = 0; i < length; i++) body[i] = next_byte(&from);
        body[length] = 0;
        bool found = !strncmp(request, "GET / ", 6) || !strncmp(request, "POST / ", 7);
        const char *text = !found ? "not here" : length ? body : "<h1>Hello</h1>";
        snprintf(answer, sizeof answer, "HTTP/1.1 %s\r\nContent-Length: %zu\r\n\r\n%s",
            found ? "200 OK" : "404 Not Found", strlen(text), text);
        send_text(fd, answer);
    }
}

static void show_answer(Reader *from) {
    char line[200], body[200];
    if (!read_line(from, line, sizeof line)) {
        say("the end");
        return;
    }
    char status[200];
    snprintf(status, sizeof status, "%s", line);
    int length = 0;
    while (read_line(from, line, sizeof line) && *line) {
        if (!strncasecmp(line, "Content-Length: ", 16)) length = atoi(line + 16);
    }
    for (int i = 0; i < length; i++) body[i] = next_byte(from);
    body[length] = 0;
    say("%s: %s", status, body);
}

TEST(http) {
    int server = listener("127.0.0.1");
    pid_t child = MUST(fork());
    if (child == 0) {
        for (int i = 0; i < 2; i++) {
            int fd = MUST(accept(server, NULL, NULL));
            answer_http(fd);
            close(fd);
        }
        _exit(0);
    }
    Reader from = {.fd = connected_to(own_address(server))};
    send_text(from.fd, "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
    show_answer(&from);
    send_text(from.fd, "POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 7\r\n\r\n");
    send_text(from.fd, "a=1&b=2");
    show_answer(&from);
    // Two requests at once, with the second one in two parts.
    send_text(from.fd, "GET /missing HTTP/1.1\r\n\r\nGET / HT");
    send_text(from.fd, "TP/1.1\r\n\r\n");
    show_answer(&from);
    show_answer(&from);
    close(from.fd);
    from = (Reader){.fd = connected_to(own_address(server))};
    send_text(from.fd, "GET / HTTP/1.1\r\nConnection: close\r\n\r\n");
    show_answer(&from);
    show_answer(&from);
    close(from.fd);
    close(server);
    say("server: %s", outcome(child));
}

// Sends a number to the server, and expects it back with 1 added.
static void ask(int fd, uint32_t number) {
    MUST(send(fd, &number, sizeof number, MSG_NOSIGNAL));
}

static bool is_answered(int fd, uint32_t number) {
    uint32_t answer = 0;
    return recv(fd, &answer, sizeof answer, MSG_WAITALL) == sizeof answer && answer == number + 1;
}

// Answers until the client closes the connection. Returns how often it did.
static int answer_numbers(int fd) {
    uint32_t number;
    int count = 0;
    for (; recv(fd, &number, sizeof number, MSG_WAITALL) == sizeof number; count++) {
        number++;
        MUST(send(fd, &number, sizeof number, MSG_NOSIGNAL));
    }
    return count;
}

// Opens connections, asks on all of them, and counts the right answers.
static int ask_on_all(Address server, int connections, int questions) {
    static int fds[300];
    int right = 0;
    for (int i = 0; i < connections; i++) fds[i] = connected_to(server);
    for (int round = 0; round < questions; round++) {
        for (int i = connections - 1; i >= 0; i--) ask(fds[i], i * 1000 + round);
        for (int i = 0; i < connections; i++) right += is_answered(fds[i], i * 1000 + round);
    }
    for (int i = 0; i < connections; i++) close(fds[i]);
    return right;
}

TEST(a_process_for_each) {
    int server = listener("127.0.0.1");
    pid_t child = MUST(fork());
    if (child == 0) {
        int failed = 0;
        for (int i = 0; i < 10; i++) {
            int fd = MUST(accept(server, NULL, NULL));
            if (MUST(fork()) == 0) _exit(answer_numbers(fd) == 3 ? 0 : 1);
            close(fd);
        }
        for (int status; wait(&status) > 0;) failed += status != 0;
        _exit(failed);
    }
    say("%d right answers", ask_on_all(own_address(server), 10, 3));
    say("server: %s", outcome(child));
    close(server);
}

TEST(processes_that_accept) {
    // Four processes wait for connections on the same socket, like those of Apache.
    // Each connection reaches exactly one of them.
    int server = listener("127.0.0.1");
    pid_t children[4];
    for (int i = 0; i < 4; i++) {
        children[i] = MUST(fork());
        if (children[i] == 0) {
            for (;;) {
                int fd = MUST(accept(server, NULL, NULL));
                answer_numbers(fd);
                close(fd);
            }
        }
    }
    for (int i = 0; i < 4; i++) until_asleep(children[i]);
    int right = 0;
    // No more than four at once, because each process serves one.
    for (int i = 0; i < 10; i++) right += ask_on_all(own_address(server), 4, 2);
    say("%d right answers", right);
    for (int i = 0; i < 4; i++) {
        kill(children[i], SIGTERM);
        say("%s", outcome(children[i]));
    }
    close(server);
}

static void *answer_in_thread(void *fd) {
    int count = answer_numbers((intptr_t)fd);
    close((intptr_t)fd);
    return (void *)(intptr_t)count;
}

static void *ask_in_thread(void *server) {
    return (void *)(intptr_t)ask_on_all(own_address((intptr_t)server), 20, 3);
}

TEST(a_thread_for_each) {
    int server = listener("127.0.0.1"), answers = 0;
    pthread_t client, threads[20];
    void *count;
    pthread_create(&client, NULL, ask_in_thread, (void *)(intptr_t)server);
    for (int i = 0; i < 20; i++) {
        int fd = MUST(accept(server, NULL, NULL));
        pthread_create(&threads[i], NULL, answer_in_thread, (void *)(intptr_t)fd);
    }
    for (int i = 0; i < 20; i++) {
        pthread_join(threads[i], &count);
        answers += (intptr_t)count;
    }
    pthread_join(client, &count);
    say("%d answers, %d were right", answers, (int)(intptr_t)count);
    close(server);
}

// One process for all connections, like Redis and nginx. Ends when `total` clients have left.
static int event_loop(int server, int total) {
    int all = MUST(epoll_create1(EPOLL_CLOEXEC)), served = 0, most = 0, open = 0;
    set_nonblocking(server, true);
    epoll_ctl(all, EPOLL_CTL_ADD, server, &(struct epoll_event){EPOLLIN, {.fd = server}});
    while (served < total) {
        struct epoll_event ready[64];
        int count = epoll_wait(all, ready, COUNT(ready), 10000);
        if (count == 0 || (count == -1 && errno != EINTR)) return -1;
        for (int i = 0; i < count; i++) {
            int fd = ready[i].data.fd;
            if (fd == server) {
                while ((fd = accept4(server, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC)) != -1) {
                    epoll_ctl(all, EPOLL_CTL_ADD, fd, &(struct epoll_event){EPOLLIN | EPOLLRDHUP, {.fd = fd}});
                    if (++open > most) most = open;
                }
                continue;
            }
            uint32_t number;
            ssize_t got = recv(fd, &number, sizeof number, 0);
            if (got == sizeof number) {
                number++;
                MUST(send(fd, &number, sizeof number, MSG_NOSIGNAL));
            } else if (got != -1 || errno != EAGAIN) {
                close(fd);
                served++;
                open--;
            }
        }
    }
    close(all);
    return most;
}

TEST(many_connections) {
    int server = listener("127.0.0.1");
    pid_t child = MUST(fork());
    if (child == 0) {
        say("at most %d connections at once", event_loop(server, 200));
        _exit(0);
    }
    int right = ask_on_all(own_address(server), 200, 5);
    say("server: %s", outcome(child));
    say("%d right answers", right);
    close(server);
}

// Reads lines from its standard input and writes to its standard output.
ROLE(shout) {
    char line[100];
    while (fgets(line, sizeof line, stdin)) {
        for (char *at = line; *at; at++) if (*at >= 'a' && *at <= 'z') *at -= 32;
        fputs(line, stdout);
        fflush(stdout);
    }
    return 0;
}

TEST(connection_as_standard_input) {
    // inetd, socat and git daemon start a program for each connection.
    Connection c = connection();
    pid_t child = MUST(fork());
    if (child == 0) {
        dup2(c.server, 0);
        dup2(c.server, 1);
        execl(self, "shout", "@shout", NULL);
        _exit(99);
    }
    close(c.server);
    send_text(c.client, "one\n");
    say("read %.3s", read_text(c.client) + 1);
    send_text(c.client, "two\n");
    say("read %.3s", read_text(c.client) + 1);
    MUST(shutdown(c.client, SHUT_WR));
    say("read %s", read_text(c.client));
    say("program: %s", outcome(child));
    close(c.client);
}

// Accepts one connection on a socket that somebody else has opened.
ROLE(activated) {
    int server = atoi(argv[0]);
    if (argc != 1 || option(server, SOL_SOCKET, SO_ACCEPTCONN) != 1) return 1;
    int fd = MUST(accept(server, NULL, NULL));
    send_text(fd, "hello from the new program");
    return 0;
}

TEST(listener_for_another_program) {
    // This is how systemd starts servers, and how nginx replaces itself.
    int own = listener("127.0.0.1"), server = MUST(dup(own));
    int early = connected_to(own_address(server));
    pid_t child = MUST(fork());
    if (child == 0) {
        char number[12];
        snprintf(number, sizeof number, "%d", server);
        execl(self, "server", "@activated", number, NULL);
        _exit(99);
    }
    say("read %s", read_text(early));
    say("read %s", read_text(early));
    say("program: %s", outcome(child));
    close(early);
    close(server);
    close(own);
}
