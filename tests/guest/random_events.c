// Random reads, writes, closes and changes on pipes, sockets and counters, and what poll
// and epoll say about them. See random.h. Everything happens in one thread.
// trace: yes
#include "random.h"
#include <sys/epoll.h>
#include <sys/eventfd.h>

enum { PAIRS = 7, ENDS = PAIRS * 2, SETS = 2, STEPS = 500, SEEDS = 16 };

static const char *const kinds[PAIRS] = {"pipe", "pipe2", "stream", "stream2", "datagram", "seqpacket", "counter"};
static int ends[ENDS];
static int sets[SETS];
static char data[200000];

static const char *name(int end) {
    static char names[4][24];
    static int next;
    char *text = names[next++ % 4];
    snprintf(text, sizeof names[0], "%s.%d", kinds[end / 2], end % 2);
    return text;
}

static const char *mask_name(uint32_t mask) {
    static const struct { uint32_t bit; const char *name; } bits[] = {
        {EPOLLIN, "in"}, {EPOLLOUT, "out"}, {EPOLLPRI, "pri"}, {EPOLLERR, "err"}, {EPOLLHUP, "hup"}, {EPOLLRDHUP, "rdhup"},
        {EPOLLRDNORM, "rdnorm"}, {EPOLLWRNORM, "wrnorm"}, {EPOLLET, "ET"}, {EPOLLONESHOT, "oneshot"}, {POLLNVAL, "nval"},
    };
    static char texts[4][100];
    static int next;
    char *text = texts[next++ % 4];
    text[0] = 0;
    for (int i = 0; i < COUNT(bits); i++) {
        if (mask & bits[i].bit) snprintf(text + strlen(text), sizeof texts[0] - strlen(text), "%s%s", text[0] ? "+" : "", bits[i].name);
        mask &= ~bits[i].bit;
    }
    if (mask) snprintf(text + strlen(text), sizeof texts[0] - strlen(text), "+%#x", mask);
    return text[0] ? text : "nothing";
}

static void open_pair(int pair) {
    int *two = ends + pair * 2;
    switch (pair) {
        case 0: case 1:
            MUST(pipe2(two, O_NONBLOCK));
            break;
        case 2: case 3:
            MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0, two));
            break;
        case 4:
            MUST(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0, two));
            break;
        case 5:
            MUST(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK, 0, two));
            break;
        case 6:
            two[0] = MUST(eventfd(0, EFD_NONBLOCK));
            two[1] = MUST(eventfd(0, EFD_NONBLOCK | EFD_SEMAPHORE));
            break;
    }
}

static int random_end(void) {
    for (int tries = 0; tries < 4; tries++) {
        int end = pick(ENDS);
        if (ends[end] != -1) return end;
    }
    return pick(ENDS);
}

static uint32_t random_events(void) {
    uint32_t events = (uint32_t[]){EPOLLIN, EPOLLIN, EPOLLOUT, EPOLLIN | EPOLLOUT, EPOLLIN | EPOLLOUT | EPOLLRDHUP}[pick(5)];
    if (!pick(3)) events |= EPOLLET;
    if (!pick(6)) events |= EPOLLONESHOT;
    if (!pick(6)) events |= EPOLLRDHUP;
    return events;
}

static int by_end(const void *a, const void *b) {
    return (int)((const struct epoll_event *)a)->data.u32 - (int)((const struct epoll_event *)b)->data.u32;
}

static void look_at_set(int set) {
    struct epoll_event events[ENDS + 1];
    int count = epoll_wait(sets[set], events, COUNT(events), 0);
    step("epoll %d: %s", set, result(count));
    if (count > 0) qsort(events, count, sizeof *events, by_end);
    for (int i = 0; i < count; i++) step("  %s %s", events[i].data.u32 == 99 ? "the other set" : name(events[i].data.u32), mask_name(events[i].events));
}

static void one_step(void) {
    int end = random_end(), fd = ends[end];
    switch (pick(24)) {
        case 0: case 1: case 2: case 3: {
            if (end / 2 == 6) {
                uint64_t by = pick(3) ? pick(5) : UINT64_MAX - pick(4);
                ssize_t done = write(fd, &by, sizeof by);
                step("add %s %" PRIu64 ": %s", name(end), by, result(done));
                break;
            }
            size_t length = pick(3) ? 1 + pick(300) : 1 + pick(sizeof data);
            // Messages that need many parts of memory depend on the settings of the system.
            if (end / 2 >= 4 && length > 30000) length = 30000;
            ssize_t done = write(fd, data, length);
            // How much fits into a socket depends on how Linux counts. Only whether something fits is the same.
            if (end / 2 >= 2 && end / 2 < 6 && length > 4000) {
                step("write %s much: %s", name(end), done > 0 ? "some" : result(done));
                // Empties it, so that this has no influence on what follows.
                int other = ends[end ^ 1];
                if (other != -1) while (read(other, data, sizeof data) > 0) {}
            } else {
                step("write %s %zu: %s", name(end), length, result(done));
            }
            break;
        }
        case 4: case 5: case 6: case 7: {
            size_t length = end / 2 == 6 ? 8 : pick(3) ? 1 + pick(500) : 1 + pick(sizeof data);
            ssize_t done = read(fd, data, length);
            step("read %s %zu: %s", name(end), length, result(done));
            if (end / 2 == 6 && done == 8) step("  %" PRIu64, *(uint64_t *)data);
            break;
        }
        case 8: {
            if (fd == -1 || pick(2)) break;
            close(fd);
            ends[end] = -1;
            step("close %s", name(end));
            break;
        }
        case 9: {
            // Both ends again, after at least one was closed.
            int pair = end / 2;
            if (ends[pair * 2] != -1 && ends[pair * 2 + 1] != -1) break;
            for (int i = 0; i < 2; i++) if (ends[pair * 2 + i] != -1) close(ends[pair * 2 + i]);
            open_pair(pair);
            step("open %s", kinds[pair]);
            break;
        }
        case 10: {
            if (end / 2 < 2 || end / 2 == 6) break;
            int how = pick(3), code = shutdown(fd, how);
            step("shutdown %s %d: %s", name(end), how, result(code));
            break;
        }
        case 11: case 12: case 13: {
            int set = pick(SETS), way = (int[]){EPOLL_CTL_ADD, EPOLL_CTL_ADD, EPOLL_CTL_ADD, EPOLL_CTL_MOD, EPOLL_CTL_MOD, EPOLL_CTL_DEL}[pick(6)];
            struct epoll_event event = {.events = random_events(), .data.u32 = (uint32_t)end};
            int code = epoll_ctl(sets[set], way, fd, &event);
            step("%s %d %s %s: %s", way == EPOLL_CTL_ADD ? "add to" : way == EPOLL_CTL_MOD ? "change in" : "remove from", set, name(end),
                way == EPOLL_CTL_DEL ? "" : mask_name(event.events), result(code));
            break;
        }
        case 14: {
            // One set inside of the other.
            int way = pick(2) ? EPOLL_CTL_ADD : EPOLL_CTL_DEL;
            struct epoll_event event = {.events = EPOLLIN | (pick(2) ? EPOLLET : 0), .data.u32 = 99};
            int code = epoll_ctl(sets[1], way, sets[0], &event);
            step("set 0 %s set 1: %s", way == EPOLL_CTL_ADD ? "into" : "out of", result(code));
            break;
        }
        case 15: case 16: case 17: case 18: case 19:
            look_at_set(pick(SETS));
            break;
        case 20: case 21: {
            struct pollfd all[ENDS];
            for (int i = 0; i < ENDS; i++) all[i] = (struct pollfd){ends[i], POLLIN | POLLOUT | POLLRDHUP | POLLPRI, 0};
            int count = poll(all, ENDS, 0);
            step("poll: %s", result(count));
            for (int i = 0; i < ENDS; i++) if (all[i].revents) step("  %s %s", name(i), mask_name((uint32_t)all[i].revents));
            break;
        }
        case 22: {
            int available = -1, code = ioctl(fd, FIONREAD, &available);
            // For a datagram socket, this is the size of the next one.
            step("available %s: %s, %d", name(end), result(code), code == 0 ? available : 0);
            break;
        }
        case 23: {
            fd_set reads, writes;
            FD_ZERO(&reads);
            FD_ZERO(&writes);
            int most = -1;
            for (int i = 0; i < ENDS; i++) if (ends[i] != -1) FD_SET(ends[i], &reads), FD_SET(ends[i], &writes), most = ends[i] > most ? ends[i] : most;
            struct timeval none = {0};
            int count = select(most + 1, &reads, &writes, NULL, &none);
            char text[ENDS * 2 + 1] = "";
            for (int i = 0; i < ENDS; i++) {
                strcat(text, ends[i] != -1 && FD_ISSET(ends[i], &reads) ? "r" : "-");
                strcat(text, ends[i] != -1 && FD_ISSET(ends[i], &writes) ? "w" : "-");
            }
            step("select: %s %s", result(count), text);
            break;
        }
    }
}

static void work(int steps) {
    signal(SIGPIPE, SIG_IGN);
    for (int pair = 0; pair < PAIRS; pair++) open_pair(pair);
    for (int i = 0; i < SETS; i++) sets[i] = MUST(epoll_create1(0));
    for (int i = 0; i < steps; i++) {
        one_step();
        if (i % 50 == 49) block_done();
    }
    for (int i = 0; i < ENDS; i++) if (ends[i] != -1) close(ends[i]);
    for (int i = 0; i < SETS; i++) close(sets[i]);
}

TEST(events) {
    for (int seed = 0; seed < SEEDS; seed++) run_seed(seed, STEPS, work);
}

// @trace TEST SEED
ROLE(trace) {
    tracing = true;
    run_seed(atoi(argv[1]), STEPS, work);
    return 0;
}
