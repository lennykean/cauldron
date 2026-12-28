// Epoll sets with one thread: what a set reports, when, and what is an error.
#include "events.h"

static void errors(void) {
    say("-- errors");
    EpollEvent event;
    i64 set = MUST(epoll_create());
    i32 p[2], q[2];
    MUST(pipe2(p, 0));
    MUST(pipe2(q, 0));
    SHOW(sys(NR_epoll_create1, 1));
    SHOW(sys(NR_epoll_create1, O_NONBLOCK));
    SHOW(epoll_ctl(set, 9, p[0], EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, 99, EPOLLIN));
    SHOW(epoll_ctl(99, EPOLL_CTL_ADD, p[0], EPOLLIN));
    SHOW(epoll_ctl(p[0], EPOLL_CTL_ADD, p[1], EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, set, EPOLLIN));
    i64 file = MUST(open("f", O_CREAT | O_RDWR, 0644));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, file, EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, open("/dev/null", O_RDWR, 0), EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, open(".", O_RDONLY | O_DIRECTORY, 0), EPOLLIN));
    SHOW(epoll_ctl(p[0], EPOLL_CTL_ADD, file, EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, p[0], EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, p[0], EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_MOD, q[0], EPOLLIN));
    SHOW(epoll_ctl(set, EPOLL_CTL_DEL, q[0], EPOLLIN));
    SHOW(sys(NR_epoll_ctl, set, EPOLL_CTL_DEL, p[0], 0));
    SHOW(epoll_wait(set, &event, 0, 0));
    SHOW(epoll_wait(set, &event, -1, 0));
    SHOW(epoll_wait(set, &event, 0x7fffffff / 16 + 1, 0));
    SHOW(epoll_wait(99, &event, 1, 0));
    SHOW(epoll_wait(p[0], &event, 1, 0));
    SHOW(sys(NR_epoll_pwait, set, -4096ll, 1, 0, 0, 8));
    SHOW(sys(NR_epoll_pwait, set, BAD, 1, 0, 0, 8));
    u64 mask = 0;
    SHOW(sys(NR_epoll_pwait, set, &event, 1, 0, 0, 0));
    SHOW(sys(NR_epoll_pwait, set, &event, 1, 0, &mask, 4));
    SHOW(sys(NR_epoll_pwait, set, &event, 1, 0, &mask, 8));
    Time wrong = {0, SECOND}, negative = {-1, 0}, zero = {0, 0};
    SHOW(sys(NR_epoll_pwait2, set, &event, 1, &wrong, 0, 8));
    SHOW(sys(NR_epoll_pwait2, 99, &event, 1, &negative, 0, 8));
    SHOW(sys(NR_epoll_pwait2, set, &event, 1, &zero, 0, 8));
    close(set), close(p[0]), close(p[1]), close(q[0]), close(q[1]), close(file);
}

static void triggers(void) {
    say("-- level, edge, once");
    i64 set = MUST(epoll_create());
    i32 p[2];
    MUST(pipe2(p, 0));
    epoll_ctl(set, EPOLL_CTL_ADD, p[0], EPOLLIN);
    show_events("empty", set, 8, 0);
    write(p[1], "abc", 3);
    show_events("level", set, 8, 0);
    show_events("again", set, 8, 0);
    epoll_ctl(set, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLET);
    show_events("edge after a change", set, 8, 0);
    show_events("again", set, 8, 0);
    write(p[1], "d", 1);
    show_events("after a write", set, 8, 0);
    show_events("again", set, 8, 0);
    epoll_ctl(set, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLONESHOT);
    show_events("once", set, 8, 0);
    write(p[1], "e", 1);
    show_events("again", set, 8, 0);
    epoll_ctl(set, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLONESHOT);
    show_events("once more", set, 8, 0);
    epoll_ctl(set, EPOLL_CTL_MOD, p[0], EPOLLOUT);
    show_events("something else", set, 8, 0);
    epoll_ctl(set, EPOLL_CTL_MOD, p[0], 0);
    show_events("nothing", set, 8, 0);
    close(p[1]);
    show_events("nothing but the end", set, 8, 0);
    epoll_ctl(set, EPOLL_CTL_MOD, p[0], EPOLLONESHOT);
    show_events("the end, once", set, 8, 0);
    show_events("again", set, 8, 0);
    close(p[0]), close(set);
}

static void pipes(void) {
    say("-- both ends of a pipe");
    static char data[4096];
    i64 set = MUST(epoll_create());
    i32 p[2];
    MUST(pipe2(p, O_NONBLOCK));
    epoll_ctl(set, EPOLL_CTL_ADD, p[1], EPOLLOUT | EPOLLET);
    epoll_ctl(set, EPOLL_CTL_ADD, p[0], EPOLLIN | EPOLLET);
    show_events("new", set, 8, 0);
    write(p[1], "abc", 3);
    show_events("after a write", set, 8, 0);
    read(p[0], data, 3);
    show_events("after a read", set, 8, 0);
    int written = 0;
    while (write(p[1], data, sizeof data) > 0) written++;
    say("%d blocks", written);
    show_events("full", set, 8, 0);
    read(p[0], data, sizeof data);
    show_events("one block less", set, 8, 0);
    read(p[0], data, sizeof data);
    show_events("another one", set, 8, 0);
    close(p[0]);
    show_events("no reader", set, 8, 0);
    close(p[1]);
    show_events("closed", set, 8, 0);
    close(set);
}

static void numbers(void) {
    say("-- a file with two numbers");
    i64 set = MUST(epoll_create());
    i32 p[2];
    MUST(pipe2(p, 0));
    i64 other = MUST(dup(p[0]));
    epoll_ctl(set, EPOLL_CTL_ADD, p[0], EPOLLIN | EPOLLONESHOT);
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, other, EPOLLIN));
    write(p[1], "x", 1);
    show_events("both", set, 8, 0);
    show_events("one of them", set, 8, 0);
    close(other);
    show_events("after closing it", set, 8, 0);
    SHOW(epoll_ctl(set, EPOLL_CTL_DEL, other, 0));
    // Another file with the same number is something else for the set.
    i64 event = MUST(eventfd(1, 0));
    SHOW(event == other);
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, event, EPOLLOUT));
    show_events("two with one number", set, 8, 0);
    SHOW(epoll_ctl(set, EPOLL_CTL_DEL, event, 0));
    show_events("the old one", set, 8, 0);
    close(p[0]);
    show_events("after closing all", set, 8, 0);
    close(p[1]), close(event), close(set);
}

static void order(void) {
    say("-- order");
    i64 set = MUST(epoll_create()), files[5];
    for (int i = 0; i < 5; i++) {
        files[i] = MUST(eventfd(0, 0));
        epoll_ctl(set, EPOLL_CTL_ADD, files[i], EPOLLIN);
    }
    for (int i = 4; i >= 0; i--) add(files[i], 1);
    for (int i = 0; i < 3; i++) show_events("two", set, 2, 0);
    show_events("all", set, 8, 0);
    say("took %s", take(files[2]));
    show_events("all but one", set, 8, 0);
    add(files[2], 1);
    show_events("the last one", set, 8, 0);
    for (int i = 0; i < 5; i++) close(files[i]);
    show_events("none", set, 8, 0);
    close(set);
}

static void exclusive(void) {
    say("-- EPOLLEXCLUSIVE");
    i64 set = MUST(epoll_create()), other = MUST(epoll_create()), event = MUST(eventfd(1, 0));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, event, EPOLLIN | EPOLLEXCLUSIVE | EPOLLONESHOT));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, event, EPOLLPRI | EPOLLEXCLUSIVE));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, event, EPOLLRDHUP | EPOLLEXCLUSIVE));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, other, EPOLLIN | EPOLLEXCLUSIVE));
    SHOW(epoll_ctl(set, EPOLL_CTL_ADD, event, EPOLLIN | EPOLLET | EPOLLEXCLUSIVE));
    SHOW(epoll_ctl(set, EPOLL_CTL_MOD, event, EPOLLIN));
    SHOW(epoll_ctl(other, EPOLL_CTL_ADD, event, EPOLLIN));
    SHOW(epoll_ctl(other, EPOLL_CTL_MOD, event, EPOLLIN | EPOLLEXCLUSIVE));
    show_events("one", set, 8, 0);
    show_events("other", other, 8, 0);
    SHOW(epoll_ctl(set, EPOLL_CTL_DEL, event, 0));
    close(set), close(other), close(event);
}

static void nested(void) {
    say("-- sets in sets");
    i64 a = MUST(epoll_create()), b = MUST(epoll_create()), event = MUST(eventfd(1, 0));
    SHOW(epoll_ctl(a, EPOLL_CTL_ADD, b, EPOLLIN));
    SHOW(epoll_ctl(b, EPOLL_CTL_ADD, a, EPOLLIN));
    show_events("empty", a, 8, 0);
    say("poll:%s", poll_now(a, POLLIN | POLLOUT));
    epoll_ctl(b, EPOLL_CTL_ADD, event, EPOLLIN);
    say("poll:%s", poll_now(a, POLLIN | POLLOUT));
    show_events("outer", a, 8, 0);
    show_events("inner", b, 8, 0);
    say("took %s", take(event));
    say("poll:%s", poll_now(a, POLLIN | POLLOUT));
    show_events("outer", a, 8, 0);
    epoll_ctl(a, EPOLL_CTL_MOD, b, EPOLLIN | EPOLLET);
    add(event, 1);
    show_events("outer, edge", a, 8, 0);
    show_events("again", a, 8, 0);
    add(event, 1);
    show_events("one more", a, 8, 0);
    close(b);
    show_events("inner one closed", a, 8, 0);
    close(a);

    for (int from_bottom = 0; from_bottom < 2; from_bottom++) {
        i64 chain[8];
        for (int i = 0; i < 8; i++) chain[i] = MUST(epoll_create());
        say(from_bottom ? "a chain, from the bottom" : "a chain, from the top");
        for (int i = 0; i < 6; i++) {
            int at = from_bottom ? 5 - i : i;
            SHOW(epoll_ctl(chain[at], EPOLL_CTL_ADD, chain[at + 1], EPOLLIN));
        }
        epoll_ctl(chain[from_bottom ? 6 : 4], EPOLL_CTL_ADD, event, EPOLLIN);
        for (int i = 0; i < 8; i++) say("poll %d:%s", i, poll_now(chain[i], POLLIN));
        for (int i = 0; i < 8; i++) close(chain[(i * 3) % 8]);
    }
    close(event);
}

#define WIDEST 16

/// Rows of sets, each in all sets of the next row outwards. An event would go all the ways up,
/// so there must not be too many. That only counts for files, not for sets without any.
static void ways(int rows, int width, bool has_file, bool from_inside) {
    static i64 sets[6][WIDEST];
    i64 file = MUST(eventfd(0, 0));
    int refused = 0, loops = 0, first = -1, count = 0;
    for (int row = 0; row < rows; row++) {
        for (int i = 0; i < width; i++) sets[row][i] = MUST(epoll_create());
    }
    for (int i = 0; has_file && i < width; i++) MUST(epoll_ctl(sets[rows - 1][i], EPOLL_CTL_ADD, file, EPOLLIN));
    for (int step = 0; step < rows - 1; step++) {
        int row = from_inside ? rows - 2 - step : step;
        for (int i = 0; i < width * width; i++, count++) {
            i64 got = epoll_ctl(sets[row][i / width], EPOLL_CTL_ADD, sets[row + 1][i % width], EPOLLIN);
            refused += got == -22, loops += got == -40;
            if (got != 0 && first < 0) first = count;
        }
    }
    add(file, 1);
    int ready = 0;
    EpollEvent event;
    for (int i = 0; i < width; i++) ready += epoll_wait(sets[0][i], &event, 1, 0) == 1;
    say("%d rows of %d, file %d, from inside %d: EINVAL %d, ELOOP %d, the first one after %d, ready %d", rows, width,
        has_file, from_inside, refused, loops, first, ready);
    // There is room again after something was taken out.
    if (refused) {
        MUST(epoll_ctl(sets[rows - 1][0], EPOLL_CTL_DEL, file, 0));
        say("a new way: %s", result(epoll_ctl(sets[rows - 2][0], EPOLL_CTL_ADD, sets[rows - 1][0], EPOLLIN)));
        say("the file: %s", result(epoll_ctl(sets[rows - 1][0], EPOLL_CTL_ADD, file, EPOLLIN)));
    }
    for (int row = 0; row < rows; row++) {
        for (int i = 0; i < width; i++) MUST(close(sets[row][i]));
    }
    MUST(close(file));
}

static void many_ways(void) {
    say("--- many ways up");
    static const int widths[] = {2, 3, 4, 7, WIDEST};
    for (int kind = 0; kind < 4; kind++) {
        for (int rows = 2; rows <= 6; rows++) {
            for (int i = 0; i < (rows == 6 ? 2 : (int)COUNT(widths)); i++) ways(rows, widths[i], kind & 1, kind & 2);
        }
    }
    // Any number of sets can have a file itself, but only 500 of those can be in another one.
    i64 file = MUST(eventfd(0, 0)), outer = MUST(epoll_create());
    static i64 sets[600];
    int direct = 0, nested = 0;
    for (int i = 0; i < (int)COUNT(sets); i++) {
        sets[i] = MUST(epoll_create());
        direct += epoll_ctl(sets[i], EPOLL_CTL_ADD, file, EPOLLIN) == 0;
    }
    for (int i = 0; i < (int)COUNT(sets); i++) nested += epoll_ctl(outer, EPOLL_CTL_ADD, sets[i], EPOLLIN) == 0;
    say("one file in %d sets, %d of them in another one", direct, nested);
    for (int i = 0; i < (int)COUNT(sets); i++) MUST(close(sets[i]));
    MUST(close(file)), MUST(close(outer));
}

static void many(void) {
    say("-- many files");
    static i64 files[150];
    i64 set = MUST(epoll_create());
    int failed = 0;
    for (int i = 0; i < 150; i++) {
        files[i] = MUST(eventfd(0, 0));
        failed += epoll_ctl(set, EPOLL_CTL_ADD, files[i], EPOLLIN | EPOLLET) != 0;
    }
    say("%d failed", failed);
    for (int round = 0; round < 3; round++) {
        for (int i = round; i < 150; i += 7) add(files[i], 1);
        EpollEvent events[16];
        i64 count, total = 0, sum = 0;
        while ((count = epoll_wait(set, events, 16, 0)) > 0) {
            total += count;
            for (i64 i = 0; i < count; i++) sum += (i64)events[i].data - files[0];
        }
        say("%lld events, sum %lld, then %s", total, sum, result(count));
        for (int i = 0; i < 150; i += 2 + round) epoll_ctl(set, EPOLL_CTL_DEL, files[i], 0);
    }
    for (int i = 0; i < 150; i++) close(files[i]);
    show_events("closed", set, 8, 0);
    close(set);
}

int main(int argc, char **argv) {
    (void)argc, (void)argv;
    errors();
    triggers();
    pipes();
    numbers();
    order();
    exclusive();
    nested();
    many_ways();
    many();
    return 0;
}
