// Locks on whole files with flock. They belong to the open file, not to the process.
// Package managers, cron and many servers use them to run only once.
#include "events.h"
#include "tools.h"
#include <sys/file.h>

static int open_file(void) {
    return MUST(open("file", O_RDWR | O_CREAT, 0644));
}

TEST(exclusive) {
    int first = open_file(), second = open_file();
    SHOW(flock(first, LOCK_EX));
    // The same process, but another opening of the file
    SHOW(flock(second, LOCK_EX | LOCK_NB));
    SHOW(flock(second, LOCK_SH | LOCK_NB));
    // Again is fine.
    SHOW(flock(first, LOCK_EX | LOCK_NB));
    SHOW(flock(first, LOCK_UN));
    SHOW(flock(first, LOCK_UN));
    SHOW(flock(second, LOCK_EX | LOCK_NB));
    close(first);
    close(second);
    unlink("file");
}

TEST(shared) {
    int first = open_file(), second = open_file(), third = open_file();
    SHOW(flock(first, LOCK_SH));
    SHOW(flock(second, LOCK_SH | LOCK_NB));
    SHOW(flock(third, LOCK_EX | LOCK_NB));
    SHOW(flock(first, LOCK_UN));
    SHOW(flock(third, LOCK_EX | LOCK_NB));
    SHOW(flock(second, LOCK_UN));
    SHOW(flock(third, LOCK_EX | LOCK_NB));
    close(first);
    close(second);
    close(third);
    unlink("file");
}

TEST(convert) {
    int first = open_file(), second = open_file();
    MUST(flock(first, LOCK_EX));
    SHOW(flock(first, LOCK_SH));
    SHOW(flock(second, LOCK_SH | LOCK_NB));
    // This fails, and the shared lock is lost too. So the other one succeeds.
    SHOW(flock(first, LOCK_EX | LOCK_NB));
    SHOW(flock(second, LOCK_EX | LOCK_NB));
    SHOW(flock(first, LOCK_SH | LOCK_NB));
    close(first);
    close(second);
    unlink("file");
}

TEST(close_releases) {
    int first = open_file(), copy = MUST(dup(first)), second = open_file();
    MUST(flock(first, LOCK_EX));
    // The copy means the same open file.
    SHOW(flock(copy, LOCK_EX | LOCK_NB));
    SHOW(close(first));
    SHOW(flock(second, LOCK_EX | LOCK_NB));
    SHOW(close(copy));
    SHOW(flock(second, LOCK_EX | LOCK_NB));
    // Unlocking works through any copy.
    copy = MUST(dup(second));
    SHOW(flock(copy, LOCK_UN));
    first = open_file();
    SHOW(flock(first, LOCK_EX | LOCK_NB));
    close(first);
    close(second);
    close(copy);
    unlink("file");
}

TEST(errors) {
    int fd = open_file(), reader = MUST(open("file", O_RDONLY)), folder = MUST(open(".", O_RDONLY));
    SHOW(flock(999, LOCK_EX));
    SHOW(flock(fd, 0));
    SHOW(flock(fd, LOCK_EX | LOCK_SH));
    // It does not matter how the file is open, and folders work too.
    SHOW(flock(reader, LOCK_EX));
    SHOW(flock(folder, LOCK_EX));
    close(fd);
    close(reader);
    close(folder);
    unlink("file");
}

TEST(with_a_child) {
    int fd = open_file();
    MUST(flock(fd, LOCK_EX));
    Gate opened = gate(), go_on = gate();
    // The child inherits the open file, and the lock with it.
    pid_t child = CHILD(
        say("child, through the parent's: %s", result(flock(fd, LOCK_EX | LOCK_NB)));
        int own = open_file();
        say("child, through its own: %s", result(flock(own, LOCK_EX | LOCK_NB)));
        give(opened);
        await(go_on));
    await(opened);
    close(fd);
    fd = open_file();
    say("closed by the parent, but not by the child: %s", result(flock(fd, LOCK_EX | LOCK_NB)));
    give(go_on);
    say("%s", outcome(child));
    say("closed by both: %s", result(flock(fd, LOCK_EX | LOCK_NB)));
    close_gate(opened);
    close_gate(go_on);
    close(fd);
    unlink("file");
}

TEST(waiting) {
    int fd = open_file();
    MUST(flock(fd, LOCK_EX));
    Gate starts = gate();
    pid_t child = CHILD(
        int own = open_file();
        give(starts);
        MUST(flock(own, LOCK_EX));
        say("child has it"));
    await(starts);
    until_asleep(child);
    say("parent gives it back");
    MUST(flock(fd, LOCK_UN));
    say("%s", outcome(child));
    close_gate(starts);
    close(fd);
    unlink("file");
}

static void nothing(UNUSED int signal) {}

TEST(interrupted) {
    int fd = open_file();
    MUST(flock(fd, LOCK_EX));
    Gate starts = gate();
    pid_t child = CHILD(
        struct sigaction action = {.sa_handler = nothing};
        sigaction(SIGUSR1, &action, NULL);
        int own = open_file();
        give(starts);
        SHOW(flock(own, LOCK_EX)));
    await(starts);
    until_asleep(child);
    kill(child, SIGUSR1);
    say("%s", outcome(child));
    close_gate(starts);
    close(fd);
    unlink("file");
}

TEST(killed) {
    int fd = open_file();
    Gate locked = gate();
    pid_t child = CHILD(
        int own = open_file();
        MUST(flock(own, LOCK_EX));
        give(locked);
        pause());
    await(locked);
    SHOW(flock(fd, LOCK_EX | LOCK_NB));
    kill(child, SIGKILL);
    say("%s", outcome(child));
    SHOW(flock(fd, LOCK_EX | LOCK_NB));
    close_gate(locked);
    close(fd);
    unlink("file");
}

// The command `flock` works like this: the lock stays while the other program runs.
ROLE(check) {
    say("after exec: %s", result(flock(atoi(argv[0]), LOCK_EX | LOCK_NB)));
    say("through another opening: %s", result(flock(open_file(), LOCK_EX | LOCK_NB)));
    return 0;
}

TEST(after_exec) {
    int fd = open_file();
    char number[12];
    MUST(flock(fd, LOCK_EX));
    snprintf(number, sizeof number, "%d", fd);
    say("%s", outcome(CHILD(execl(self, self, "@check", number, NULL))));
    close(fd);
    unlink("file");
}

// Several processes add to a number in a file, with each kind of lock.
static void count_with(const char *name, int kind) {
    enum { PROCESSES = 4, ROUNDS = 1000 };
    pid_t children[PROCESSES];
    int count = 0, fd = open_file();
    MUST(pwrite(fd, &count, sizeof count, 0));
    for (int i = 0; i < PROCESSES; i++) {
        children[i] = CHILD(
            int own = open_file();
            struct flock lock = {.l_whence = SEEK_SET};
            for (int j = 0; j < ROUNDS; j++) {
                lock.l_type = F_WRLCK;
                if (kind == 0) MUST(flock(own, LOCK_EX));
                else MUST(fcntl(own, kind, &lock));
                MUST(pread(own, &count, sizeof count, 0));
                count++;
                MUST(pwrite(own, &count, sizeof count, 0));
                lock.l_type = F_UNLCK;
                if (kind == 0) MUST(flock(own, LOCK_UN));
                else MUST(fcntl(own, kind, &lock));
            });
    }
    int failed = 0;
    for (int i = 0; i < PROCESSES; i++) failed += strcmp(outcome(children[i]), "exit 0") != 0;
    MUST(pread(fd, &count, sizeof count, 0));
    say("%s: %d, failed %d", name, count, failed);
    close(fd);
    unlink("file");
}

TEST(count_with_flock) {
    count_with("flock", 0);
}

TEST(count_with_fcntl) {
    count_with("fcntl", F_SETLKW);
}

TEST(count_with_open_file_locks) {
    count_with("open file", F_OFD_SETLKW);
}
