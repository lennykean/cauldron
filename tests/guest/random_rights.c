// Random calls by random users, on files with random owners and permissions. See random.h.
//
// This is about who may do what: the bits of the mode, groups, folders with a sticky or
// set-group bit, the powers of the administrator one by one, and what a change does to the
// bits for running a program as somebody else.
// wrong in qemu: overlay tmpfs
#include "random.h"
#include <linux/capability.h>
#include <linux/fs.h>
#include <sys/fsuid.h>
#include <sys/syscall.h>
#include <sys/xattr.h>
#include <grp.h>

enum { STEPS = 500, SEEDS = 12 };

// --- Users --------------------------------------------------------------------------------

static const struct {
    const char *name;
    uid_t user;
    gid_t group;
    gid_t others[2];
    int count;
    int without; // The administrator lacks this power, or -1.
} users[] = {
    {"root", 0, 0, {0}, 1, -1},
    {"root-dac", 0, 0, {0}, 1, CAP_DAC_OVERRIDE},
    {"root-fowner", 0, 0, {0}, 1, CAP_FOWNER},
    {"root-fsetid", 0, 7, {0}, 1, CAP_FSETID},
    {"root-chown", 0, 0, {5}, 1, CAP_CHOWN},
    {"ann", 1000, 1000, {0}, 0, -1},
    {"ann+5", 1000, 1000, {5}, 1, -1},
    {"bob", 1001, 1000, {0}, 0, -1},
    {"bob+5", 1001, 1001, {5, 1000}, 2, -1},
    {"eve", 1002, 5, {0}, 0, -1},
};

static void set_effective(uint64_t powers) {
    struct __user_cap_header_struct header = {_LINUX_CAPABILITY_VERSION_3, 0};
    struct __user_cap_data_struct data[2];
    MUST(syscall(SYS_capget, &header, data));
    for (int i = 0; i < 2; i++) data[i].effective = data[i].permitted & (uint32_t)(powers >> 32 * i);
    MUST(syscall(SYS_capset, &header, data));
}

static void become(int who) {
    // First back to the administrator with all powers.
    MUST(seteuid(0));
    set_effective(~0ULL);
    MUST(setgroups(users[who].count, users[who].others));
    MUST(setegid(users[who].group));
    if (users[who].user) MUST(seteuid(users[who].user));
    else if (users[who].without >= 0) set_effective(~(1ULL << users[who].without));
}

// --- Paths --------------------------------------------------------------------------------

static const char *const folders[] = {".", "p", "q", "p/r"};
static const char *const names[] = {"a", "b", "c", "l"};

static const char *random_path(void) {
    static char paths[4][64];
    static unsigned next;
    char *path = paths[next++ % 4];
    if (!pick(5)) return folders[1 + pick(3)];
    snprintf(path, sizeof paths[0], "%s/%s", folders[pick(4)], names[pick(4)]);
    return path;
}

static int random_mode(void) {
    static const int modes[] = {0644, 0600, 0664, 0666, 0755, 0777, 0700, 0070, 0007, 0, 0444, 0111, 0750, 0705};
    static const int more[] = {0, 0, 0, 01000, 02000, 04000, 06000, 03000, 07000};
    return pick(3) ? modes[pick(COUNT(modes))] | more[pick(COUNT(more))] : (int)pick(010000);
}

static int random_folder_mode(void) {
    static const int modes[] = {0755, 0777, 01777, 02777, 03777, 0700, 0770, 0775, 02775, 01770, 0711, 0733, 0555};
    return pick(4) ? modes[pick(COUNT(modes))] : random_mode();
}

static int random_user(void) { return (int[]){-1, 0, 1000, 1001, 1002}[pick(5)]; }
static int random_group(void) { return (int[]){-1, 0, 5, 7, 1000, 1001}[pick(6)]; }

// What everybody can see later, as the administrator sees it.
static void show(const char *path) {
    struct stat info;
    if (lstat(path, &info) == -1) return step("    %s: %s", path, result(-1));
    char type = S_ISREG(info.st_mode) ? '-' : S_ISDIR(info.st_mode) ? 'd' : S_ISLNK(info.st_mode) ? 'l' : S_ISFIFO(info.st_mode) ? 'p' : S_ISCHR(info.st_mode) ? 'c' : '?';
    long long size = S_ISDIR(info.st_mode) ? 0 : (long long)info.st_size;
    step("    %s: %c%04o %d:%d, %d links, %lld bytes", path, type, info.st_mode & 07777, (int)info.st_uid, (int)info.st_gid,
        (int)info.st_nlink, size);
}

static void show_all(void) {
    become(0);
    for (int i = 0; i < COUNT(folders); i++) {
        if (i) show(folders[i]);
        for (int j = 0; j < COUNT(names); j++) {
            char path[64];
            struct stat info;
            snprintf(path, sizeof path, "%s/%s", folders[i], names[j]);
            if (lstat(path, &info) == 0) show(path);
        }
    }
}

// --- Steps --------------------------------------------------------------------------------

static const char *open_flags(int *flags) {
    static char text[80];
    static const struct { int flag; const char *name; } options[] = {
        {O_CREAT, "creat"}, {O_EXCL, "excl"}, {O_TRUNC, "trunc"}, {O_APPEND, "append"}, {O_NOFOLLOW, "nofollow"},
        {O_DIRECTORY, "directory"}, {O_NOATIME, "noatime"},
    };
    *flags = (int[]){O_RDONLY, O_WRONLY, O_RDWR, 3}[pick(16) ? pick(3) : 3];
    snprintf(text, sizeof text, "%s", (const char *[]){"r", "w", "rw", "neither"}[*flags & 3]);
    for (int i = 0; i < COUNT(options); i++) {
        if (pick(i ? 7 : 2)) continue;
        if (options[i].flag == O_EXCL && !(*flags & O_CREAT)) continue;
        if (options[i].flag == O_DIRECTORY && *flags & O_CREAT) continue;
        *flags |= options[i].flag;
        snprintf(text + strlen(text), sizeof text - strlen(text), " %s", options[i].name);
    }
    return text;
}

static void random_open(const char *who) {
    int flags, mode = random_mode();
    const char *text = open_flags(&flags), *path = random_path();
    int fd = open(path, flags | O_NONBLOCK, mode);
    step("%s: open(%s, %s, %o): %s", who, path, text, mode, fd == -1 ? result(-1) : "ok");
    if (fd == -1) return;
    char byte;
    switch (pick(6)) {
        case 0: step("  write: %s", result(write(fd, "text", 4))); break;
        case 1: step("  write nothing: %s", result(write(fd, "", 0))); break;
        case 2: step("  ftruncate: %s", result(ftruncate(fd, pick(3)))); break;
        case 3: step("  fchmod: %s", result(fchmod(fd, random_mode()))); break;
        case 4: step("  fchown: %s", result(fchown(fd, random_user(), random_group()))); break;
        // How much there is depends on the device and the pipe, and is for others to test.
        case 5: step("  read: %s", read(fd, &byte, 1) == -1 ? result(-1) : "ok"); break;
    }
    close(fd);
}

static void random_times(const char *who, const char *path) {
    static const struct timespec choices[] = {{0, UTIME_NOW}, {0, UTIME_OMIT}, {1000, 0}, {2000, 5}, {0, 1000000000}};
    struct timespec times[2] = {choices[pick(5)], choices[pick(5)]};
    int flags = pick(4) ? 0 : AT_SYMLINK_NOFOLLOW;
    bool now = !pick(3);
    int code = utimensat(AT_FDCWD, path, now ? NULL : times, flags);
    step("%s: utimensat(%s, %s %ld %ld, %d): %s", who, path, now ? "now" : "", now ? 0 : times[0].tv_nsec, now ? 0 : times[1].tv_nsec,
        flags != 0, result(code));
}

static void random_attribute(const char *who, const char *path) {
    static const char *const attributes[] = {"user.x", "user.y", "security.x", "trusted.x", "system.x", "user.", "security.", "trusted."};
    const char *name = attributes[pick(8) ? pick(2) : pick(COUNT(attributes))];
    char value[8];
    bool follow = pick(3);
    switch (pick(3)) {
        case 0: {
            int flags = pick(3) ? 0 : 1 + pick(2);
            int code = follow ? setxattr(path, name, "v", 1, flags) : lsetxattr(path, name, "v", 1, flags);
            step("%s: %ssetxattr(%s, %s, %d): %s", who, follow ? "" : "l", path, name, flags, result(code));
            break;
        }
        case 1: {
            ssize_t code = follow ? getxattr(path, name, value, 8) : lgetxattr(path, name, value, 8);
            step("%s: %sgetxattr(%s, %s): %s", who, follow ? "" : "l", path, name, result(code));
            break;
        }
        case 2: {
            int code = follow ? removexattr(path, name) : lremovexattr(path, name);
            step("%s: %sremovexattr(%s, %s): %s", who, follow ? "" : "l", path, name, result(code));
            break;
        }
    }
}

static void random_list(const char *who, const char *path) {
    DIR *folder = opendir(path);
    if (!folder) return step("%s: opendir(%s): %s", who, path, result(-1));
    int count = 0;
    while (readdir(folder)) count++;
    closedir(folder);
    step("%s: %s has %d entries", who, path, count);
}

static void one_step(void) {
    int number = pick(4) ? 5 + pick(COUNT(users) - 5) : pick(5);
    const char *who = users[number].name, *path = random_path(), *other = NULL;
    int code = 0;
    become(number);
    umask(pick(3) ? 022 : (int[]){0, 077, 0777, 027}[pick(4)]);
    switch (pick(34)) {
        case 0: case 1: case 2: case 3: case 4: case 5: case 6:
            random_open(who);
            break;
        case 7: case 8: case 9: {
            int mode = random_folder_mode();
            code = mkdir(path, mode);
            step("%s: mkdir(%s, %o): %s", who, path, mode, result(code));
            break;
        }
        case 10: {
            static const struct { int mode; dev_t device; const char *name; } kinds[] = {
                {S_IFIFO, 0, "pipe"}, {S_IFREG, 0, "file"}, {S_IFCHR, 0x103, "null"}, {S_IFSOCK, 0, "socket"}, {S_IFBLK, 0x800, "disk"},
            };
            int kind = pick(COUNT(kinds)), mode = random_mode();
            code = mknod(path, kinds[kind].mode | mode, kinds[kind].device);
            step("%s: mknod(%s, %s, %o): %s", who, path, kinds[kind].name, mode, result(code));
            // The tests before this one never see sockets and disks.
            if (code == 0 && kind >= 3) become(0), unlink(path);
            break;
        }
        case 11: {
            const char *target = pick(2) ? names[pick(4)] : random_path();
            code = symlink(target, path);
            step("%s: symlink(%s, %s): %s", who, target, path, result(code));
            break;
        }
        case 12: case 13: {
            int flags = pick(3) ? 0 : AT_SYMLINK_FOLLOW;
            other = random_path();
            code = linkat(AT_FDCWD, path, AT_FDCWD, other, flags);
            step("%s: linkat(%s, %s, %d): %s", who, path, other, flags != 0, result(code));
            break;
        }
        case 14: case 15: case 16: case 17: {
            unsigned flags = pick(4) ? 0 : 1 + pick(2);
            other = random_path();
            code = (int)syscall(SYS_renameat2, AT_FDCWD, path, AT_FDCWD, other, flags);
            step("%s: rename(%s, %s, %u): %s", who, path, other, flags, result(code));
            break;
        }
        case 18: case 19:
            code = unlink(path);
            step("%s: unlink(%s): %s", who, path, result(code));
            break;
        case 20:
            code = rmdir(path);
            step("%s: rmdir(%s): %s", who, path, result(code));
            break;
        case 21: case 22: case 23: {
            struct stat info;
            int mode = stat(path, &info) == 0 && S_ISDIR(info.st_mode) ? random_folder_mode() : random_mode();
            code = chmod(path, mode);
            step("%s: chmod(%s, %o): %s", who, path, mode, result(code));
            break;
        }
        case 24: case 25: case 26: {
            int user = pick(3) ? random_user() : -1, group = random_group();
            bool follow = pick(3);
            code = follow ? chown(path, user, group) : lchown(path, user, group);
            step("%s: %schown(%s, %d, %d): %s", who, follow ? "" : "l", path, user, group, result(code));
            break;
        }
        case 27:
            random_times(who, path);
            break;
        case 28: {
            off_t size = pick(4);
            code = truncate(path, size);
            step("%s: truncate(%s, %d): %s", who, path, (int)size, result(code));
            break;
        }
        case 29: case 30: {
            int what = pick(8), flags = pick(2) ? AT_EACCESS : 0;
            code = faccessat(AT_FDCWD, path, what, flags);
            step("%s: faccessat(%s, %d, %d): %s", who, path, what, flags != 0, result(code));
            break;
        }
        case 31:
            random_attribute(who, path);
            break;
        case 32:
            random_list(who, path);
            break;
        case 33: {
            char target[64];
            struct stat info;
            step("%s: readlink(%s): %s, stat: %s", who, path, result(readlink(path, target, sizeof target)), result(stat(path, &info)));
            break;
        }
    }
    become(0);
    show(path);
    if (other) show(other);
}

static void remove_all(const char *path) {
    DIR *folder = opendir(path);
    if (!folder) return;
    for (struct dirent *entry; (entry = readdir(folder));) {
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        char inside[PATH_MAX];
        snprintf(inside, sizeof inside, "%s/%s", path, entry->d_name);
        if (unlink(inside) == -1) remove_all(inside);
    }
    closedir(folder);
    rmdir(path);
}

static void work(int steps) {
    remove_all("work");
    umask(0);
    MUST(mkdir("work", 0777));
    MUST(chdir("work"));
    MUST(mkdir("p", 0777));
    MUST(mkdir("q", 01777));
    MUST(mkdir("p/r", 02775));
    MUST(chown("p/r", 1000, 5));
    write_file("a", "text of root");
    write_file("p/b", "text of ann");
    MUST(chown("p/b", 1000, 1000));
    write_file("q/c", "text of bob");
    MUST(chown("q/c", 1001, 1001));
    MUST(symlink("../a", "q/l"));
    for (int i = 0; i < steps; i++) {
        one_step();
        if (i % 50 == 49) show_all(), block_done();
    }
    MUST(chdir(".."));
    remove_all("work");
    umask(022);
}

TEST(overlay) {
    for (int seed = 0; seed < SEEDS; seed++) run_seed(seed, STEPS, work);
}

TEST(tmpfs) {
    char before[PATH_MAX];
    MUST(getcwd(before, sizeof before) ? 0 : -1);
    MUST(chdir("/dev/shm"));
    for (int seed = 100; seed < 100 + SEEDS; seed++) run_seed(seed, STEPS, work);
    MUST(chdir(before));
}

// @trace TEST SEED
ROLE(trace) {
    tracing = true;
    if (!strcmp(argv[0], "tmpfs")) MUST(chdir("/dev/shm"));
    else MUST(chdir("/tmp"));
    run_seed(atoi(argv[1]), STEPS, work);
    return 0;
}
