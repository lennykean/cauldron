// Checks what each call does, including when it fails. Runs as process 1 and
// starts itself with other arguments where it needs a second process.
#include "rt.h"

static int failures;

static void check(const char *what, long long got, long long expected) {
    if (got == expected) return;
    failures++;
    say(1, "FAILED ");
    say(1, what);
    say(1, ": got ");
    say_number(1, got);
    say(1, ", expected ");
    say_number(1, expected);
    say(1, "\n");
}
#define CHECK(call, expected) check(#call, call, expected)

static int open(const char *path, uint32_t flags) {
    return wosix_openat(WOSIX_AT_FDCWD, path, length(path), flags, 0644);
}

/// Starts this program as a child with one or two arguments.
static int child(char *what, char *more) {
    char *args[] = {"calls", what, more, 0};
    int pid = start(args, 0, 1, 0);
    if (pid <= 0) check("spawn", pid, 1);
    return pid;
}

static int status_of(int pid) {
    int status = -1;
    int ended = wosix_wait(pid, &status, 0);
    if (ended != pid) check("wait", ended, pid);
    return status;
}

static char *const OUTSIDE = (char *)0xfffffff0;
enum { EXITED = 256 };

static void test_files(void) {
    char text[16] = {};
    CHECK(open("/nope", WOSIX_O_RDONLY), -WOSIX_ENOENT);
    CHECK(open("/nope/file", WOSIX_O_CREAT | WOSIX_O_WRONLY), -WOSIX_ENOENT);
    CHECK(open("", WOSIX_O_RDONLY), -WOSIX_ENOENT);
    CHECK(wosix_openat(WOSIX_AT_FDCWD, OUTSIDE, 100, 0, 0), -WOSIX_EFAULT);
    CHECK(wosix_openat(WOSIX_AT_FDCWD, "/tmp", 5000, 0, 0), -WOSIX_ENAMETOOLONG);

    int fd = open("/tmp/file", WOSIX_O_CREAT | WOSIX_O_EXCL | WOSIX_O_RDWR);
    CHECK(fd, 3);
    CHECK(open("/tmp/file", WOSIX_O_CREAT | WOSIX_O_EXCL | WOSIX_O_RDWR), -WOSIX_EEXIST);
    CHECK(wosix_write(fd, "hello", 5), 5);
    CHECK(wosix_read(fd, text, 5), 0); // The position is at the end.

    int second = open("/tmp/../tmp/./file", WOSIX_O_RDONLY);
    CHECK(wosix_read(second, text, 2), 2);
    CHECK(wosix_read(second, text + 2, 10), 3);
    CHECK(same(text, "hello"), true);
    CHECK(wosix_write(second, "x", 1), -WOSIX_EBADF);
    CHECK(wosix_close(second), 0);
    CHECK(wosix_close(second), -WOSIX_EBADF);

    second = open("/tmp/file", WOSIX_O_WRONLY | WOSIX_O_APPEND);
    CHECK(wosix_read(second, text, 1), -WOSIX_EBADF);
    CHECK(wosix_write(second, "!", 1), 1);
    CHECK(wosix_read(fd, text, 10), 1);
    CHECK(text[0], '!');
    wosix_close(second);

    CHECK(wosix_close(open("/tmp/file", WOSIX_O_WRONLY | WOSIX_O_TRUNC)), 0);
    second = open("/tmp/file", WOSIX_O_RDONLY);
    CHECK(wosix_read(second, text, 10), 0);
    wosix_close(second);
    wosix_close(fd);

    // Directories
    CHECK(open("/tmp", WOSIX_O_WRONLY), -WOSIX_EISDIR);
    CHECK(open("/tmp/file/more", WOSIX_O_RDONLY), -WOSIX_ENOTDIR);
    CHECK(open("/tmp/file", WOSIX_O_DIRECTORY), -WOSIX_ENOTDIR);
    CHECK(open("/tmp/file/", WOSIX_O_RDONLY), -WOSIX_ENOTDIR);
    int directory = open("/tmp", WOSIX_O_RDONLY | WOSIX_O_DIRECTORY);
    CHECK(directory, 3);
    CHECK(wosix_read(directory, text, 1), -WOSIX_EISDIR);
    fd = wosix_openat(directory, "file", 4, WOSIX_O_RDONLY, 0);
    CHECK(fd, 4);
    CHECK(wosix_openat(fd, "file", 4, WOSIX_O_RDONLY, 0), -WOSIX_ENOTDIR);
    CHECK(wosix_openat(99, "file", 4, WOSIX_O_RDONLY, 0), -WOSIX_EBADF);
    wosix_close(fd);
    wosix_close(directory);

    // Devices
    fd = open("/dev/null", WOSIX_O_RDWR);
    CHECK(wosix_write(fd, "abc", 3), 3);
    CHECK(wosix_read(fd, text, 3), 0);
    wosix_close(fd);
    fd = open("/dev/zero", WOSIX_O_RDONLY);
    CHECK(wosix_read(fd, text, 16), 16);
    CHECK(text[0], 0);
    wosix_close(fd);

    // A file of many pages, written and read in odd sizes.
    enum { SIZE = 1000003 };
    unsigned char *big = take(SIZE), *back = take(SIZE);
    for (int i = 0; i < SIZE; i++) big[i] = i * 7 + (i >> 8);
    fd = open("/tmp/big", WOSIX_O_CREAT | WOSIX_O_RDWR);
    for (int at = 0; at < SIZE;) {
        int count = SIZE - at < 7777 ? SIZE - at : 7777;
        CHECK(wosix_write(fd, big + at, count), count);
        at += count;
    }
    wosix_close(fd);
    fd = open("/tmp/big", WOSIX_O_RDONLY);
    int total = 0, count;
    while ((count = wosix_read(fd, back + total, 12345)) > 0) total += count;
    CHECK(total, SIZE);
    int wrong = 0;
    for (int i = 0; i < SIZE; i++) wrong += big[i] != back[i];
    CHECK(wrong, 0);
    wosix_close(fd);
}

static void test_fifos(void) {
    const char path[] = "/tmp/fifo";
    CHECK(wosix_mknodat(WOSIX_AT_FDCWD, path, 9, WOSIX_S_IFIFO | 0600, 0), 0);
    CHECK(wosix_mknodat(WOSIX_AT_FDCWD, path, 9, WOSIX_S_IFIFO | 0600, 0), -WOSIX_EEXIST);
    CHECK(wosix_mknodat(WOSIX_AT_FDCWD, "/tmp/new", 8, WOSIX_S_IFDIR | 0600, 0), -WOSIX_EPERM);
    CHECK(wosix_mknodat(WOSIX_AT_FDCWD, "/nope/fifo", 10, WOSIX_S_IFIFO | 0600, 0), -WOSIX_ENOENT);
    CHECK(wosix_mknodat(WOSIX_AT_FDCWD, OUTSIDE, 9, WOSIX_S_IFIFO | 0600, 0), -WOSIX_EFAULT);
    struct wosix_stat about;
    CHECK(wosix_fstatat(WOSIX_AT_FDCWD, path, 9, &about, 0), 0);
    CHECK(about.mode, WOSIX_S_IFIFO | 0600);

    // Has both ends, so it does not wait for another process.
    int fifo = open(path, WOSIX_O_RDWR);
    char text[4] = {};
    CHECK(wosix_write(fifo, "abc", 3), 3);
    CHECK(wosix_read(fifo, text, 3), 3);
    CHECK(same(text, "abc"), true);
    wosix_close(fifo);
    CHECK(wosix_unlinkat(WOSIX_AT_FDCWD, path, 9, 0), 0);
}

static void test_storage(void) {
    struct wosix_statvfs storage, again;
    CHECK(wosix_statvfsat(WOSIX_AT_FDCWD, "/tmp", 4, &storage, 0), 0);
    CHECK(storage.available > 0 && storage.available <= storage.blocks, true);
    CHECK(storage.longest_name, 255);
    int directory = open("/tmp", WOSIX_O_RDONLY | WOSIX_O_DIRECTORY);
    CHECK(wosix_statvfsat(directory, "", 0, &again, WOSIX_AT_EMPTY_PATH), 0);
    CHECK(again.id, storage.id);
    wosix_close(directory);
    CHECK(wosix_statvfsat(directory, "", 0, &again, WOSIX_AT_EMPTY_PATH), -WOSIX_EBADF);
    CHECK(wosix_statvfsat(WOSIX_AT_FDCWD, "", 0, &again, 0), -WOSIX_ENOENT);
    CHECK(wosix_statvfsat(WOSIX_AT_FDCWD, "/tmp", 4, &again, WOSIX_AT_SYMLINK_NOFOLLOW), -WOSIX_EINVAL);
    CHECK(wosix_statvfsat(WOSIX_AT_FDCWD, "/tmp", 4, (void *)OUTSIDE, 0), -WOSIX_EFAULT);
}

static void test_pipes(void) {
    char text[16] = {};
    int ends[2];
    CHECK(wosix_pipe2(ends, 12345), -WOSIX_EINVAL);
    CHECK(wosix_pipe2((int *)OUTSIDE, 0), 0 - WOSIX_EFAULT);
    CHECK(wosix_pipe2(ends, WOSIX_O_NONBLOCK), 0);
    CHECK(ends[0], 3); // The failed calls left nothing open.
    CHECK(ends[1], 4);
    CHECK(wosix_read(ends[0], text, 1), -WOSIX_EAGAIN);
    CHECK(wosix_read(ends[1], text, 1), -WOSIX_EBADF);
    CHECK(wosix_write(ends[0], text, 1), -WOSIX_EBADF);
    CHECK(wosix_write(ends[1], "abc", 3), 3);
    CHECK(wosix_read(ends[0], text, 0), 0);
    CHECK(wosix_write(ends[1], OUTSIDE, 8), -WOSIX_EFAULT);
    CHECK(wosix_write(ends[1], OUTSIDE, 100), -WOSIX_EFAULT);
    CHECK(wosix_read(ends[0], OUTSIDE, 100), -WOSIX_EFAULT);
    CHECK(wosix_read(ends[0], text, 16), 3); // The failed read did not lose them.
    CHECK(same(text, "abc"), true);

    // A pipe holds 65536 bytes, in 16 pages. Small writes are never split, large
    // ones are.
    static char block[70000];
    CHECK(wosix_write(ends[1], block, sizeof block), 65536);
    CHECK(wosix_write(ends[1], block, 1), -WOSIX_EAGAIN);
    CHECK(wosix_read(ends[0], block, 4095), 4095);
    CHECK(wosix_write(ends[1], block, 1), -WOSIX_EAGAIN); // No page is empty yet.
    CHECK(wosix_read(ends[0], block, 1), 1);
    CHECK(wosix_write(ends[1], block, 4096), 4096);
    CHECK(wosix_read(ends[0], block, sizeof block), 65536);

    CHECK(wosix_write(ends[1], "z", 1), 1);
    wosix_close(ends[1]);
    CHECK(wosix_read(ends[0], text, 16), 1);
    CHECK(wosix_read(ends[0], text, 16), 0); // Nobody can write any more.
    wosix_close(ends[0]);

    wosix_pipe2(ends, 0);
    wosix_close(ends[0]);
    CHECK(wosix_write(ends[1], "z", 1), -WOSIX_EPIPE); // SIGPIPE spares process 1.
    wosix_close(ends[1]);
    CHECK(status_of(child("broken-pipe", 0)), WOSIX_SIGPIPE);
}

static void test_dup3(void) {
    char text[4] = {};
    int ends[2];
    wosix_pipe2(ends, 0);
    CHECK(wosix_dup3(ends[1], ends[1], 0), -WOSIX_EINVAL);
    CHECK(wosix_dup3(50, 51, 0), -WOSIX_EBADF);
    CHECK(wosix_dup3(ends[1], 100000, 0), -WOSIX_EBADF);
    CHECK(wosix_dup3(ends[1], 20, 1), -WOSIX_EINVAL);
    CHECK(wosix_dup3(ends[1], 20, 0), 20);
    wosix_close(ends[1]);
    CHECK(wosix_write(20, "dup", 3), 3);
    CHECK(wosix_read(ends[0], text, 4), 3);
    CHECK(wosix_dup3(ends[0], 20, 0), 20); // Closes the last writing end.
    CHECK(wosix_read(20, text, 4), 0);
    wosix_close(20);
    wosix_close(ends[0]);

    // Number 30 stays open in a new program, and number 31 does not.
    int fd = open("/dev/null", WOSIX_O_WRONLY);
    wosix_dup3(fd, 30, 0);
    wosix_dup3(fd, 31, WOSIX_O_CLOEXEC);
    CHECK(status_of(child("is-open", "30")), 1 * EXITED);
    CHECK(status_of(child("is-open", "31")), 0);
    wosix_close(fd);
    wosix_close(30);
    wosix_close(31);
}

static void test_processes(void) {
    int status = -1;
    CHECK(wosix_getpid(), 1);
    CHECK(wosix_wait(-1, &status, 0), -WOSIX_ECHILD);
    CHECK(status_of(child("exit", "42")), 42 * EXITED);
    CHECK(status_of(child("exit", "256")), 0); // Only 8 bits.

    char *nope[] = {"nope", 0};
    CHECK(start(nope, 0, 1, 0), -WOSIX_ENOENT);
    int fd = wosix_openat(WOSIX_AT_FDCWD, "/tmp/text", 9, WOSIX_O_CREAT | WOSIX_O_WRONLY, 0755);
    say(fd, "just text");
    char *text[] = {"/tmp/text", 0};
    CHECK(start(text, 0, 1, 0), -WOSIX_ETXTBSY); // It is still open for writing.
    wosix_close(fd);
    CHECK(start(text, 0, 1, 0), -WOSIX_ENOEXEC);
    char *plain[] = {"/tmp/file", 0};
    CHECK(start(plain, 0, 1, 0), -WOSIX_EACCES);
    CHECK(start(plain, 77, 1, 0), -WOSIX_EBADF); // The actions come first.
    // It looks like a program, but it is not one. That only turns out later.
    fd = wosix_openat(WOSIX_AT_FDCWD, "/tmp/broken", 11, WOSIX_O_CREAT | WOSIX_O_WRONLY, 0755);
    wosix_write(fd, "\0asm\1\0\0\0garbage", 15);
    wosix_close(fd);
    char *broken[] = {"/tmp/broken", 0};
    CHECK(status_of(start(broken, 0, 1, 0)), 127 * EXITED);

    // Options from a newer program: fine, unless they ask for something.
    struct {
        struct wosix_spawn_options options;
        int extra;
    } newer = {.options = {.path = {"/bin/echo", 9}}};
    CHECK(wosix_spawn(&newer.options, 39), -WOSIX_EINVAL);
    newer.extra = 1;
    CHECK(wosix_spawn(&newer.options, sizeof newer), -WOSIX_EINVAL);
    newer.extra = 0;
    newer.options.flags = 0x8000;
    CHECK(wosix_spawn(&newer.options, sizeof newer), -WOSIX_EINVAL);
    newer.options.flags = 0;
    struct wosix_spawn_action to_file = {
        .kind = WOSIX_SPAWN_OPEN,
        .fd = 1,
        .flags = WOSIX_O_CREAT | WOSIX_O_WRONLY,
        .mode = 0644,
        .path = {"/tmp/output", 11},
    };
    newer.options.actions = &to_file;
    newer.options.actions_count = 1;
    int pid = wosix_spawn(&newer.options, sizeof newer);
    CHECK(status_of(pid), 0);
    fd = open("/tmp/output", WOSIX_O_RDONLY);
    char output[4] = {};
    CHECK(wosix_read(fd, output, 4), 1);
    CHECK(output[0], '\n');
    wosix_close(fd);
    to_file.fd = 5;
    to_file.kind = WOSIX_SPAWN_CLOSE;
    CHECK(wosix_spawn(&newer.options, sizeof newer), -WOSIX_EBADF);

    // Waiting for one of several children.
    int first = child("exit", "1"), second = child("exit", "2");
    CHECK(status_of(second), 2 * EXITED);
    CHECK(wosix_wait(first, (int *)OUTSIDE, 0), -WOSIX_EFAULT);
    CHECK(status_of(first), 1 * EXITED); // The bad pointer did not lose it.
    CHECK(wosix_wait(first, 0, 0), -WOSIX_ECHILD);
    int waiting = child("read", 0);
    CHECK(wosix_wait(-1, 0, WOSIX_WNOHANG), 0);
    CHECK(wosix_wait(0, 0, WOSIX_WNOHANG), 0);
    CHECK(wosix_kill(waiting, WOSIX_SIGTERM), 0);
    CHECK(wosix_wait(waiting, 0, 0), waiting);

    // Process 1 inherits the children of a process that ends.
    CHECK(status_of(child("orphan", 0)), 0);
    CHECK(wosix_wait(-1, &status, 0) > 0, true);
    CHECK(status, 7 * EXITED);

    // Also if several of them have ended already. We are asleep when that happens.
    for (int round = 0; round < 20; round++) {
        child("two-ended-orphans", 0);
        for (int i = 0; i < 3; i++) CHECK(wosix_wait(-1, &status, 0) > 0, true);
        CHECK(wosix_wait(-1, &status, 0), -WOSIX_ECHILD);
    }
}

static void test_signals(void) {
    CHECK(wosix_kill(99999, 0), -WOSIX_ESRCH);
    CHECK(wosix_kill(1, 0), 0);
    CHECK(wosix_kill(1, 99), -WOSIX_EINVAL);
    CHECK(wosix_kill(1, -1), -WOSIX_EINVAL);
    CHECK(wosix_kill(1, WOSIX_SIGKILL), 0); // Has no effect on process 1.

    int waiting = child("read", 0);
    CHECK(wosix_kill(waiting, 0), 0);
    CHECK(wosix_kill(waiting, WOSIX_SIGCHLD), 0); // Ignored
    CHECK(wosix_kill(waiting, WOSIX_SIGHUP), 0);
    CHECK(status_of(waiting), WOSIX_SIGHUP);
    CHECK(wosix_kill(waiting, 0), -WOSIX_ESRCH);

    int busy = child("spin", 0);
    CHECK(wosix_kill(busy, WOSIX_SIGKILL), 0);
    CHECK(status_of(busy), WOSIX_SIGKILL);

    // A process group
    char *args[] = {"calls", "spin", 0};
    int first = start(args, 0, 1, WOSIX_SPAWN_SETPGROUP);
    struct wosix_string strings[] = {{"calls", 5}, {"read", 4}};
    struct wosix_spawn_options options = {
        .path = {"/bin/calls", 10}, .args = strings, .args_count = 2,
        .flags = WOSIX_SPAWN_SETPGROUP, .group = first,
    };
    int second = wosix_spawn(&options, sizeof options);
    options.group = 4000000;
    CHECK(wosix_spawn(&options, sizeof options), -WOSIX_EPERM);
    CHECK(wosix_wait(0, 0, 0), -WOSIX_ECHILD); // Nobody else is in our group.
    CHECK(wosix_kill(-first, WOSIX_SIGINT), 0);
    int status = 0;
    int ended = wosix_wait(-first, &status, 0);
    CHECK(ended == first || ended == second, true);
    CHECK(status, WOSIX_SIGINT);
    CHECK(wosix_wait(-first, &status, 0), first + second - ended);
    CHECK(wosix_kill(-first, WOSIX_SIGINT), -WOSIX_ESRCH);

    // Everybody but process 1
    first = child("spin", 0);
    second = child("read", 0);
    CHECK(wosix_kill(-1, WOSIX_SIGTERM), 0);
    CHECK(status_of(first), WOSIX_SIGTERM);
    CHECK(status_of(second), WOSIX_SIGTERM);
    CHECK(wosix_kill(-1, WOSIX_SIGTERM), -WOSIX_ESRCH);

    // Things a program can do wrong
    CHECK(status_of(child("trap", 0)), WOSIX_SIGILL);
    CHECK(status_of(child("bad-address", 0)), WOSIX_SIGSEGV);
    CHECK(status_of(child("divide", "0")), WOSIX_SIGFPE);
    CHECK(status_of(child("recurse", 0)), WOSIX_SIGSEGV);
}

static void test_alarm(void) {
    const long long ms = 1000000;
    CHECK(wosix_alarm(-1, 0), -WOSIX_EINVAL);
    CHECK(wosix_alarm(0, 0), 0);
    CHECK(wosix_alarm(5000 * ms, 0), 0);
    long long left = wosix_alarm(0, 0);
    CHECK(left > 0 && left <= 5000 * ms, true);
    CHECK(status_of(child("alarm", 0)), WOSIX_SIGALRM);
}

static void test_rest(int argc, char **argv) {
    CHECK(argc, 3);
    CHECK(same(argv[1], "all"), true);
    CHECK(same(argv[2], "with spaces, and ü"), true);
    int size = wosix_getargs(0, 0);
    char *block = take(size);
    CHECK(wosix_getargs(block, size - 1), size);
    CHECK(wosix_getargs(OUTSIDE, size), -WOSIX_EFAULT);
    CHECK(wosix_getargs(block, size), size);
    CHECK(((struct wosix_args_header *)block)->env_count, 2);
    CHECK(same(block + size - 13, "HOME=/home/me"), false);
    CHECK(same(block + size - 14, "HOME=/home/me"), true);

    struct wosix_timespec time;
    CHECK(wosix_clock_gettime(7, &time), -WOSIX_EINVAL);
    CHECK(wosix_clock_gettime(WOSIX_CLOCK_REALTIME, (void *)OUTSIDE), -WOSIX_EFAULT);
    CHECK(wosix_clock_gettime(WOSIX_CLOCK_REALTIME, &time), 0);
    CHECK(time.sec > 1700000000, true);
    long long before = now();
    CHECK(now() >= before, true);

    // Using up all numbers of open files must not lose any.
    int ends[2], pipes = 0;
    while (wosix_pipe2(ends, 0) == 0) pipes++;
    CHECK(wosix_pipe2(ends, 0), -WOSIX_EMFILE);
    CHECK(pipes, (1024 - 3) / 2);
    for (int fd = 3; fd < 1024; fd++) wosix_close(fd);
    CHECK(wosix_pipe2(ends, 0), 0);
    CHECK(ends[1], 4);
    wosix_close(3);
    wosix_close(4);
}

static volatile int sink;

[[gnu::noinline]] static int recurse(int depth) {
    if (depth == 1 << 30) return 0; // It breaks long before that.
    volatile char space[64];
    space[depth % 64] = depth;
    return recurse(depth + 1) + space[depth % 64];
}

static int be_child(const char *what, const char *more) {
    if (same(what, "exit")) return to_number(more);
    if (same(what, "is-open")) return wosix_write(to_number(more), "x", 1) == 1;
    if (same(what, "spin")) for (;;) sink++;
    if (same(what, "trap")) __builtin_trap();
    if (same(what, "bad-address")) return *(volatile int *)OUTSIDE;
    if (same(what, "divide")) return 1000 / (int)to_number(more);
    if (same(what, "recurse")) return recurse(0);
    int ends[2];
    wosix_pipe2(ends, 0);
    if (same(what, "alarm")) wosix_alarm(20000000, 0);
    if (same(what, "read") || same(what, "alarm")) return wosix_read(ends[0], &ends, 1); // Waits forever.
    if (same(what, "broken-pipe")) {
        wosix_close(ends[0]);
        return wosix_write(ends[1], "x", 1);
    }
    if (same(what, "orphan")) return child("exit", "7") <= 0;
    if (same(what, "two-ended-orphans")) {
        child("exit", "0");
        child("exit", "0");
        // This ends when both have closed the pipe, which is when they end.
        wosix_close(ends[1]);
        wosix_read(ends[0], &ends, 1);
        for (int i = 0; i < 100000; i++) sink++;
        return 0;
    }
    return 99;
}

int main(int argc, char **argv) {
    if (wosix_getpid() != 1) return be_child(argv[1], argv[2]);
    test_files();
    test_fifos();
    test_storage();
    test_alarm();
    test_pipes();
    test_dup3();
    test_processes();
    test_signals();
    test_rest(argc, argv);
    say(1, failures ? "some checks failed\n" : "all checks passed\n");
    return failures != 0;
}
