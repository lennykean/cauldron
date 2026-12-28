// memfd_create and seals.
#include "linux.h"

enum { SEAL = 1, SHRINK = 2, GROW = 4, WRITE = 8, FUTURE_WRITE = 16, EXEC = 32 };
static char buffer[5000];

static const char *link_of(i64 fd) {
    static char path[40], text[400];
    format(path, sizeof path, "/proc/self/fd/%d", (int)fd);
    i64 length = sys(NR_readlinkat, AT_FDCWD, path, text, sizeof text - 1);
    if (length < 0) return result(length);
    text[length] = 0;
    return text;
}

static void show(const char *what, i64 fd) {
    Stat st;
    i64 error = fstat(fd, &st);
    if (error < 0) return say("%s: %s", what, result(error));
    say("%s: mode %o, %d links, size %lld, %lld blocks, F_GETFL %llo, F_GETFD %lld, seals %s", what, st.mode, st.nlink, st.size,
        st.blocks, fcntl(fd, F_GETFL, 0), fcntl(fd, F_GETFD, 0), result(fcntl(fd, F_GET_SEALS, 0)));
}

int main(int, char **) {
    static char name[300];
    memset(name, 'n', 299);
    say("-- flags");
    for (u32 flags = 0; flags < 0x20; flags++) {
        // Huge pages depend on how the machine is set up.
        if (flags & 4) continue;
        i64 fd = sys(NR_memfd_create, "name", flags);
        if (fd < 0) { say("flags %x: %s", flags, result(fd)); continue; }
        format(buffer, 100, "flags %x", flags);
        show(buffer, fd);
        close(fd);
    }
    SHOW(sys(NR_memfd_create, "name", 0x100));
    SHOW(sys(NR_memfd_create, "name", 0x80000000));
    SHOW(sys(NR_memfd_create, BAD, 0));
    SHOW(sys(NR_memfd_create, name, 0));
    name[250] = 0;
    SHOW(sys(NR_memfd_create, name, 0));
    name[249] = 0;
    i64 fd = SHOW(sys(NR_memfd_create, name, 0));
    close(fd);
    fd = MUST(sys(NR_memfd_create, "", 0));
    show("empty name", fd);
    say("%s", link_of(fd));

    say("-- as a file");
    fd = MUST(sys(NR_memfd_create, "a/b", 3));
    say("%s", link_of(fd));
    SHOW(write(fd, "hello", 5));
    show("written", fd);
    SHOW(sys(NR_ftruncate, fd, 10000));
    show("grown", fd);
    SHOW(sys(NR_fallocate, fd, 0, 0, 5000));
    show("allocated", fd);
    char path[40];
    format(path, sizeof path, "/proc/self/fd/%d", (int)fd);
    i64 again = MUST(open(path, O_RDONLY, 0));
    SHOW(read(again, buffer, 10));
    SHOW(lseek(fd, 0, SEEK_CUR));
    Statfs fs;
    SHOW(sys(NR_fstatfs, fd, &fs));
    say("type %llx", fs.type);
    SHOW(sys(NR_fchmod, fd, 0600));
    SHOW(sys(NR_fsetxattr, fd, "user.x", "x", 1, 0));
    SHOW(sys(NR_linkat, fd, "", AT_FDCWD, "linked", AT_EMPTY_PATH));
    SHOW(sys(NR_linkat, AT_FDCWD, path, AT_FDCWD, "linked", AT_SYMLINK_FOLLOW));

    say("-- each seal");
    static const u32 seals[] = {SEAL, SHRINK, GROW, WRITE, FUTURE_WRITE, EXEC, SHRINK | GROW | WRITE, 64, 0, 0x80000000, 3 | 64};
    for (size_t i = 0; i < COUNT(seals); i++) {
        fd = MUST(sys(NR_memfd_create, "sealed", 2));
        MUST(write(fd, "0123456789", 10));
        say("seal %x: %s, then %s", seals[i], result(fcntl(fd, F_ADD_SEALS, seals[i])), result(fcntl(fd, F_GET_SEALS, 0)));
        say("  write inside %s, across %s, at the end %s, nothing %s", result(sys(NR_pwrite64, fd, "ab", 2, 0)),
            result(sys(NR_pwrite64, fd, "ab", 2, 9)), result(sys(NR_pwrite64, fd, "ab", 2, 20)), result(sys(NR_pwrite64, fd, "", 0, 0)));
        say("  shrink %s, grow %s, same %s", result(sys(NR_ftruncate, fd, 5)), result(sys(NR_ftruncate, fd, 50)),
            result(sys(NR_ftruncate, fd, 50)));
        say("  allocate inside %s, behind %s, keep %s, punch %s", result(sys(NR_fallocate, fd, 0, 0, 5)),
            result(sys(NR_fallocate, fd, 0, 0, 100)), result(sys(NR_fallocate, fd, 1, 0, 200)), result(sys(NR_fallocate, fd, 3, 0, 5)));
        say("  chmod 0600 %s, chmod 0777 %s, chmod 0755 %s", result(sys(NR_fchmod, fd, 0600)), result(sys(NR_fchmod, fd, 0777)),
            result(sys(NR_fchmod, fd, 0755)));
        say("  another seal %s, then %s", result(fcntl(fd, F_ADD_SEALS, SEAL)), result(fcntl(fd, F_GET_SEALS, 0)));
        say("  one more %s", result(fcntl(fd, F_ADD_SEALS, GROW)));
        close(fd);
    }

    say("-- writes across a page with a growth seal");
    fd = MUST(sys(NR_memfd_create, "sealed", 2));
    MUST(sys(NR_ftruncate, fd, 6000));
    MUST(fcntl(fd, F_ADD_SEALS, GROW));
    memset(buffer, 'x', sizeof buffer);
    SHOW(sys(NR_pwrite64, fd, buffer, 5000, 0));
    SHOW(sys(NR_pwrite64, fd, buffer, 5000, 3000));
    SHOW(sys(NR_pwrite64, fd, buffer, 5000, 1000));
    SHOW(sys(NR_pwrite64, fd, buffer, 100, 5950));
    show("after", fd);

    say("-- not for others");
    fd = MUST(sys(NR_memfd_create, "plain", 0));
    SHOW(fcntl(fd, F_GET_SEALS, 0));
    SHOW(fcntl(fd, F_ADD_SEALS, WRITE));
    fd = MUST(sys(NR_memfd_create, "sealed", 2));
    format(path, sizeof path, "/proc/self/fd/%d", (int)fd);
    i64 reader = MUST(open(path, O_RDONLY, 0));
    SHOW(fcntl(reader, F_GET_SEALS, 0));
    SHOW(fcntl(reader, F_ADD_SEALS, WRITE));
    fd = MUST(open("file", O_RDWR | O_CREAT, 0644));
    SHOW(fcntl(fd, F_GET_SEALS, 0));
    SHOW(fcntl(fd, F_ADD_SEALS, WRITE));
    i32 ends[2];
    MUST(pipe2(ends, 0));
    SHOW(fcntl(ends[0], F_GET_SEALS, 0));
    SHOW(fcntl(ends[1], F_ADD_SEALS, WRITE));
    fd = MUST(open("/dev/null", O_RDWR, 0));
    SHOW(fcntl(fd, F_GET_SEALS, 0));
    fd = MUST(open(".", O_RDONLY, 0));
    SHOW(fcntl(fd, F_GET_SEALS, 0));
    return 0;
}
