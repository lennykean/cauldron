// openat2: its structure, and the rules for paths.
#include "linux.h"

static i64 openat2(i64 folder, const char *path, u64 flags, u64 mode, u64 rules) {
    OpenHow how = {flags, mode, rules};
    return sys(NR_openat2, folder, path, &how, sizeof how);
}
#define TRY(folder, path, flags, mode, rules) ({ \
    i64 fd = openat2(folder, path, flags, mode, rules); \
    if (fd >= 0) { say("%s, \"%s\", %s, %s, %s = opened, flags %llo", #folder, path, #flags, #mode, #rules, \
        fcntl(fd, F_GETFL, 0)); close(fd); } \
    else say("%s, \"%s\", %s, %s, %s = %s", #folder, path, #flags, #mode, #rules, result(fd)); })

int main(int, char **) {
    write_file("file", "content");
    MUST(mkdir("dir", 0755));
    MUST(mkdir("dir/inner", 0755));
    write_file("dir/x", "x");
    MUST(symlink("x", "dir/near"));
    MUST(symlink("../file", "dir/out"));
    MUST(symlink("/t/file", "dir/absolute"));
    MUST(symlink("/x", "dir/top"));
    MUST(symlink("inner/..", "dir/around"));

    say("-- flags and modes");
    TRY(AT_FDCWD, "file", O_RDONLY, 0, 0);
    TRY(AT_FDCWD, "file", O_RDONLY, 0644, 0);
    TRY(AT_FDCWD, "new", O_RDWR | O_CREAT, 0644, 0);
    TRY(AT_FDCWD, "new", O_RDWR | O_CREAT, 07777, 0);
    TRY(AT_FDCWD, "new", O_RDWR | O_CREAT, 010000, 0);
    TRY(AT_FDCWD, "file", O_RDONLY | O_CLOEXEC, 0, 0);
    TRY(AT_FDCWD, "file", O_PATH, 0, 0);
    TRY(AT_FDCWD, "file", O_PATH | O_RDWR, 0, 0);
    TRY(AT_FDCWD, "file", O_PATH | O_CLOEXEC | O_NOFOLLOW, 0, 0);
    TRY(AT_FDCWD, "file", O_ACCMODE, 0, 0);
    TRY(AT_FDCWD, "file", 010, 0, 0);
    TRY(AT_FDCWD, "file", 0x40000000, 0, 0);
    TRY(AT_FDCWD, "file", 0x100000000, 0, 0);
    TRY(AT_FDCWD, "file", O_LARGEFILE, 0, 0);
    TRY(AT_FDCWD, "dir", O_TMPFILE | O_RDWR, 0600, 0);
    TRY(AT_FDCWD, "dir", O_TMPFILE | O_RDONLY, 0600, 0);
    TRY(AT_FDCWD, "dir", O_DIRECTORY | O_CREAT, 0600, 0);

    say("-- sizes");
    struct { OpenHow how; u64 more[3]; } large = {{O_RDONLY, 0, 0}, {0, 0, 0}};
    static const u64 sizes[] = {0, 8, 16, 23, 24, 25, 32, 48, 4096, 4097, 1 << 20};
    static u8 page[8192];
    for (size_t i = 0; i < COUNT(sizes); i++) {
        i64 fd = sys(NR_openat2, AT_FDCWD, "file", page, sizes[i]);
        say("size %lld = %s", sizes[i], result(fd));
        if (fd > 0) close(fd);
    }
    large.more[1] = 1;
    SHOW(sys(NR_openat2, AT_FDCWD, "file", &large, sizeof large));
    SHOW(sys(NR_openat2, AT_FDCWD, "file", BAD, 24));
    SHOW(sys(NR_openat2, AT_FDCWD, BAD, page, 24));
    TRY(AT_FDCWD, "file", O_RDONLY, 0, 0x40);
    TRY(AT_FDCWD, "file", O_RDONLY, 0, 0x18);
    TRY(AT_FDCWD, "file", O_RDONLY, 0, 0x20);
    TRY(AT_FDCWD, "new2", O_RDWR | O_CREAT, 0600, 0x20);
    TRY(AT_FDCWD, "file", O_RDONLY | O_TRUNC, 0, 0x20);

    say("-- rules");
    i64 dir = MUST(open("dir", O_PATH | O_DIRECTORY, 0));
    static const char *const paths[] = {
        "x", "./x", "inner/../x", "..", "../file", "../dir/x", "/t/dir/x", "/", "/x", "near", "out", "absolute", "top",
        "around", "around/x", "inner/../../file", ".", "none", "inner/../none", "/dev/null", "/dev", "../../dev/null",
    };
    static const u64 rules[] = {0, 1, 2, 4, 8, 0x10, 9, 0x11, 0xc, 0x14};
    for (size_t j = 0; j < COUNT(rules); j++) for (size_t i = 0; i < COUNT(paths); i++) {
        i64 fd = openat2(dir, paths[i], O_RDONLY, 0, rules[j]);
        Stat st = {};
        if (fd >= 0) fstat(fd, &st), close(fd);
        say("rules %llx, %s = %s, %o %lld", rules[j], paths[i], fd < 0 ? result(fd) : "opened", st.mode & S_IFMT,
            (st.mode & S_IFMT) == S_IFREG ? st.size : 0);
    }
    TRY(dir, "new3", O_RDWR | O_CREAT, 0600, 8);
    TRY(dir, "/new4", O_RDWR | O_CREAT, 0600, 0x10);
    TRY(dir, "../new5", O_RDWR | O_CREAT, 0600, 0x10);
    TRY(dir, "../new6", O_RDWR | O_CREAT, 0600, 8);
    Stat st;
    SHOW(stat("dir/new4", &st));
    SHOW(stat("dir/new5", &st));
    // The place where it begins is the program's own directory.
    TRY(AT_FDCWD, "..", O_RDONLY, 0, 8);
    TRY(AT_FDCWD, "dir/../file", O_RDONLY, 0, 8);
    TRY(AT_FDCWD, "/file", O_RDONLY, 0, 0x10);
    return 0;
}
