// How files grow and shrink: truncating, holes, reserving space, and whether large and
// changed files still have the right contents.
#include "tools.h"
#include <linux/falloc.h>

TEST(truncate) {
    char text[16];
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "0123456789", 10));
    SHOW(ftruncate(fd, 4));
    // The position does not move.
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(read(fd, text, 1));
    SHOW(ftruncate(fd, 8));
    SHOW(pread(fd, text, sizeof text, 0));
    say("%s", visible(text, 8));
    SHOW(write(fd, "x", 1));
    SHOW(pread(fd, text, sizeof text, 0));
    say("%s", visible(text, 11));
    SHOW(truncate("file", 2));
    say("%s", read_file("file"));
    SHOW(ftruncate(fd, 0));
    say("size %ld", size_of("file"));
    close(fd);
    unlink("file");
}

TEST(truncate_errors) {
    int ends[2];
    write_file("file", "abc");
    MUST(symlink("file", "link"));
    MUST(pipe(ends));
    int reader = MUST(open("file", O_RDONLY)), folder = MUST(open(".", O_RDONLY));
    SHOW(ftruncate(reader, 0));
    SHOW(ftruncate(folder, 0));
    SHOW(ftruncate(ends[1], 0));
    SHOW(ftruncate(999, 0));
    SHOW(truncate("file", -1));
    SHOW(truncate("none", 0));
    SHOW(truncate(".", 0));
    SHOW(truncate("file/x", 0));
    say("%s", read_file("file"));
    SHOW(truncate("link", 1));
    say("%s", read_file("file"));
    close(ends[0]);
    close(ends[1]);
    close(reader);
    close(folder);
    unlink("link");
    unlink("file");
}

// What was cut off must not come back when the file grows again.
TEST(grow_after_cut) {
    static char data[100000];
    memset(data, 'a', sizeof data);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, data, sizeof data));
    MUST(ftruncate(fd, 5000));
    MUST(ftruncate(fd, 60000));
    MUST(pwrite(fd, "b", 1, 80000));
    SHOW(pread(fd, data, sizeof data, 0));
    int a = 0, b = 0, zero = 0;
    for (int i = 0; i <= 80000; i++) a += data[i] == 'a', b += data[i] == 'b', zero += data[i] == 0;
    say("%d a, %d b, %d zero", a, b, zero);
    close(fd);
    unlink("file");
}

TEST(seek_data) {
    static char data[10000];
    memset(data, 'x', sizeof data);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    SHOW(lseek(fd, 0, SEEK_DATA));
    SHOW(lseek(fd, 0, SEEK_HOLE));
    MUST(write(fd, data, sizeof data));
    SHOW(lseek(fd, 0, SEEK_DATA));
    SHOW(lseek(fd, 5000, SEEK_DATA));
    SHOW(lseek(fd, 0, SEEK_CUR));
    // The end of a file counts as a hole.
    SHOW(lseek(fd, 0, SEEK_HOLE));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(lseek(fd, 10000, SEEK_DATA));
    SHOW(lseek(fd, 10000, SEEK_HOLE));
    SHOW(lseek(fd, -1, SEEK_DATA));
    close(fd);
    unlink("file");
}

// A file system may treat a whole file as data. `cp` and `tar` then copy more than they have to.
TEST(holes) {
    static char page[4096];
    struct stat st;
    memset(page, 'x', sizeof page);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(pwrite(fd, page, sizeof page, 1 << 20));
    MUST(ftruncate(fd, 4 << 20));
    SHOW(lseek(fd, 0, SEEK_DATA));
    SHOW(lseek(fd, 0, SEEK_HOLE));
    SHOW(lseek(fd, 1 << 20, SEEK_HOLE));
    SHOW(lseek(fd, 2 << 20, SEEK_DATA));
    MUST(fstat(fd, &st));
    say("size %ld, uses less: %d", (long)st.st_size, st.st_blocks * 512 < st.st_size / 4);
    SHOW(pread(fd, page, 4, (1 << 20) - 2));
    say("%s", visible(page, 4));
    close(fd);
    unlink("file");
}

TEST(allocate) {
    struct stat st;
    char text[8];
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "abc", 3));
    // This one returns the error instead of setting errno.
    say("posix_fallocate: %s", error_name(posix_fallocate(fd, 0, 100000)));
    say("size %ld", size_of("file"));
    SHOW(pread(fd, text, 6, 0));
    say("%s", visible(text, 6));
    say("a part of it: %s", error_name(posix_fallocate(fd, 0, 10)));
    say("size %ld", size_of("file"));
    say("nothing: %s", error_name(posix_fallocate(fd, 0, 0)));
    say("negative: %s", error_name(posix_fallocate(fd, -1, 10)));
    SHOW(fallocate(fd, FALLOC_FL_KEEP_SIZE, 0, 200000));
    MUST(fstat(fd, &st));
    say("size %ld, reserved more: %d", (long)st.st_size, st.st_blocks * 512 >= 200000);
    close(fd);
    fd = MUST(open("file", O_RDONLY));
    say("only open for reading: %s", error_name(posix_fallocate(fd, 0, 10)));
    close(fd);
    unlink("file");
}

TEST(allocate_modes) {
    static char data[12288];
    memset(data, 'x', sizeof data);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, data, sizeof data));
    SHOW(fallocate(fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, 100, 5000));
    SHOW(fallocate(fd, FALLOC_FL_ZERO_RANGE, 12000, 1000));
    SHOW(lseek(fd, 0, SEEK_END));
    SHOW(fallocate(fd, FALLOC_FL_PUNCH_HOLE, 0, 10));
    MUST(pread(fd, data, sizeof data, 0));
    int zero = 0;
    for (int i = 0; i < COUNT(data); i++) zero += data[i] == 0;
    say("%d zero, %s %s", zero, visible(data + 98, 4), visible(data + 5098, 4));
    close(fd);
    unlink("file");
}

TEST(sync) {
    int ends[2];
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644)), folder = MUST(open(".", O_RDONLY));
    MUST(write(fd, "abc", 3));
    MUST(pipe(ends));
    SHOW(fsync(fd));
    SHOW(fdatasync(fd));
    // Databases do this after they have created or renamed a file.
    SHOW(fsync(folder));
    SHOW(sync_file_range(fd, 0, 0, SYNC_FILE_RANGE_WRITE));
    SHOW(syncfs(fd));
    SHOW(fsync(ends[1]));
    SHOW(fdatasync(ends[1]));
    SHOW(fsync(999));
    close(ends[0]);
    close(ends[1]);
    close(folder);
    close(fd);
    fd = MUST(open("file", O_RDWR | O_DSYNC));
    SHOW(write(fd, "x", 1));
    close(fd);
    unlink("file");
}

TEST(advice) {
    int ends[2];
    MUST(pipe(ends));
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "abc", 3));
    say("sequential: %s", error_name(posix_fadvise(fd, 0, 0, POSIX_FADV_SEQUENTIAL)));
    say("random: %s", error_name(posix_fadvise(fd, 0, 0, POSIX_FADV_RANDOM)));
    say("will need: %s", error_name(posix_fadvise(fd, 0, 10, POSIX_FADV_WILLNEED)));
    say("don't need: %s", error_name(posix_fadvise(fd, 0, 0, POSIX_FADV_DONTNEED)));
    say("unknown: %s", error_name(posix_fadvise(fd, 0, 0, 77)));
    say("a pipe: %s", error_name(posix_fadvise(ends[0], 0, 0, POSIX_FADV_NORMAL)));
    say("%s", read_file("file"));
    close(ends[0]);
    close(ends[1]);
    close(fd);
    unlink("file");
}

static unsigned char pattern(size_t position) {
    return position * 31 + position / 4093;
}

TEST(large_file) {
    static unsigned char piece[100003];
    const size_t size = 10000000;
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    for (size_t at = 0; at < size;) {
        size_t length = size - at < 65536 ? size - at : 65536;
        for (size_t i = 0; i < length; i++) piece[i] = pattern(at + i);
        ssize_t written = MUST(write(fd, piece, length));
        if (written <= 0) break;
        at += written;
    }
    say("size %ld", size_of("file"));
    SHOW(lseek(fd, 0, SEEK_SET));
    size_t at = 0, wrong = 0;
    for (ssize_t got; (got = read(fd, piece, sizeof piece)) > 0; at += got) {
        for (ssize_t i = 0; i < got; i++) wrong += piece[i] != pattern(at + i);
    }
    say("read %zu, wrong %zu", at, wrong);
    close(fd);
    unlink("file");
}

// Always the same numbers, from 0 to below the limit.
static size_t next_number(size_t limit) {
    static uint64_t state = 12345;
    state = state * 6364136223846793005 + 1442695040888963407;
    return (state >> 33) % limit;
}

// Changes a file and an array in the same way, and compares them now and then.
TEST(random_changes) {
    enum { SIZE = 300000 };
    static unsigned char wanted[SIZE], found[SIZE], piece[20000];
    size_t size = 0;
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    for (int step = 0; step < 3000; step++) {
        size_t start = next_number(SIZE), length = next_number(next_number(4) ? 300 : sizeof piece);
        if (length > SIZE - start) length = SIZE - start;
        switch (next_number(8)) {
        case 0:
            MUST(ftruncate(fd, start));
            if (start < size) memset(wanted + start, 0, size - start);
            size = start;
            break;
        case 1:
            close(fd);
            fd = MUST(open("file", O_RDWR));
            break;
        case 2:
        case 3: {
            ssize_t got = pread(fd, found, length, start);
            ssize_t should = start >= size ? 0 : size - start < length ? size - start : length;
            if (got != should || memcmp(found, wanted + start, should)) {
                say("step %d: read %zd instead of %zd, or something else than what was written", step, got, should);
                goto end;
            }
            break;
        }
        default:
            for (size_t i = 0; i < length; i++) piece[i] = step + i;
            MUST(pwrite(fd, piece, length, start));
            memcpy(wanted + start, piece, length);
            if (length && start + length > size) size = start + length;
        }
    }
    ssize_t got = pread(fd, found, SIZE, 0);
    say("size %zd, right: %d", got, got == (ssize_t)size && !memcmp(wanted, found, size));
end:
    close(fd);
    unlink("file");
}

TEST(beyond_4_gb) {
    char text[8];
    const off_t far = 5LL << 30;
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "start", 5));
    SHOW(pwrite(fd, "far away", 8, far));
    say("size %ld", size_of("file"));
    SHOW(lseek(fd, -4, SEEK_END));
    SHOW(read(fd, text, 8));
    say("read %.4s", text);
    SHOW(pread(fd, text, 5, 0));
    say("read %.5s", text);
    SHOW(ftruncate(fd, far + 3));
    SHOW(lseek(fd, 0, SEEK_END));
    close(fd);
    unlink("file");
}
