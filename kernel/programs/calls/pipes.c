// Pipes: how much they hold, what a write does as a whole, packets, and their ends.
#include "linux.h"

static char data[1 << 17], buffer[1 << 17];
static i32 ends[2];

static i64 waiting(void) {
    i32 count = -1;
    i64 error = sys(NR_ioctl, ends[0], 0x541b, &count);
    return error < 0 ? error : count;
}

/// Fills the pipe in steps, and says how much fits.
static void fill(u64 step) {
    MUST(pipe2(ends, O_NONBLOCK));
    i64 total = 0, count, times = 0, last = 0;
    while ((count = write(ends[1], data, step)) > 0) total += count, times++, last = count;
    say("steps of %lld: %lld bytes in %lld writes, the last one %lld, then %s, %lld waiting, poll%s", step, total, times, last,
        result(count), waiting(), poll_now(ends[1], POLLOUT));
    close(ends[0]);
    close(ends[1]);
}

int main(int argc, char **argv) {
    if (argc > 1) {
        // The other processes.
        const char *role = argv[1];
        if (!strcmp(role, "write")) return (int)write(4, "from a child", 12) != 12;
        if (!strcmp(role, "break")) {
            close(3);
            // The parent closes its end too, but perhaps later.
            Pollfd item = {4, 0, 0};
            while (sys(NR_ppoll, &item, 1, 0, 0, 8) != 1) {}
            write(4, "x", 1);
            return 9;
        }
        if (!strcmp(role, "late")) {
            sleep_ms(100);
            close(3);
            return 0;
        }
        if (!strcmp(role, "fifo")) {
            i64 fd = open("fifo", O_WRONLY, 0);
            say("the child has it open: %s", result(write(fd, "hello", 5)));
            return 0;
        }
        if (!strcmp(role, "large")) {
            for (int i = 0; i < 26; i++) memset(data + i * 5000, 'a' + i, 5000);
            close(3);
            return write(4, data, 100000) != 100000;
        }
    }
    for (size_t i = 0; i < sizeof data; i++) data[i] = 'a' + i % 26;
    say("-- capacity");
    static const u64 steps[] = {1, 100, 1000, 4095, 4096, 4097, 5000, 8192, 10000, 65535, 65536, 65537, 100000};
    for (size_t i = 0; i < COUNT(steps); i++) fill(steps[i]);

    say("-- sizes");
    MUST(pipe2(ends, O_NONBLOCK));
    SHOW(fcntl(ends[0], F_GETPIPE_SZ, 0));
    static const i64 sizes[] = {1, 0, 4096, 4097, 10000, 65536, 100000, 1 << 20, (1 << 20) + 1, 1 << 21, -1, 1ll << 31, 0x80000001};
    for (size_t i = 0; i < COUNT(sizes); i++) {
        i64 value = fcntl(ends[1], F_SETPIPE_SZ, sizes[i]);
        say("F_SETPIPE_SZ %lld = %s, then %s", sizes[i], result(value), result(fcntl(ends[0], F_GETPIPE_SZ, 0)));
    }
    MUST(fcntl(ends[0], F_SETPIPE_SZ, 65536));
    SHOW(write(ends[1], data, 20000));
    SHOW(fcntl(ends[0], F_SETPIPE_SZ, 4096));
    SHOW(fcntl(ends[0], F_SETPIPE_SZ, 16384));
    SHOW(fcntl(ends[0], F_SETPIPE_SZ, 20480));
    SHOW(fcntl(ends[0], F_GETPIPE_SZ, 0));
    SHOW(write(ends[1], data, 20000));
    SHOW(waiting());
    close(ends[0]), close(ends[1]);

    say("-- small writes are whole");
    MUST(pipe2(ends, O_NONBLOCK));
    MUST(write(ends[1], data, 65536 - 100));
    SHOW(write(ends[1], data, 200));
    SHOW(write(ends[1], data, 100));
    SHOW(write(ends[1], data, 1));
    SHOW(read(ends[0], buffer, 50));
    SHOW(write(ends[1], data, 1));
    SHOW(read(ends[0], buffer, 4046));
    SHOW(write(ends[1], data, 4096));
    SHOW(write(ends[1], data, 1));
    SHOW(read(ends[0], buffer, 8192));
    SHOW(write(ends[1], data, 10000));
    SHOW(waiting());
    close(ends[0]), close(ends[1]);

    say("-- packets");
    MUST(pipe2(ends, O_DIRECT | O_NONBLOCK));
    SHOW(write(ends[1], "one", 3));
    SHOW(write(ends[1], "twotwo", 6));
    SHOW(write(ends[1], data, 5000));
    SHOW(waiting());
    SHOW(read(ends[0], buffer, 100));
    SHOW(read(ends[0], buffer, 2));
    SHOW(read(ends[0], buffer, 10000));
    SHOW(read(ends[0], buffer, 10000));
    SHOW(read(ends[0], buffer, 10000));
    SHOW(write(ends[1], data, 0));
    SHOW(read(ends[0], buffer, 10));
    int packets = 0;
    while (write(ends[1], "x", 1) == 1) packets++;
    say("%d packets", packets);
    close(ends[0]), close(ends[1]);

    say("-- ends");
    MUST(pipe2(ends, 0));
    SHOW(read(ends[1], buffer, 1));
    SHOW(write(ends[0], buffer, 1));
    SHOW(read(ends[0], buffer, 0));
    SHOW(write(ends[1], buffer, 0));
    say("poll:%s,%s", poll_now(ends[0], POLLIN | POLLOUT), poll_now(ends[1], POLLIN | POLLOUT));
    MUST(write(ends[1], "xyz", 3));
    say("poll:%s,%s", poll_now(ends[0], POLLIN | POLLOUT), poll_now(ends[1], POLLIN | POLLOUT));
    SHOW(close(ends[1]));
    say("poll:%s", poll_now(ends[0], POLLIN | POLLOUT));
    SHOW(read(ends[0], buffer, 10));
    say("poll:%s", poll_now(ends[0], POLLIN | POLLOUT));
    SHOW(read(ends[0], buffer, 10));
    close(ends[0]);
    MUST(pipe2(ends, 0));
    SHOW(write(ends[1], (void *)BAD, 5));
    MUST(write(ends[1], "xyz", 3));
    SHOW(read(ends[0], (void *)BAD, 5));
    SHOW(read(ends[0], buffer, 5));
    Iovec parts[2] = {IOV("ab", 2), IOV("cde", 3)};
    SHOW(sys(NR_writev, ends[1], parts, 2));
    parts[0] = IOV(buffer, 4), parts[1] = IOV(buffer + 10, 4);
    SHOW(sys(NR_readv, ends[0], parts, 2));
    say("%c%c%c%c %c", buffer[0], buffer[1], buffer[2], buffer[3], buffer[10]);
    close(ends[0]), close(ends[1]);

    say("-- processes");
    MUST(pipe2(ends, 0));
    i64 child = MUST(run("write", 0));
    SHOW(read(ends[0], buffer, 100));
    say("%s", outcome(child));
    close(ends[0]), close(ends[1]);
    MUST(pipe2(ends, 0));
    // Only the child has the other end.
    child = MUST(run("late", 0));
    close(ends[0]);
    SHOW(sys(NR_fcntl, ends[1], F_SETFL, O_NONBLOCK));
    i64 total = 0, count;
    while ((count = write(ends[1], data, 4096)) > 0) total += count;
    say("%lld, then %s", total, result(count));
    say("%s", outcome(child));
    close(ends[1]);
    MUST(pipe2(ends, 0));
    child = MUST(run("break", 0));
    close(ends[0]);
    say("%s", outcome(child));
    close(ends[1]);
    MUST(pipe2(ends, 0));
    child = MUST(run("large", 0));
    close(ends[1]);
    total = 0;
    bool is_right = true;
    while ((count = read(ends[0], buffer, 3333)) > 0) {
        for (i64 i = 0; i < count; i++) is_right &= buffer[i] == 'a' + (total + i) / 5000;
        total += count;
    }
    say("%lld bytes, %s, %s", total, is_right ? "in order" : "WRONG", outcome(child));
    close(ends[0]);

    say("-- with a name");
    MUST(sys(NR_mknodat, AT_FDCWD, "fifo", S_IFIFO | 0644, 0));
    SHOW(open("fifo", O_WRONLY | O_NONBLOCK, 0));
    i64 reader = SHOW(open("fifo", O_RDONLY | O_NONBLOCK, 0));
    say("poll:%s", poll_now(reader, POLLIN));
    SHOW(read(reader, buffer, 10));
    i64 writer = SHOW(open("fifo", O_WRONLY | O_NONBLOCK, 0));
    SHOW(read(reader, buffer, 10));
    SHOW(write(writer, "abc", 3));
    SHOW(close(writer));
    say("poll:%s", poll_now(reader, POLLIN));
    SHOW(read(reader, buffer, 10));
    SHOW(read(reader, buffer, 10));
    say("poll:%s", poll_now(reader, POLLIN));
    writer = SHOW(open("fifo", O_WRONLY, 0));
    say("poll:%s", poll_now(reader, POLLIN));
    SHOW(write(writer, "left", 4));
    SHOW(close(writer));
    SHOW(close(reader));
    i64 both = SHOW(open("fifo", O_RDWR, 0));
    say("poll:%s", poll_now(both, POLLIN | POLLOUT));
    SHOW(write(both, "self", 4));
    say("poll:%s", poll_now(both, POLLIN | POLLOUT));
    SHOW(read(both, buffer, 10));
    SHOW(lseek(both, 0, SEEK_CUR));
    Stat st;
    SHOW(fstat(both, &st));
    say("%o, size %lld", st.mode, st.size);
    close(both);
    child = MUST(run("fifo", 0));
    // Both go on at the same moment, so the child speaks first.
    reader = open("fifo", O_RDONLY, 0);
    say("%s", outcome(child));
    say("opened: %s", result(reader));
    SHOW(read(reader, buffer, 10));
    SHOW(read(reader, buffer, 10));
    close(reader);
    SHOW(sys(NR_truncate, "fifo", 0));
    // The name goes away, the pipe stays.
    both = MUST(open("fifo", O_RDWR, 0));
    SHOW(unlink("fifo"));
    SHOW(write(both, "x", 1));
    SHOW(read(both, buffer, 10));
    return 0;
}
