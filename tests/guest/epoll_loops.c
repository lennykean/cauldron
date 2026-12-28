// epoll as real programs use it: the event loops of libuv, nginx, Redis, Go and Tokio, and
// what several threads and processes do with one epoll. What epoll reports is in epoll.c.
#include "events.h"
#include <sys/eventfd.h>
#include <sys/un.h>

static void socket_pair(int *ends) {
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0, ends));
}

static int control(int epoll, int operation, int fd, unsigned wanted, uint64_t data) {
    struct epoll_event event = {.events = wanted, .data.u64 = data};
    return epoll_ctl(epoll, operation, fd, &event);
}

static void add(int epoll, int fd, unsigned wanted, uint64_t data) {
    MUST(control(epoll, EPOLL_CTL_ADD, fd, wanted, data));
}

static void show_wait(const char *what, int epoll) {
    struct epoll_event found[8];
    int count = epoll_wait(epoll, found, 8, 0);
    char line[1000];
    int length = snprintf(line, sizeof line, "%s:", what);
    if (count == 0) length += snprintf(line + length, sizeof line - length, " nothing");
    for (int i = 0; i < count; i++) {
        length += snprintf(line + length, sizeof line - length, " %d %s", (int)found[i].data.u64, events(found[i].events));
    }
    say("%s", line);
}

static char block[65536];

// Reads until it would have to wait, or up to the end. Returns how much that was.
static size_t read_all(int fd) {
    size_t total = 0;
    for (ssize_t got; (got = read(fd, block, sizeof block)) > 0;) total += got;
    return total;
}

static size_t write_all(int fd) {
    size_t total = 0;
    for (ssize_t done; (done = write(fd, block, sizeof block)) > 0;) total += done;
    return total;
}

TEST(nginx_asks_for_rdhup) {
    // nginx only trusts EPOLLRDHUP after this check at its start.
    int epoll = MUST(epoll_create(100)), sockets[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets));
    add(epoll, sockets[0], EPOLLET | EPOLLIN | EPOLLRDHUP, 1);
    close(sockets[1]);
    struct epoll_event found;
    SHOW(epoll_wait(epoll, &found, 1, 5000));
    say("%s", events(found.events));
    close(sockets[0]);
    close(epoll);
}

TEST(nginx_connection) {
    // One entry for both directions, edge triggered, never changed.
    signal(SIGPIPE, SIG_IGN);
    int epoll = MUST(epoll_create(512)), sockets[2];
    socket_pair(sockets);
    MUST(write(sockets[1], "GET / HTTP/1.1\r\n", 16));
    add(epoll, sockets[0], EPOLLIN | EPOLLOUT | EPOLLET | EPOLLRDHUP, 1);
    show_wait("the first part of a request", epoll);
    say("read %zu", read_all(sockets[0]));
    show_wait("then", epoll);
    MUST(write(sockets[1], "\r\n", 2));
    show_wait("the rest of it", epoll);
    say("read %zu", read_all(sockets[0]));
    say("the answer does not fit: %d", write_all(sockets[0]) > 0 && errno == EAGAIN);
    show_wait("then", epoll);
    say("the client reads it all: %d", read_all(sockets[1]) > 0);
    show_wait("then", epoll);
    MUST(write(sockets[1], "bye", 3));
    close(sockets[1]);
    show_wait("the client leaves", epoll);
    SHOW(read(sockets[0], block, 100));
    SHOW(read(sockets[0], block, 100));
    SHOW(write(sockets[0], "too late", 8));
    close(sockets[0]);
    show_wait("then", epoll);
    close(epoll);
    signal(SIGPIPE, SIG_DFL);
}

TEST(redis_client) {
    // Level triggered. Asks for room only while there is something left to write.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), sockets[2];
    socket_pair(sockets);
    add(epoll, sockets[0], EPOLLIN, 1);
    show_wait("idle", epoll);
    MUST(write(sockets[1], "PING\r\n", 6));
    show_wait("a command", epoll);
    MUST(read(sockets[0], block, 4));
    show_wait("a part is read", epoll);
    say("read %zu", read_all(sockets[0]));
    show_wait("all is read", epoll);
    write_all(sockets[0]);
    MUST(control(epoll, EPOLL_CTL_MOD, sockets[0], EPOLLIN | EPOLLOUT, 1));
    show_wait("the answer does not fit", epoll);
    read_all(sockets[1]);
    show_wait("the client has read", epoll);
    show_wait("again", epoll);
    MUST(control(epoll, EPOLL_CTL_MOD, sockets[0], EPOLLIN, 1));
    show_wait("nothing is left to write", epoll);
    close(sockets[1]);
    show_wait("the client leaves", epoll);
    SHOW(read(sockets[0], block, 1));
    MUST(control(epoll, EPOLL_CTL_DEL, sockets[0], 0, 0));
    show_wait("removed", epoll);
    close(sockets[0]);
    close(epoll);
}

TEST(go_break) {
    // Go's netpollBreak: an eventfd wakes the thread that waits, and only that one reads it.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), wake = MUST(eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK));
    add(epoll, wake, EPOLLIN, 7);
    uint64_t one = 1, got = 0;
    show_wait("idle", epoll);
    SHOW(write(wake, &one, 8));
    show_wait("break", epoll);
    show_wait("not read yet", epoll);
    SHOW(write(wake, &one, 8));
    SHOW(read(wake, &got, 8));
    say("%llu", (unsigned long long)got);
    show_wait("read", epoll);
    SHOW(read(wake, &got, 8));
    close(wake);
    close(epoll);
}

TEST(go_connection) {
    // Both ends in one epoll, for both directions, registered once. Each side first tries,
    // and waits for an edge only after EAGAIN.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), sockets[2];
    socket_pair(sockets);
    unsigned wanted = EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET;
    add(epoll, sockets[0], wanted, 1);
    add(epoll, sockets[1], wanted, 2);
    show_wait("new", epoll);
    for (int round = 0; round < 3; round++) {
        SHOW(read(sockets[1], block, 100));
        SHOW(write(sockets[0], "ping", 4));
        show_wait("ping", epoll);
        SHOW(read(sockets[1], block, 100));
        SHOW(write(sockets[1], "pong", 4));
        show_wait("pong", epoll);
        SHOW(read(sockets[0], block, 100));
    }
    close(sockets[1]);
    show_wait("closed", epoll);
    show_wait("again", epoll);
    close(sockets[0]);
    close(epoll);
}

TEST(tokio_waker) {
    // Every write to the eventfd is an edge. Nobody reads the counter.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), wake = MUST(eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK));
    add(epoll, wake, EPOLLIN | EPOLLET | EPOLLRDHUP, 7);
    uint64_t one = 1;
    for (int i = 0; i < 3; i++) {
        MUST(write(wake, &one, 8));
        show_wait("woken", epoll);
        show_wait("then", epoll);
    }
    close(wake);
    close(epoll);
}

TEST(libuv_handles) {
    // Tries to add, changes the entry if it exists, and asks for files with EPERM another way.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), pipe[2];
    MUST(pipe2(pipe, O_CLOEXEC | O_NONBLOCK));
    int file = MUST(open("file", O_RDWR | O_CREAT | O_CLOEXEC, 0644));
    SHOW(control(epoll, EPOLL_CTL_ADD, file, EPOLLIN, 1));
    SHOW(control(epoll, EPOLL_CTL_ADD, pipe[0], EPOLLIN, 2));
    SHOW(control(epoll, EPOLL_CTL_ADD, pipe[0], EPOLLIN, 2));
    SHOW(control(epoll, EPOLL_CTL_MOD, pipe[0], EPOLLIN, 3));
    // uv_backend_fd: another loop waits for this one.
    struct pollfd backend = {epoll, POLLIN, 0};
    SHOW(poll(&backend, 1, 0));
    MUST(write(pipe[1], "x", 1));
    SHOW(poll(&backend, 1, -1));
    show_wait("ready", epoll);
    MUST(read(pipe[0], block, 1));
    SHOW(poll(&backend, 1, 0));
    // Before a file is closed, its entry goes away. Whether it has one does not matter.
    SHOW(control(epoll, EPOLL_CTL_DEL, pipe[0], 0, 0));
    SHOW(control(epoll, EPOLL_CTL_DEL, pipe[1], 0, 0));
    close(pipe[0]), close(pipe[1]), close(file);
    unlink("file");
    close(epoll);
}

static int signal_pipe;

static void note_signal(int number) {
    char byte = number;
    write(signal_pipe, &byte, 1);
}

TEST(signals_through_a_pipe) {
    // libuv, Python's asyncio and others: the handler writes, the event loop reads.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), sockets[2];
    socket_pair(sockets);
    signal_pipe = sockets[1];
    struct sigaction action = {.sa_handler = note_signal, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGUSR1, &action, NULL));
    add(epoll, sockets[0], EPOLLIN, 1);
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        kill(parent, SIGUSR1);
        _exit(0);
    }
    struct epoll_event found;
    int count = epoll_wait(epoll, &found, 1, -1);
    say("the signal interrupts: %s", result(count));
    count = epoll_wait(epoll, &found, 1, -1);
    say("and is there: %s, %s", result(count), events(found.events));
    char byte = 0;
    MUST(read(sockets[0], &byte, 1));
    say("%s", signal_name(byte));
    say("%s", outcome(child));
    signal(SIGUSR1, SIG_DFL);
    close(sockets[0]), close(sockets[1]);
    close(epoll);
}

// A thread that waits once and stores what it got.
typedef struct {
    int epoll;
    Gate ready;
    pid_t tid;
    int count;
    struct epoll_event found;
} Waiter;

static void *wait_once(void *argument) {
    Waiter *waiter = argument;
    waiter->tid = gettid();
    give(waiter->ready);
    waiter->count = epoll_wait(waiter->epoll, &waiter->found, 1, -1);
    return NULL;
}

static pthread_t start_waiter(Waiter *waiter, int epoll) {
    pthread_t thread;
    *waiter = (Waiter){.epoll = epoll, .ready = gate()};
    CHECK(pthread_create(&thread, NULL, wait_once, waiter) == 0);
    await(waiter->ready);
    until_asleep(waiter->tid);
    return thread;
}

static void finish_waiter(const char *what, Waiter *waiter, pthread_t thread) {
    pthread_join(thread, NULL);
    say("%s: %d, %d %s", what, waiter->count, (int)waiter->found.data.u64, events(waiter->found.events));
    close_gate(waiter->ready);
}

TEST(changed_while_a_thread_waits) {
    // The thread that waits sees what others add, change and write in the meantime.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), sockets[2];
    socket_pair(sockets);
    Waiter waiter;
    pthread_t thread = start_waiter(&waiter, epoll);
    add(epoll, sockets[0], EPOLLIN | EPOLLOUT | EPOLLET, 1);
    finish_waiter("added", &waiter, thread);

    thread = start_waiter(&waiter, epoll);
    MUST(write(sockets[1], "x", 1));
    finish_waiter("written", &waiter, thread);

    MUST(control(epoll, EPOLL_CTL_MOD, sockets[0], 0, 1));
    thread = start_waiter(&waiter, epoll);
    MUST(control(epoll, EPOLL_CTL_MOD, sockets[0], EPOLLIN, 2));
    finish_waiter("changed", &waiter, thread);

    MUST(read(sockets[0], block, 1));
    thread = start_waiter(&waiter, epoll);
    close(sockets[1]);
    finish_waiter("closed", &waiter, thread);
    close(sockets[0]);
    close(epoll);
}

enum { THREADS = 4, FILES = 40, ROUNDS = 5 };

static struct {
    int epoll, from[FILES], to[FILES];
    int seen[FILES];    // How many events there were for each file.
    int read;           // How many bytes all threads have read.
} pool;

static void *work(void *) {
    struct epoll_event found[3];
    for (;;) {
        int count = epoll_wait(pool.epoll, found, 3, -1);
        for (int i = 0; i < count; i++) {
            int index = found[i].data.u64;
            if (index == FILES) return NULL;
            // Nobody else gets this file until it is armed again.
            pool.seen[index]++;
            char byte;
            ssize_t got = read(pool.from[index], &byte, 1);
            MUST(control(pool.epoll, EPOLL_CTL_MOD, pool.from[index], EPOLLIN | EPOLLONESHOT, index));
            if (got == 1) __atomic_fetch_add(&pool.read, 1, __ATOMIC_RELEASE);
        }
    }
}

TEST(a_pool_of_threads) {
    // All threads wait for the same epoll. Each event goes to exactly one of them.
    memset(&pool, 0, sizeof pool);
    pool.epoll = MUST(epoll_create1(EPOLL_CLOEXEC));
    for (int i = 0; i < FILES; i++) {
        int ends[2];
        MUST(pipe2(ends, O_CLOEXEC | O_NONBLOCK));
        pool.from[i] = ends[0], pool.to[i] = ends[1];
        add(pool.epoll, ends[0], EPOLLIN | EPOLLONESHOT, i);
    }
    pthread_t threads[THREADS];
    for (int i = 0; i < THREADS; i++) CHECK(pthread_create(&threads[i], NULL, work, NULL) == 0);
    for (int round = 1; round <= ROUNDS; round++) {
        for (int i = 0; i < FILES; i++) MUST(write(pool.to[i], "x", 1));
        CHECK(SOON(__atomic_load_n(&pool.read, __ATOMIC_ACQUIRE) == round * FILES));
    }
    // An event that nobody takes away reaches all of them.
    int stop = MUST(eventfd(1, EFD_CLOEXEC));
    add(pool.epoll, stop, EPOLLIN, FILES);
    for (int i = 0; i < THREADS; i++) pthread_join(threads[i], NULL);
    int wrong = 0;
    for (int i = 0; i < FILES; i++) wrong += pool.seen[i] != ROUNDS;
    say("read %d bytes, files with a wrong number of events: %d", pool.read, wrong);
    for (int i = 0; i < FILES; i++) close(pool.from[i]), close(pool.to[i]);
    close(stop);
    close(pool.epoll);
}

static void *take_one_edge(void *argument) {
    int epoll = *(int *)argument;
    struct epoll_event found;
    int count = epoll_wait(epoll, &found, 1, -1);
    return (void *)(intptr_t)count;
}

TEST(one_edge_wakes_one_thread) {
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), pipe[2];
    MUST(pipe2(pipe, O_CLOEXEC | O_NONBLOCK));
    add(epoll, pipe[0], EPOLLIN | EPOLLET, 1);
    pthread_t threads[3];
    for (int i = 0; i < 3; i++) CHECK(pthread_create(&threads[i], NULL, take_one_edge, &epoll) == 0);
    // Three edges for three threads. If one edge woke two of them, the last join would come too early.
    int done = 0;
    for (int i = 0; i < 3; i++) {
        MUST(write(pipe[1], "x", 1));
        void *count;
        int before = done;
        CHECK(SOON(({
            for (int j = 0; j < 3; j++) {
                if (threads[j] && pthread_tryjoin_np(threads[j], &count) == 0) threads[j] = 0, done++;
            }
            done > before;
        })));
        say("%d edges, %d threads are done", i + 1, done);
    }
    close(pipe[0]), close(pipe[1]);
    close(epoll);
}

// A listening socket with a name that is not in the file system.
static struct sockaddr_un name = {.sun_family = AF_UNIX, .sun_path = "\0epoll_loops"};

static int new_listener(void) {
    int listener = MUST(socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0));
    MUST(bind(listener, (void *)&name, sizeof name));
    MUST(listen(listener, 128));
    return listener;
}

static int new_client(void) {
    int client = MUST(socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0));
    MUST(connect(client, (void *)&name, sizeof name));
    return client;
}

TEST(go_listener) {
    // Edge triggered, so accept is called until it finds nothing.
    int epoll = MUST(epoll_create1(EPOLL_CLOEXEC)), listener = new_listener(), clients[4], server;
    add(epoll, listener, EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET, 1);
    show_wait("nobody", epoll);
    for (int i = 0; i < 3; i++) clients[i] = new_client();
    show_wait("three clients", epoll);
    show_wait("then", epoll);
    int count = 0;
    for (; (server = accept4(listener, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC)) != -1; count++) close(server);
    say("accepted %d, then %s", count, error_name(errno));
    show_wait("then", epoll);
    clients[3] = new_client();
    show_wait("one more", epoll);
    for (int i = 0; i < 4; i++) close(clients[i]);
    close(listener);
    close(epoll);
}

TEST(workers_with_one_listener) {
    // As in nginx: every worker process has an epoll of its own, and all watch one listener.
    enum { WORKERS = 3, CLIENTS = 30 };
    int listener = new_listener();
    pid_t workers[WORKERS];
    for (int i = 0; i < WORKERS; i++) {
        workers[i] = MUST(fork());
        if (workers[i]) continue;
        int epoll = MUST(epoll_create1(EPOLL_CLOEXEC));
        add(epoll, listener, EPOLLIN | EPOLLEXCLUSIVE, 1);
        for (;;) {
            struct epoll_event found;
            if (epoll_wait(epoll, &found, 1, -1) != 1) _exit(1);
            int client = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
            // Another worker may have been faster.
            if (client == -1 && errno == EAGAIN) continue;
            unsigned char byte;
            if (read(client, &byte, 1) != 1) _exit(2);
            byte *= 2;
            if (write(client, &byte, 1) != 1) _exit(3);
            close(client);
        }
    }
    int clients[CLIENTS], good = 0;
    for (int i = 0; i < CLIENTS; i++) clients[i] = new_client();
    for (unsigned char i = 0; i < CLIENTS; i++) MUST(write(clients[i], &i, 1));
    for (int i = 0; i < CLIENTS; i++) {
        unsigned char answer = 0;
        good += read(clients[i], &answer, 1) == 1 && answer == 2 * i && read(clients[i], &answer, 1) == 0;
        close(clients[i]);
    }
    say("%d of %d clients got the right answer", good, CLIENTS);
    for (int i = 0; i < WORKERS; i++) {
        kill(workers[i], SIGTERM);
        say("%s", outcome(workers[i]));
    }
    close(listener);
}
