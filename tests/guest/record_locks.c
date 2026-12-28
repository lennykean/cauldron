// Locks on parts of files with fcntl. They belong to the process, with surprising rules.
// SQLite, Berkeley DB and dpkg depend on them.
#include "events.h"
#include "tools.h"
#include <sys/file.h>

static int open_file(void) {
    return MUST(open("file", O_RDWR | O_CREAT, 0644));
}

static int lock(int fd, int command, int type, off_t start, off_t length) {
    struct flock range = {.l_type = type, .l_whence = SEEK_SET, .l_start = start, .l_len = length};
    return fcntl(fd, command, &range);
}

// Who is in the way of an exclusive lock on this range? Always asked by another process,
// because a process never gets into its own way.
static void who_has(off_t start, off_t length) {
    pid_t parent = getpid();
    outcome(CHILD(
        struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_start = start, .l_len = length};
        MUST(fcntl(open_file(), F_GETLK, &range));
        if (range.l_type == F_UNLCK) say("%ld, %ld bytes: free", (long)start, (long)length);
        else say("%ld, %ld bytes: %s lock at %ld, %ld bytes, by the %s", (long)start, (long)length,
            range.l_type == F_RDLCK ? "shared" : "exclusive", (long)range.l_start, (long)range.l_len,
            range.l_pid == parent ? "parent" : range.l_pid == -1 ? "open file" : "wrong process")));
}

TEST(ranges) {
    int fd = open_file();
    SHOW(lock(fd, F_SETLK, F_WRLCK, 10, 10));
    SHOW(lock(fd, F_SETLK, F_RDLCK, 30, 10));
    who_has(0, 10);
    who_has(0, 11);
    who_has(19, 100);
    who_has(20, 10);
    who_has(20, 100);
    say("%s", outcome(CHILD(
        int own = open_file();
        SHOW(lock(own, F_SETLK, F_WRLCK, 15, 1));
        SHOW(lock(own, F_SETLK, F_RDLCK, 15, 1));
        SHOW(lock(own, F_SETLK, F_RDLCK, 35, 1));
        SHOW(lock(own, F_SETLK, F_WRLCK, 35, 1));
        SHOW(lock(own, F_SETLK, F_WRLCK, 20, 10)))));
    close(fd);
    unlink("file");
}

TEST(split_and_merge) {
    int fd = open_file();
    MUST(lock(fd, F_SETLK, F_WRLCK, 0, 100));
    SHOW(lock(fd, F_SETLK, F_UNLCK, 40, 20));
    who_has(0, 100);
    who_has(40, 20);
    who_has(50, 100);
    // A different kind in the middle
    SHOW(lock(fd, F_SETLK, F_RDLCK, 10, 10));
    who_has(0, 100);
    who_has(10, 5);
    who_has(20, 5);
    // Neighbours of the same kind become one.
    MUST(lock(fd, F_SETLK, F_WRLCK, 10, 10));
    MUST(lock(fd, F_SETLK, F_WRLCK, 40, 20));
    who_has(5, 1);
    SHOW(lock(fd, F_SETLK, F_UNLCK, 0, 0));
    who_has(0, 0);
    close(fd);
    unlink("file");
}

TEST(to_the_end) {
    int fd = open_file();
    MUST(write(fd, "0123456789", 10));
    // A length of 0 means everything from there on, also what comes later.
    SHOW(lock(fd, F_SETLK, F_WRLCK, 5, 0));
    who_has(1000000, 1);
    who_has(0, 5);
    MUST(lock(fd, F_SETLK, F_UNLCK, 0, 0));
    struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_END, .l_start = -4, .l_len = 2};
    SHOW(fcntl(fd, F_SETLK, &range));
    who_has(0, 0);
    MUST(lock(fd, F_SETLK, F_UNLCK, 0, 0));
    // A negative length means the bytes before.
    MUST(lseek(fd, 8, SEEK_SET));
    range = (struct flock){.l_type = F_WRLCK, .l_whence = SEEK_CUR, .l_start = 0, .l_len = -3};
    SHOW(fcntl(fd, F_SETLK, &range));
    who_has(0, 0);
    close(fd);
    unlink("file");
}

// SQLite locks bytes at 1 GB, which most databases never reach.
TEST(like_sqlite) {
    enum { PENDING = 0x40000000, RESERVED, SHARED, SHARED_SIZE = 510 };
    int fd = open_file();
    // To read
    MUST(lock(fd, F_SETLK, F_RDLCK, PENDING, 1));
    MUST(lock(fd, F_SETLK, F_RDLCK, SHARED, SHARED_SIZE));
    MUST(lock(fd, F_SETLK, F_UNLCK, PENDING, 1));
    // To write
    MUST(lock(fd, F_SETLK, F_WRLCK, RESERVED, 1));
    say("%s", outcome(CHILD(
        int own = open_file();
        SHOW(lock(own, F_SETLK, F_RDLCK, SHARED, SHARED_SIZE));
        SHOW(lock(own, F_SETLK, F_WRLCK, RESERVED, 1)))));
    MUST(lock(fd, F_SETLK, F_WRLCK, PENDING, 1));
    SHOW(lock(fd, F_SETLK, F_WRLCK, SHARED, SHARED_SIZE));
    say("%s", outcome(CHILD(SHOW(lock(open_file(), F_SETLK, F_RDLCK, PENDING, 1)))));
    // Back to reading, and done
    MUST(lock(fd, F_SETLK, F_RDLCK, SHARED, SHARED_SIZE));
    MUST(lock(fd, F_SETLK, F_UNLCK, PENDING, 2));
    who_has(0, 0);
    MUST(lock(fd, F_SETLK, F_UNLCK, 0, 0));
    who_has(0, 0);
    close(fd);
    unlink("file");
}

TEST(same_process) {
    int first = open_file(), second = open_file();
    SHOW(lock(first, F_SETLK, F_WRLCK, 0, 10));
    // Not in the way, but replaced
    SHOW(lock(second, F_SETLK, F_RDLCK, 0, 10));
    who_has(0, 10);
    // Closing any descriptor of the file releases everything. Many programs have been surprised.
    close(second);
    who_has(0, 10);
    close(first);
    unlink("file");
}

TEST(errors) {
    int fd = open_file(), reader = MUST(open("file", O_RDONLY)), writer = MUST(open("file", O_WRONLY));
    SHOW(lock(999, F_SETLK, F_WRLCK, 0, 0));
    SHOW(lock(reader, F_SETLK, F_WRLCK, 0, 0));
    SHOW(lock(reader, F_SETLK, F_RDLCK, 0, 0));
    SHOW(lock(writer, F_SETLK, F_RDLCK, 0, 0));
    SHOW(lock(writer, F_SETLK, F_WRLCK, 0, 0));
    SHOW(lock(fd, F_SETLK, 77, 0, 0));
    SHOW(lock(fd, F_SETLK, F_WRLCK, -1, 0));
    SHOW(lock(fd, F_GETLK, F_UNLCK, 0, 0));
    close(fd);
    close(reader);
    close(writer);
    unlink("file");
}

TEST(not_inherited) {
    int fd = open_file();
    MUST(lock(fd, F_SETLK, F_WRLCK, 0, 10));
    say("%s", outcome(CHILD(
        SHOW(lock(fd, F_SETLK, F_WRLCK, 0, 10));
        // This is not its own, so nothing happens.
        SHOW(lock(fd, F_SETLK, F_UNLCK, 0, 10)))));
    who_has(0, 10);
    close(fd);
    unlink("file");
}

ROLE(keep) {
    who_has(0, 10);
    return 0;
}

TEST(after_exec) {
    say("%s", outcome(CHILD(
        int fd = open_file();
        MUST(lock(fd, F_SETLK, F_WRLCK, 0, 10));
        execl(self, self, "@keep", NULL))));
    who_has(0, 10);
    unlink("file");
}

TEST(waiting) {
    int fd = open_file();
    MUST(lock(fd, F_SETLK, F_WRLCK, 0, 10));
    Gate starts = gate();
    pid_t child = CHILD(
        int own = open_file();
        give(starts);
        MUST(lock(own, F_SETLKW, F_WRLCK, 5, 10));
        say("child has it"));
    await(starts);
    until_asleep(child);
    // This part is not enough for the child.
    MUST(lock(fd, F_SETLK, F_UNLCK, 0, 6));
    until_asleep(child);
    say("parent gives the rest back");
    MUST(lock(fd, F_SETLK, F_UNLCK, 0, 10));
    say("%s", outcome(child));
    close_gate(starts);
    close(fd);
    unlink("file");
}

static void nothing(UNUSED int signal) {}

TEST(interrupted) {
    int fd = open_file();
    MUST(lock(fd, F_SETLK, F_WRLCK, 0, 10));
    Gate starts = gate();
    pid_t child = CHILD(
        struct sigaction action = {.sa_handler = nothing};
        sigaction(SIGUSR1, &action, NULL);
        int own = open_file();
        give(starts);
        SHOW(lock(own, F_SETLKW, F_WRLCK, 0, 10)));
    await(starts);
    until_asleep(child);
    kill(child, SIGUSR1);
    say("%s", outcome(child));
    close_gate(starts);
    close(fd);
    unlink("file");
}

// Each one has what the other one wants. The kernel notices, and the second one gets an error.
TEST(deadlock) {
    int fd = open_file();
    MUST(lock(fd, F_SETLK, F_WRLCK, 0, 1));
    Gate starts = gate();
    pid_t child = CHILD(
        int own = open_file();
        MUST(lock(own, F_SETLK, F_WRLCK, 1, 1));
        give(starts);
        MUST(lock(own, F_SETLKW, F_WRLCK, 0, 1));
        say("child has both"));
    await(starts);
    until_asleep(child);
    SHOW(lock(fd, F_SETLKW, F_WRLCK, 1, 1));
    MUST(lock(fd, F_SETLK, F_UNLCK, 0, 1));
    say("%s", outcome(child));
    close_gate(starts);
    close(fd);
    unlink("file");
}

// These are in the way of fcntl's other locks, but belong to the open file, as with flock.
TEST(open_file_locks) {
    int first = open_file(), second = open_file(), copy = MUST(dup(first));
    SHOW(lock(first, F_OFD_SETLK, F_WRLCK, 0, 10));
    SHOW(lock(second, F_OFD_SETLK, F_WRLCK, 5, 10));
    SHOW(lock(second, F_OFD_SETLK, F_WRLCK, 10, 10));
    SHOW(lock(copy, F_OFD_SETLK, F_RDLCK, 0, 5));
    who_has(0, 100);
    who_has(7, 1);
    SHOW(lock(second, F_SETLK, F_WRLCK, 7, 1));
    close(first);
    who_has(7, 1);
    say("%s", outcome(CHILD(SHOW(lock(copy, F_OFD_SETLK, F_UNLCK, 0, 10)))));
    who_has(0, 100);
    struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_pid = 1};
    SHOW(fcntl(second, F_OFD_SETLK, &range));
    close(copy);
    close(second);
    unlink("file");
}

// PHP's opcache has a file without a name, only to lock it.
TEST(without_a_name) {
    int fd = MUST(memfd_create("lock", MFD_CLOEXEC));
    SHOW(lock(fd, F_SETLKW, F_WRLCK, 0, 1));
    Gate starts = gate();
    pid_t child = CHILD(
        SHOW(lock(fd, F_SETLK, F_WRLCK, 0, 1));
        SHOW(lock(fd, F_SETLK, F_WRLCK, 1, 1));
        give(starts);
        SHOW(lock(fd, F_SETLKW, F_RDLCK, 0, 1)));
    await(starts);
    until_asleep(child);
    say("parent gives it back");
    MUST(lock(fd, F_SETLK, F_UNLCK, 0, 1));
    say("%s", outcome(child));
    close_gate(starts);
    close(fd);
}

// The two families know nothing of each other.
TEST(with_flock) {
    int fd = open_file();
    MUST(flock(fd, LOCK_EX));
    say("%s", outcome(CHILD(
        int own = open_file();
        SHOW(lock(own, F_SETLK, F_WRLCK, 0, 0));
        SHOW(flock(own, LOCK_EX | LOCK_NB)))));
    close(fd);
    unlink("file");
}

TEST(lockf) {
    int fd = open_file();
    MUST(write(fd, "0123456789", 10));
    // It begins at the position of the file.
    MUST(lseek(fd, 4, SEEK_SET));
    SHOW(lockf(fd, F_TLOCK, 3));
    SHOW(lockf(fd, F_TEST, 3));
    who_has(0, 0);
    say("%s", outcome(CHILD(
        int own = open_file();
        MUST(lseek(own, 4, SEEK_SET));
        SHOW(lockf(own, F_TEST, 3));
        SHOW(lockf(own, F_TLOCK, 3)))));
    SHOW(lockf(fd, F_ULOCK, 3));
    who_has(0, 0);
    close(fd);
    unlink("file");
}
