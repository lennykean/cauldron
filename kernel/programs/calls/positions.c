// Reading and writing: positions, vectors, addresses that are wrong, the end of files.
#include "linux.h"

static char buffer[256];

static const char *show(i64 count) {
    static char text[300];
    if (count < 0) return result(count);
    size_t at = format(text, sizeof text, "%lld \"", count);
    for (i64 i = 0; i < count && i < 100; i++) at += format(text + at, sizeof text - at, buffer[i] < 32 ? "." : "%c", buffer[i]);
    format(text + at, sizeof text - at, "\"");
    return text;
}
#define READ(call) ({ memset(buffer, '-', sizeof buffer); i64 count = (call); say("%s = %s", #call, show(count)); count; })

/// Our kernel writes 8 MB at a time, and this is more than two of these steps.
static u32 large[5 << 20];
enum { LARGE = sizeof large - 5, NR_setrlimit = 164, LARGEST_FILE = 1 };

/// Compares a part of a file with the beginning of `large`. Returns how many bytes differ.
static i64 differences(i64 fd, i64 start, i64 size) {
    enum { PART = 1 << 16 };
    static u8 part[PART];
    i64 count = 0;
    for (i64 at = 0; at < size;) {
        i64 left = size - at, got = sys(NR_pread64, fd, part, left < PART ? left : PART, start + at);
        if (got <= 0) return -1;
        for (i64 i = 0; i < got; i++) count += part[i] != ((u8 *)large)[at + i];
        at += got;
    }
    return count;
}

int main(int, char **) {
    i64 fd = MUST(open("f", O_RDWR | O_CREAT, 0644));
    say("-- positions");
    SHOW(write(fd, "0123456789", 10));
    READ(read(fd, buffer, 5));
    SHOW(lseek(fd, 4, SEEK_SET));
    READ(read(fd, buffer, 3));
    READ(read(fd, buffer, 100));
    READ(read(fd, buffer, 100));
    SHOW(lseek(fd, -3, SEEK_CUR));
    READ(read(fd, buffer, 1));
    SHOW(lseek(fd, 5, SEEK_END));
    READ(read(fd, buffer, 1));
    SHOW(write(fd, "x", 1));
    SHOW(sys(NR_pread64, fd, buffer, 100, 0));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(lseek(fd, -1, SEEK_SET));
    SHOW(lseek(fd, -100, SEEK_CUR));
    SHOW(lseek(fd, 0, 5));
    SHOW(lseek(fd, 0, -1));
    SHOW(lseek(fd, 0x7fffffffffffffff, SEEK_SET));
    READ(read(fd, buffer, 1));
    SHOW(write(fd, "x", 1));
    SHOW(lseek(fd, 1, SEEK_CUR));
    SHOW(lseek(fd, 0, SEEK_SET));

    say("-- pread and pwrite");
    READ(sys(NR_pread64, fd, buffer, 4, 2));
    READ(sys(NR_pread64, fd, buffer, 4, 14));
    READ(sys(NR_pread64, fd, buffer, 4, 100));
    READ(sys(NR_pread64, fd, buffer, 4, -1));
    SHOW(sys(NR_pwrite64, fd, "AB", 2, 3));
    SHOW(sys(NR_pwrite64, fd, "AB", 2, -1));
    SHOW(sys(NR_pwrite64, fd, "AB", 0, 100));
    SHOW(lseek(fd, 0, SEEK_CUR));
    READ(read(fd, buffer, 100));
    SHOW(sys(NR_pread64, 99, buffer, 1, -1));
    SHOW(sys(NR_pread64, 99, buffer, 1, 0));

    say("-- vectors");
    Iovec parts[4] = {IOV(buffer, 3), IOV(buffer + 10, 0), IOV(buffer + 20, 4), IOV(buffer + 30, 100)};
    lseek(fd, 0, SEEK_SET);
    memset(buffer, '-', sizeof buffer);
    i64 count = SHOW(sys(NR_readv, fd, parts, 4));
    say("%s", show(count + 40));
    lseek(fd, 0, SEEK_SET);
    SHOW(sys(NR_readv, fd, parts, 0));
    SHOW(sys(NR_readv, fd, parts, -1));
    SHOW(sys(NR_readv, fd, parts, 1025));
    SHOW(sys(NR_readv, fd, BAD, 1));
    SHOW(sys(NR_readv, 99, BAD, 1));
    parts[1] = IOV(BAD, 0);
    SHOW(sys(NR_readv, fd, parts, 3));
    lseek(fd, 0, SEEK_SET);
    parts[1] = IOV(BAD, 4);
    SHOW(sys(NR_readv, fd, parts, 3));
    SHOW(lseek(fd, 0, SEEK_CUR));
    parts[0] = IOV(BAD, 4);
    SHOW(sys(NR_readv, fd, parts, 3));
    parts[0] = (Iovec){PTR(buffer), 1ull << 63};
    SHOW(sys(NR_readv, fd, parts, 1));
    parts[0] = (Iovec){PTR(buffer), 5}, parts[1] = (Iovec){PTR(buffer), ~0ull};
    SHOW(sys(NR_readv, fd, parts, 2));
    parts[0] = IOV("one", 3), parts[1] = IOV("two", 3), parts[2] = IOV("three", 5);
    lseek(fd, 0, SEEK_SET);
    SHOW(sys(NR_writev, fd, parts, 3));
    SHOW(sys(NR_pwritev, fd, parts, 3, 20));
    SHOW(sys(NR_pwritev, fd, parts, 3, -1));
    parts[1] = IOV(BAD, 3);
    SHOW(sys(NR_writev, fd, parts, 3));
    SHOW(lseek(fd, 0, SEEK_CUR));
    READ(sys(NR_pread64, fd, buffer, 100, 0));
    parts[0] = IOV(buffer, 5), parts[1] = IOV(buffer + 5, 5);
    READ(sys(NR_preadv, fd, parts, 2, 3));
    READ(sys(NR_preadv2, fd, parts, 2, 1, 0, 0));
    READ(sys(NR_preadv2, fd, parts, 2, -1, -1, 0));
    READ(sys(NR_preadv2, fd, parts, 2, -1, -1, 0));
    READ(sys(NR_preadv2, fd, parts, 2, -2, -1, 0));
    SHOW(sys(NR_preadv2, fd, parts, 2, 0, 0, 0x100));
    SHOW(sys(NR_preadv2, fd, parts, 2, 0, 0, 1));
    SHOW(sys(NR_preadv2, fd, parts, 2, 0, 0, 2));
    parts[0] = IOV("end", 3);
    SHOW(sys(NR_pwritev2, fd, parts, 1, 2, 0, 0x10));
    SHOW(sys(NR_pwritev2, fd, parts, 1, -1, -1, 0x10));
    SHOW(sys(NR_pwritev2, fd, parts, 1, 0, 0, 4));
    SHOW(sys(NR_pwritev2, fd, parts, 1, 0, 0, 2));
    SHOW(lseek(fd, 0, SEEK_CUR));
    READ(sys(NR_pread64, fd, buffer, 100, 0));

    say("-- O_APPEND");
    i64 end = MUST(open("f", O_RDWR | O_APPEND, 0));
    SHOW(lseek(end, 0, SEEK_CUR));
    READ(read(end, buffer, 3));
    SHOW(write(end, "A", 1));
    SHOW(lseek(end, 0, SEEK_CUR));
    SHOW(sys(NR_pwrite64, end, "P", 1, 0));
    SHOW(lseek(end, 0, SEEK_CUR));
    SHOW(sys(NR_pwritev2, end, parts, 1, 0, 0, 0x20));
    READ(sys(NR_pread64, fd, buffer, 100, 0));
    SHOW(fcntl(end, F_SETFL, 0));
    SHOW(write(end, "B", 1));
    SHOW(sys(NR_pwrite64, end, "Q", 1, 0));
    READ(sys(NR_pread64, fd, buffer, 100, 0));

    say("-- wrong addresses and rights");
    lseek(fd, 0, SEEK_SET);
    SHOW(read(fd, (void *)BAD, 5));
    SHOW(write(fd, (void *)BAD, 5));
    SHOW(read(fd, (void *)BAD, 0));
    SHOW(write(fd, (void *)BAD, 0));
    SHOW(lseek(fd, 0, SEEK_CUR));
    lseek(fd, 0, SEEK_END);
    SHOW(read(fd, (void *)BAD, 5));
    lseek(fd, 0, SEEK_SET);
    SHOW(read(fd, buffer, -1));
    SHOW(read(fd, buffer, 1ull << 63));
    SHOW(read(fd, buffer, 1ull << 50));
    SHOW(write(fd, buffer, -1));
    SHOW(lseek(fd, 0, SEEK_CUR));
    i64 reader = MUST(open("f", O_RDONLY, 0)), writer = MUST(open("f", O_WRONLY, 0)), folder = MUST(open(".", O_RDONLY, 0));
    SHOW(write(reader, "x", 1));
    SHOW(write(reader, "x", 0));
    SHOW(write(reader, (void *)BAD, 1));
    SHOW(read(writer, buffer, 1));
    SHOW(read(writer, buffer, 0));
    SHOW(sys(NR_ftruncate, reader, 0));
    SHOW(read(folder, buffer, 10));
    SHOW(read(folder, buffer, 0));
    SHOW(write(folder, buffer, 10));
    SHOW(sys(NR_pread64, folder, buffer, 10, 0));
    SHOW(sys(NR_ftruncate, folder, 0));
    SHOW(sys(NR_truncate, ".", 0));
    SHOW(sys(NR_truncate, "f", -1));
    SHOW(sys(NR_ftruncate, fd, -1));
    SHOW(sys(NR_truncate, "none", 0));
    SHOW(sys(NR_ftruncate, 99, 0));
    SHOW(sys(NR_ftruncate, 99, -1));
    i32 ends[2];
    MUST(pipe2(ends, 0));
    SHOW(sys(NR_ftruncate, ends[1], 0));
    SHOW(sys(NR_pread64, ends[0], buffer, 10, 0));
    SHOW(sys(NR_pwrite64, ends[1], buffer, 10, 0));
    SHOW(sys(NR_pread64, ends[1], buffer, 10, 0));
    SHOW(lseek(ends[0], 0, SEEK_CUR));
    SHOW(sys(NR_fsync, ends[0]));
    SHOW(sys(NR_fsync, fd));
    SHOW(sys(NR_fdatasync, folder));
    SHOW(sys(NR_fsync, 99));
    SHOW(sys(NR_syncfs, fd));
    SHOW(sys(NR_syncfs, ends[0]));
    SHOW(sys(NR_syncfs, 99));
    SHOW(sys(NR_sync_file_range, fd, 0, 10, 7));
    SHOW(sys(NR_sync_file_range, fd, 0, 10, 8));
    SHOW(sys(NR_sync_file_range, fd, -1, 10, 0));
    SHOW(sys(NR_sync_file_range, ends[0], 0, 10, 0));
    SHOW(sys(NR_fadvise64, fd, 0, 10, 0));
    SHOW(sys(NR_fadvise64, fd, 0, 10, 4));
    SHOW(sys(NR_fadvise64, fd, 0, 10, 77));
    SHOW(sys(NR_fadvise64, ends[0], 0, 10, 0));
    SHOW(sys(NR_fadvise64, 99, 0, 10, 0));
    SHOW(sys(213, fd, 0, 10));
    SHOW(sys(213, writer, 0, 10));
    SHOW(sys(213, ends[0], 0, 10));

    say("-- a lot at once");
    for (u32 i = 0; i < COUNT(large); i++) large[i] = i * 2654435761u;
    fd = MUST(open("large", O_RDWR | O_CREAT, 0644));
    SHOW(lseek(fd, 5, SEEK_SET));
    SHOW(write(fd, large, LARGE));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(differences(fd, 5, LARGE));
    SHOW(sys(NR_pwrite64, fd, large, LARGE, 3));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(differences(fd, 3, LARGE));
    end = MUST(open("large", O_WRONLY | O_APPEND, 0));
    parts[0] = IOV(large, 3 << 20), parts[1] = IOV(large + (3 << 18), 9 << 20), parts[2] = IOV(large + (3 << 20), 1);
    SHOW(sys(NR_writev, end, parts, 3));
    SHOW(lseek(end, 0, SEEK_CUR));
    SHOW(differences(fd, LARGE + 5, (12 << 20) + 1));
    SHOW(sys(NR_ftruncate, fd, 0));
    u64 limit[2] = {(9 << 20) + 7, (9 << 20) + 7};
    SHOW(sys(NR_setrlimit, LARGEST_FILE, limit));
    SHOW(sys(NR_pwrite64, fd, large, LARGE, 0));
    SHOW(lseek(fd, 0, SEEK_END));
    SHOW(differences(fd, 0, (9 << 20) + 7));
    return 0;
}
