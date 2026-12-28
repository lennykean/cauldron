// Nobody may go on sleeping when there is something to do. In each test, processes or threads
// take turns as fast as they can for a moment. If one wake-up gets lost, the test hangs.
//
// How many rounds there are depends on the PC, so nothing says so.
#include "events.h"
#include <sys/eventfd.h>

enum { TIME = 250 };

// At least some rounds, then for as long as there is time.
static bool go_on(int64_t start, int round) {
    return round < 50 || now_ms() - start < TIME;
}

typedef struct { int from, to; } Pipe;

static Pipe new_pipe(int flags) {
    int ends[2] = {-1, -1};
    MUST(pipe2(ends, O_CLOEXEC | flags));
    return (Pipe){ends[0], ends[1]};
}

static void close_pipe(Pipe pipe) {
    close(pipe.from);
    close(pipe.to);
}

static void wait_for(int fd, short wanted) {
    struct pollfd one = {fd, wanted, 0};
    while (poll(&one, 1, -1) != 1) {}
}

// Reads or writes one byte. If the file would not wait itself, poll does. Returns false at the end.
static bool get(int fd, char *byte) {
    for (;;) {
        ssize_t got = read(fd, byte, 1);
        if (got >= 0) return got == 1;
        if (errno != EAGAIN && errno != EINTR) return false;
        if (errno == EAGAIN) wait_for(fd, POLLIN);
    }
}

static bool put(int fd, char byte) {
    for (;;) {
        ssize_t done = write(fd, &byte, 1);
        if (done == 1) return true;
        if (errno != EAGAIN && errno != EINTR) return false;
        if (errno == EAGAIN) wait_for(fd, POLLOUT);
    }
}

// Sends numbers to a process that adds one, and checks the answers.
static void play_with_a_child(int to, int from, int child_from, int child_to) {
    pid_t child = MUST(fork());
    if (child == 0) {
        close(to), close(from);
        for (char byte; get(child_from, &byte);) put(child_to, byte + 1);
        _exit(0);
    }
    close(child_from), close(child_to);
    int wrong = 0;
    int64_t start = now_ms();
    for (int round = 0; go_on(start, round); round++) {
        char byte = 0;
        put(to, round);
        get(from, &byte);
        wrong += byte != (char)(round + 1);
    }
    close(to);
    if (from != to) close(from);
    say("wrong answers: %d, %s", wrong, outcome(child));
}

TEST(pipes) {
    Pipe there = new_pipe(0), back = new_pipe(0);
    play_with_a_child(there.to, back.from, there.from, back.to);
}

TEST(pipes_with_poll) {
    Pipe there = new_pipe(O_NONBLOCK), back = new_pipe(O_NONBLOCK);
    play_with_a_child(there.to, back.from, there.from, back.to);
}

TEST(sockets) {
    int ends[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, ends));
    play_with_a_child(ends[0], ends[0], ends[1], ends[1]);
}

TEST(sockets_with_poll) {
    int ends[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0, ends));
    play_with_a_child(ends[0], ends[0], ends[1], ends[1]);
}

TEST(a_ring_of_processes) {
    enum { MEMBERS = 8 };
    Pipe ring[MEMBERS];
    for (int i = 0; i < MEMBERS; i++) ring[i] = new_pipe(0);
    pid_t children[MEMBERS];
    for (int i = 1; i < MEMBERS; i++) {
        children[i] = MUST(fork());
        if (children[i]) continue;
        int from = ring[i - 1].from, to = ring[i].to;
        for (int j = 0; j < MEMBERS; j++) {
            if (ring[j].from != from) close(ring[j].from);
            if (ring[j].to != to) close(ring[j].to);
        }
        for (char byte; get(from, &byte);) put(to, byte + 1);
        _exit(0);
    }
    int first = ring[0].to, last = ring[MEMBERS - 1].from, wrong = 0;
    for (int j = 0; j < MEMBERS; j++) {
        if (ring[j].from != last) close(ring[j].from);
        if (ring[j].to != first) close(ring[j].to);
    }
    int64_t start = now_ms();
    for (int round = 0; go_on(start, round); round++) {
        char byte = 0;
        put(first, round);
        get(last, &byte);
        wrong += byte != (char)(round + MEMBERS - 1);
    }
    // The end goes around as well.
    close(first);
    char byte;
    say("wrong answers: %d, more to read: %d", wrong, get(last, &byte));
    close(last);
    for (int i = 1; i < MEMBERS; i++) CHECK(!strcmp(outcome(children[i]), "exit 0"));
}

TEST(a_full_pipe) {
    // The writer always waits for room, the reader always for data, in parts that do not match.
    Pipe pipe = new_pipe(0), count = new_pipe(0);
    MUST(fcntl(pipe.to, F_SETPIPE_SZ, 4096));
    pid_t child = MUST(fork());
    if (child == 0) {
        close(pipe.from);
        static unsigned char data[20000];
        size_t total = 0;
        int64_t start = now_ms();
        for (int round = 0; go_on(start, round); round++) {
            size_t size = 1 + round * 7919 % sizeof data;
            fill(data, size, total);
            if (write(pipe.to, data, size) != (ssize_t)size) _exit(1);
            total += size;
        }
        MUST(write(count.to, &total, sizeof total));
        _exit(0);
    }
    close(pipe.to);
    static unsigned char data[8192];
    size_t total = 0, expected = 0;
    int wrong = 0;
    for (int round = 0;; round++) {
        ssize_t got = read(pipe.from, data, 1 + round * 4001 % sizeof data);
        if (got <= 0) break;
        wrong += !is_filled(data, got, total);
        total += got;
    }
    MUST(read(count.from, &expected, sizeof expected));
    say("wrong parts: %d, all of it arrived: %d, %s", wrong, total == expected, outcome(child));
    close(pipe.from);
    close_pipe(count);
}

// Copies as a proxy does: reads and writes whenever that is possible. Sends the pattern, and
// checks what comes back. Returns how much was wrong or missing.
static int send_and_receive(int fd) {
    static unsigned char out[30000], in[30000];
    size_t sent = 0, received = 0, waiting = 0, offset = 0;
    bool finished = false;
    int wrong = 0;
    int64_t start = now_ms();
    for (int round = 0;; round++) {
        struct pollfd one = {fd, POLLIN | (finished ? 0 : POLLOUT), 0};
        poll(&one, 1, -1);
        if (one.revents & POLLOUT && !finished) {
            if (waiting == 0 && !go_on(start, round)) {
                finished = true;
                shutdown(fd, SHUT_WR);
                continue;
            }
            if (waiting == 0) {
                waiting = 1 + round * 7919 % sizeof out, offset = 0;
                fill(out, waiting, sent);
            }
            ssize_t done = write(fd, out + offset, waiting);
            if (done > 0) offset += done, waiting -= done, sent += done;
        }
        if (one.revents & (POLLIN | POLLHUP)) {
            ssize_t got = read(fd, in, 1 + round * 4001 % sizeof in);
            if (got == 0) break;
            if (got > 0) wrong += !is_filled(in, got, received), received += got;
        }
    }
    return wrong + !finished;
}

TEST(both_directions_at_once) {
    int ends[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0, ends));
    pid_t child = MUST(fork());
    if (child == 0) {
        close(ends[0]);
        // Echoes all of it, so its own sends are what it has received.
        static char data[10000];
        size_t length = 0, offset = 0;
        for (bool open = true; open || length;) {
            struct pollfd one = {ends[1], length ? POLLOUT : POLLIN, 0};
            poll(&one, 1, -1);
            if (length) {
                ssize_t done = write(ends[1], data + offset, length);
                if (done > 0) offset += done, length -= done;
            } else {
                ssize_t got = read(ends[1], data, sizeof data);
                if (got == 0) open = false;
                if (got > 0) length = got, offset = 0;
            }
        }
        _exit(0);
    }
    close(ends[1]);
    int wrong = send_and_receive(ends[0]);
    say("wrong parts: %d, %s", wrong, outcome(child));
    close(ends[0]);
}

TEST(many_writers) {
    enum { WRITERS = 6, BYTES = 400 };
    struct pollfd files[WRITERS];
    pid_t children[WRITERS];
    int count[WRITERS] = {0}, open = WRITERS;
    for (int i = 0; i < WRITERS; i++) {
        Pipe pipe = new_pipe(0);
        children[i] = MUST(fork());
        if (children[i] == 0) {
            close(pipe.from);
            for (int j = 0; j < BYTES; j++) put(pipe.to, i);
            _exit(0);
        }
        close(pipe.to);
        files[i] = (struct pollfd){pipe.from, POLLIN, 0};
    }
    while (open) {
        poll(files, WRITERS, -1);
        for (int i = 0; i < WRITERS; i++) {
            char byte;
            if (!files[i].revents) continue;
            if (read(files[i].fd, &byte, 1) == 1) {
                count[i] += byte == i;
            } else {
                close(files[i].fd);
                files[i].fd = -1;
                open--;
            }
        }
    }
    int wrong = 0;
    for (int i = 0; i < WRITERS; i++) wrong += count[i] != BYTES || strcmp(outcome(children[i]), "exit 0");
    say("writers with a wrong number of bytes: %d", wrong);
}

typedef struct { int epoll, wake, answer, wrong; } Player;

static void *play_with_edges(void *argument) {
    // Never reads the counter, so only edges tell that something has happened.
    Player *player = argument;
    uint64_t one = 1;
    for (;;) {
        struct epoll_event found;
        if (epoll_wait(player->epoll, &found, 1, -1) != 1) continue;
        if (found.data.u32 == 1) return NULL;
        MUST(write(player->answer, &one, 8));
    }
}

TEST(edges_between_threads) {
    Player player = {MUST(epoll_create1(EPOLL_CLOEXEC)), MUST(eventfd(0, EFD_NONBLOCK)), MUST(eventfd(0, 0)), 0};
    int stop = MUST(eventfd(0, 0));
    struct epoll_event event = {.events = EPOLLIN | EPOLLET, .data.u32 = 0};
    MUST(epoll_ctl(player.epoll, EPOLL_CTL_ADD, player.wake, &event));
    event.data.u32 = 1;
    MUST(epoll_ctl(player.epoll, EPOLL_CTL_ADD, stop, &event));
    pthread_t thread;
    CHECK(pthread_create(&thread, NULL, play_with_edges, &player) == 0);
    int64_t start = now_ms();
    uint64_t one = 1, value;
    int wrong = 0;
    for (int round = 0; go_on(start, round); round++) {
        MUST(write(player.wake, &one, 8));
        MUST(read(player.answer, &value, 8));
        wrong += value != 1;
    }
    MUST(write(stop, &one, 8));
    pthread_join(thread, NULL);
    say("wrong answers: %d", wrong);
    close(player.epoll), close(player.wake), close(player.answer), close(stop);
}

// Gets the number of a file, waits for its end, and says so.
static int new_file[2], seen_end[2];
static bool with_poll;

static void *wait_for_the_end(void *) {
    int fd;
    while (read(new_file[0], &fd, sizeof fd) == sizeof fd) {
        char byte = 0;
        if (with_poll) wait_for(fd, POLLIN);
        ssize_t got = read(fd, &byte, 1);
        byte = got == 0 ? 'e' : '?';
        close(fd);
        MUST(write(seen_end[1], &byte, 1));
    }
    return NULL;
}

TEST(closing) {
    // The writer goes away just when somebody begins to wait for it.
    for (int i = 0; i < 2; i++) {
        with_poll = i;
        MUST(pipe(new_file)), MUST(pipe(seen_end));
        pthread_t thread;
        CHECK(pthread_create(&thread, NULL, wait_for_the_end, NULL) == 0);
        int64_t start = now_ms();
        int wrong = 0;
        for (int round = 0; go_on(start, round); round++) {
            Pipe pipe = new_pipe(0);
            char byte = 0;
            MUST(write(new_file[1], &pipe.from, sizeof pipe.from));
            close(pipe.to);
            MUST(read(seen_end[0], &byte, 1));
            wrong += byte != 'e';
        }
        close(new_file[1]);
        pthread_join(thread, NULL);
        say("%s: wrong answers: %d", i ? "poll" : "read", wrong);
        close(new_file[0]), close(seen_end[0]), close(seen_end[1]);
    }
}

static void *report_events(void *argument) {
    Player *player = argument;
    uint64_t one = 1;
    for (;;) {
        struct epoll_event found;
        if (epoll_wait(player->epoll, &found, 1, -1) != 1) continue;
        if (found.data.u32 == 1) return NULL;
        MUST(write(player->answer, &one, 8));
    }
}

TEST(adding_while_somebody_waits) {
    // Go's scheduler adds files while another thread already waits for the same epoll.
    Player player = {MUST(epoll_create1(EPOLL_CLOEXEC)), 0, MUST(eventfd(0, 0)), 0};
    Pipe ready = new_pipe(0);
    put(ready.to, 'x');
    pthread_t thread;
    CHECK(pthread_create(&thread, NULL, report_events, &player) == 0);
    int64_t start = now_ms();
    uint64_t value;
    int wrong = 0;
    for (int round = 0; go_on(start, round); round++) {
        struct epoll_event event = {.events = EPOLLIN | EPOLLET, .data.u32 = 0};
        MUST(epoll_ctl(player.epoll, EPOLL_CTL_ADD, ready.from, &event));
        MUST(read(player.answer, &value, 8));
        wrong += value != 1;
        MUST(epoll_ctl(player.epoll, EPOLL_CTL_DEL, ready.from, NULL));
    }
    struct epoll_event event = {.events = EPOLLIN, .data.u32 = 1};
    MUST(epoll_ctl(player.epoll, EPOLL_CTL_ADD, ready.from, &event));
    pthread_join(thread, NULL);
    say("wrong answers: %d", wrong);
    close(player.epoll), close(player.answer);
    close_pipe(ready);
}

static volatile sig_atomic_t signals;

static void count_signal(int) {
    signals++;
}

TEST(signals_and_ppoll) {
    // The signal is only taken while ppoll waits, so it is never too early or too late.
    struct sigaction action = {.sa_handler = count_signal};
    MUST(sigaction(SIGUSR1, &action, NULL));
    sigset_t blocked, before;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGUSR1);
    MUST(sigprocmask(SIG_BLOCK, &blocked, &before));
    signals = 0;
    Pipe go = new_pipe(0);
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        close(go.to);
        for (char byte; get(go.from, &byte);) kill(parent, SIGUSR1);
        _exit(0);
    }
    close(go.from);
    int64_t start = now_ms();
    int wrong = 0;
    for (int round = 0; go_on(start, round); round++) {
        put(go.to, 'x');
        while (signals == round) ppoll(NULL, 0, NULL, &before);
        wrong += signals != round + 1;
    }
    close(go.to);
    say("wrong numbers of signals: %d, %s", wrong, outcome(child));
    MUST(sigprocmask(SIG_SETMASK, &before, NULL));
    signal(SIGUSR1, SIG_DFL);
}

TEST(timers) {
    // Data and timeouts at the same moment.
    Pipe pipe = new_pipe(0);
    pid_t child = MUST(fork());
    if (child == 0) {
        close(pipe.from);
        for (int i = 0; i < 200; i++) {
            sleep_ms(1);
            put(pipe.to, i);
        }
        _exit(0);
    }
    close(pipe.to);
    int wrong = 0, next = 0;
    for (;;) {
        struct pollfd one = {pipe.from, POLLIN, 0};
        int ready = poll(&one, 1, 1);
        char byte;
        if (ready == 0) continue;
        if (ready != 1 || read(pipe.from, &byte, 1) != 1) break;
        wrong += byte != (char)next++;
    }
    say("%d bytes, wrong ones: %d, %s", next, wrong, outcome(child));
    close(pipe.from);
}
