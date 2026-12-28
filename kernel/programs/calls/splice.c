// Calls that move data without the program seeing it: sendfile, copy_file_range,
// splice, tee and vmsplice.
#include "linux.h"

static char data[200000], buffer[200000];
static i32 ends[2], others[2];
static i64 from, to, folder;

static void check(const char *what, i64 fd, i64 size) {
    memset(buffer, 0, sizeof buffer);
    i64 count = sys(NR_pread64, fd, buffer, sizeof buffer, 0);
    Stat st;
    fstat(fd, &st);
    u64 sum = 0;
    for (i64 i = 0; i < count; i++) sum = sum * 31 + (u8)buffer[i];
    say("  %s: size %lld, sum %llx, position %s", what, st.size, sum, result(lseek(fd, 0, SEEK_CUR)));
    if (size >= 0 && st.size != size) say("  WRONG SIZE");
}

static void reset(void) {
    sys(NR_ftruncate, to, 0);
    lseek(from, 0, SEEK_SET), lseek(to, 0, SEEK_SET);
}

int main(int, char **) {
    for (size_t i = 0; i < sizeof data; i++) data[i] = (char)(i * 7 + i / 256);
    from = MUST(open("from", O_RDWR | O_CREAT, 0644)), to = MUST(open("to", O_RDWR | O_CREAT, 0644));
    folder = MUST(open(".", O_RDONLY, 0));
    i64 reader = MUST(open("from", O_RDONLY, 0)), writer = MUST(open("to", O_WRONLY, 0));
    i64 append = MUST(open("to", O_WRONLY | O_APPEND, 0));
    MUST(write(from, data, sizeof data));
    MUST(pipe2(ends, O_NONBLOCK));
    MUST(pipe2(others, O_NONBLOCK));
    i64 at, at2;

    say("-- sendfile");
    reset();
    SHOW(sys(NR_sendfile, to, from, 0, 5000));
    check("to", to, 5000);
    at = 100;
    SHOW(sys(NR_sendfile, to, from, &at, 1000));
    say("  at %lld", at);
    check("to", to, 6000);
    check("from", from, -1);
    at = 199990;
    SHOW(sys(NR_sendfile, to, from, &at, 1000));
    SHOW(sys(NR_sendfile, to, from, &at, 1000));
    say("  at %lld", at);
    at = -1;
    SHOW(sys(NR_sendfile, to, from, &at, 1000));
    SHOW(sys(NR_sendfile, to, from, BAD, 1000));
    SHOW(sys(NR_sendfile, to, from, 0, 0));
    SHOW(sys(NR_sendfile, to, from, 0, -1));
    SHOW(sys(NR_sendfile, reader, from, 0, 10));
    SHOW(sys(NR_sendfile, to, writer, 0, 10));
    SHOW(sys(NR_sendfile, 99, from, 0, 10));
    SHOW(sys(NR_sendfile, to, 99, 0, 10));
    SHOW(sys(NR_sendfile, folder, from, 0, 10));
    SHOW(sys(NR_sendfile, to, folder, 0, 10));
    lseek(from, 0, SEEK_SET);
    SHOW(sys(NR_sendfile, append, from, 0, 10));
    SHOW(sys(NR_sendfile, ends[1], from, 0, 100000));
    SHOW(sys(NR_sendfile, ends[1], from, 0, 100000));
    SHOW(sys(NR_sendfile, to, ends[0], 0, 100));
    at = 0;
    SHOW(sys(NR_sendfile, to, ends[0], &at, 100));
    SHOW(read(ends[0], buffer, sizeof buffer));
    // However much there is, one call moves at most 2 GB.
    i64 large = MUST(open("large", O_RDWR | O_CREAT, 0644)), nothing = MUST(open("/dev/null", O_WRONLY, 0));
    MUST(sys(NR_ftruncate, large, 8ll << 30));
    at = 0;
    SHOW(sys(NR_sendfile, nothing, large, &at, 1ll << 40));
    say("  at %lld", at);

    say("-- copy_file_range");
    reset();
    SHOW(sys(NR_copy_file_range, from, 0, to, 0, 70000, 0));
    check("to", to, 70000);
    check("from", from, -1);
    at = 10, at2 = 100000;
    SHOW(sys(NR_copy_file_range, from, &at, to, &at2, 300000, 0));
    say("  at %lld and %lld", at, at2);
    check("to", to, -1);
    SHOW(sys(NR_copy_file_range, from, &at, to, &at2, 300000, 0));
    at = 1000000;
    SHOW(sys(NR_copy_file_range, from, &at, to, 0, 10, 0));
    at = -1;
    SHOW(sys(NR_copy_file_range, from, &at, to, 0, 10, 0));
    at = 0, at2 = -1;
    SHOW(sys(NR_copy_file_range, from, &at, to, &at2, 10, 0));
    SHOW(sys(NR_copy_file_range, from, BAD, to, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, from, 0, to, BAD, 10, 0));
    SHOW(sys(NR_copy_file_range, from, 0, to, 0, 10, 1));
    SHOW(sys(NR_copy_file_range, from, 0, to, 0, 0, 0));
    SHOW(sys(NR_copy_file_range, writer, 0, to, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, from, 0, reader, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, from, 0, append, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, folder, 0, to, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, from, 0, folder, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, ends[0], 0, to, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, from, 0, ends[1], 0, 10, 0));
    SHOW(sys(NR_copy_file_range, 99, 0, to, 0, 10, 0));
    SHOW(sys(NR_copy_file_range, from, 0, 99, 0, 10, 0));
    at = 0, at2 = 100;
    SHOW(sys(NR_copy_file_range, from, &at, from, &at2, 100, 0));
    at = 0, at2 = 99;
    SHOW(sys(NR_copy_file_range, from, &at, from, &at2, 100, 0));
    at = 0, at2 = 0;
    SHOW(sys(NR_copy_file_range, from, &at, from, &at2, 100, 0));
    i64 memory = MUST(sys(NR_memfd_create, "m", 0));
    at = 0;
    SHOW(sys(NR_copy_file_range, from, &at, memory, 0, 100, 0));

    say("-- splice");
    reset();
    SHOW(sys(NR_splice, from, 0, ends[1], 0, 10000, 0));
    SHOW(sys(NR_splice, ends[0], 0, to, 0, 4000, 0));
    SHOW(sys(NR_splice, ends[0], 0, to, 0, 100000, 0));
    SHOW(sys(NR_splice, ends[0], 0, to, 0, 100000, 0));
    check("to", to, 10000);
    at = 50000;
    SHOW(sys(NR_splice, from, &at, ends[1], 0, 100000, 0));
    say("  at %lld", at);
    at2 = 20000;
    SHOW(sys(NR_splice, ends[0], 0, to, &at2, 200000, 0));
    say("  at %lld", at2);
    check("to", to, -1);
    SHOW(sys(NR_splice, from, 0, to, 0, 100, 0));
    SHOW(sys(NR_splice, ends[0], &at, to, 0, 100, 0));
    SHOW(sys(NR_splice, from, 0, ends[1], &at, 100, 0));
    SHOW(sys(NR_splice, from, BAD, ends[1], 0, 100, 0));
    at = -1;
    SHOW(sys(NR_splice, from, &at, ends[1], 0, 100, 0));
    SHOW(sys(NR_splice, from, 0, ends[1], 0, 100, 0x10));
    SHOW(sys(NR_splice, from, 0, ends[1], 0, 0, 0x10));
    SHOW(sys(NR_splice, from, 0, ends[1], 0, 0, 0));
    SHOW(sys(NR_splice, 99, 0, ends[1], 0, 10, 0));
    SHOW(sys(NR_splice, from, 0, 99, 0, 10, 0));
    SHOW(sys(NR_splice, 99, 0, 99, 0, 0, 0));
    SHOW(sys(NR_splice, from, 0, ends[0], 0, 10, 0));
    SHOW(sys(NR_splice, ends[1], 0, to, 0, 10, 0));
    SHOW(sys(NR_splice, folder, 0, ends[1], 0, 10, 0));
    MUST(write(ends[1], "abcdef", 6));
    SHOW(sys(NR_splice, ends[0], 0, append, 0, 10, 0));
    SHOW(sys(NR_splice, ends[0], 0, reader, 0, 10, 0));
    SHOW(sys(NR_splice, ends[0], 0, folder, 0, 10, 0));
    SHOW(sys(NR_splice, ends[0], 0, ends[1], 0, 10, 0));
    SHOW(sys(NR_splice, ends[0], 0, others[1], 0, 4, 0));
    SHOW(read(others[0], buffer, 10));
    SHOW(read(ends[0], buffer, 10));
    SHOW(sys(NR_splice, ends[0], 0, others[1], 0, 4, 0));

    say("-- tee");
    MUST(write(ends[1], "abcdef", 6));
    SHOW(sys(NR_tee, ends[0], others[1], 4, 0));
    SHOW(sys(NR_tee, ends[0], others[1], 100, 0));
    SHOW(read(others[0], buffer, 100));
    say("  %c%c%c%c%c%c", buffer[0], buffer[1], buffer[2], buffer[3], buffer[4], buffer[5]);
    SHOW(read(ends[0], buffer, 100));
    SHOW(sys(NR_tee, ends[0], others[1], 100, 0));
    SHOW(sys(NR_tee, ends[0], ends[1], 100, 0));
    SHOW(sys(NR_tee, from, others[1], 100, 0));
    SHOW(sys(NR_tee, ends[0], to, 100, 0));
    SHOW(sys(NR_tee, ends[0], others[1], 100, 0x10));
    SHOW(sys(NR_tee, ends[0], others[1], 0, 0));
    SHOW(sys(NR_tee, 99, others[1], 1, 0));

    say("-- vmsplice");
    Iovec parts[2] = {IOV("one", 3), IOV("two", 3)};
    SHOW(sys(NR_vmsplice, ends[1], parts, 2, 0));
    SHOW(read(ends[0], buffer, 100));
    MUST(write(ends[1], "abcdef", 6));
    parts[0] = IOV(buffer, 2), parts[1] = IOV(buffer + 10, 100);
    SHOW(sys(NR_vmsplice, ends[0], parts, 2, 0));
    say("  %c%c %c", buffer[0], buffer[1], buffer[10]);
    SHOW(sys(NR_vmsplice, ends[0], parts, 2, 2));
    SHOW(sys(NR_vmsplice, from, parts, 2, 0));
    SHOW(sys(NR_vmsplice, ends[1], parts, 0, 0));
    SHOW(sys(NR_vmsplice, ends[1], parts, 2, 0x10));
    SHOW(sys(NR_vmsplice, ends[1], BAD, 2, 0));
    SHOW(sys(NR_vmsplice, 99, parts, 2, 0));

    say("-- a closed end");
    // Linux's structure: what to do (1 is to ignore it), flags, a function and a mask.
    u64 ignore[4] = {1, 0, 0, 0};
    sys(NR_rt_sigaction, 13, ignore, 0, 8);
    close(others[0]);
    MUST(write(ends[1], "abcdef", 6));
    SHOW(sys(NR_splice, from, 0, others[1], 0, 10, 0));
    SHOW(sys(NR_tee, ends[0], others[1], 10, 0));
    SHOW(sys(NR_sendfile, others[1], from, 0, 10));
    SHOW(read(ends[0], buffer, 10));
    close(ends[1]);
    SHOW(sys(NR_splice, ends[0], 0, to, 0, 10, 0));
    return 0;
}
