// `ppoll` and `pselect6`: results, timeouts, signals and errors.
#include "events.h"

static const char *ppoll(Pollfd *items, u32 count, i64 ms) {
    static char text[512];
    Time time = time_of(ms * MS);
    i64 ready = sys(NR_ppoll, items, count, ms < 0 ? 0 : &time, 0, 8);
    size_t length = format(text, sizeof text, "%s", result(ready));
    for (u32 i = 0; i < count; i++)
        length += format(text + length, sizeof text - length, " [%d %x]", items[i].fd, (u16)items[i].revents);
    return text;
}

static void polls(void) {
    say("-- ppoll");
    i32 p[2], q[2];
    MUST(pipe2(p, 0));
    MUST(pipe2(q, 0));
    i64 file = MUST(open("f", O_CREAT | O_RDWR, 0644));
    i64 null = MUST(open("/dev/null", O_RDWR, 0));
    i64 zero = MUST(open("/dev/zero", O_RDWR, 0));
    i64 folder = MUST(open(".", O_RDONLY | O_DIRECTORY, 0));
    i64 path = MUST(open("f", O_PATH, 0));
#define ALL (POLLIN | POLLPRI | POLLOUT | POLLRDHUP | POLLRDNORM | POLLRDBAND | POLLWRNORM | POLLWRBAND)
    Pollfd items[] = {{p[0], ALL, 7}, {p[1], ALL, 7}, {(i32)file, ALL, 7}, {(i32)null, ALL, 7}, {(i32)zero, ALL, 7},
        {(i32)folder, ALL, 7}, {(i32)path, ALL, 7}, {99, ALL, 7}, {-1, ALL, 7}, {-99, ALL, 7}};
    say("all: %s", ppoll(items, 10, 0));
    for (u32 i = 0; i < 10; i++) items[i].events = 0;
    say("no events: %s", ppoll(items, 10, 0));
    write(p[1], "x", 1);
    Pollfd same[] = {{p[0], POLLIN, 0}, {p[0], POLLRDNORM, 0}, {p[0], POLLOUT, 0}, {p[1], POLLOUT, 0}};
    say("the same file: %s", ppoll(same, 4, 0));
    close(p[1]);
    say("no writer: %s", ppoll(same, 3, 0));
    read(p[0], items, 1);
    say("and empty: %s", ppoll(same, 3, -1));
    Pollfd end = {q[1], POLLOUT, 0};
    close(q[0]);
    say("no reader: %s", ppoll(&end, 1, -1));
    end.events = 0;
    say("without events: %s", ppoll(&end, 1, -1));

    say("-- timeouts");
    i64 event = MUST(eventfd(0, 0));
    Pollfd item = {(i32)event, POLLIN, 0};
    WAITS(20, (ppoll(&item, 1, 20), 0));
    WAITS(20, (ppoll(0, 0, 20), 0));
    item.fd = -5;
    WAITS(20, (ppoll(&item, 1, 20), 0));
    Time left = {0, 15 * MS};
    SHOW(sys(NR_ppoll, 0, 0, &left, 0, 8));
    say("left %lld %lld", left.sec, left.nsec);
    add(event, 1);
    item.fd = (i32)event;
    left = time_of(100 * SECOND);
    SHOW(sys(NR_ppoll, &item, 1, &left, 0, 8));
    say("left more than 90: %d", left.sec > 90);

    say("-- errors");
    Time wrong = {0, SECOND}, negative = {-1, 0}, none = {0, 0};
    SHOW(sys(NR_ppoll, &item, 1, &wrong, 0, 8));
    SHOW(sys(NR_ppoll, &item, 1, &negative, 0, 8));
    SHOW(sys(NR_ppoll, BAD, 1, 0, 0, 8));
    SHOW(sys(NR_ppoll, BAD, 0, &none, 0, 8));
    SHOW(sys(NR_ppoll, &item, 0x7fffffff, 0, 0, 8));
    SHOW(sys(NR_ppoll, &item, 1, BAD, 0, 8));
    SHOW(sys(NR_ppoll, &item, 1, 0, BAD, 8));
    SHOW(sys(NR_ppoll, &item, 1, 0, &none, 4));
    SHOW(sys(NR_ppoll, &item, 1, 0, 0, 4));
    close(event), close(q[1]), close(p[0]), close(file), close(null), close(zero), close(folder), close(path);
}

typedef struct { u64 words[16]; } Set;
static void put(Set *set, i64 fd) { set->words[fd / 64] |= 1ull << fd % 64; }

static const char *pselect(int most, Set *in, Set *out, Set *other, i64 ms) {
    static char text[256];
    Time time = time_of(ms * MS);
    i64 count = sys(NR_pselect6, most, in, out, other, ms < 0 ? 0 : &time, 0);
    size_t length = format(text, sizeof text, "%s", result(count));
    Set *sets[] = {in, out, other};
    for (int i = 0; i < 3; i++)
        length += sets[i] ? format(text + length, sizeof text - length, " %llx", sets[i]->words[0])
                          : format(text + length, sizeof text - length, " -");
    return text;
}

static void selects(void) {
    say("-- pselect6");
    i32 p[2];
    MUST(pipe2(p, 0));
    say("pipe %d %d", p[0], p[1]);
    i64 file = MUST(open("f", O_RDWR, 0));
    Set in = {0}, out = {0}, other = {0};
    put(&in, p[0]), put(&in, p[1]), put(&in, file);
    put(&out, p[0]), put(&out, p[1]), put(&out, file);
    put(&other, p[0]), put(&other, p[1]), put(&other, file);
    Set all = in;
    say("empty: %s", pselect(10, &in, &out, &other, 0));
    write(p[1], "x", 1);
    in = out = other = all;
    say("data: %s", pselect(10, &in, &out, &other, -1));
    in = out = other = all;
    say("fewer numbers: %s", pselect(p[1], &in, &out, &other, -1));
    in = all;
    say("only one: %s", pselect(10, &in, 0, 0, -1));
    in = all;
    say("none: %s", pselect(0, &in, 0, 0, 0));
    close(p[1]);
    in = (Set){0}, put(&in, p[0]), out = in, other = in;
    say("no writer: %s", pselect(10, &in, &out, &other, -1));
    char text[2];
    read(p[0], text, 1);
    in = (Set){0}, put(&in, p[0]), out = in, other = in;
    say("and empty: %s", pselect(10, &in, &out, &other, -1));
    in = (Set){0}, put(&in, 40);
    say("closed: %s", pselect(64, &in, 0, 0, 0));
    in = (Set){0}, put(&in, 700);
    say("closed, beyond the table: %s", pselect(1024, &in, 0, 0, 0));
    say("too many numbers: %s", pselect(-1, 0, 0, 0, 0));
    in = (Set){0};
    say("a lot of numbers: %s", pselect(1000000, 0, 0, 0, 0));

    Time time = time_of(20 * MS);
    WAITS(20, sys(NR_pselect6, 0, 0, 0, 0, &time, 0));
    say("left %lld %lld", time.sec, time.nsec);
    time = time_of(100 * SECOND);
    out = (Set){0}, put(&out, file);
    SHOW(sys(NR_pselect6, 10, 0, &out, 0, &time, 0));
    say("left more than 90, less than 100: %d", time.sec > 90 && time.sec < 100);
    Time wrong = {0, SECOND}, none = {0, 0};
    SHOW(sys(NR_pselect6, 0, 0, 0, 0, &wrong, 0));
    SHOW(sys(NR_pselect6, 0, 0, 0, 0, BAD, 0));
    SHOW(sys(NR_pselect6, 10, BAD, 0, 0, 0, 0));
    SHOW(sys(NR_pselect6, 0, 0, 0, 0, &none, BAD));
    u64 mask = 0;
    struct { u64 mask, size; } with = {PTR(&mask), 4};
    SHOW(sys(NR_pselect6, 0, 0, 0, 0, &none, &with));
    with.size = 8;
    SHOW(sys(NR_pselect6, 0, 0, 0, 0, &none, &with));
    with.mask = 0, with.size = 77;
    SHOW(sys(NR_pselect6, 0, 0, 0, 0, &none, &with));
    close(p[0]), close(file);
}

/// Another process changes something while this one waits.
static void waits(void) {
    say("-- another process");
    i32 p[2];
    MUST(pipe2(p, 0));
    static char number[8];
    format(number, sizeof number, "%d", p[1]);
    Pollfd item = {p[0], POLLIN, 0};
    i64 child = MUST(run("write", number));
    say("poll: %s", ppoll(&item, 1, -1));
    char text[2] = {0};
    read(p[0], text, 1);
    Set in = {0};
    put(&in, p[0]);
    say("select: %s", pselect(p[0] + 1, &in, 0, 0, -1));
    read(p[0], text, 1);
    i64 set = MUST(epoll_create());
    epoll_ctl(set, EPOLL_CTL_ADD, p[0], EPOLLIN);
    show_events("epoll", set, 8, -1);
    read(p[0], text, 1);
    close(p[1]);
    show_events("the end", set, 8, -1);
    say("%s", outcome(child));
}

static void write_slowly(i64 fd) {
    for (int i = 0; i < 4; i++) sleep_ms(30), i < 3 && write(fd, "x", 1);
}

int main(int argc, char **argv) {
    if (argc > 2) return write_slowly((i64)parse(argv[2])), 0;
    polls();
    selects();
    waits();
    return 0;
}
