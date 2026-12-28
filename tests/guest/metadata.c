// What stat says about files, and calls that change it: modes, owners, links, special files.
#include "tools.h"
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <sys/sysmacros.h>

static const char *kind(mode_t mode) {
    switch (mode & S_IFMT) {
    case S_IFREG: return "file";
    case S_IFDIR: return "folder";
    case S_IFLNK: return "link";
    case S_IFIFO: return "pipe";
    case S_IFSOCK: return "socket";
    case S_IFCHR: return "character device";
    case S_IFBLK: return "block device";
    default: return "nothing";
    }
}

// Kind, permissions, links and owner of a file.
static const char *facts(const char *path) {
    static char text[2][100];
    static int next;
    struct stat st;
    if (lstat(path, &st)) return error_name(errno);
    char *to = text[next++ % 2];
    snprintf(to, sizeof text[0], "%s %o, %d links, owner %d:%d", kind(st.st_mode), st.st_mode & 07777, (int)st.st_nlink,
        (int)st.st_uid, (int)st.st_gid);
    return to;
}

TEST(file) {
    struct stat st = {0}, other = {0};
    write_file("file", "hello");
    write_file("other", "");
    SHOW(stat("file", &st));
    say("%s", facts("file"));
    say("size %ld, %ld blocks of 512 bytes, best in pieces of %ld", (long)st.st_size, (long)st.st_blocks, (long)st.st_blksize);
    SHOW(stat("other", &other));
    say("size %ld, %ld blocks", (long)other.st_size, (long)other.st_blocks);
    say("another file: %d, on the same device: %d", st.st_ino != other.st_ino, st.st_dev == other.st_dev);
    SHOW(stat("none", &st));
    SHOW(stat("", &st));
    SHOW(stat("file/x", &st));
    unlink("file");
    unlink("other");
}

TEST(folder) {
    MUST(mkdir("folder", 0755));
    say("%s", facts("folder"));
    // Each folder in it has a `..`, which counts as a link.
    MUST(mkdir("folder/one", 0755));
    MUST(mkdir("folder/two", 0755));
    write_file("folder/file", "");
    say("%s", facts("folder"));
    unlink("folder/file");
    rmdir("folder/one");
    rmdir("folder/two");
    say("%s", facts("folder"));
    rmdir("folder");
}

TEST(symbolic_link) {
    struct stat st;
    write_file("file", "hello");
    MUST(symlink("file", "link"));
    MUST(symlink("nothing", "broken"));
    say("%s", facts("link"));
    MUST(lstat("link", &st));
    say("size %ld", (long)st.st_size);
    MUST(stat("link", &st));
    say("points to a %s, size %ld", kind(st.st_mode), (long)st.st_size);
    SHOW(lstat("broken", &st));
    SHOW(stat("broken", &st));
    unlink("broken");
    unlink("link");
    unlink("file");
}

TEST(hard_links) {
    struct stat a, b;
    write_file("file", "hello");
    SHOW(link("file", "second"));
    MUST(stat("file", &a));
    MUST(stat("second", &b));
    say("the same file: %d", a.st_ino == b.st_ino && a.st_dev == b.st_dev);
    say("%s", facts("file"));
    MUST(chmod("second", 0600));
    write_file("second", "changed");
    say("%s, %s", facts("file"), read_file("file"));
    SHOW(unlink("file"));
    say("%s", facts("second"));
    unlink("second");
}

TEST(open_files) {
    struct stat st;
    int ends[2];
    int null = MUST(open("/dev/null", O_RDONLY)), folder = MUST(open(".", O_RDONLY)), socket_ = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    MUST(pipe(ends));
    SHOW(fstat(null, &st));
    say("%s %o, number %d:%d", kind(st.st_mode), st.st_mode & 07777, major(st.st_rdev), minor(st.st_rdev));
    SHOW(fstat(folder, &st));
    say("%s", kind(st.st_mode));
    SHOW(fstat(ends[0], &st));
    say("%s %o, size %ld", kind(st.st_mode), st.st_mode & 07777, (long)st.st_size);
    SHOW(fstat(socket_, &st));
    say("%s", kind(st.st_mode));
    close(null);
    close(folder);
    close(socket_);
    close(ends[0]);
    close(ends[1]);
}

TEST(fstatat) {
    struct stat st;
    MUST(mkdir("folder", 0755));
    write_file("folder/file", "hello");
    MUST(symlink("file", "folder/link"));
    int folder = MUST(open("folder", O_RDONLY)), file = MUST(open("folder/file", O_RDONLY));
    SHOW(fstatat(folder, "file", &st, 0));
    SHOW(fstatat(folder, "link", &st, AT_SYMLINK_NOFOLLOW));
    say("%s", kind(st.st_mode));
    SHOW(fstatat(file, "", &st, AT_EMPTY_PATH));
    say("size %ld", (long)st.st_size);
    SHOW(fstatat(file, "", &st, 0));
    SHOW(fstatat(file, "x", &st, 0));
    // An absolute path does not need the folder.
    SHOW(fstatat(999, "/", &st, 0));
    SHOW(fstatat(999, "file", &st, 0));
    SHOW(fstatat(folder, "file", &st, 0x40000));
    close(file);
    close(folder);
    unlink("folder/link");
    unlink("folder/file");
    rmdir("folder");
}

// Node uses it for everything.
TEST(statx) {
    struct statx more;
    struct stat st;
    write_file("file", "hello");
    int fd = MUST(open("file", O_RDONLY));
    SHOW(statx(AT_FDCWD, "file", AT_STATX_SYNC_AS_STAT, STATX_BASIC_STATS | STATX_BTIME, &more));
    MUST(stat("file", &st));
    say("all basic facts: %d, time of birth: %d", (more.stx_mask & STATX_BASIC_STATS) == STATX_BASIC_STATS, !!(more.stx_mask & STATX_BTIME));
    say("%s %o, %u links, size %llu, %llu blocks", kind(more.stx_mode), more.stx_mode & 07777, more.stx_nlink,
        (unsigned long long)more.stx_size, (unsigned long long)more.stx_blocks);
    say("the same as stat: %d", more.stx_ino == st.st_ino && more.stx_mtime.tv_sec == st.st_mtime
        && more.stx_mtime.tv_nsec == st.st_mtim.tv_nsec && makedev(more.stx_dev_major, more.stx_dev_minor) == st.st_dev);
    say("born when it was written: %d", more.stx_btime.tv_sec > 1600000000 && more.stx_btime.tv_sec <= st.st_mtime
        && more.stx_btime.tv_sec >= st.st_mtime - 60);
    SHOW(statx(fd, "", AT_EMPTY_PATH, STATX_SIZE, &more));
    say("size %llu", (unsigned long long)more.stx_size);
    SHOW(statx(AT_FDCWD, "none", 0, STATX_ALL, &more));
    SHOW(statx(AT_FDCWD, "file", 0x40000, STATX_ALL, &more));
    close(fd);
    unlink("file");
}

TEST(mode_with_umask) {
    say("before: %o", umask(027));
    close(MUST(open("file", O_WRONLY | O_CREAT, 0666)));
    say("%s", facts("file"));
    // The mode only counts for new files.
    close(MUST(open("file", O_WRONLY | O_CREAT, 0600)));
    say("%s", facts("file"));
    MUST(mkdir("folder", 0777));
    say("%s", facts("folder"));
    say("before: %o", umask(0));
    close(MUST(open("special", O_WRONLY | O_CREAT, 07777)));
    say("%s", facts("special"));
    MUST(mkdir("shared", 07777));
    say("%s", facts("shared"));
    // Only the lower nine bits count.
    umask(07777);
    say("before: %o", umask(0777));
    // chmod does not look at it.
    MUST(chmod("file", 0666));
    say("%s", facts("file"));
    umask(022);
    unlink("file");
    unlink("special");
    rmdir("folder");
    rmdir("shared");
}

TEST(chmod) {
    write_file("file", "");
    MUST(mkdir("folder", 0755));
    MUST(symlink("file", "link"));
    int fd = MUST(open("file", O_RDONLY));
    SHOW(chmod("file", 0751));
    say("%s", facts("file"));
    SHOW(chmod("file", 07644));
    say("%s", facts("file"));
    SHOW(fchmod(fd, 0600));
    say("%s", facts("file"));
    SHOW(chmod("link", 0640));
    say("%s, %s", facts("link"), facts("file"));
    SHOW(fchmodat(AT_FDCWD, "file", 0604, 0));
    // Links have no permissions of their own.
    SHOW(fchmodat(AT_FDCWD, "link", 0600, AT_SYMLINK_NOFOLLOW));
    SHOW(fchmodat(AT_FDCWD, "file", 0606, AT_SYMLINK_NOFOLLOW));
    say("%s", facts("file"));
    SHOW(chmod("folder", 01777));
    say("%s", facts("folder"));
    SHOW(chmod("none", 0600));
    SHOW(fchmod(999, 0600));
    close(fd);
    unlink("link");
    unlink("file");
    rmdir("folder");
}

TEST(chown) {
    write_file("file", "");
    MUST(symlink("file", "link"));
    int fd = MUST(open("file", O_RDONLY));
    SHOW(chown("file", 1000, 2000));
    say("%s", facts("file"));
    SHOW(chown("file", -1, 3000));
    say("%s", facts("file"));
    SHOW(fchown(fd, 5, -1));
    say("%s", facts("file"));
    SHOW(lchown("link", 7, 8));
    say("%s, %s", facts("link"), facts("file"));
    SHOW(chown("link", 9, 10));
    say("%s, %s", facts("link"), facts("file"));
    SHOW(fchownat(fd, "", 11, 12, AT_EMPTY_PATH));
    SHOW(fchownat(AT_FDCWD, "link", 13, 14, AT_SYMLINK_NOFOLLOW));
    say("%s, %s", facts("link"), facts("file"));
    SHOW(chown("none", 0, 0));
    close(fd);
    unlink("link");
    unlink("file");
}

// A changed program must not keep the rights of its owner.
TEST(setuid_bits_vanish) {
    write_file("file", "abc");
    MUST(chmod("file", 06755));
    SHOW(chown("file", 0, 0));
    say("%s", facts("file"));
    // Without the right to execute for the group, the second bit means something else.
    MUST(chmod("file", 06745));
    SHOW(chown("file", 0, 0));
    say("%s", facts("file"));
    MUST(mkdir("folder", 0755));
    MUST(chmod("folder", 06755));
    SHOW(chown("folder", 0, 0));
    say("%s", facts("folder"));
    // Root may write without losing them, others may not.
    MUST(chmod("file", 06777));
    write_file("file", "by root");
    say("%s", facts("file"));
    say("%s", outcome(CHILD(MUST(setuid(1000)); write_file("file", "by a user"))));
    say("%s, %s", facts("file"), read_file("file"));
    MUST(chmod("file", 06777));
    say("%s", outcome(CHILD(MUST(setuid(1000)); MUST(truncate("file", 1)))));
    say("%s, %s", facts("file"), read_file("file"));
    // Also if that changes nothing.
    MUST(chmod("file", 06777));
    say("%s", outcome(CHILD(MUST(setuid(1000)); MUST(truncate("file", 1)))));
    say("%s, %s", facts("file"), read_file("file"));
    unlink("file");
    rmdir("folder");
}

TEST(access) {
    write_file("file", "");
    MUST(chmod("file", 0));
    MUST(mkdir("folder", 0));
    MUST(symlink("nothing", "broken"));
    SHOW(access("file", F_OK));
    // Root may read and write everything, but only run what somebody may run.
    SHOW(access("file", R_OK | W_OK));
    SHOW(access("file", X_OK));
    SHOW(access("folder", R_OK | W_OK | X_OK));
    MUST(chmod("file", 0001));
    SHOW(access("file", X_OK));
    SHOW(access("none", F_OK));
    SHOW(access("broken", F_OK));
    SHOW(access("file/x", F_OK));
    SHOW(access("file", 8));
    SHOW(faccessat(AT_FDCWD, "file", R_OK, AT_EACCESS));
    SHOW(faccessat(AT_FDCWD, "broken", F_OK, AT_SYMLINK_NOFOLLOW));
    SHOW(access("/sys/kernel", W_OK));
    unlink("broken");
    unlink("file");
    rmdir("folder");
}

TEST(nodes) {
    struct stat st;
    umask(022);
    SHOW(mkfifo("pipe", 0666));
    say("%s", facts("pipe"));
    SHOW(mkfifo("pipe", 0666));
    SHOW(mknod("file", S_IFREG | 0640, 0));
    say("%s", facts("file"));
    SHOW(mknod("socket", S_IFSOCK | 0600, 0));
    say("%s", facts("socket"));
    SHOW(mknod("folder", S_IFDIR | 0755, 0));
    SHOW(mknod("link", S_IFLNK | 0777, 0));
    // Root may do this in a container.
    SHOW(mknod("null", S_IFCHR | 0666, makedev(1, 3)));
    MUST(stat("null", &st));
    say("%s, number %d:%d", facts("null"), major(st.st_rdev), minor(st.st_rdev));
    int null = MUST(open("null", O_WRONLY));
    SHOW(write(null, "gone", 4));
    close(null);
    // But the container only gets the usual devices.
    SHOW(mknod("disk", S_IFBLK | 0600, makedev(8, 0)));
    SHOW(opens("disk", O_RDONLY));
    SHOW(opens("socket", O_RDONLY));
    const char *names[] = {"pipe", "file", "socket", "null", "disk"};
    for (int i = 0; i < COUNT(names); i++) unlink(names[i]);
}

TEST(file_systems) {
    const char *places[] = {"/", "/tmp", "/dev/shm", "/dev", "/dev/pts", "/dev/mqueue", "/proc", "/sys", "/sys/fs/cgroup"};
    struct statfs fs;
    struct statvfs vfs;
    for (int i = 0; i < COUNT(places); i++) {
        MUST(statfs(places[i], &fs));
        say("%s: type %#lx, blocks of %ld, names up to %ld", places[i], (long)fs.f_type, (long)fs.f_bsize, (long)fs.f_namelen);
    }
    // What `df` calculates with.
    SHOW(statvfs("/tmp", &vfs));
    say("has space: %d, uses some: %d", vfs.f_blocks > 0 && vfs.f_bavail > 0 && vfs.f_bavail <= vfs.f_bfree, vfs.f_bfree < vfs.f_blocks);
    say("read only: %d", !!(vfs.f_flag & ST_RDONLY));
    MUST(statvfs("/proc", &vfs));
    say("/proc has %ld blocks", (long)vfs.f_blocks);
    MUST(statvfs("/sys", &vfs));
    say("/sys is read only: %d", !!(vfs.f_flag & ST_RDONLY));
    int fd = MUST(open("/dev/shm", O_RDONLY));
    SHOW(fstatfs(fd, &fs));
    say("/dev/shm has %ld MB", (long)(fs.f_blocks * fs.f_bsize >> 20));
    close(fd);
    SHOW(statfs("none", &fs));
}

// `df`, `find -xdev` and others find mounts by their device.
TEST(devices_of_mounts) {
    struct stat here, there;
    const char *places[] = {"/", "/etc", "/etc/passwd", "/dev", "/dev/shm", "/dev/null", "/proc", "/proc/1", "/sys"};
    MUST(stat("/tmp", &here));
    for (int i = 0; i < COUNT(places); i++) {
        MUST(stat(places[i], &there));
        say("%s: %s", places[i], here.st_dev == there.st_dev ? "the same as /tmp" : "another");
    }
}
