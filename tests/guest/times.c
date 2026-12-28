// The times of files: setting them, and which calls change them.
#include "tools.h"

// The clock for files moves in steps of up to 10 ms.
enum { STEP = 30 };

static bool later(struct timespec a, struct timespec b) {
    return a.tv_sec > b.tv_sec || (a.tv_sec == b.tv_sec && a.tv_nsec > b.tv_nsec);
}

static struct stat facts(const char *path) {
    struct stat st = {0};
    MUST(fstatat(AT_FDCWD, path, &st, AT_SYMLINK_NOFOLLOW));
    return st;
}

static void show(const char *path) {
    struct stat st = facts(path);
    say("%s: read %lld.%09ld, changed %lld.%09ld", path, (long long)st.st_atim.tv_sec, st.st_atim.tv_nsec,
        (long long)st.st_mtim.tv_sec, st.st_mtim.tv_nsec);
}

// Gives a file old times, so that every change is visible.
static struct stat make_old(const char *path) {
    const struct timespec old[2] = {{1000000000, 0}, {1000000000, 0}};
    MUST(utimensat(AT_FDCWD, path, old, AT_SYMLINK_NOFOLLOW));
    struct stat st = facts(path);
    sleep_ms(STEP);
    return st;
}

static void compare(const char *path, struct stat before, const char *what) {
    struct stat after = facts(path);
    bool a = later(after.st_atim, before.st_atim), m = later(after.st_mtim, before.st_mtim), c = later(after.st_ctim, before.st_ctim);
    say("%s:%s%s%s%s", what, a ? " atime" : "", m ? " mtime" : "", c ? " ctime" : "", a || m || c ? "" : " nothing");
}

// Which times of a file does this change?
#define CHANGED(path, ...) do { \
    struct stat before = make_old(path); \
    __VA_ARGS__; \
    compare(path, before, #__VA_ARGS__); \
} while (0)

TEST(new_file) {
    struct timespec before, after;
    clock_gettime(CLOCK_REALTIME, &before);
    before.tv_sec--;
    write_file("file", "");
    clock_gettime(CLOCK_REALTIME, &after);
    struct stat st = facts("file");
    say("between before and after: %d", later(st.st_mtim, before) && !later(st.st_mtim, after));
    say("all are the same: %d", !memcmp(&st.st_atim, &st.st_mtim, sizeof st.st_atim) && !memcmp(&st.st_mtim, &st.st_ctim, sizeof st.st_atim));
    // `make` depends on this one.
    sleep_ms(STEP);
    write_file("second", "");
    say("the next file is newer: %d", later(facts("second").st_mtim, st.st_mtim));
    unlink("file");
    unlink("second");
}

TEST(set_times) {
    struct timespec times[2] = {{1000000001, 123456789}, {1500000002, 999999999}};
    write_file("file", "");
    SHOW(utimensat(AT_FDCWD, "file", times, 0));
    show("file");
    times[0] = (struct timespec){0, UTIME_OMIT};
    times[1] = (struct timespec){1600000003, 0};
    SHOW(utimensat(AT_FDCWD, "file", times, 0));
    show("file");
    times[0] = (struct timespec){1700000004, 4};
    times[1] = (struct timespec){0, UTIME_OMIT};
    SHOW(utimensat(AT_FDCWD, "file", times, 0));
    show("file");
    int fd = MUST(open("file", O_RDONLY));
    times[1] = (struct timespec){1700000005, 5};
    SHOW(futimens(fd, times));
    show("file");
    struct timeval old[2] = {{1200000000, 123456}, {1300000000, 654321}};
    SHOW(utimes("file", old));
    show("file");
    close(fd);
    unlink("file");
}

TEST(set_to_now) {
    struct timespec start, times[2] = {{0, UTIME_NOW}, {0, UTIME_OMIT}};
    clock_gettime(CLOCK_REALTIME, &start);
    start.tv_sec--;
    write_file("file", "");
    make_old("file");
    SHOW(utimensat(AT_FDCWD, "file", times, 0));
    struct stat st = facts("file");
    say("now: %d, not touched: %d", later(st.st_atim, start), st.st_mtime == 1000000000);
    make_old("file");
    SHOW(utimensat(AT_FDCWD, "file", NULL, 0));
    st = facts("file");
    say("now: %d %d, the same: %d", later(st.st_atim, start), later(st.st_mtim, start), !later(st.st_atim, st.st_mtim) && !later(st.st_mtim, st.st_atim));
    unlink("file");
}

TEST(far_away) {
    const long long seconds[] = {0, -86400, 2147483648, 4294967296, 7258118400};
    write_file("file", "");
    for (int i = 0; i < COUNT(seconds); i++) {
        struct timespec times[2] = {{seconds[i], 1}, {seconds[i], 1}};
        MUST(utimensat(AT_FDCWD, "file", times, 0));
        show("file");
    }
    unlink("file");
}

TEST(errors) {
    const struct timespec wrong[2] = {{1, 1000000000}, {1, 0}}, right[2] = {{1, 0}, {1, 0}}, omit[2] = {{0, UTIME_OMIT}, {0, UTIME_OMIT}};
    write_file("file", "");
    make_old("file");
    SHOW(utimensat(AT_FDCWD, "file", wrong, 0));
    SHOW(utimensat(AT_FDCWD, "none", right, 0));
    SHOW(utimensat(AT_FDCWD, "none", omit, 0));
    SHOW(futimens(999, right));
    show("file");
    unlink("file");
}

TEST(of_links) {
    const struct timespec times[2] = {{1100000000, 0}, {1200000000, 0}};
    write_file("file", "");
    MUST(symlink("file", "link"));
    make_old("file");
    SHOW(utimensat(AT_FDCWD, "link", times, AT_SYMLINK_NOFOLLOW));
    show("link");
    show("file");
    SHOW(utimensat(AT_FDCWD, "link", times, 0));
    show("file");
    unlink("link");
    unlink("file");
}

TEST(reading) {
    char text[4];
    struct stat before;
    write_file("file", "abc");
    int fd = MUST(open("file", O_RDONLY));
    CHANGED("file", pread(fd, text, 3, 0));
    // The time of reading only changes once a day, or if the file was written since then.
    before = facts("file");
    sleep_ms(STEP);
    MUST(pread(fd, text, 3, 0));
    compare("file", before, "reading it again");
    MUST(utimensat(AT_FDCWD, "file", NULL, 0));
    MUST(truncate("file", 2));
    before = facts("file");
    sleep_ms(STEP);
    MUST(pread(fd, text, 3, 0));
    compare("file", before, "reading it after a change");
    close(fd);
    fd = MUST(open("file", O_RDONLY | O_NOATIME));
    CHANGED("file", pread(fd, text, 3, 0));
    CHANGED("file", facts("file"));
    close(fd);
    unlink("file");
}

TEST(writing) {
    write_file("file", "abc");
    int fd = MUST(open("file", O_WRONLY));
    CHANGED("file", write(fd, "x", 1));
    CHANGED("file", write(fd, "", 0));
    CHANGED("file", ftruncate(fd, 1));
    CHANGED("file", truncate("file", 5));
    CHANGED("file", truncate("file", 5));
    CHANGED("file", opens("file", O_WRONLY));
    // Build tools write their marks like this, also if the file is empty already.
    CHANGED("file", opens("file", O_WRONLY | O_TRUNC));
    CHANGED("file", opens("file", O_WRONLY | O_TRUNC));
    CHANGED("file", posix_fallocate(fd, 0, 100));
    close(fd);
    unlink("file");
}

// Others who write to a program with its owner's rights take these away from it.
TEST(losing_rights) {
    write_file("file", "abc");
    MUST(chmod("file", 06777));
    CHANGED("file", outcome(CHILD(MUST(setuid(1000)); MUST(truncate("file", 3)))));
    MUST(chmod("file", 06777));
    CHANGED("file", outcome(CHILD(MUST(setuid(1000)); int fd = MUST(open("file", O_WRONLY)); MUST(ftruncate(fd, 3)))));
    MUST(chmod("file", 06777));
    CHANGED("file", outcome(CHILD(MUST(setuid(1000)); int fd = MUST(open("file", O_WRONLY)); MUST(write(fd, "", 0)))));
    CHANGED("file", outcome(CHILD(MUST(setuid(1000)); int fd = MUST(open("file", O_WRONLY)); MUST(write(fd, "x", 1)))));
    unlink("file");
}

TEST(changing_facts) {
    write_file("file", "abc");
    CHANGED("file", chmod("file", 0600));
    CHANGED("file", chmod("file", 0600));
    CHANGED("file", chown("file", 1, 1));
    CHANGED("file", chown("file", -1, -1));
    CHANGED("file", utimensat(AT_FDCWD, "file", NULL, 0));
    CHANGED("file", link("file", "second"));
    CHANGED("file", unlink("second"));
    CHANGED("file", rename("file", "moved"); rename("moved", "file"));
    unlink("file");
}

TEST(folders) {
    MUST(mkdir("folder", 0755));
    CHANGED("folder", write_file("folder/file", ""));
    CHANGED("folder", write_file("folder/file", "abc"));
    CHANGED("folder", chmod("folder/file", 0600));
    CHANGED("folder", rename("folder/file", "folder/moved"));
    CHANGED("folder", link("folder/moved", "folder/second"));
    CHANGED("folder", unlink("folder/moved"));
    CHANGED("folder", mkdir("folder/inside", 0755));
    CHANGED("folder", write_file("folder/inside/file", ""));
    CHANGED("folder", rename("folder/second", "outside"));
    CHANGED("folder", rename("outside", "folder/second"));
    CHANGED("folder", rmdir("folder/none"));
    unlink("folder/inside/file");
    CHANGED("folder", rmdir("folder/inside"));
    unlink("folder/second");
    rmdir("folder");
}
