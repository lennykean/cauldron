// What epoll reports, and when: level and edge triggered, once, after changes, for
// duplicates and closed files. How event loops use it is in epoll_loops.c.
#include "events.h"

typedef struct { int from, to; } Pipe;

static Pipe new_pipe(void) {
    int ends[2] = {-1, -1};
    MUST(pipe2(ends, O_CLOEXEC | O_NONBLOCK));
    return (Pipe){ends[0], ends[1]};
}

static void close_pipe(Pipe pipe) {
    close(pipe.from);
    close(pipe.to);
}

static int new_epoll(void) {
    return MUST(epoll_create1(EPOLL_CLOEXEC));
}

// Every watched file gets a name, which the event brings back.
static int control(int epoll, int operation, int fd, unsigned wanted, const char *name) {
    struct epoll_event event = {.events = wanted, .data.ptr = (void *)name};
    return epoll_ctl(epoll, operation, fd, &event);
}

static void add(int epoll, int fd, unsigned wanted, const char *name) {
    MUST(control(epoll, EPOLL_CTL_ADD, fd, wanted, name));
}

static void show_wait_for(int epoll, int limit, int timeout) {
    struct epoll_event found[16];
    int count = epoll_wait(epoll, found, limit, timeout);
    char line[1000];
    int length = snprintf(line, sizeof line, "%s", count == 0 ? "nothing" : count == -1 ? error_name(errno) : "");
    for (int i = 0; i < count; i++) {
        length += snprintf(line + length, sizeof line - length, "%s%s %s", i ? ", " : "", (char *)found[i].data.ptr,
            events(found[i].events));
    }
    say("  %s", line);
}

static void show_wait(int epoll) {
    show_wait_for(epoll, 16, 0);
}

static void put(int fd) {
    MUST(write(fd, "x", 1));
}

static void take(int fd) {
    char byte;
    MUST(read(fd, &byte, 1));
}

static void empty(int fd) {
    static char block[65536];
    while (read(fd, block, sizeof block) > 0) {}
}

static void fill_up(int fd) {
    static char block[65536];
    while (write(fd, block, sizeof block) > 0) {}
}

TEST(level_triggered) {
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    add(epoll, pipe.from, EPOLLIN, "reader");
    show_wait(epoll);
    put(pipe.to), put(pipe.to);
    say("two bytes, asked twice:");
    show_wait(epoll);
    show_wait(epoll);
    take(pipe.from);
    say("one byte:");
    show_wait(epoll);
    take(pipe.from);
    say("empty:");
    show_wait(epoll);
    close_pipe(pipe);
    close(epoll);
}

TEST(edge_triggered) {
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    add(epoll, pipe.from, EPOLLIN | EPOLLET, "reader");
    show_wait(epoll);
    put(pipe.to);
    say("one byte, asked twice:");
    show_wait(epoll);
    show_wait(epoll);
    // More data is a new event, although the reader has not taken the first byte.
    put(pipe.to);
    say("one more byte:");
    show_wait(epoll);
    show_wait(epoll);
    take(pipe.from);
    say("read a part:");
    show_wait(epoll);
    put(pipe.to), put(pipe.to);
    say("two more bytes are one event:");
    show_wait(epoll);
    show_wait(epoll);
    put(pipe.to);
    empty(pipe.from);
    say("written and read before anybody asked:");
    show_wait(epoll);
    close_pipe(pipe);
    close(epoll);
}

TEST(edge_triggered_when_it_is_added) {
    // What is ready already is reported once.
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    put(pipe.to);
    add(epoll, pipe.from, EPOLLIN | EPOLLET, "reader");
    add(epoll, pipe.to, EPOLLOUT | EPOLLET, "writer");
    show_wait(epoll);
    show_wait(epoll);
    // Changing an entry asks again.
    MUST(control(epoll, EPOLL_CTL_MOD, pipe.from, EPOLLIN | EPOLLET, "reader again"));
    show_wait(epoll);
    show_wait(epoll);
    close_pipe(pipe);
    close(epoll);
}

TEST(edge_for_room) {
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    add(epoll, pipe.to, EPOLLOUT | EPOLLET, "writer");
    say("empty:");
    show_wait(epoll);
    put(pipe.to);
    show_wait(epoll);
    fill_up(pipe.to);
    say("full:");
    show_wait(epoll);
    empty(pipe.from);
    say("empty again:");
    show_wait(epoll);
    show_wait(epoll);
    close_pipe(pipe);
    close(epoll);
}

TEST(one_shot) {
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    add(epoll, pipe.from, EPOLLIN | EPOLLONESHOT, "reader");
    put(pipe.to);
    show_wait(epoll);
    show_wait(epoll);
    put(pipe.to);
    say("more data:");
    show_wait(epoll);
    close(pipe.to);
    say("not even the end:");
    show_wait(epoll);
    say("it is still there: %s", result(control(epoll, EPOLL_CTL_ADD, pipe.from, EPOLLIN, "reader")));
    say("armed again:");
    MUST(control(epoll, EPOLL_CTL_MOD, pipe.from, EPOLLIN | EPOLLONESHOT, "reader"));
    show_wait(epoll);
    show_wait(epoll);
    close(pipe.from);
    close(epoll);
}

TEST(change_and_remove) {
    int epoll = new_epoll(), sockets[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, sockets));
    int one = sockets[0];
    add(epoll, one, EPOLLIN, "in");
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_MOD, one, EPOLLIN | EPOLLOUT, "both"));
    show_wait(epoll);
    put(sockets[1]);
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_MOD, one, EPOLLIN, "only in"));
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_MOD, one, 0, "nothing"));
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_ADD, one, EPOLLIN, "twice"));
    SHOW(epoll_ctl(epoll, EPOLL_CTL_DEL, one, NULL));
    show_wait(epoll);
    SHOW(epoll_ctl(epoll, EPOLL_CTL_DEL, one, NULL));
    SHOW(control(epoll, EPOLL_CTL_MOD, one, EPOLLIN, "gone"));
    SHOW(control(epoll, EPOLL_CTL_ADD, one, EPOLLIN, "back"));
    show_wait(epoll);
    close(sockets[0]), close(sockets[1]);
    close(epoll);
}

TEST(errors) {
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    SHOW(epoll_create1(1));
    SHOW(control(epoll, EPOLL_CTL_ADD, 999, EPOLLIN, ""));
    SHOW(control(999, EPOLL_CTL_ADD, pipe.from, EPOLLIN, ""));
    SHOW(control(pipe.from, EPOLL_CTL_ADD, pipe.to, EPOLLIN, ""));
    SHOW(control(epoll, EPOLL_CTL_ADD, epoll, EPOLLIN, ""));
    SHOW(control(epoll, 77, pipe.from, EPOLLIN, ""));
    SHOW(epoll_ctl(epoll, EPOLL_CTL_ADD, pipe.from, NULL));
    struct epoll_event found;
    int none = 0;
    SHOW(epoll_wait(epoll, &found, none, 0));
    say("less than no events: %s", result(syscall(SYS_epoll_pwait, epoll, &found, -1, 0, NULL, 8)));
    SHOW(epoll_wait(pipe.from, &found, 1, 0));
    SHOW(epoll_wait(999, &found, 1, 0));
    add(epoll, pipe.to, EPOLLOUT, "writer");
    // Above 4 GB, because our machine does not notice every lower address where nothing is mapped.
    say("a bad address: %s", result(syscall(SYS_epoll_pwait, epoll, 1LL << 40, 1, 0, NULL, 8)));
    // The event is not lost.
    show_wait(epoll);
    char byte;
    SHOW(read(epoll, &byte, 1));
    close_pipe(pipe);
    close(epoll);
}

TEST(what_can_be_watched) {
    // Event loops learn from EPERM that a file is always ready.
    int epoll = new_epoll();
    static const char *paths[] = {"file", ".", "/dev/null", "/dev/zero", "/dev/urandom", "/proc/self/stat", "/proc/self/mounts"};
    write_file("file", "text");
    for (int i = 0; i < COUNT(paths); i++) {
        int fd = MUST(open(paths[i], O_RDONLY));
        say("%s: %s", paths[i], result(control(epoll, EPOLL_CTL_ADD, fd, EPOLLIN, paths[i])));
        close(fd);
    }
    unlink("file");
    close(epoll);
}

// Most files about a process cannot be watched, but its mounts and everything about its network can.
TEST(files_that_the_kernel_makes_up) {
    static const char *paths[] = {
        "/proc/self", "/proc/self/status", "/proc/self/cgroup", "/proc/self/mounts", "/proc/self/mountinfo",
        "/proc/self/net/dev", "/proc/uptime", "/proc/meminfo", "/proc/sys/kernel/hostname", "/sys",
        "/sys/devices/system/cpu/online", "/sys/fs/cgroup/memory.max",
    };
    for (int i = 0; i < COUNT(paths); i++) {
        int epoll = new_epoll(), fd = MUST(open(paths[i], O_RDONLY));
        struct epoll_event event = {.events = EPOLLIN | EPOLLOUT | EPOLLPRI | EPOLLRDNORM}, found = {0};
        if (epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event) == -1) {
            say("%s: %s, and poll says %s", paths[i], error_name(errno), state(fd));
        } else {
            char text[4096];
            MUST(epoll_wait(epoll, &found, 1, 0));
            const char *before = events(found.events);
            MUST(read(fd, text, sizeof text));
            say("%s: %s, after a read %s", paths[i], before, state(fd));
        }
        close(fd);
        close(epoll);
    }
}

TEST(hangup) {
    // Reported although nobody asked for it, until the file is closed.
    int epoll = new_epoll();
    Pipe one = new_pipe(), other = new_pipe();
    add(epoll, one.from, EPOLLIN, "reader");
    add(epoll, other.to, 0, "writer");
    put(one.to);
    close(one.to);
    close(other.from);
    show_wait(epoll);
    take(one.from);
    say("nothing left to read:");
    show_wait(epoll);
    MUST(control(epoll, EPOLL_CTL_MOD, one.from, 0, "reader"));
    MUST(control(epoll, EPOLL_CTL_MOD, other.to, EPOLLOUT, "writer"));
    show_wait(epoll);
    close(one.from);
    close(other.to);
    say("closed:");
    show_wait(epoll);
    close(epoll);
}

TEST(half_closed) {
    int epoll = new_epoll(), sockets[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, sockets));
    add(epoll, sockets[0], EPOLLIN | EPOLLOUT | EPOLLRDHUP | EPOLLET, "socket");
    show_wait(epoll);
    put(sockets[1]);
    say("data:");
    show_wait(epoll);
    MUST(shutdown(sockets[1], SHUT_WR));
    say("the other side sends no more:");
    show_wait(epoll);
    say("this side neither:");
    MUST(shutdown(sockets[0], SHUT_WR));
    show_wait(epoll);
    say("the other side is closed:");
    close(sockets[1]);
    show_wait(epoll);
    show_wait(epoll);
    close(sockets[0]);
    close(epoll);
}

TEST(closed_files_leave) {
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    add(epoll, pipe.from, EPOLLIN, "reader");
    put(pipe.to);
    show_wait(epoll);
    int number = pipe.from;
    close(pipe.from);
    say("closed:");
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_DEL, number, 0, ""));
    // The next file gets the same number, and has nothing to do with the old one.
    Pipe next = new_pipe();
    say("the same number: %d", next.from == number);
    SHOW(control(epoll, EPOLL_CTL_MOD, next.from, EPOLLIN, "next reader"));
    SHOW(control(epoll, EPOLL_CTL_ADD, next.from, EPOLLIN, "next reader"));
    put(next.to);
    show_wait(epoll);
    close(pipe.to);
    close_pipe(next);
    close(epoll);
}

TEST(a_duplicate_keeps_it) {
    // An entry goes away when the last descriptor of the open file is closed.
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    add(epoll, pipe.from, EPOLLIN, "reader");
    int copy = MUST(dup(pipe.from)), number = pipe.from;
    close(pipe.from);
    put(pipe.to);
    say("one is closed, but not the other:");
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_DEL, number, 0, ""));
    SHOW(control(epoll, EPOLL_CTL_DEL, copy, 0, ""));
    // The entry belongs to the number and the file together.
    SHOW(dup2(copy, number) == number);
    SHOW(control(epoll, EPOLL_CTL_ADD, number, EPOLLIN, "reader"));
    SHOW(control(epoll, EPOLL_CTL_ADD, copy, EPOLLIN, "copy"));
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_DEL, number, 0, ""));
    show_wait(epoll);
    close(number), close(copy);
    say("both closed:");
    show_wait(epoll);
    close(pipe.to);
    close(epoll);
}

TEST(which_come_first) {
    // In the order in which they became ready. If not all fit, the others are next.
    int epoll = new_epoll();
    static const char *names[] = {"a", "b", "c", "d", "e"};
    Pipe pipes[5];
    for (int i = 0; i < 5; i++) {
        pipes[i] = new_pipe();
        add(epoll, pipes[i].from, EPOLLIN, names[i]);
    }
    put(pipes[3].to), put(pipes[0].to), put(pipes[4].to), put(pipes[1].to), put(pipes[2].to);
    for (int i = 0; i < 5; i++) show_wait_for(epoll, 2, 0);
    say("all:");
    show_wait(epoll);
    for (int i = 0; i < 5; i++) close_pipe(pipes[i]);
    close(epoll);
}

TEST(edges_that_do_not_fit) {
    // They stay until somebody has seen them.
    int epoll = new_epoll();
    static const char *names[] = {"a", "b", "c", "d", "e"};
    Pipe pipes[5];
    for (int i = 0; i < 5; i++) {
        pipes[i] = new_pipe();
        add(epoll, pipes[i].from, EPOLLIN | EPOLLET, names[i]);
        put(pipes[i].to);
    }
    for (int i = 0; i < 4; i++) show_wait_for(epoll, 2, 0);
    for (int i = 0; i < 5; i++) close_pipe(pipes[i]);
    close(epoll);
}

TEST(all_64_bits_come_back) {
    int epoll = new_epoll();
    Pipe pipes[3];
    for (int i = 0; i < 3; i++) {
        pipes[i] = new_pipe();
        struct epoll_event event = {.events = EPOLLIN, .data.u64 = 0x1122334455667788 * (i + 1)};
        MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, pipes[i].from, &event));
        put(pipes[i].to);
    }
    struct epoll_event found[4];
    memset(found, 0xaa, sizeof found);
    SHOW(epoll_wait(epoll, found, 4, -1));
    for (int i = 0; i < 4; i++) say("%#x %#llx", found[i].events, (unsigned long long)found[i].data.u64);
    for (int i = 0; i < 3; i++) close_pipe(pipes[i]);
    close(epoll);
}

TEST(nested) {
    // An epoll descriptor can be read when it has something to report.
    int inner = new_epoll(), outer = new_epoll();
    Pipe pipe = new_pipe();
    add(inner, pipe.from, EPOLLIN, "reader");
    SHOW(control(outer, EPOLL_CTL_ADD, inner, EPOLLIN, "inner"));
    say("inner is %s", state(inner));
    show_wait(outer);
    put(pipe.to);
    say("inner is %s, outer is %s", state(inner), state(outer));
    show_wait(outer);
    show_wait(inner);
    take(pipe.from);
    say("inner is %s", state(inner));
    show_wait(outer);
    say("in a circle: %s", result(control(inner, EPOLL_CTL_ADD, outer, EPOLLIN, "outer")));
    close_pipe(pipe);
    close(inner), close(outer);
}

TEST(timeouts) {
    int epoll = new_epoll();
    struct epoll_event found;
    int64_t start = now_ms();
    int count = epoll_wait(epoll, &found, 1, 30);
    say("without files: %s, %s", result(count), waited(start, 30));
    Pipe pipe = new_pipe();
    add(epoll, pipe.from, EPOLLIN, "reader");
    start = now_ms();
    count = epoll_wait(epoll, &found, 1, 30);
    say("with one: %s, %s", result(count), waited(start, 30));
    put(pipe.to);
    count = epoll_wait(epoll, &found, 1, 1000000);
    say("with data: %s", result(count));
    count = epoll_wait(epoll, &found, 1, -1);
    say("with data: %s", result(count));
    close_pipe(pipe);
    close(epoll);
}

static volatile sig_atomic_t signals;

static void count_signal(int) {
    signals++;
}

TEST(signal_mask) {
    struct sigaction action = {.sa_handler = count_signal, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGUSR1, &action, NULL));
    sigset_t blocked, before;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGUSR1);
    MUST(sigprocmask(SIG_BLOCK, &blocked, &before));
    signals = 0;
    raise(SIGUSR1);
    int epoll = new_epoll();
    struct epoll_event found;
    int count = epoll_wait(epoll, &found, 1, 0);
    say("epoll_wait: %s, %d signals", result(count), signals);
    count = epoll_pwait(epoll, &found, 1, -1, &before);
    say("epoll_pwait: %s, %d signals", result(count), signals);
    MUST(sigprocmask(SIG_SETMASK, &before, NULL));
    signal(SIGUSR1, SIG_DFL);
    close(epoll);
}

TEST(exclusive) {
    int epoll = new_epoll();
    Pipe pipe = new_pipe();
    SHOW(control(epoll, EPOLL_CTL_ADD, pipe.from, EPOLLIN | EPOLLEXCLUSIVE | EPOLLONESHOT, "reader"));
    SHOW(control(epoll, EPOLL_CTL_ADD, pipe.from, EPOLLIN | EPOLLEXCLUSIVE, "reader"));
    SHOW(control(epoll, EPOLL_CTL_MOD, pipe.from, EPOLLIN, "changed"));
    put(pipe.to);
    show_wait(epoll);
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_DEL, pipe.from, 0, ""));
    show_wait(epoll);
    close_pipe(pipe);
    close(epoll);
}

TEST(shared_with_a_child) {
    // Both processes have the same set, not copies of it.
    int epoll = new_epoll();
    Pipe early = new_pipe(), late = new_pipe();
    add(epoll, early.from, EPOLLIN, "early");
    pid_t child = MUST(fork());
    if (child == 0) {
        close(early.from);
        add(epoll, late.from, EPOLLIN, "late");
        put(early.to), put(late.to);
        _exit(0);
    }
    say("%s", outcome(child));
    // The child has closed what it had. The parent still has both open.
    show_wait(epoll);
    SHOW(control(epoll, EPOLL_CTL_DEL, late.from, 0, ""));
    show_wait(epoll);
    close_pipe(early), close_pipe(late);
    close(epoll);
}
