// What the flags of open do and leave behind, O_PATH, O_TMPFILE, directories as a start.
#include "linux.h"

static char buffer[256];

/// The flags that F_GETFL shows, in octal.
static void flags_of(const char *name, const char *path, u32 flags) {
    i64 fd = open(path, flags, 0644);
    if (fd < 0) return say("%s %s: %s", name, path, result(fd));
    say("%s %s: F_GETFL %llo, F_GETFD %s", name, path, fcntl(fd, F_GETFL, 0), result(fcntl(fd, F_GETFD, 0)));
    close(fd);
}
#define FLAGS(path, flags) flags_of(#flags, path, flags)

static void flags(void) {
    say("-- flags");
    static const char *const paths[] = {"file", "dir", "pipe", "/dev/null", "/dev/zero"};
    for (size_t i = 0; i < COUNT(paths); i++) {
        const char *path = paths[i];
        FLAGS(path, O_RDONLY | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_CLOEXEC | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_APPEND | O_SYNC | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_DSYNC | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_CREAT | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_CREAT | O_TRUNC | O_NOCTTY | O_NONBLOCK);
        FLAGS(path, O_RDONLY | O_NOATIME | O_NONBLOCK);
        FLAGS(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        FLAGS(path, O_RDONLY | O_DIRECTORY | O_NONBLOCK);
        FLAGS(path, O_RDONLY | O_LARGEFILE | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_DIRECT | O_NONBLOCK);
        FLAGS(path, O_RDWR | O_ASYNC | O_NONBLOCK);
        FLAGS(path, O_ACCMODE | O_NONBLOCK);
        FLAGS(path, O_PATH);
        FLAGS(path, O_PATH | O_RDWR | O_APPEND | O_CLOEXEC | O_NOFOLLOW | O_DIRECTORY);
        FLAGS(path, O_PATH | O_RDWR | O_APPEND | O_CLOEXEC | O_NOFOLLOW);
        // Bits that mean nothing.
        FLAGS(path, O_RDONLY | O_NONBLOCK | 0x40000000);
        FLAGS(path, O_RDONLY | O_NONBLOCK | 010);
    }
    i64 fd = MUST(open("file", O_RDWR, 0));
    static const i64 changes[] = {O_APPEND, O_NONBLOCK, O_DIRECT, O_NOATIME, O_ASYNC, O_SYNC, O_RDONLY, O_CLOEXEC, -1, 0};
    for (size_t i = 0; i < COUNT(changes); i++) {
        i64 value = fcntl(fd, F_SETFL, changes[i]);
        say("F_SETFL %llo = %s, then %llo", changes[i], result(value), fcntl(fd, F_GETFL, 0));
    }
    close(fd);
    i32 ends[2];
    static const u32 pipes[] = {0, O_CLOEXEC, O_NONBLOCK, O_DIRECT, O_CLOEXEC | O_NONBLOCK | O_DIRECT, O_APPEND, O_RDWR, 010000000};
    for (size_t i = 0; i < COUNT(pipes); i++) {
        i64 value = pipe2(ends, pipes[i]);
        if (value < 0) { say("pipe2 %o = %s", pipes[i], result(value)); continue; }
        say("pipe2 %o: %d %d, flags %llo %llo, on exec %lld", pipes[i], ends[0], ends[1], fcntl(ends[0], F_GETFL, 0),
            fcntl(ends[1], F_GETFL, 0), fcntl(ends[0], F_GETFD, 0));
        close(ends[0]);
        close(ends[1]);
    }
    SHOW(sys(NR_pipe2, BAD, 0));
    SHOW(open("next", O_RDWR | O_CREAT, 0600)); // Did the pipe that failed leave numbers behind?
    close(3);
}

static void modes(void) {
    say("-- modes");
    static const u32 masks[] = {0, 022, 077, 0777, 07777, 01022};
    for (size_t i = 0; i < COUNT(masks); i++) {
        i64 before = sys(NR_umask, masks[i]);
        i64 after = sys(NR_umask, masks[i]);
        i64 file = open("m1", O_RDWR | O_CREAT | O_EXCL, 07777);
        i64 folder = mkdir("m2", 07777);
        i64 node = sys(NR_mknodat, AT_FDCWD, "m3", S_IFIFO | 07777, 0);
        i64 link = symlink("x", "m4");
        Stat st[4] = {};
        lstat("m1", &st[0]), lstat("m2", &st[1]), lstat("m3", &st[2]), lstat("m4", &st[3]);
        say("umask %o: was %llo, is %llo: %s %o, %s %o, %s %o, %s %o", masks[i], before, after, result(file > 0 ? 0 : file),
            st[0].mode, result(folder), st[1].mode, result(node), st[2].mode, result(link), st[3].mode);
        close(file);
        unlink("m1"), rmdir("m2"), unlink("m3"), unlink("m4");
    }
    sys(NR_umask, 0);
    // A new file can be used in any way, whatever its mode says.
    i64 fd = SHOW(open("m1", O_RDWR | O_CREAT, 0));
    SHOW(write(fd, "x", 1));
    close(fd);
    unlink("m1");
    // Directories that pass on their group.
    MUST(mkdir("group", 0755));
    MUST(sys(NR_fchownat, AT_FDCWD, "group", 0, 77, 0));
    MUST(chmod("group", 02755));
    MUST(open("group/file", O_CREAT | O_RDWR, 02770));
    MUST(mkdir("group/dir", 0700));
    Stat file, folder;
    MUST(stat("group/file", &file));
    MUST(stat("group/dir", &folder));
    say("in a directory with a group: %o %d, %o %d", file.mode, file.gid, folder.mode, folder.gid);
    close(3);
}

static void places(void) {
    say("-- O_PATH");
    i64 fd = SHOW(open("file", O_PATH, 0));
    SHOW(read(fd, buffer, 1));
    SHOW(write(fd, buffer, 1));
    SHOW(sys(NR_pread64, fd, buffer, 1, 0));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(sys(NR_fchmod, fd, 0600));
    SHOW(sys(NR_fchown, fd, 0, 0));
    SHOW(sys(NR_ftruncate, fd, 0));
    SHOW(sys(NR_fsync, fd));
    SHOW(sys(NR_fgetxattr, fd, "user.a", buffer, 10));
    SHOW(sys(NR_utimensat, fd, 0, 0, 0));
    SHOW(sys(NR_utimensat, fd, "", 0, AT_EMPTY_PATH));
    SHOW(sys(NR_ioctl, fd, 0x5401, buffer));
    SHOW(sys(NR_getdents64, fd, buffer, 100));
    SHOW(sys(NR_flock, fd, LOCK_SH));
    SHOW(fcntl(fd, F_SETFL, O_NONBLOCK));
    SHOW(fcntl(fd, F_SETFD, 1));
    SHOW(fcntl(fd, F_GETFD, 0));
    SHOW(fcntl(fd, F_GETOWN, 0));
    Stat st;
    SHOW(fstat(fd, &st));
    Statfs fs;
    SHOW(sys(NR_fstatfs, fd, &fs));
    i64 other = SHOW(sys(NR_dup, fd));
    SHOW(close(other));
    SHOW(sys(NR_fchdir, fd));
    SHOW(sys(NR_openat, fd, "", O_RDONLY, 0));
    SHOW(sys(NR_openat, fd, "x", O_RDONLY, 0));
    say("poll:%s", poll_now(fd, POLLIN | POLLOUT));
    close(fd);
    fd = SHOW(open("link", O_PATH | O_NOFOLLOW, 0));
    SHOW(sys(NR_readlinkat, fd, "", buffer, sizeof buffer));
    SHOW(sys(NR_fchownat, fd, "", 7, 8, AT_EMPTY_PATH));
    SHOW(fstat(fd, &st));
    say("%o %d %d %lld", st.mode, st.uid, st.gid, st.size);
    SHOW(sys(NR_fchmodat2, fd, "", 0600, AT_EMPTY_PATH));
    close(fd);
    fd = SHOW(open("dir", O_PATH, 0));
    SHOW(sys(NR_openat, fd, "x", O_RDWR | O_CREAT, 0600));
    close(4);
    SHOW(sys(NR_getdents64, fd, buffer, 100));
    SHOW(sys(NR_fchdir, fd));
    SHOW(open("x", O_RDONLY, 0));
    close(4);
    SHOW(sys(NR_chdir, ".."));
    close(fd);
    // Files that no program may read can still be opened this way.
    SHOW(sys(NR_mknodat, AT_FDCWD, "socket", S_IFSOCK | 0600, 0));
    SHOW(open("socket", O_RDONLY, 0));
    SHOW(open("socket", O_RDWR | O_CREAT, 0));
    fd = SHOW(open("socket", O_PATH, 0));
    close(fd);
}

// What becomes of a file that gets its name only when it is complete.
static void complete(const char *title, int flags) {
    say("-- %s", title);
    char path[40], name[20];
    i64 fd = MUST(open("dir", O_TMPFILE | O_RDWR | flags, 0600));
    MUST(write(fd, "complete", 8));
    format(path, sizeof path, "/proc/self/fd/%d", (int)fd);
    SHOW(sys(NR_linkat, AT_FDCWD, path, AT_FDCWD, "dir/named", AT_SYMLINK_FOLLOW));
    SHOW(sys(NR_linkat, AT_FDCWD, path, AT_FDCWD, "dir/again", AT_SYMLINK_FOLLOW));
    close(fd);
    // New files get its memory, if it is free.
    for (int i = 0; i < 30; i++) {
        format(name, sizeof name, "dir/other%d", i);
        write_file(name, "something else");
    }
    Stat st;
    if (SHOW(stat("dir/named", &st)) == 0) say("%o, %d links, %lld bytes", st.mode, st.nlink, st.size);
    fd = SHOW(open("dir/named", O_RDWR, 0));
    SHOW(read(fd, buffer, 100));
    SHOW(unlink("dir/named"));
    SHOW(unlink("dir/again"));
    // Once it has lost its last name, it never gets one again.
    if (fd > 0) {
        format(path, sizeof path, "/proc/self/fd/%d", (int)fd);
        SHOW(sys(NR_linkat, AT_FDCWD, path, AT_FDCWD, "dir/named", AT_SYMLINK_FOLLOW));
        close(fd);
    }
    for (int i = 0; i < 30; i++) {
        format(name, sizeof name, "dir/other%d", i);
        MUST(unlink(name));
    }
}

static void nameless(void) {
    complete("a name for a file from O_TMPFILE", 0);
    complete("no name for a file from O_TMPFILE and O_EXCL", O_EXCL);
    say("-- O_TMPFILE");
    SHOW(open("dir", O_TMPFILE | O_RDONLY, 0600));
    SHOW(open("dir", O_TMPFILE | O_RDWR | O_CREAT, 0600));
    SHOW(open("dir", (O_TMPFILE & ~O_DIRECTORY) | O_RDWR, 0600));
    SHOW(open("file", O_TMPFILE | O_RDWR, 0600));
    SHOW(open("none", O_TMPFILE | O_RDWR, 0600));
    i64 fd = SHOW(open("dir", O_TMPFILE | O_RDWR | O_EXCL, 0640));
    say("flags %llo", fcntl(fd, F_GETFL, 0));
    SHOW(write(fd, "nameless", 8));
    SHOW(lseek(fd, 0, SEEK_SET));
    SHOW(read(fd, buffer, 100));
    Stat st;
    SHOW(fstat(fd, &st));
    say("%o, %d links, %lld bytes", st.mode, st.nlink, st.size);
    SHOW(sys(NR_linkat, fd, "", AT_FDCWD, "dir/named", AT_EMPTY_PATH));
    close(fd);
    SHOW(rmdir("dir2"));
}

static void starts(void) {
    say("-- where a path begins");
    i64 folder = MUST(open("dir", O_RDONLY | O_DIRECTORY, 0)), file = MUST(open("file", O_RDONLY, 0));
    static const char *const paths[] = {"x", "../file", "/t/file", "", ".", ".."};
    const i64 begins[] = {AT_FDCWD, folder, file, -1, 99, -200};
    for (size_t i = 0; i < COUNT(begins); i++) for (size_t j = 0; j < COUNT(paths); j++) {
        i64 fd = sys(NR_openat, begins[i], paths[j], O_RDONLY, 0);
        say("openat(%lld, \"%s\") = %s", begins[i], paths[j], result(fd));
        if (fd > 0) close(fd);
    }
    SHOW(sys(NR_openat, AT_FDCWD, BAD, O_RDONLY, 0));
    SHOW(sys(NR_openat, 99, BAD, O_RDONLY, 0));
    // A directory that is gone.
    MUST(mkdir("gone", 0755));
    i64 gone = MUST(open("gone", O_RDONLY | O_DIRECTORY, 0));
    MUST(sys(NR_chdir, "gone"));
    MUST(rmdir("../gone"));
    SHOW(open("x", O_RDWR | O_CREAT, 0600));
    SHOW(open("x", O_RDONLY, 0));
    SHOW(open(".", O_RDONLY, 0));
    SHOW(open("..", O_RDONLY, 0));
    SHOW(open("../file", O_RDONLY, 0));
    SHOW(mkdir("x", 0755));
    SHOW(symlink("x", "x"));
    SHOW(link("../file", "x"));
    SHOW(rename("../file", "x"));
    SHOW(open(".", O_TMPFILE | O_RDWR, 0600));
    SHOW(sys(NR_getcwd, buffer, sizeof buffer));
    SHOW(sys(NR_getdents64, gone, buffer, sizeof buffer));
    Stat st;
    SHOW(fstat(gone, &st));
    say("%o, %d links, %lld bytes", st.mode, st.nlink, st.size);
    SHOW(sys(NR_fchmod, gone, 0700));
    MUST(sys(NR_chdir, "/t"));
}

int main(int, char **) {
    write_file("file", "content");
    MUST(mkdir("dir", 0755));
    MUST(symlink("file", "link"));
    MUST(sys(NR_mknodat, AT_FDCWD, "pipe", S_IFIFO | 0644, 0));
    write_file("dir/x", "x");
    flags();
    modes();
    places();
    nameless();
    starts();
    return 0;
}
