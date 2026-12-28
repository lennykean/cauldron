// Measures calls from inside a program.
//   bench <what> <calls> <rounds>             one program
//   bench together <programs> <what> <calls>  several programs at the same time
//
// Prints the time per call in nanoseconds, one number per round.
#include "rt.h"

static int ends[2];
static volatile int sink;

/// An ordinary function in the same program, to compare with.
[[gnu::noinline]] static int nothing(int value) {
    __asm__ volatile("");
    return value;
}

static void do_nothing(int count) {
    for (int i = 0; i < count; i++) sink = nothing(i);
}

static void do_getpid(int count) {
    for (int i = 0; i < count; i++) sink = wosix_getpid();
}

/// The cheapest call that enters and leaves the kernel. It fails with EBADF.
static void do_enter(int count) {
    for (int i = 0; i < count; i++) sink = wosix_close(-1);
}

static int null;

static void do_null(int count) {
    for (int i = 0; i < count; i++) sink = wosix_write(null, "x", 1);
}

static void do_write(int count) {
    for (int i = 0; i < count; i++) sink = wosix_write(ends[1], "x", 1);
}

/// One byte to another program and back.
static void do_pingpong(int count) {
    char byte = 0;
    for (int i = 0; i < count; i++) {
        wosix_write(ends[1], &byte, 1);
        wosix_read(ends[0], &byte, 1);
    }
}

static char block[65536];

static void do_bulk(int count) {
    for (int i = 0; i < count; i++) write_all(ends[1], block, sizeof block);
}

static void say_time(long long nanoseconds, long long calls) {
    long long tenths = nanoseconds * 10 / calls;
    say_number(1, tenths / 10);
    say(1, ".");
    say_number(1, tenths % 10);
    say(1, " ");
}

typedef void (*measured)(int);

static measured find(const char *name) {
    if (same(name, "nothing")) return do_nothing;
    if (same(name, "getpid")) return do_getpid;
    if (same(name, "enter")) return do_enter;
    if (same(name, "null")) return do_null;
    if (same(name, "write")) return do_write;
    if (same(name, "pingpong")) return do_pingpong;
    if (same(name, "bulk")) return do_bulk;
    wosix_exit(9);
}

static void empty_pipe(int left) {
    while (left > 0) {
        int count = wosix_read(ends[0], block, sizeof block);
        if (count <= 0) wosix_exit(8);
        left -= count;
    }
}

/// Time for `count` calls, without the time to empty the pipe.
static long long measure(measured what, int count) {
    long long total = 0;
    // A pipe holds 65536 bytes.
    int step = what == do_write ? 65536 : count;
    for (int done = 0; done < count; done += step) {
        int now_do = count - done < step ? count - done : step;
        long long begin = now();
        what(now_do);
        total += now() - begin;
        if (what == do_write) empty_pipe(now_do);
    }
    return total;
}

static int partner(const char *what) {
    char byte;
    if (same(what, "echo")) while (wosix_read(0, &byte, 1) == 1) wosix_write(1, &byte, 1);
    else while (wosix_read(0, block, sizeof block) > 0) {}
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 3 && same(argv[1], "partner")) return partner(argv[2]);
    null = wosix_openat(WOSIX_AT_FDCWD, "/dev/null", 9, WOSIX_O_WRONLY, 0);

    if (argc == 5 && same(argv[1], "member")) {
        // Says that it is ready, waits for the start, works, says that it is done.
        measured what = find(argv[2]);
        int count = to_number(argv[3]);
        wosix_pipe2(ends, WOSIX_O_CLOEXEC);
        measure(what, count / 4 + 1); // Warm up.
        char byte = 0;
        wosix_write(1, &byte, 1);
        wosix_read(0, &byte, 1);
        measure(what, count);
        wosix_write(1, &byte, 1);
        return 0;
    }

    if (argc == 5 && same(argv[1], "together")) {
        int programs = to_number(argv[2]);
        int go[2], done[2];
        char byte;
        wosix_pipe2(go, WOSIX_O_CLOEXEC);
        wosix_pipe2(done, WOSIX_O_CLOEXEC);
        char *args[] = {"bench", "member", argv[3], argv[4], "", 0};
        for (int i = 0; i < programs; i++) {
            if (start(args, go[0], done[1], 0) < 0) return 1;
        }
        for (int i = 0; i < programs; i++) wosix_read(done[0], &byte, 1);
        long long begin = now();
        for (int i = 0; i < programs; i++) wosix_write(go[1], &byte, 1);
        for (int i = 0; i < programs; i++) wosix_read(done[0], &byte, 1);
        long long time = now() - begin;
        for (int i = 0; i < programs; i++) wosix_wait(-1, 0, 0);
        say_time(time, to_number(argv[4]) * programs);
        say(1, "ns per call, all programs together\n");
        return 0;
    }

    if (argc != 4) return 9;
    measured what = find(argv[1]);
    int count = to_number(argv[2]), rounds = to_number(argv[3]);
    if (what == do_pingpong || what == do_bulk) {
        int there[2], back[2];
        wosix_pipe2(there, WOSIX_O_CLOEXEC);
        wosix_pipe2(back, WOSIX_O_CLOEXEC);
        char *args[] = {"bench", "partner", what == do_bulk ? "drain" : "echo", 0};
        if (start(args, there[0], back[1], 0) < 0) return 1;
        ends[0] = back[0];
        ends[1] = there[1];
    } else {
        wosix_pipe2(ends, 0);
    }
    // The browser first runs code as it is, and optimizes it while it runs.
    for (int i = 0; i < 5; i++) measure(what, count);
    for (int i = 0; i < rounds; i++) say_time(measure(what, count), count);
    say(1, "ns per call\n");
    return 0;
}
