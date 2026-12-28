// Extended attributes: names and values that somebody attaches to a file. `cp -a`, `tar`, `ls` and
// package managers ask for them, and `setcap` stores the rights of a program in one.
#include "tools.h"
#include <sys/xattr.h>

static const char *value_of(const char *path, const char *name) {
    char value[256];
    ssize_t length = getxattr(path, name, value, sizeof value);
    return length == -1 ? error_name(errno) : visible(value, length);
}

static int compare_names(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}

// All names of a file, sorted.
static const char *names_of(const char *path) {
    static char text[512];
    char list[512], *names[32];
    int count = 0;
    ssize_t length = listxattr(path, list, sizeof list);
    if (length == -1) return error_name(errno);
    for (char *at = list; at < list + length && count < COUNT(names); at += strlen(at) + 1) names[count++] = at;
    qsort(names, count, sizeof *names, compare_names);
    text[0] = 0;
    for (int i = 0; i < count; i++) strcat(strcat(text, i ? " " : ""), names[i]);
    return count ? text : "none";
}

TEST(set_and_get) {
    char value[16] = "";
    write_file("file", "abc");
    SHOW(getxattr("file", "user.color", value, sizeof value));
    SHOW(setxattr("file", "user.color", "blue", 4, 0));
    SHOW(getxattr("file", "user.color", value, sizeof value));
    say("%s", value);
    SHOW(setxattr("file", "user.color", "green", 5, 0));
    say("%s", value_of("file", "user.color"));
    SHOW(removexattr("file", "user.color"));
    SHOW(removexattr("file", "user.color"));
    say("%s", value_of("file", "user.color"));
    unlink("file");
}

TEST(sizes) {
    char value[16];
    write_file("file", "");
    MUST(setxattr("file", "user.bytes", "a\0b\xff", 4, 0));
    MUST(setxattr("file", "user.empty", "", 0, 0));
    // The first call asks how much memory it takes.
    SHOW(getxattr("file", "user.bytes", NULL, 0));
    SHOW(getxattr("file", "user.bytes", value, 3));
    say("%s", value_of("file", "user.bytes"));
    SHOW(getxattr("file", "user.empty", value, sizeof value));
    SHOW(listxattr("file", NULL, 0));
    SHOW(listxattr("file", value, 5));
    unlink("file");
}

TEST(listing) {
    write_file("file", "");
    say("%s", names_of("file"));
    MUST(setxattr("file", "user.one", "1", 1, 0));
    MUST(setxattr("file", "user.two", "2", 1, 0));
    say("%s", names_of("file"));
    MUST(removexattr("file", "user.one"));
    say("%s", names_of("file"));
    SHOW(listxattr("none", NULL, 0));
    unlink("file");
}

TEST(create_and_replace) {
    write_file("file", "");
    SHOW(setxattr("file", "user.a", "1", 1, XATTR_REPLACE));
    SHOW(setxattr("file", "user.a", "1", 1, XATTR_CREATE));
    SHOW(setxattr("file", "user.a", "2", 1, XATTR_CREATE));
    SHOW(setxattr("file", "user.a", "3", 1, XATTR_REPLACE));
    say("%s", value_of("file", "user.a"));
    unlink("file");
}

TEST(open_files) {
    char value[16];
    write_file("file", "");
    int fd = MUST(open("file", O_RDONLY));
    SHOW(fsetxattr(fd, "user.a", "one", 3, 0));
    SHOW(fgetxattr(fd, "user.a", value, sizeof value));
    SHOW(flistxattr(fd, value, sizeof value));
    SHOW(fremovexattr(fd, "user.a"));
    SHOW(flistxattr(fd, value, sizeof value));
    close(fd);
    unlink("file");
}

TEST(folders_and_links) {
    write_file("file", "");
    MUST(mkdir("folder", 0755));
    MUST(symlink("file", "link"));
    SHOW(setxattr("folder", "user.a", "1", 1, 0));
    say("%s", value_of("folder", "user.a"));
    SHOW(setxattr("link", "user.a", "2", 1, 0));
    say("%s", value_of("file", "user.a"));
    // Only files and folders can have attributes of the user.
    SHOW(lsetxattr("link", "user.a", "3", 1, 0));
    SHOW(lgetxattr("link", "user.a", NULL, 0));
    SHOW(llistxattr("link", NULL, 0));
    unlink("link");
    unlink("file");
    rmdir("folder");
}

// The beginning of the name says who it belongs to.
TEST(kinds_of_names) {
    char value[64];
    write_file("file", "");
    SHOW(setxattr("file", "color", "1", 1, 0));
    SHOW(setxattr("file", "nonsense.color", "1", 1, 0));
    SHOW(setxattr("file", "user.", "1", 1, 0));
    SHOW(setxattr("file", "", "1", 1, 0));
    // Only for somebody who has CAP_SYS_ADMIN, which a container does not get.
    SHOW(setxattr("file", "trusted.color", "1", 1, 0));
    SHOW(getxattr("file", "trusted.color", value, sizeof value));
    // `ls -l` and `cp -a` ask for this one.
    SHOW(getxattr("file", "system.posix_acl_access", value, sizeof value));
    // And the kernel for this one, at every start of a program.
    SHOW(getxattr("file", "security.capability", value, sizeof value));
    char name[300];
    memset(name, 'n', sizeof name - 1);
    name[sizeof name - 1] = 0;
    memcpy(name, "user.", 5);
    SHOW(setxattr("file", name, "1", 1, 0));
    name[255] = 0;
    SHOW(setxattr("file", name, "1", 1, 0));
    unlink("file");
}

// What `setcap cap_net_bind_service=ep` does, as in many Dockerfiles.
TEST(rights_of_programs) {
    const struct { uint32_t magic, permitted, inheritable, permitted_high, inheritable_high; } rights = {0x02000001, 1 << 10, 0, 0, 0};
    write_file("file", "abc");
    SHOW(setxattr("file", "security.capability", &rights, sizeof rights, 0));
    say("%s", value_of("file", "security.capability"));
    say("%s", names_of("file"));
    SHOW(setxattr("file", "security.capability", "wrong", 5, 0));
    // A changed program loses them.
    write_file("file", "changed");
    say("%s", value_of("file", "security.capability"));
    unlink("file");
}

TEST(kept_with_the_file) {
    write_file("file", "");
    MUST(setxattr("file", "user.a", "1", 1, 0));
    write_file("file", "changed");
    MUST(rename("file", "moved"));
    MUST(link("moved", "second"));
    say("%s", value_of("second", "user.a"));
    unlink("moved");
    unlink("second");
    // A new file with the same name has none.
    write_file("file", "");
    say("%s", names_of("file"));
    unlink("file");
}

TEST(as_another_user) {
    write_file("file", "");
    MUST(setxattr("file", "user.a", "1", 1, 0));
    say("%s", outcome(CHILD(
        MUST(setuid(1000));
        say("%s", value_of("file", "user.a"));
        SHOW(setxattr("file", "user.a", "2", 1, 0));
    )));
    // Reading a value needs the right to read. Listing the names does not.
    MUST(chmod("file", 0600));
    say("%s", outcome(CHILD(
        MUST(setuid(1000));
        say("%s", value_of("file", "user.a"));
        say("%s", names_of("file"));
    )));
    unlink("file");
}

TEST(in_shared_memory) {
    write_file("/dev/shm/file", "");
    SHOW(setxattr("/dev/shm/file", "user.a", "1", 1, 0));
    say("%s", names_of("/dev/shm/file"));
    SHOW(setxattr("/proc/self/comm", "user.a", "1", 1, 0));
    SHOW(listxattr("/proc/self/comm", NULL, 0));
    unlink("/dev/shm/file");
}
