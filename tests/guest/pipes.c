// Pipes: partial reads, the end of the file, what happens without readers, capacity,
// waiting and not waiting, packets, and pipelines of processes. See also fifos.c.
#include "events.h"

enum { CAPACITY = 65536, PAGE = 4096 };

typedef struct { int from, to; } Pipe;

static Pipe new_pipe(int flags) {
    int ends[2] = {-1, -1};
    MUST(pipe2(ends, flags));
    return (Pipe){ends[0], ends[1]};
}

static void close_pipe(Pipe pipe) {
    close(pipe.from);
    close(pipe.to);
}

// Reads once, and shows the text.
static void show_read(int fd, size_t size) {
    char text[100];
    ssize_t got = read(fd, text, size);
    if (got == -1) say("read(%zu) = %s", size, error_name(errno));
    else say("read(%zu) = %zd <%.*s>", size, got, (int)got, text);
}

static char block[CAPACITY * 4];

TEST(partial_reads) {
    Pipe pipe = new_pipe(0);
    SHOW(write(pipe.to, "hello", 5));
    show_read(pipe.from, 3);
    show_read(pipe.from, 50);
    // One read can return what several writes brought.
    SHOW(write(pipe.to, "one ", 4));
    SHOW(write(pipe.to, "two", 3));
    show_read(pipe.from, 50);
    SHOW(write(pipe.to, "", 0));
    SHOW(read(pipe.from, block, 0));
    close_pipe(pipe);
}

TEST(end_of_the_file) {
    Pipe pipe = new_pipe(0);
    SHOW(write(pipe.to, "last", 4));
    SHOW(close(pipe.to));
    show_read(pipe.from, 50);
    show_read(pipe.from, 50);
    show_read(pipe.from, 50);
    close(pipe.from);
}

TEST(end_needs_all_writers_closed) {
    Pipe pipe = new_pipe(O_NONBLOCK);
    int copy = MUST(dup(pipe.to));
    close(pipe.to);
    say("with a second writer:");
    show_read(pipe.from, 1);
    close(copy);
    say("without:");
    show_read(pipe.from, 1);
    close(pipe.from);
}

static volatile sig_atomic_t signals;

static void count_signal(int) {
    signals++;
}

static void on_signal(int number, void (*handler)(int), int flags) {
    struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
    MUST(sigaction(number, &action, NULL));
}

TEST(no_reader) {
    Pipe pipe = new_pipe(0);
    close(pipe.from);
    on_signal(SIGPIPE, SIG_IGN, 0);
    say("ignored:");
    SHOW(write(pipe.to, "x", 1));
    SHOW(write(pipe.to, "", 0));

    on_signal(SIGPIPE, count_signal, 0);
    signals = 0;
    say("with a handler:");
    SHOW(write(pipe.to, "x", 1));
    say("signals: %d", signals);
    on_signal(SIGPIPE, SIG_DFL, 0);

    say("by default:");
    pid_t child = MUST(fork());
    if (child == 0) {
        write(pipe.to, "x", 1);
        _exit(1);
    }
    say("%s", outcome(child));
    close(pipe.to);
}

TEST(flags) {
    Pipe pipe = new_pipe(0);
    say("status %d %d, descriptor %d %d", fcntl(pipe.from, F_GETFL) & O_ACCMODE, fcntl(pipe.to, F_GETFL) & O_ACCMODE,
        fcntl(pipe.from, F_GETFD), fcntl(pipe.to, F_GETFD));
    say("the wrong ends:");
    SHOW(read(pipe.to, block, 1));
    SHOW(write(pipe.from, block, 1));
    close_pipe(pipe);

    pipe = new_pipe(O_NONBLOCK | O_CLOEXEC);
    say("non-blocking %d %d, close on exec %d %d", !!(fcntl(pipe.from, F_GETFL) & O_NONBLOCK),
        !!(fcntl(pipe.to, F_GETFL) & O_NONBLOCK), fcntl(pipe.from, F_GETFD), fcntl(pipe.to, F_GETFD));
    close_pipe(pipe);
    int ends[2];
    SHOW(pipe2(ends, O_APPEND));
}

static bool is_nonblocking(int fd) {
    return fcntl(fd, F_GETFL) & O_NONBLOCK;
}

TEST(who_shares_nonblocking) {
    // Each end has a setting of its own, and duplicates share it.
    Pipe pipe = new_pipe(0);
    int copy = MUST(dup(pipe.from)), on = 1, off = 0;
    set_nonblocking(pipe.from, true);
    say("reader %d, its duplicate %d, writer %d", is_nonblocking(pipe.from), is_nonblocking(copy), is_nonblocking(pipe.to));
    show_read(copy, 1);
    SHOW(ioctl(copy, FIONBIO, &off));
    say("reader %d, its duplicate %d, writer %d", is_nonblocking(pipe.from), is_nonblocking(copy), is_nonblocking(pipe.to));
    pid_t child = MUST(fork());
    if (child == 0) _exit(ioctl(pipe.from, FIONBIO, &on));
    say("a child changes it: %s", outcome(child));
    say("reader %d, its duplicate %d, writer %d", is_nonblocking(pipe.from), is_nonblocking(copy), is_nonblocking(pipe.to));
    close(copy);
    close_pipe(pipe);
}

TEST(not_a_file) {
    Pipe pipe = new_pipe(0);
    struct stat from, to;
    SHOW(fstat(pipe.from, &from));
    SHOW(fstat(pipe.to, &to));
    say("a pipe: %d, permissions %o, links %d, size %d", S_ISFIFO(from.st_mode), from.st_mode & 07777,
        (int)from.st_nlink, (int)from.st_size);
    say("both ends are the same file: %d", from.st_dev == to.st_dev && from.st_ino == to.st_ino);
    say("it belongs to this user: %d", from.st_uid == geteuid() && from.st_gid == getegid());
    SHOW(lseek(pipe.from, 0, SEEK_CUR));
    SHOW(pread(pipe.from, block, 1, 0));
    SHOW(pwrite(pipe.to, block, 1, 0));
    SHOW(ftruncate(pipe.to, 0));
    SHOW(fsync(pipe.to));
    SHOW(isatty(pipe.from));
    void *map = mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, pipe.from, 0);
    say("mmap: %s", map == MAP_FAILED ? error_name(errno) : "mapped");
    close_pipe(pipe);
}

TEST(bytes_in_it) {
    Pipe pipe = new_pipe(0);
    int bytes = -1;
    SHOW(ioctl(pipe.from, FIONREAD, &bytes));
    say("%d bytes", bytes);
    MUST(write(pipe.to, block, 5000));
    MUST(write(pipe.to, block, 100));
    SHOW(ioctl(pipe.from, FIONREAD, &bytes));
    say("%d bytes", bytes);
    MUST(read(pipe.from, block, 5050));
    SHOW(ioctl(pipe.to, FIONREAD, &bytes));
    say("%d bytes, asked at the other end", bytes);
    close_pipe(pipe);
}

TEST(full) {
    Pipe pipe = new_pipe(O_NONBLOCK);
    SHOW(fcntl(pipe.from, F_GETPIPE_SZ));
    show_read(pipe.from, 1);
    int writes = 0;
    while (write(pipe.to, block, PAGE) == PAGE) writes++;
    say("%d writes of %d bytes, then %s", writes, PAGE, error_name(errno));
    say("%s, %s", state(pipe.from), state(pipe.to));
    SHOW(write(pipe.to, "x", 1));
    // It is only writable again when a write of PIPE_BUF bytes would succeed.
    MUST(read(pipe.from, block, 1));
    say("after reading a byte: %s", state(pipe.to));
    MUST(read(pipe.from, block, PAGE - 1));
    say("after reading %d bytes: %s", PAGE, state(pipe.to));
    SHOW(write(pipe.to, block, PAGE));
    close_pipe(pipe);
}

TEST(small_writes_are_whole) {
    Pipe pipe = new_pipe(O_NONBLOCK);
    MUST(write(pipe.to, block, CAPACITY - PAGE));
    MUST(write(pipe.to, block, 100));
    say("%d bytes free", PAGE - 100);
    // Up to PIPE_BUF bytes are written at once or not at all.
    SHOW(write(pipe.to, block, PAGE));
    SHOW(write(pipe.to, block, PAGE - 99));
    SHOW(write(pipe.to, block, PAGE - 100));
    SHOW(write(pipe.to, block, 1));
    close_pipe(pipe);
}

TEST(large_writes_are_partial) {
    Pipe pipe = new_pipe(O_NONBLOCK);
    SHOW(write(pipe.to, block, CAPACITY + 1000));
    SHOW(write(pipe.to, block, CAPACITY + 1000));
    SHOW(read(pipe.from, block, 3 * PAGE));
    SHOW(write(pipe.to, block, 5 * PAGE));
    SHOW(read(pipe.from, block, sizeof block));
    SHOW(read(pipe.from, block, sizeof block));
    close_pipe(pipe);
}

TEST(resize) {
    Pipe pipe = new_pipe(O_NONBLOCK);
    SHOW(fcntl(pipe.to, F_SETPIPE_SZ, 1 << 20));
    SHOW(fcntl(pipe.from, F_GETPIPE_SZ));
    SHOW(write(pipe.to, block, sizeof block));
    SHOW(fcntl(pipe.to, F_SETPIPE_SZ, PAGE));
    // What does not fit in pages is rounded up.
    SHOW(fcntl(pipe.to, F_SETPIPE_SZ, sizeof block + 1));
    size_t total = 0;
    for (ssize_t got; (got = read(pipe.from, block, 50000)) > 0;) total += got;
    say("%zu bytes were still there", total);
    SHOW(fcntl(pipe.to, F_SETPIPE_SZ, 1));
    SHOW(write(pipe.to, block, 10000));
    SHOW(fcntl(pipe.to, F_SETPIPE_SZ, (1 << 20) + 1));
    int file = MUST(open("file", O_RDWR | O_CREAT, 0644));
    SHOW(fcntl(file, F_GETPIPE_SZ));
    close(file);
    unlink("file");
    close_pipe(pipe);
}

TEST(packets) {
    Pipe pipe = new_pipe(O_DIRECT | O_NONBLOCK);
    SHOW(write(pipe.to, "first", 5));
    SHOW(write(pipe.to, "second", 6));
    SHOW(write(pipe.to, "third", 5));
    int bytes = 0;
    SHOW(ioctl(pipe.from, FIONREAD, &bytes));
    say("%d bytes", bytes);
    show_read(pipe.from, 50);
    // What the reader has no room for is lost.
    show_read(pipe.from, 3);
    show_read(pipe.from, 50);
    show_read(pipe.from, 50);
    SHOW(write(pipe.to, block, PAGE + 1000));
    SHOW(read(pipe.from, block, sizeof block));
    SHOW(read(pipe.from, block, sizeof block));
    close_pipe(pipe);
}

TEST(vectors) {
    Pipe pipe = new_pipe(O_NONBLOCK);
    struct iovec out[] = {{"alpha", 5}, {"", 0}, {"beta", 4}, {"gamma", 5}};
    SHOW(writev(pipe.to, out, 4));
    char a[7] = "", b[50] = "";
    struct iovec in[] = {{a, 6}, {b, 49}};
    SHOW(readv(pipe.from, in, 2));
    say("<%s> <%s>", a, b);
    close_pipe(pipe);
}

TEST(opened_again_through_proc) {
    Pipe pipe = new_pipe(0);
    char path[64], link[64] = "";
    snprintf(path, sizeof path, "/proc/self/fd/%d", pipe.from);
    MUST(readlink(path, link, sizeof link - 1));
    say("%.6s", link);
    // The other end of the same pipe, although this path belongs to the end for reading.
    int writer = MUST(open(path, O_WRONLY));
    SHOW(write(writer, "through /proc", 13));
    close(pipe.to);
    show_read(pipe.from, 50);
    // Shells pass such paths to programs: diff <(a) <(b)
    snprintf(path, sizeof path, "/dev/fd/%d", pipe.from);
    int reader = MUST(open(path, O_RDONLY | O_NONBLOCK));
    show_read(reader, 50);
    SHOW(write(writer, "through /dev/fd", 15));
    close(writer);
    close(pipe.from);
    show_read(reader, 50);
    show_read(reader, 50);
    close(reader);
}

TEST(reader_waits) {
    Pipe pipe = new_pipe(0);
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(pipe.to);
        give(ready);
        show_read(pipe.from, 50);
        give(ready);
        show_read(pipe.from, 50);
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("writing");
    MUST(write(pipe.to, "wake up", 7));
    await(ready);
    until_asleep(child);
    say("closing");
    close(pipe.to);
    say("%s", outcome(child));
    close(pipe.from);
    close_gate(ready);
}

TEST(writer_waits) {
    Pipe pipe = new_pipe(0);
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(pipe.from);
        fill(block, sizeof block, 0);
        MUST(write(pipe.to, block, CAPACITY));
        give(ready);
        // Returns when everything is written, not earlier.
        ssize_t written = write(pipe.to, block + CAPACITY, 2 * CAPACITY + 10);
        say("written: %zd", written);
        _exit(0);
    }
    close(pipe.to);
    await(ready);
    until_asleep(child);
    say("reading");
    say("read: %zd", read_pattern(pipe.from, 1000));
    say("%s", outcome(child));
    close(pipe.from);
    close_gate(ready);
}

TEST(reader_leaves) {
    // A writer that waits learns that nobody will read any more.
    Pipe pipe = new_pipe(0);
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        close(pipe.from);
        on_signal(SIGPIPE, SIG_IGN, 0);
        MUST(write(pipe.to, block, CAPACITY));
        give(ready);
        SHOW(write(pipe.to, "x", 1));
        _exit(0);
    }
    close(pipe.to);
    await(ready);
    until_asleep(child);
    say("closing");
    close(pipe.from);
    say("%s", outcome(child));
    close_gate(ready);
}

// Sends a signal to its parent again and again, once the parent sleeps.
static pid_t start_nagging(void) {
    pid_t parent = getpid();
    pid_t child = MUST(fork());
    if (child == 0) {
        for (;;) {
            until_asleep(parent);
            kill(parent, SIGUSR1);
            sleep_ms(20);
        }
    }
    return child;
}

TEST(interrupted) {
    Pipe pipe = new_pipe(0);
    on_signal(SIGUSR1, count_signal, 0);
    signals = 0;
    pid_t child = start_nagging();
    ssize_t got = read(pipe.from, block, 1);
    say("read: %s, signals: %d", result(got), signals > 0);
    // A write that has already done something says how much.
    ssize_t written = write(pipe.to, block, CAPACITY + 5000);
    say("write: %s", result(written));
    written = write(pipe.to, block, 1);
    say("write: %s", result(written));
    kill(child, SIGKILL);
    say("%s", outcome(child));
    on_signal(SIGUSR1, SIG_DFL, 0);
    close_pipe(pipe);
}

static int write_at_signal = -1;

static void write_for_reader(int) {
    if (++signals == 3) write(write_at_signal, "after three signals", 19);
}

TEST(restarted) {
    Pipe pipe = new_pipe(0);
    write_at_signal = pipe.to;
    signals = 0;
    on_signal(SIGUSR1, write_for_reader, SA_RESTART);
    pid_t child = start_nagging();
    show_read(pipe.from, 50);
    kill(child, SIGKILL);
    say("%s", outcome(child));
    on_signal(SIGUSR1, SIG_DFL, 0);
    close_pipe(pipe);
}

TEST(large_transfer) {
    Pipe pipe = new_pipe(0);
    pid_t child = MUST(fork());
    if (child == 0) {
        close(pipe.from);
        _exit(write_pattern(pipe.to, 5000000, 10007) == 5000000 ? 0 : 1);
    }
    close(pipe.to);
    say("read %zd bytes", read_pattern(pipe.from, 7919));
    say("%s", outcome(child));
    close(pipe.from);
}

TEST(nonblocking_transfer) {
    // One process writes until it cannot, reads until it cannot, and so on.
    Pipe pipe = new_pipe(O_NONBLOCK);
    size_t written = 0, read_back = 0, total = 1000000;
    bool good = true;
    while (read_back < total && good) {
        ssize_t done;
        do {
            size_t length = total - written < 9000 ? total - written : 9000;
            fill(block, length, written);
            done = length ? write(pipe.to, block, length) : -1;
            if (done > 0) written += done;
        } while (done > 0);
        if (written < total && errno != EAGAIN) say("write: %s", error_name(errno));
        while ((done = read(pipe.from, block, 5000)) > 0) {
            good = good && is_filled(block, done, read_back);
            read_back += done;
        }
        if (errno != EAGAIN) say("read: %s", error_name(errno));
    }
    say("written %zu, read %zu, correct: %d", written, read_back, good);
    close_pipe(pipe);
}

TEST(pipeline) {
    // Three programs as in a shell: produce | add up lines | count
    Pipe first = new_pipe(0), second = new_pipe(0), last = new_pipe(0);
    pid_t children[3];
    children[0] = MUST(fork());
    if (children[0] == 0) {
        dup2(first.to, 1);
        close_pipe(first), close_pipe(second), close_pipe(last);
        for (int i = 1; i <= 2000; i++) say("%d", i);
        _exit(0);
    }
    children[1] = MUST(fork());
    if (children[1] == 0) {
        dup2(first.from, 0);
        dup2(second.to, 1);
        close_pipe(first), close_pipe(second), close_pipe(last);
        char line[100];
        long sum = 0;
        FILE *input = fdopen(0, "r");
        while (fgets(line, sizeof line, input)) say("%ld", sum += atol(line));
        _exit(0);
    }
    children[2] = MUST(fork());
    if (children[2] == 0) {
        dup2(second.from, 0);
        dup2(last.to, 1);
        close_pipe(first), close_pipe(second), close_pipe(last);
        char line[100] = "", before[100] = "";
        int lines = 0;
        FILE *input = fdopen(0, "r");
        while (fgets(line, sizeof line, input)) lines++, strcpy(before, line);
        say("%d lines, the last one is %ld", lines, atol(before));
        _exit(7);
    }
    close_pipe(first), close_pipe(second);
    close(last.to);
    char text[100] = "";
    MUST(read(last.from, text, sizeof text - 1));
    say("%.*s", (int)strcspn(text, "\n"), text);
    for (int i = 0; i < 3; i++) say("%s", outcome(children[i]));
    close(last.from);
}

TEST(many_writers) {
    // Writes of up to PIPE_BUF bytes from several processes never mix.
    enum { WRITERS = 6, RECORDS = 300 };
    struct { int writer, number; char text[192]; } record;
    Pipe pipe = new_pipe(0);
    pid_t children[WRITERS];
    for (int writer = 0; writer < WRITERS; writer++) {
        children[writer] = MUST(fork());
        if (children[writer]) continue;
        close(pipe.from);
        record.writer = writer;
        memset(record.text, 'a' + writer, sizeof record.text);
        for (int i = 0; i < RECORDS; i++) {
            record.number = i;
            if (write(pipe.to, &record, sizeof record) != sizeof record) _exit(1);
        }
        _exit(0);
    }
    close(pipe.to);
    int next[WRITERS] = {0}, torn = 0, wrong_order = 0;
    size_t filled = 0;
    for (;;) {
        ssize_t got = read(pipe.from, (char *)&record + filled, sizeof record - filled);
        if (got <= 0) break;
        filled += got;
        if (filled < sizeof record) continue;
        filled = 0;
        if (record.writer < 0 || record.writer >= WRITERS) { torn++; continue; }
        for (int i = 0; i < COUNT(record.text); i++) torn += record.text[i] != 'a' + record.writer;
        wrong_order += record.number != next[record.writer]++;
    }
    for (int i = 0; i < WRITERS; i++) say("writer %d: %d records, %s", i, next[i], outcome(children[i]));
    say("torn: %d, in the wrong order: %d, left over: %zu", torn, wrong_order, filled);
    close(pipe.from);
}
