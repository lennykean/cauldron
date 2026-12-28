// Opening, reading and writing ordinary files.
// wrong in qemu: running_program
#include "tools.h"

TEST(create) {
    SHOW(opens("file", O_RDONLY));
    SHOW(opens("file", O_RDONLY | O_CREAT));
    say("size %ld", size_of("file"));
    write_file("file", "content");
    SHOW(opens("file", O_WRONLY | O_CREAT));
    say("still there: %s", read_file("file"));
    SHOW(opens("file", O_WRONLY | O_CREAT | O_EXCL));
    SHOW(opens("new", O_WRONLY | O_CREAT | O_EXCL));
    SHOW(opens("file", O_WRONLY | O_TRUNC));
    say("size after O_TRUNC %ld", size_of("file"));
    SHOW(unlink("file"));
    SHOW(unlink("new"));
    SHOW(opens("file", O_RDONLY));
}

TEST(positions) {
    char text[16];
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    SHOW(write(fd, "0123456789", 10));
    SHOW(read(fd, text, 10));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(lseek(fd, 2, SEEK_SET));
    SHOW(read(fd, text, 3));
    say("read %.3s", text);
    SHOW(lseek(fd, -3, SEEK_END));
    SHOW(read(fd, text, sizeof text));
    say("read %.3s", text);
    SHOW(lseek(fd, -4, SEEK_CUR));
    SHOW(write(fd, "AB", 2));
    SHOW(lseek(fd, -11, SEEK_END));
    SHOW(lseek(fd, 0, 99));
    // An error does not move it.
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(write(fd, "", 0));
    say("%s", read_file("file"));
    close(fd);
    unlink("file");
}

TEST(beyond_the_end) {
    char text[16];
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "abc", 3));
    SHOW(lseek(fd, 10, SEEK_SET));
    SHOW(read(fd, text, 1));
    say("size %ld", size_of("file"));
    SHOW(write(fd, "x", 1));
    say("size %ld", size_of("file"));
    SHOW(pread(fd, text, sizeof text, 0));
    say("%s", visible(text, 11));
    SHOW(pread(fd, text, 1, 11));
    SHOW(pread(fd, text, 1, 1000000));
    close(fd);
    unlink("file");
}

TEST(wrong_access) {
    char text[4];
    write_file("file", "abc");
    int reader = MUST(open("file", O_RDONLY)), writer = MUST(open("file", O_WRONLY));
    SHOW(write(reader, "x", 1));
    SHOW(write(reader, "", 0));
    SHOW(read(writer, text, 1));
    SHOW(read(reader, text, sizeof text));
    close(reader);
    close(writer);
    SHOW(read(reader, text, 1));
    SHOW(write(writer, "x", 1));
    SHOW(lseek(writer, 0, SEEK_SET));
    SHOW(close(writer));
    SHOW(read(-1, text, 1));
    unlink("file");
}

TEST(pread_and_pwrite) {
    char text[16];
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    SHOW(pwrite(fd, "abcdef", 6, 0));
    SHOW(pwrite(fd, "XY", 2, 2));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(pread(fd, text, 10, 1));
    say("read %.5s", text);
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(pread(fd, text, 1, -1));
    SHOW(pwrite(fd, "x", 1, -1));
    close(fd);
    unlink("file");
    int ends[2];
    MUST(pipe(ends));
    SHOW(pread(ends[0], text, 1, 0));
    SHOW(pwrite(ends[1], "x", 1, 0));
    SHOW(lseek(ends[0], 0, SEEK_CUR));
    close(ends[0]);
    close(ends[1]);
}

TEST(append) {
    int first = MUST(open("log", O_WRONLY | O_CREAT | O_TRUNC | O_APPEND, 0644));
    int second = MUST(open("log", O_WRONLY | O_APPEND));
    MUST(write(first, "one ", 4));
    MUST(write(second, "two ", 4));
    MUST(write(first, "three ", 6));
    say("%s", read_file("log"));
    SHOW(lseek(first, 0, SEEK_CUR));
    SHOW(lseek(second, 0, SEEK_CUR));
    SHOW(lseek(first, 0, SEEK_SET));
    SHOW(write(first, "four", 4));
    SHOW(lseek(first, 0, SEEK_CUR));
    // POSIX says that this writes at the start. Linux appends. The raw call, because
    // musl's pwrite is `pwritev2` with RWF_NOAPPEND, which needs Linux 6.9 for this file.
    SHOW(syscall(SYS_pwrite64, first, "!", 1L, 0L));
    say("%s", read_file("log"));
    // After somebody has emptied the file, a program goes on at its start.
    SHOW(truncate("log", 0));
    SHOW(write(second, "again", 5));
    say("%s", read_file("log"));
    close(first);
    close(second);
    unlink("log");
}

TEST(vectors) {
    char a[2], b[5], c[10];
    struct iovec from[] = {{"one", 3}, {NULL, 0}, {"two", 3}, {"three", 5}};
    struct iovec to[] = {{a, sizeof a}, {b, sizeof b}, {c, sizeof c}};
    volatile int negative = -1, too_many = IOV_MAX + 1;
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    SHOW(writev(fd, from, 4));
    lseek(fd, 0, SEEK_SET);
    SHOW(readv(fd, to, 3));
    say("%.2s, %.5s, %.4s", a, b, c);
    SHOW(readv(fd, to, 3));
    SHOW(writev(fd, from, 0));
    SHOW(writev(fd, from, negative));
    SHOW(writev(fd, from, too_many));
    SHOW(pwritev(fd, from + 2, 2, 20));
    SHOW(preadv(fd, to, 3, 18));
    say("%s, %s, %s", visible(a, 2), visible(b, 5), visible(c, 3));
    SHOW(preadv(fd, to, 3, -1));
    SHOW(lseek(fd, 0, SEEK_CUR));
    close(fd);
    unlink("file");
}

TEST(vectors_with_flags) {
    char a[4];
    struct iovec from = {"abcdef", 6}, to = {a, sizeof a};
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    SHOW(pwritev2(fd, &from, 1, 0, 0));
    SHOW(pwritev2(fd, &from, 1, 0, RWF_APPEND));
    say("%s", read_file("file"));
    // -1 stands for the position of the open file.
    SHOW(preadv2(fd, &to, 1, -1, 0));
    SHOW(preadv2(fd, &to, 1, -1, 0));
    say("read %.4s", a);
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(preadv2(fd, &to, 1, 0, 0x40000000));
    SHOW(pwritev2(fd, &from, 1, 0, RWF_DSYNC));
    close(fd);
    unlink("file");
}

TEST(two_openings) {
    char text[16];
    int first = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    int second = MUST(open("file", O_RDWR));
    MUST(write(first, "abcdef", 6));
    SHOW(lseek(second, 0, SEEK_CUR));
    SHOW(read(second, text, 3));
    SHOW(lseek(first, 0, SEEK_CUR));
    MUST(write(second, "XYZ", 3));
    SHOW(pread(first, text, 6, 0));
    say("read %.6s", text);
    close(first);
    close(second);
    unlink("file");
}

TEST(unlinked) {
    char text[16];
    struct stat st;
    write_file("file", "still ");
    int fd = MUST(open("file", O_RDWR | O_APPEND)), other = MUST(open("file", O_RDONLY));
    SHOW(unlink("file"));
    SHOW(opens("file", O_RDONLY));
    SHOW(write(fd, "here", 4));
    MUST(fstat(fd, &st));
    say("links %d, size %ld", (int)st.st_nlink, (long)st.st_size);
    // A new file with the same name is another file.
    write_file("file", "new");
    close(fd);
    SHOW(read(other, text, sizeof text));
    say("read %.10s", text);
    close(other);
    say("%s", read_file("file"));
    unlink("file");
}

TEST(open_errors) {
    MUST(mkdir("folder", 0755));
    write_file("file", "x");
    SHOW(opens("", O_RDONLY));
    SHOW(opens("none/file", O_WRONLY | O_CREAT));
    SHOW(opens("file/x", O_RDONLY));
    SHOW(opens("file/", O_RDONLY));
    SHOW(opens("new/", O_WRONLY | O_CREAT));
    SHOW(opens("folder", O_RDONLY));
    SHOW(opens("folder", O_WRONLY));
    SHOW(opens("folder", O_RDWR));
    SHOW(opens("folder", O_RDONLY | O_CREAT));
    SHOW(opens("folder", O_RDONLY | O_DIRECTORY));
    SHOW(opens("file", O_RDONLY | O_DIRECTORY));
    int fd = MUST(open("folder", O_RDONLY));
    char text[4];
    SHOW(read(fd, text, 1));
    SHOW(write(fd, "x", 1));
    close(fd);
    unlink("file");
    rmdir("folder");
}

TEST(open_links) {
    MUST(symlink("target", "link"));
    MUST(symlink(".", "here"));
    SHOW(opens("link", O_RDONLY));
    SHOW(opens("link", O_WRONLY | O_CREAT | O_EXCL));
    // This makes the file that the link points to.
    SHOW(opens("link", O_WRONLY | O_CREAT));
    say("size of the target %ld", size_of("target"));
    SHOW(opens("link", O_RDONLY | O_NOFOLLOW));
    SHOW(opens("target", O_RDONLY | O_NOFOLLOW));
    SHOW(opens("here/target", O_RDONLY | O_NOFOLLOW));
    SHOW(opens("here", O_RDONLY | O_DIRECTORY));
    SHOW(opens("here", O_RDONLY | O_DIRECTORY | O_NOFOLLOW));
    unlink("link");
    unlink("here");
    unlink("target");
}

TEST(path_only) {
    char text[16];
    struct stat st;
    write_file("file", "abc");
    MUST(mkdir("folder", 0755));
    write_file("folder/inside", "x");
    MUST(symlink("file", "link"));
    int fd = MUST(open("file", O_PATH));
    SHOW(read(fd, text, 1));
    SHOW(write(fd, "x", 1));
    SHOW(lseek(fd, 0, SEEK_SET));
    SHOW(ftruncate(fd, 0));
    SHOW(fstat(fd, &st));
    say("size %ld, O_PATH in the flags: %d", (long)st.st_size, (fcntl(fd, F_GETFL) & O_PATH) != 0);
    close(fd);
    int folder = MUST(open("folder", O_PATH | O_DIRECTORY));
    SHOW(faccessat(folder, "inside", R_OK, 0));
    SHOW(close(openat(folder, "inside", O_RDONLY)));
    SHOW(fchdir(folder));
    say("%s", read_file("inside"));
    MUST(chdir(".."));
    close(folder);
    // This is the way to open a link itself.
    int link = MUST(open("link", O_PATH | O_NOFOLLOW));
    MUST(fstat(link, &st));
    say("is a link: %d", S_ISLNK(st.st_mode));
    SHOW(readlinkat(link, "", text, sizeof text));
    close(link);
    unlink("link");
    unlink("folder/inside");
    rmdir("folder");
    unlink("file");
}

// Not in /tmp: overlayfs only has this since later versions of Linux.
TEST(without_name) {
    char path[64];
    struct stat st;
    SHOW(open("/dev/shm", O_TMPFILE | O_RDONLY, 0600));
    int fd = MUST(open("/dev/shm", O_TMPFILE | O_RDWR, 0600));
    SHOW(write(fd, "hello", 5));
    MUST(fstat(fd, &st));
    say("links %d, mode %o", (int)st.st_nlink, st.st_mode);
    // It can get a name when it is complete.
    snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
    SHOW(linkat(AT_FDCWD, path, AT_FDCWD, "/dev/shm/named", AT_SYMLINK_FOLLOW));
    say("%s", read_file("/dev/shm/named"));
    MUST(fstat(fd, &st));
    say("links %d", (int)st.st_nlink);
    close(fd);
    unlink("/dev/shm/named");
    fd = MUST(open("/dev/shm", O_TMPFILE | O_RDWR | O_EXCL, 0600));
    snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
    SHOW(linkat(AT_FDCWD, path, AT_FDCWD, "/dev/shm/named", AT_SYMLINK_FOLLOW));
    close(fd);
}

// Databases go around the page cache. Then everything has to be aligned.
TEST(direct) {
    static _Alignas(4096) char page[4096], again[4096];
    memset(page, 'd', sizeof page);
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC | O_DIRECT, 0644));
    SHOW(write(fd, page, sizeof page));
    SHOW(pwrite(fd, page, sizeof page, 8192));
    SHOW(pread(fd, again, sizeof again, 8192));
    say("the same: %d", !memcmp(page, again, sizeof page));
    SHOW(pread(fd, again, sizeof again, 12288));
    say("size %ld, O_DIRECT in the flags: %d", size_of("file"), (fcntl(fd, F_GETFL) & O_DIRECT) != 0);
    close(fd);
    unlink("file");
}

TEST(bad_pointers) {
    // The kernel has this page, never a program.
    char *volatile bad = (char *)-4096L;
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "abc", 3));
    SHOW(write(fd, bad, 1));
    SHOW(write(fd, NULL, 1));
    SHOW(read(fd, bad, 1));
    SHOW(lseek(fd, 0, SEEK_SET));
    SHOW(read(fd, bad, 1));
    SHOW(read(fd, NULL, 1));
    SHOW(lseek(fd, 0, SEEK_CUR));
    struct iovec parts[] = {{"def", 3}, {bad, 1}};
    SHOW(writev(fd, (struct iovec *)bad, 1));
    SHOW(writev(fd, parts + 1, 1));
    SHOW(open(bad, O_RDONLY));
    SHOW(open(NULL, O_RDONLY));
    SHOW(unlink(bad));
    SHOW(pipe((int *)bad));
    say("%s", read_file("file"));
    close(fd);
    unlink("file");
}

// Nobody can write to a program that runs. That is why package managers put a new file in its place.
// For Linux, the program that runs an amd64 program is QEMU, so there it can.
TEST(running_program) {
    SHOW(opens(self, O_RDONLY));
    SHOW(opens(self, O_WRONLY));
}
