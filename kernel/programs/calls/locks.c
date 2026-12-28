// Record locks of processes and of open files, and flock.
#include "linux.h"

static const char *const types[] = {"read", "write", "none"};

static Flock lock_of(int type, i64 start, i64 len) { return (Flock){(i16)type, SEEK_SET, 0, start, len, 0, 0}; }

static const char *set(i64 fd, int command, int type, i64 start, i64 len) {
    Flock lock = lock_of(type, start, len);
    return result(fcntl(fd, command, (i64)PTR(&lock)));
}

/// Who holds something in the way.
static const char *find(i64 fd, int command, int type, i64 start, i64 len) {
    static char texts[4][80];
    static unsigned next;
    char *text = texts[next++ % 4];
    Flock lock = lock_of(type, start, len);
    i64 error = fcntl(fd, command, (i64)PTR(&lock));
    if (error < 0) return result(error);
    if (lock.type == F_UNLCK) return "free";
    format(text, 80, "%s %lld+%lld by %s", types[lock.type], lock.start, lock.len,
        lock.pid == -1 ? "an open file" : lock.pid == sys(NR_getpid) ? "this process" : "another process");
    return text;
}

static void in_child(const char *role) { outcome(MUST(run(role, 0))); }

int main(int argc, char **argv) {
    if (argc > 1) {
        const char *role = argv[1];
        i64 fd = MUST(open("file", O_RDWR, 0));
        if (!strcmp(role, "look")) {
            for (i64 at = 0; at < 100; at += 10)
                say("  %lld: read %s, write %s", at, find(fd, F_GETLK, F_RDLCK, at, 10), find(fd, F_GETLK, F_WRLCK, at, 10));
            say("  everything: %s", find(fd, F_GETLK, F_WRLCK, 0, 0));
        } else if (!strcmp(role, "try")) {
            say("  read %s, write %s, and with a file's lock: read %s, write %s", set(fd, F_SETLK, F_RDLCK, 0, 5),
                set(fd, F_SETLK, F_WRLCK, 0, 5), set(fd, F_OFD_SETLK, F_RDLCK, 0, 5), set(fd, F_OFD_SETLK, F_WRLCK, 0, 5));
        } else if (!strcmp(role, "wait")) {
            // The parent gives it up after a while.
            i64 before = now_ms();
            const char *how = set(fd, F_SETLKW, F_WRLCK, 0, 10);
            say("  waited: %s, %s", how, now_ms() - before >= 80 ? "long enough" : "TOO SHORT");
        } else if (!strcmp(role, "hold")) {
            say("  the child holds 50: %s", set(fd, F_SETLK, F_WRLCK, 50, 10));
            write(20, "x", 1);
            // The parent holds this and will want 50. One of the two has to fail.
            say("  the child waits for 60: %s", set(fd, F_SETLKW, F_WRLCK, 60, 10));
        } else if (!strcmp(role, "flock")) {
            say("  shared %s, alone %s", result(sys(NR_flock, fd, LOCK_SH | LOCK_NB)), result(sys(NR_flock, fd, LOCK_EX | LOCK_NB)));
        } else if (!strcmp(role, "flock-wait")) {
            i64 before = now_ms();
            const char *how = result(sys(NR_flock, fd, LOCK_EX));
            say("  waited: %s, %s", how, now_ms() - before >= 80 ? "long enough" : "TOO SHORT");
        } else if (!strcmp(role, "inherited")) {
            say("  the child changes the parent's flock: %s", result(sys(NR_flock, 3, LOCK_SH | LOCK_NB)));
        }
        return 0;
    }
    write_file("file", "0123456789");
    i64 fd = MUST(open("file", O_RDWR, 0)); // 3
    say("-- one process");
    say("%s", set(fd, F_SETLK, F_RDLCK, 0, 10));
    say("%s", set(fd, F_SETLK, F_WRLCK, 20, 10));
    say("%s", set(fd, F_SETLK, F_WRLCK, 25, 20));
    say("%s", set(fd, F_SETLK, F_UNLCK, 30, 5));
    say("%s", set(fd, F_SETLK, F_RDLCK, 28, 1));
    say("%s", set(fd, F_SETLK, F_WRLCK, 80, 0));
    say("%s", find(fd, F_GETLK, F_WRLCK, 0, 0));
    in_child("look");
    say("%s", set(fd, F_SETLK, F_UNLCK, 0, 0));
    in_child("look");

    say("-- wrong ones");
    say("type 3: %s", set(fd, F_SETLK, 3, 0, 1));
    say("start -1: %s", set(fd, F_SETLK, F_RDLCK, -1, 1));
    say("length -5: %s", set(fd, F_SETLK, F_RDLCK, 10, -5));
    in_child("look");
    say("length -50: %s", set(fd, F_SETLK, F_RDLCK, 10, -50));
    say("far: %s", set(fd, F_SETLK, F_RDLCK, 0x7fffffffffffffff, 1));
    say("too far: %s", set(fd, F_SETLK, F_RDLCK, 0x7fffffffffffffff, 2));
    Flock lock = lock_of(F_WRLCK, 0, 1);
    lock.whence = 7;
    SHOW(fcntl(fd, F_SETLK, (i64)PTR(&lock)));
    lock = lock_of(F_WRLCK, -3, 2), lock.whence = SEEK_END;
    SHOW(fcntl(fd, F_SETLK, (i64)PTR(&lock)));
    lseek(fd, 4, SEEK_SET);
    lock = lock_of(F_WRLCK, 1, 1), lock.whence = SEEK_CUR;
    SHOW(fcntl(fd, F_SETLK, (i64)PTR(&lock)));
    in_child("look");
    SHOW(fcntl(fd, F_SETLK, (i64)PTR(BAD)));
    SHOW(fcntl(99, F_SETLK, (i64)PTR(&lock)));
    say("find type 2: %s", find(fd, F_GETLK, F_UNLCK, 0, 1));
    i64 reader = MUST(open("file", O_RDONLY, 0)), writer = MUST(open("file", O_WRONLY, 0));
    say("reader: read %s, write %s", set(reader, F_SETLK, F_RDLCK, 0, 1), set(reader, F_SETLK, F_WRLCK, 0, 1));
    say("writer: read %s, write %s", set(writer, F_SETLK, F_RDLCK, 0, 1), set(writer, F_SETLK, F_WRLCK, 0, 1));
    i64 folder = MUST(open(".", O_RDONLY, 0));
    say("folder: read %s, write %s", set(folder, F_SETLK, F_RDLCK, 0, 1), set(folder, F_SETLK, F_WRLCK, 0, 1));
    i32 ends[2];
    MUST(pipe2(ends, 0));
    say("pipe: read %s, write %s", set(ends[0], F_SETLK, F_RDLCK, 0, 1), set(ends[1], F_SETLK, F_WRLCK, 0, 1));
    close(ends[0]), close(ends[1]), close(folder);
    say("closing any of them ends all:");
    close(reader);
    in_child("look");
    close(writer);

    say("-- between processes");
    set(fd, F_SETLK, F_RDLCK, 0, 10);
    in_child("try");
    set(fd, F_SETLK, F_WRLCK, 0, 10);
    in_child("try");
    i64 child = MUST(run("wait", 0));
    sleep_ms(100);
    set(fd, F_SETLK, F_UNLCK, 0, 10);
    outcome(child);
    say("two that wait for each other:");
    set(fd, F_SETLK, F_WRLCK, 60, 10);
    MUST(pipe2(ends, 0));
    MUST(sys(NR_dup3, ends[1], 20, 0));
    child = MUST(run("hold", 0));
    char byte;
    read(ends[0], &byte, 1);
    sleep_ms(100); // Until the child waits.
    say("  the parent waits for 50: %s", set(fd, F_SETLKW, F_WRLCK, 50, 10));
    set(fd, F_SETLK, F_UNLCK, 60, 10);
    outcome(child);
    say("  %s", set(fd, F_SETLKW, F_WRLCK, 50, 10));
    set(fd, F_SETLK, F_UNLCK, 0, 0);
    close(ends[0]), close(ends[1]), close(20);

    say("-- locks of open files");
    i64 one = MUST(open("file", O_RDWR, 0)), two = MUST(open("file", O_RDWR, 0));
    say("%s", set(one, F_OFD_SETLK, F_WRLCK, 0, 10));
    say("same file %s, other file %s, process %s", set(one, F_OFD_SETLK, F_WRLCK, 5, 10), set(two, F_OFD_SETLK, F_RDLCK, 5, 1),
        set(two, F_SETLK, F_RDLCK, 5, 1));
    say("%s; %s; %s", find(one, F_OFD_GETLK, F_WRLCK, 0, 0), find(two, F_OFD_GETLK, F_WRLCK, 0, 0), find(two, F_GETLK, F_WRLCK, 0, 0));
    in_child("try");
    i64 copy = MUST(sys(NR_dup, one));
    close(one);
    say("a copy keeps it: %s", find(two, F_OFD_GETLK, F_WRLCK, 0, 0));
    close(copy);
    say("the last one ends it: %s", find(two, F_OFD_GETLK, F_WRLCK, 0, 0));
    lock = lock_of(F_WRLCK, 0, 1), lock.pid = 5;
    SHOW(fcntl(two, F_OFD_SETLK, (i64)PTR(&lock)));
    SHOW(fcntl(two, F_OFD_GETLK, (i64)PTR(&lock)));
    close(two);

    say("-- flock");
    SHOW(sys(NR_flock, fd, LOCK_EX));
    in_child("flock");
    SHOW(sys(NR_flock, fd, LOCK_SH));
    in_child("flock");
    in_child("inherited");
    SHOW(sys(NR_flock, fd, LOCK_EX));
    one = MUST(open("file", O_RDONLY, 0));
    SHOW(sys(NR_flock, one, LOCK_SH | LOCK_NB));
    in_child("inherited");
    SHOW(sys(NR_flock, one, LOCK_SH | LOCK_NB));
    SHOW(sys(NR_flock, one, LOCK_EX | LOCK_NB));
    SHOW(sys(NR_flock, one, LOCK_UN));
    SHOW(sys(NR_flock, one, LOCK_UN));
    SHOW(sys(NR_flock, fd, LOCK_EX));
    child = MUST(run("flock-wait", 0));
    sleep_ms(100);
    SHOW(sys(NR_flock, fd, LOCK_UN));
    outcome(child);
    SHOW(sys(NR_flock, fd, 0));
    SHOW(sys(NR_flock, fd, LOCK_SH | LOCK_EX));
    SHOW(sys(NR_flock, fd, LOCK_NB));
    SHOW(sys(NR_flock, fd, 16));
    SHOW(sys(NR_flock, 99, LOCK_SH));
    MUST(pipe2(ends, 0));
    SHOW(sys(NR_flock, ends[0], LOCK_EX | LOCK_NB));
    SHOW(sys(NR_flock, ends[1], LOCK_EX | LOCK_NB));
    i64 path = MUST(open("file", O_PATH, 0));
    SHOW(sys(NR_flock, path, LOCK_SH));
    say("flock and record locks do not meet: %s", set(fd, F_SETLK, F_WRLCK, 0, 0));
    return 0;
}
