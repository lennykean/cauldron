// Every call that gets one path, with every kind of path.
#include "tree.h"

static char text[256];

#define OPENS(X) \
    X(O_RDONLY) X(O_WRONLY) X(O_RDWR) X(O_ACCMODE) X(O_RDWR | O_CREAT) X(O_RDONLY | O_CREAT) \
    X(O_WRONLY | O_CREAT | O_EXCL) X(O_RDONLY | O_NOFOLLOW) X(O_RDONLY | O_DIRECTORY) X(O_WRONLY | O_TRUNC) \
    X(O_RDONLY | O_TRUNC) X(O_PATH) X(O_PATH | O_NOFOLLOW) X(O_PATH | O_DIRECTORY) \
    X(O_RDWR | O_CREAT | O_NOFOLLOW) X(O_TMPFILE | O_RDWR) X(O_DIRECTORY | O_NOFOLLOW) \
    X(O_CREAT | O_DIRECTORY) X(O_PATH | O_CREAT) X(O_PATH | O_CREAT | O_EXCL | O_TRUNC)

typedef i64 Call(const char *path);

/// Opens, and says what it got.
static i64 opened(i64 fd) {
    if (fd < 0) return fd;
    Stat st;
    MUST(fstat(fd, &st));
    close(fd);
    return st.mode;
}

static i64 open_flags;
static i64 do_open(const char *path) {
    return opened(open(path, (u32)open_flags | O_NONBLOCK, 0640));
}
static i64 rules;
static i64 do_openat2(const char *path) {
    OpenHow how = {O_RDONLY | O_NONBLOCK, 0, (u64)rules};
    return opened(sys(NR_openat2, AT_FDCWD, path, &how, sizeof how));
}
static i64 do_mkdir(const char *path) { return mkdir(path, 0750); }
static i64 do_mknod(const char *path) { return sys(NR_mknodat, AT_FDCWD, path, S_IFREG | 0600, 0); }
static i64 do_mkfifo(const char *path) { return sys(NR_mknodat, AT_FDCWD, path, S_IFIFO | 0600, 0); }
static i64 do_symlink(const char *path) { return symlink("target", path); }
static i64 do_unlink(const char *path) { return unlink(path); }
static i64 do_rmdir(const char *path) { return rmdir(path); }
static i64 do_stat(const char *path) { Stat st; i64 result = stat(path, &st); return result < 0 ? result : st.mode; }
static i64 do_lstat(const char *path) { Stat st; i64 result = lstat(path, &st); return result < 0 ? result : st.mode; }
static i64 do_empty(const char *path) { Stat st; return sys(NR_newfstatat, AT_FDCWD, path, &st, AT_EMPTY_PATH); }
static i64 do_statx(const char *path) { Statx st; return sys(NR_statx, AT_FDCWD, path, 0, 0x7ff, &st); }
static i64 do_readlink(const char *path) { return sys(NR_readlinkat, AT_FDCWD, path, text, sizeof text); }
static i64 do_truncate(const char *path) { return sys(NR_truncate, path, 3); }
static i64 do_access(const char *path) { return sys(NR_faccessat, AT_FDCWD, path, F_OK); }
static i64 do_access_all(const char *path) { return sys(NR_faccessat, AT_FDCWD, path, R_OK | W_OK | X_OK); }
static i64 do_laccess(const char *path) { return sys(NR_faccessat2, AT_FDCWD, path, F_OK, AT_SYMLINK_NOFOLLOW); }
static i64 do_chmod(const char *path) { return chmod(path, 0711); }
static i64 do_lchmod(const char *path) { return sys(NR_fchmodat2, AT_FDCWD, path, 0711, AT_SYMLINK_NOFOLLOW); }
static i64 do_chown(const char *path) { return sys(NR_fchownat, AT_FDCWD, path, 5, 6, 0); }
static i64 do_lchown(const char *path) { return sys(NR_fchownat, AT_FDCWD, path, 5, 6, AT_SYMLINK_NOFOLLOW); }
static i64 do_utimes(const char *path) { return sys(NR_utimensat, AT_FDCWD, path, 0, 0); }
static i64 do_lutimes(const char *path) { return sys(NR_utimensat, AT_FDCWD, path, 0, AT_SYMLINK_NOFOLLOW); }
static i64 do_chdir(const char *path) { return sys(NR_chdir, path); }
static i64 do_statfs(const char *path) { Statfs st; return sys(NR_statfs, path, &st); }
static i64 do_setxattr(const char *path) { return sys(NR_setxattr, path, "user.a", "b", 1, 0); }
static i64 do_lsetxattr(const char *path) { return sys(NR_lsetxattr, path, "user.a", "b", 1, 0); }
static i64 do_getxattr(const char *path) { return sys(NR_getxattr, path, "user.a", text, 10); }
static i64 do_lgetxattr(const char *path) { return sys(NR_lgetxattr, path, "user.a", text, 10); }
static i64 do_listxattr(const char *path) { return sys(NR_listxattr, path, text, 100); }
static i64 do_removexattr(const char *path) { return sys(NR_removexattr, path, "user.a"); }

static void try_all(const char *name, Call *call) {
    say("--- %s", name);
    for (size_t i = 0; i < COUNT(paths); i++) {
        build();
        i64 value = call(paths[i]);
        MUST(sys(NR_chdir, "/t/w"));
        char after[600];
        format(after, sizeof after, "%s", describe());
        if (value < 0) say("%s(%s) = %s", name, shorten(paths[i]), result(value));
        else say("%s(%s) = %llo%s", name, shorten(paths[i]), value, after);
    }
}
#define TRY(call) try_all(#call, do_##call)

int main(int, char **) {
    sys(NR_umask, 0);
#define TRY_OPEN(flags) open_flags = (flags); try_all(#flags, do_open);
    OPENS(TRY_OPEN)
    static const i64 all_rules[] = {1, 2, 4, 8, 0x10};
    for (size_t i = 0; i < COUNT(all_rules); i++) {
        rules = all_rules[i];
        char name[32];
        format(name, sizeof name, "openat2 %d", (int)rules);
        try_all(name, do_openat2);
    }
    TRY(mkdir); TRY(mknod); TRY(mkfifo); TRY(symlink); TRY(unlink); TRY(rmdir); TRY(stat); TRY(lstat); TRY(empty);
    TRY(statx); TRY(readlink); TRY(truncate); TRY(access); TRY(access_all); TRY(laccess); TRY(chmod); TRY(lchmod);
    TRY(chown); TRY(lchown); TRY(utimes); TRY(lutimes); TRY(chdir); TRY(statfs); TRY(setxattr); TRY(lsetxattr);
    TRY(getxattr); TRY(lgetxattr); TRY(listxattr); TRY(removexattr);
    return 0;
}
