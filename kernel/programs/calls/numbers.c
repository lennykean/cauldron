// The numbers of open files: dup, dup3, fcntl, close, close_range.
#include "linux.h"

/// Which numbers up to 40 are in use, and which of those close on exec.
static const char *in_use(void) {
    static char text[256];
    size_t at = 0;
    text[0] = 0;
    for (int fd = 0; fd < 40; fd++) {
        i64 flags = fcntl(fd, F_GETFD, 0);
        if (flags >= 0) at += format(text + at, sizeof text - at, " %d%s", fd, flags & 1 ? "x" : "");
    }
    return text;
}

int main(int, char **) {
    i64 fd = SHOW(open("file", O_RDWR | O_CREAT | O_CLOEXEC, 0644));
    MUST(write(fd, "0123456789", 10));

    say("-- dup");
    SHOW(sys(NR_dup, fd));
    SHOW(sys(NR_dup, 99));
    SHOW(sys(NR_dup, -1));
    SHOW(sys(NR_dup3, fd, 10, 0));
    SHOW(sys(NR_dup3, fd, 11, O_CLOEXEC));
    SHOW(sys(NR_dup3, fd, fd, 0));
    SHOW(sys(NR_dup3, 99, 99, 0));
    SHOW(sys(NR_dup3, 99, 12, 0));
    SHOW(sys(NR_dup3, fd, 12, O_NONBLOCK));
    SHOW(sys(NR_dup3, fd, -1, 0));
    SHOW(sys(NR_dup3, fd, 1 << 30, 0));
    SHOW(sys(NR_dup3, 99, 1 << 30, 0));
    say("in use:%s", in_use());
    // The position belongs to all of them.
    SHOW(lseek(10, 3, SEEK_SET));
    SHOW(lseek(fd, 0, SEEK_CUR));
    i64 other = MUST(open("file", O_RDONLY, 0));
    SHOW(lseek(other, 0, SEEK_CUR));

    say("-- F_DUPFD");
    SHOW(fcntl(fd, F_DUPFD, 0));
    SHOW(fcntl(fd, F_DUPFD, 20));
    SHOW(fcntl(fd, F_DUPFD, 20));
    SHOW(fcntl(fd, F_DUPFD_CLOEXEC, 30));
    SHOW(fcntl(fd, F_DUPFD, -1));
    SHOW(fcntl(fd, F_DUPFD, 1 << 30));
    SHOW(fcntl(99, F_DUPFD, -1));
    say("in use:%s", in_use());
    SHOW(fcntl(fd, F_DUPFD_QUERY, fd));
    SHOW(fcntl(fd, F_DUPFD_QUERY, 10));
    SHOW(fcntl(fd, F_DUPFD_QUERY, other));

    say("-- F_SETFD");
    static const i64 values[] = {1, 0, 2, 3, -1, 0x100};
    for (size_t i = 0; i < COUNT(values); i++) {
        i64 value = fcntl(fd, F_SETFD, values[i]);
        say("F_SETFD %lld = %s, then %s", values[i], result(value), result(fcntl(fd, F_GETFD, 0)));
    }
    SHOW(fcntl(99, F_SETFD, 1));
    SHOW(fcntl(99, F_GETFD, 0));
    SHOW(fcntl(99, 12345, 0));
    SHOW(fcntl(fd, 12345, 0));
    SHOW(fcntl(fd, -1, 0));

    say("-- owners");
    SHOW(fcntl(fd, F_GETOWN, 0));
    SHOW(fcntl(fd, F_SETOWN, 1));
    SHOW(fcntl(fd, F_GETOWN, 0));
    SHOW(fcntl(fd, F_SETOWN, -1));
    SHOW(fcntl(fd, F_SETOWN, 99999));
    SHOW(fcntl(fd, F_GETOWN, 0));
    SHOW(fcntl(fd, F_SETOWN, 0));
    SHOW(fcntl(fd, F_GETOWN, 0));
    SHOW(fcntl(fd, F_SETOWN, 1ll << 31));
    struct { i32 type, pid; } owner = {1, 1};
    SHOW(fcntl(fd, F_SETOWN_EX, PTR(&owner)));
    owner.type = owner.pid = 9;
    SHOW(fcntl(fd, F_GETOWN_EX, PTR(&owner)));
    say("%d %d", owner.type, owner.pid);
    owner.type = 5;
    SHOW(fcntl(fd, F_SETOWN_EX, PTR(&owner)));
    SHOW(fcntl(fd, F_SETOWN_EX, PTR(BAD)));
    SHOW(fcntl(fd, F_GETOWN_EX, PTR(BAD)));
    SHOW(fcntl(fd, F_GETSIG, 0));
    SHOW(fcntl(fd, F_SETSIG, 10));
    SHOW(fcntl(fd, F_GETSIG, 0));
    SHOW(fcntl(fd, F_SETSIG, 65));
    SHOW(fcntl(fd, F_SETSIG, 64));
    SHOW(fcntl(fd, F_SETSIG, 0));

    say("-- others");
    SHOW(fcntl(fd, F_GETLEASE, 0));
    SHOW(fcntl(fd, F_SETLEASE, F_RDLCK));
    SHOW(fcntl(fd, F_SETLEASE, F_UNLCK));
    SHOW(fcntl(fd, F_NOTIFY, 0));
    SHOW(fcntl(fd, F_GETPIPE_SZ, 0));
    SHOW(fcntl(fd, F_SETPIPE_SZ, 4096));
    SHOW(fcntl(fd, F_GET_SEALS, 0));
    SHOW(fcntl(fd, F_ADD_SEALS, 0));
    u64 hint = 9;
    SHOW(fcntl(fd, F_GET_RW_HINT, PTR(&hint)));
    say("%llu", hint);
    hint = 2;
    SHOW(fcntl(fd, F_SET_RW_HINT, PTR(&hint)));
    hint = 9;
    SHOW(fcntl(fd, F_GET_RW_HINT, PTR(&hint)));
    say("%llu", hint);
    hint = 77;
    SHOW(fcntl(fd, F_SET_RW_HINT, PTR(&hint)));

    say("-- close");
    SHOW(close(30));
    SHOW(close(30));
    SHOW(close(-1));
    SHOW(close(1 << 30));
    SHOW(open("file", O_RDONLY, 0));
    SHOW(close(10));
    SHOW(open("file", O_RDONLY, 0));
    say("in use:%s", in_use());

    say("-- close_range");
    SHOW(sys(NR_close_range, 5, 4, 0));
    SHOW(sys(NR_close_range, 5, 5, 1));
    SHOW(sys(NR_close_range, 5, 7, 4));
    say("in use:%s", in_use());
    SHOW(sys(NR_close_range, 5, 7, 0));
    SHOW(sys(NR_close_range, 5, 7, 0));
    say("in use:%s", in_use());
    SHOW(sys(NR_close_range, 11, ~0u, 4));
    say("in use:%s", in_use());
    SHOW(sys(NR_close_range, 11, ~0u, 2));
    say("in use:%s", in_use());
    SHOW(sys(NR_close_range, 1000000, ~0u, 0));
    for (i64 more = 0; more >= 0;) {
        more = sys(NR_dup, 0);
        if (more < 0 || more == 1023) say("dup = %s", result(more));
    }
    SHOW(open("file", O_RDONLY, 0));
    // Does this one exist after it could not be opened?
    SHOW(open("late", O_RDWR | O_CREAT, 0600));
    i32 ends[2] = {-5, -5};
    SHOW(close(1023));
    SHOW(pipe2(ends, 0));
    say("%d %d", ends[0], ends[1]);
    SHOW(sys(NR_dup, 0));
    SHOW(sys(NR_dup, 0));
    SHOW(sys(NR_close_range, 3, ~0u, 0));
    Stat st;
    SHOW(stat("late", &st));
    return 0;
}
