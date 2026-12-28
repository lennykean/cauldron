// The numbers of open files: copies, flags, limits, and what a child or a new program gets.
#include "tools.h"
#include <linux/close_range.h>

// The kernel adds this one for every 64-bit program. The C libraries disagree about it.
#ifdef __x86_64__
#define LARGE_FILE 0100000
#else
#define LARGE_FILE 0400000
#endif

static const char *flag_names(int flags) {
    static char text[128];
    static const struct { int flag; const char *name; } names[] = {
        {O_APPEND, " append"}, {O_NONBLOCK, " nonblock"}, {O_SYNC, " sync"}, {O_CREAT, " create"}, {O_EXCL, " exclusive"},
        {O_TRUNC, " truncate"}, {O_CLOEXEC, " cloexec"}, {O_DIRECTORY, " directory"}, {O_NOFOLLOW, " nofollow"},
        {O_NOATIME, " noatime"},
    };
    int access = flags & O_ACCMODE, length;
    length = sprintf(text, "%s", access == O_RDONLY ? "read" : access == O_WRONLY ? "write" : "both");
    flags &= ~O_ACCMODE & ~LARGE_FILE;
    for (int i = 0; i < COUNT(names); i++) {
        if ((flags & names[i].flag) != names[i].flag) continue;
        length += sprintf(text + length, "%s", names[i].name);
        flags &= ~names[i].flag;
    }
    if (flags) sprintf(text + length, " and %#x", flags);
    return text;
}

static bool is_open(int fd) {
    return fcntl(fd, F_GETFD) != -1;
}

TEST(lowest_number) {
    int a = MUST(open("/dev/null", O_RDONLY)), b = MUST(dup(a)), c = MUST(open("/dev/null", O_RDONLY));
    say("one after the other: %d", b == a + 1 && c == b + 1);
    close(b);
    close(a);
    say("the lowest free one: %d", open("/dev/null", O_RDONLY) == a);
    say("then the next one: %d", dup(c) == b);
    close(a);
    close(b);
    close(c);
    // Shells redirect like this: close a standard file, and open something in its place.
    int kept = MUST(dup(0));
    close(0);
    SHOW(open("/dev/null", O_RDONLY));
    SHOW(dup2(kept, 0));
    close(kept);
}

TEST(dup2) {
    int fd = MUST(open("/dev/null", O_RDONLY)), closed = 90;
    SHOW(dup2(fd, 50));
    SHOW(dup2(50, 51));
    say("the same number: %d", dup2(fd, fd) == fd);
    SHOW(dup3(fd, 52, O_CLOEXEC));
    SHOW(fcntl(51, F_GETFD));
    SHOW(fcntl(52, F_GETFD));
    SHOW(dup3(fd, fd, 0));
    SHOW(dup3(fd, 53, O_NONBLOCK));
    SHOW(dup(closed));
    SHOW(dup2(closed, 50));
    SHOW(dup2(closed, closed));
    SHOW(dup2(fd, -1));
    SHOW(dup2(fd, 1 << 30));
    say("50 is still open: %d", is_open(50));
    SHOW(close(50));
    SHOW(close(51));
    SHOW(close(52));
    SHOW(close(52));
    close(fd);
}

TEST(dup2_closes_the_old_file) {
    char byte;
    int ends[2], fd = MUST(open("/dev/null", O_WRONLY));
    MUST(pipe(ends));
    say("%d", dup2(fd, ends[1]) == ends[1]);
    // Nobody can write to the pipe any more.
    SHOW(read(ends[0], &byte, 1));
    close(ends[0]);
    close(ends[1]);
    close(fd);
}

TEST(copies_share_the_position) {
    char text[8] = "";
    write_file("file", "0123456789");
    int fd = MUST(open("file", O_RDONLY | O_CLOEXEC)), copy = MUST(dup(fd)), other = MUST(open("file", O_RDONLY));
    MUST(read(fd, text, 4));
    SHOW(lseek(copy, 0, SEEK_CUR));
    SHOW(lseek(other, 0, SEEK_CUR));
    SHOW(lseek(copy, 8, SEEK_SET));
    SHOW(read(fd, text, 8));
    // The flags of the open file are common, the flags of the number are not.
    MUST(fcntl(copy, F_SETFL, O_NONBLOCK));
    say("flags: %s", flag_names(fcntl(fd, F_GETFL)));
    say("of the other one: %s", flag_names(fcntl(other, F_GETFL)));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(fcntl(copy, F_GETFD));
    close(fd);
    SHOW(lseek(copy, 0, SEEK_CUR));
    close(copy);
    close(other);
    unlink("file");
}

TEST(fcntl_duplicates) {
    int fd = MUST(open("/dev/null", O_RDONLY));
    SHOW(fcntl(fd, F_DUPFD, 40));
    SHOW(fcntl(fd, F_DUPFD, 40));
    SHOW(fcntl(fd, F_DUPFD_CLOEXEC, 40));
    SHOW(fcntl(41, F_GETFD));
    SHOW(fcntl(42, F_GETFD));
    SHOW(fcntl(fd, F_DUPFD, -1));
    SHOW(fcntl(fd, F_DUPFD, 1 << 30));
    SHOW(fcntl(99, F_DUPFD, 0));
    for (int i = 40; i < 43; i++) close(i);
    close(fd);
}

TEST(status_flags) {
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0644));
    // What only matters while opening is not kept.
    say("%s", flag_names(fcntl(fd, F_GETFL)));
    SHOW(fcntl(fd, F_SETFL, O_APPEND | O_NONBLOCK));
    say("%s", flag_names(fcntl(fd, F_GETFL)));
    // The access and most others cannot change any more. That is not an error.
    SHOW(fcntl(fd, F_SETFL, O_WRONLY | O_SYNC | O_TRUNC));
    say("%s", flag_names(fcntl(fd, F_GETFL)));
    close(fd);
    fd = MUST(open("file", O_WRONLY | O_APPEND | O_SYNC));
    say("%s", flag_names(fcntl(fd, F_GETFL)));
    close(fd);
    fd = MUST(open(".", O_RDONLY | O_DIRECTORY));
    say("%s", flag_names(fcntl(fd, F_GETFL)));
    close(fd);
    unlink("file");
}

TEST(descriptor_flags) {
    int ends[2];
    int fd = MUST(open("/dev/null", O_RDONLY)), closing = MUST(open("/dev/null", O_RDONLY | O_CLOEXEC));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(fcntl(closing, F_GETFD));
    SHOW(fcntl(fd, F_SETFD, FD_CLOEXEC));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(fcntl(fd, F_SETFD, 0));
    SHOW(fcntl(fd, F_GETFD));
    // The same with ioctl, as Python does it.
    SHOW(ioctl(fd, FIOCLEX));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(ioctl(fd, FIONCLEX));
    SHOW(fcntl(fd, F_GETFD));
    MUST(pipe2(ends, O_CLOEXEC));
    SHOW(fcntl(ends[0], F_GETFD));
    SHOW(fcntl(ends[1], F_GETFD));
    SHOW(pipe2(ends, 1));
    close(ends[0]);
    close(ends[1]);
    close(fd);
    close(closing);
}

TEST(closed) {
    struct stat st;
    char byte;
    int fd = MUST(open("/dev/null", O_RDWR));
    SHOW(close(fd));
    SHOW(close(fd));
    SHOW(read(fd, &byte, 1));
    SHOW(write(fd, "x", 1));
    SHOW(lseek(fd, 0, SEEK_SET));
    SHOW(fstat(fd, &st));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(fcntl(fd, F_GETFL));
    SHOW(ioctl(fd, FIONREAD, &st));
    SHOW(fchdir(fd));
    SHOW(fsync(fd));
    SHOW(ftruncate(fd, 0));
    SHOW(openat(fd, "file", O_RDONLY));
    SHOW(close(-1));
}

TEST(close_range) {
    int fd = MUST(open("/dev/null", O_RDONLY));
    for (int i = 60; i < 70; i++) if (i != 64) MUST(dup2(fd, i));
    // Not all of these are open.
    SHOW(syscall(SYS_close_range, 62, 65, 0));
    say("open: %d%d%d%d%d%d%d", is_open(60), is_open(61), is_open(62), is_open(63), is_open(65), is_open(66), is_open(67));
    SHOW(syscall(SYS_close_range, 66, 67, CLOSE_RANGE_CLOEXEC));
    SHOW(fcntl(61, F_GETFD));
    SHOW(fcntl(66, F_GETFD));
    SHOW(syscall(SYS_close_range, 70, 60, 0));
    SHOW(syscall(SYS_close_range, 60, 61, 0x100));
    SHOW(syscall(SYS_close_range, 60, ~0U, 0));
    say("open: %d%d%d%d", is_open(fd), is_open(60), is_open(61), is_open(69));
    close(fd);
}

TEST(too_many) {
    struct rlimit before, small;
    int ends[2], count = 0, opened[64];
    MUST(getrlimit(RLIMIT_NOFILE, &before));
    small = before;
    small.rlim_cur = 32;
    MUST(setrlimit(RLIMIT_NOFILE, &small));
    int first = MUST(open("/dev/null", O_RDONLY));
    while (count < COUNT(opened) && (opened[count] = open("/dev/null", O_RDONLY)) != -1) count++;
    say("%s, the last one is %d", error_name(errno), opened[count - 1]);
    SHOW(dup(first));
    SHOW(fcntl(first, F_DUPFD, 0));
    SHOW(dup2(first, 31));
    SHOW(dup2(first, 32));
    SHOW(fcntl(first, F_DUPFD, 32));
    close(opened[--count]);
    // A pipe needs two.
    SHOW(pipe(ends));
    SHOW(open("/dev/null", O_RDONLY));
    MUST(setrlimit(RLIMIT_NOFILE, &before));
    SHOW(dup2(first, 32));
    close(32);
    close(31);
    while (count > 0) close(opened[--count]);
    close(first);
}

TEST(high_numbers) {
    struct rlimit before, more;
    char text[8] = "";
    MUST(getrlimit(RLIMIT_NOFILE, &before));
    more = before;
    more.rlim_cur = 20000;
    MUST(setrlimit(RLIMIT_NOFILE, &more));
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    SHOW(dup2(fd, 19999));
    SHOW(dup2(fd, 20000));
    SHOW(write(19999, "high", 4));
    SHOW(pread(fd, text, 8, 0));
    say("%s", text);
    // Open files stay when the limit gets smaller.
    MUST(setrlimit(RLIMIT_NOFILE, &before));
    SHOW(write(19999, "er", 2));
    SHOW(close(19999));
    close(fd);
    unlink("file");
}

TEST(in_a_child) {
    char text[8] = "";
    write_file("file", "0123456789");
    int fd = MUST(open("file", O_RDONLY)), copy = MUST(dup(fd));
    pid_t child = CHILD(
        MUST(read(fd, text, 4));
        say("in the child: %s", text);
        open("file", O_RDONLY);
        close(copy);
        fcntl(fd, F_SETFD, FD_CLOEXEC);
    );
    say("%s", outcome(child));
    // Both have the same open file, but tables of their own.
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(fcntl(fd, F_GETFD));
    say("the copy is open: %d, what the child opened: %d", is_open(copy), is_open(copy + 1));
    close(fd);
    close(copy);
    unlink("file");
}

ROLE(open_numbers) {
    char text[8] = "";
    for (int i = 0; i < argc; i++) say("  %d: %s", atoi(argv[i]), is_open(atoi(argv[i])) ? "open" : "closed");
    SHOW(read(70, text, 4));
    say("  %s", text);
    return 0;
}

TEST(in_a_new_program) {
    char text[8];
    write_file("file", "0123456789");
    int fd = MUST(open("file", O_RDONLY));
    MUST(dup2(fd, 70));
    MUST(dup3(fd, 71, O_CLOEXEC));
    MUST(dup2(71, 72));
    MUST(dup2(fd, 73));
    MUST(fcntl(73, F_SETFD, FD_CLOEXEC));
    MUST(read(fd, text, 3));
    say("%s", outcome(CHILD(execl(self, self, "@open_numbers", "0", "1", "2", "70", "71", "72", "73", NULL))));
    // Closing on exec has only happened in the child.
    say("still open here: %d", is_open(71));
    for (int i = 70; i < 74; i++) close(i);
    close(fd);
    unlink("file");
}
