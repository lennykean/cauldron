// Extended attributes.
#include "linux.h"

static char value[70000], names[70000];

static void list(const char *path) {
    memset(names, 0, sizeof names);
    i64 length = sys(NR_llistxattr, path, names, sizeof names);
    if (length < 0) return say("  %s: %s", path, result(length));
    // In no order, so that different file systems can be compared: count and total.
    int count = 0;
    char text[600];
    size_t at = 0;
    text[0] = 0;
    for (i64 i = 0; i < length; i += (i64)strlen(names + i) + 1, count++)
        if (at < 500) at += format(text + at, sizeof text - at, " %s", names + i);
    say("  %s: %d names, %lld bytes:%s", path, count, length, text);
}
static i64 set(const char *path, const char *name, const char *text, u32 flags) {
    return sys(NR_lsetxattr, path, name, text, strlen(text), flags);
}
static const char *get(const char *path, const char *name) {
    static char text[200];
    memset(value, 0, 200);
    i64 length = sys(NR_lgetxattr, path, name, value, sizeof value);
    if (length < 0) return result(length);
    format(text, sizeof text, "%lld \"%s\"", length, value);
    return text;
}

int main(int, char **) {
    write_file("file", "x");
    mkdir("dir", 0755);
    symlink("file", "link");
    sys(NR_mknodat, AT_FDCWD, "pipe", S_IFIFO | 0644, 0);
    i64 fd = MUST(open("file", O_RDONLY, 0)), folder = MUST(open("dir", O_RDONLY, 0)), path = MUST(open("file", O_PATH, 0));

    say("-- one name");
    list("file");
    SHOW(set("file", "user.one", "1", 0));
    say("%s", get("file", "user.one"));
    SHOW(set("file", "user.one", "two", 0));
    say("%s", get("file", "user.one"));
    SHOW(set("file", "user.one", "three", 1));
    SHOW(set("file", "user.one", "three", 2));
    SHOW(set("file", "user.new", "x", 2));
    SHOW(set("file", "user.new", "x", 1));
    SHOW(set("file", "user.new", "x", 3));
    SHOW(set("file", "user.none", "x", 3));
    SHOW(set("file", "user.new", "x", 4));
    list("file");
    say("%s", get("file", "user.none"));
    SHOW(set("file", "user.empty", "", 0));
    say("%s", get("file", "user.empty"));
    SHOW(sys(NR_lremovexattr, "file", "user.empty"));
    SHOW(sys(NR_lremovexattr, "file", "user.empty"));
    list("file");

    say("-- sizes");
    SHOW(sys(NR_getxattr, "file", "user.one", 0, 0));
    SHOW(sys(NR_getxattr, "file", "user.one", value, 4));
    SHOW(sys(NR_getxattr, "file", "user.one", value, 5));
    SHOW(sys(NR_getxattr, "file", "user.one", BAD, 5));
    SHOW(sys(NR_getxattr, "file", "user.one", BAD, 0));
    SHOW(sys(NR_listxattr, "file", 0, 0));
    SHOW(sys(NR_listxattr, "file", names, 3));
    SHOW(sys(NR_listxattr, "file", BAD, 100));
    SHOW(sys(NR_setxattr, "file", "user.large", value, 65537, 0));
    SHOW(sys(NR_setxattr, "file", "user.bad", BAD, 3, 0));
    SHOW(sys(NR_setxattr, "file", "user.bad", BAD, 0, 0));
    SHOW(sys(NR_lremovexattr, "file", "user.bad"));
    SHOW(sys(NR_setxattr, "file", BAD, value, 3, 0));

    say("-- names");
    static char long_name[300];
    memset(long_name, 'n', 299);
    memcpy(long_name, "user.", 5);
    SHOW(set("file", long_name, "x", 0));
    long_name[256] = 0;
    SHOW(set("file", long_name, "x", 0));
    long_name[255] = 0;
    SHOW(set("file", long_name, "x", 0));
    SHOW(sys(NR_lremovexattr, "file", long_name));
    static const char *odd[] = {"", "user", "user.", "users.x", "x", "trusted.x", "security.x", "system.x", "User.x", ".x",
                                "system.posix_acl_access", "system.posix_acl_default", "security.capability", "user.\xff\x01"};
    for (size_t i = 0; i < COUNT(odd); i++)
        say("\"%s\": set %s, get %s, remove %s", i == 13 ? "odd" : odd[i], result(set("file", odd[i], "x", 0)), get("file", odd[i]),
            result(sys(NR_lremovexattr, "file", odd[i])));

    say("-- kinds of files");
    static const char *files[] = {"dir", "link", "pipe", "none", "file/x", ""};
    for (size_t i = 0; i < COUNT(files); i++) {
        say("\"%s\": lset %s, lget %s, lremove %s", files[i], result(set(files[i], "user.k", "x", 0)), get(files[i], "user.k"),
            result(sys(NR_lremovexattr, files[i], "user.k")));
        list(files[i]);
    }
    SHOW(sys(NR_setxattr, "link", "user.via", "link", 4, 0));
    say("%s", get("file", "user.via"));
    say("%s", get("link", "user.via"));
    SHOW(sys(NR_getxattr, "link", "user.via", value, 10));
    SHOW(sys(NR_listxattr, "link", 0, 0));
    SHOW(sys(NR_removexattr, "link", "user.via"));

    say("-- open files");
    SHOW(sys(NR_fsetxattr, fd, "user.fd", "x", 1, 0));
    SHOW(sys(NR_fgetxattr, fd, "user.fd", value, 10));
    SHOW(sys(NR_flistxattr, fd, 0, 0));
    SHOW(sys(NR_fremovexattr, fd, "user.fd"));
    SHOW(sys(NR_fsetxattr, folder, "user.fd", "x", 1, 0));
    SHOW(sys(NR_fremovexattr, folder, "user.fd"));
    SHOW(sys(NR_fsetxattr, path, "user.fd", "x", 1, 0));
    SHOW(sys(NR_fgetxattr, path, "user.one", value, 10));
    SHOW(sys(NR_flistxattr, path, 0, 0));
    SHOW(sys(NR_fremovexattr, path, "user.one"));
    SHOW(sys(NR_fsetxattr, 99, "user.fd", "x", 1, 0));
    i32 ends[2];
    MUST(pipe2(ends, 0));
    SHOW(sys(NR_fsetxattr, ends[0], "user.fd", "x", 1, 0));
    SHOW(sys(NR_fgetxattr, ends[0], "user.fd", value, 1));
    SHOW(sys(NR_flistxattr, ends[0], 0, 0));

    say("-- they stay with the file");
    SHOW(rename("file", "moved"));
    say("%s", get("moved", "user.one"));
    SHOW(link("moved", "second"));
    say("%s", get("second", "user.one"));
    SHOW(set("second", "user.one", "changed", 0));
    say("%s", get("moved", "user.one"));
    Stat before, after;
    stat("moved", &before);
    sleep_ms(20);
    SHOW(set("moved", "user.time", "x", 0));
    stat("moved", &after);
    say("mtime %s, ctime %s", before.mtime.nsec == after.mtime.nsec ? "same" : "new", before.ctime.nsec == after.ctime.nsec ? "same" : "new");

    say("-- rights");
    chmod("moved", 0444);
    SHOW(set("moved", "user.read-only", "x", 0));
    // Everybody may use the folder, so that only the file counts.
    chmod(".", 0777);
    chmod("moved", 0400);
    SHOW(sys(NR_setgid, 1000));
    SHOW(sys(NR_setuid, 1000));
    say("%s", get("moved", "user.one"));
    SHOW(set("moved", "user.one", "x", 0));
    list("moved");
    SHOW(sys(NR_lremovexattr, "moved", "user.one"));
    say("%s", get("moved", "trusted.x"));
    SHOW(set("moved", "trusted.x", "x", 0));
    SHOW(set("moved", "security.x", "x", 0));
    return 0;
}
