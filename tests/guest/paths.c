// How the kernel finds a file: links, dots and slashes in paths, open folders and the working folder.
#include "tools.h"
#include <linux/openat2.h>

static long number_of(const char *path) {
    struct stat st;
    return stat(path, &st) ? -1 : (long)st.st_ino;
}

TEST(symbolic_links) {
    char text[32];
    MUST(mkdir("folder", 0755));
    write_file("folder/file", "content");
    SHOW(symlink("folder/file", "link"));
    SHOW(symlink("folder/file", "link"));
    memset(text, '-', sizeof text);
    SHOW(readlink("link", text, sizeof text));
    // There is no zero at the end.
    say("%.13s", text);
    SHOW(readlink("link", text, 3));
    SHOW(readlink("folder/file", text, sizeof text));
    SHOW(readlink("folder", text, sizeof text));
    SHOW(readlink("none", text, sizeof text));
    SHOW(symlink("", "empty"));
    SHOW(symlink("anything", "none/link"));
    say("%s", read_file("link"));
    // The path in a link starts at the folder of the link.
    MUST(symlink("file", "folder/link"));
    MUST(symlink("../link", "folder/back"));
    say("%s", read_file("folder/link"));
    say("%s", read_file("folder/back"));
    unlink("folder/back");
    unlink("folder/link");
    unlink("folder/file");
    unlink("link");
    rmdir("folder");
}

TEST(loops) {
    struct stat st;
    char from[16], to[16];
    MUST(symlink("b", "a"));
    MUST(symlink("a", "b"));
    MUST(symlink("self/x", "self"));
    SHOW(opens("a", O_RDONLY));
    SHOW(opens("a", O_WRONLY | O_CREAT));
    SHOW(stat("a", &st));
    SHOW(lstat("a", &st));
    SHOW(stat("self", &st));
    SHOW(chdir("a/folder"));
    SHOW(unlink("a"));
    SHOW(stat("b", &st));
    unlink("b");
    unlink("self");
    // 40 links one after the other are allowed.
    write_file("l0", "found");
    for (int i = 1; i <= 41; i++) {
        snprintf(from, sizeof from, "l%d", i);
        snprintf(to, sizeof to, "l%d", i - 1);
        MUST(symlink(to, from));
    }
    say("%s", read_file("l40"));
    say("%s", read_file("l41"));
    for (int i = 0; i <= 41; i++) {
        snprintf(from, sizeof from, "l%d", i);
        unlink(from);
    }
}

TEST(dots) {
    struct stat st;
    MUST(mkdir("folder", 0755));
    MUST(mkdir("folder/inside", 0755));
    write_file("file", "content");
    MUST(symlink("folder/inside", "link"));
    say("%s", read_file("./folder/.././folder/inside/../../file"));
    // `..` after a link is the parent of what it points to.
    say("the folder of the target: %d", number_of("link/..") == number_of("folder"));
    SHOW(stat("file/..", &st));
    SHOW(stat("file/.", &st));
    SHOW(stat("none/..", &st));
    say("/.. is /: %d", number_of("/..") == number_of("/") && number_of("/../../tmp") == number_of("/tmp"));
    unlink("link");
    unlink("file");
    rmdir("folder/inside");
    rmdir("folder");
}

TEST(slashes) {
    struct stat st;
    MUST(mkdir("folder", 0755));
    write_file("folder/file", "content");
    MUST(symlink("folder", "link"));
    MUST(symlink("folder/file", "file"));
    say("%s", read_file("folder///file"));
    SHOW(stat("folder/", &st));
    SHOW(stat("folder/file/", &st));
    // A slash at the end follows the link.
    SHOW(lstat("link/", &st));
    say("is a folder: %d", S_ISDIR(st.st_mode));
    SHOW(lstat("file/", &st));
    SHOW(unlink("link/"));
    SHOW(unlink("folder/file/"));
    SHOW(unlink("none/"));
    SHOW(mkdir("new/", 0755));
    SHOW(mkdir("link/", 0755));
    SHOW(symlink("x", "other/"));
    SHOW(readlink("link/", (char[8]){0}, 8));
    say("%s", listing("."));
    rmdir("new");
    unlink("link");
    unlink("file");
    unlink("folder/file");
    rmdir("folder");
}

TEST(long_paths) {
    static char path[5000];
    struct stat st;
    write_file("file", "");
    for (int i = 0; i < 4998; i += 2) memcpy(path + i, "./", 2);
    strcpy(path + 4090, "/file");
    say("length %zu", strlen(path));
    SHOW(stat(path, &st));
    strcpy(path + 4090, "./file");
    say("length %zu", strlen(path));
    SHOW(stat(path, &st));
    SHOW(opens(path, O_RDONLY));
    SHOW(symlink(path, "link"));
    unlink("file");
}

TEST(open_folders) {
    char text[16] = "";
    MUST(mkdir("folder", 0755));
    write_file("file", "outside");
    int folder = MUST(open("folder", O_RDONLY | O_DIRECTORY)), file = MUST(open("file", O_RDONLY));
    SHOW(close(openat(folder, "file", O_WRONLY | O_CREAT, 0644)));
    SHOW(mkdirat(folder, "inside", 0755));
    SHOW(symlinkat("file", folder, "link"));
    SHOW(readlinkat(folder, "link", text, sizeof text));
    say("%s", listing("folder"));
    SHOW(openat(file, "x", O_RDONLY));
    SHOW(openat(999, "x", O_RDONLY));
    SHOW(openat(folder, "", O_RDONLY));
    // The number of the folder does not matter then.
    SHOW(close(openat(999, "/tmp", O_RDONLY)));
    SHOW(close(openat(AT_FDCWD, "file", O_RDONLY)));
    // It is the folder that is open, not its name.
    MUST(rename("folder", "moved"));
    SHOW(faccessat(folder, "inside", F_OK, 0));
    SHOW(unlinkat(folder, "file", 0));
    SHOW(unlinkat(folder, "link", 0));
    SHOW(unlinkat(folder, "inside", AT_REMOVEDIR));
    MUST(rmdir("moved"));
    SHOW(openat(folder, "file", O_WRONLY | O_CREAT, 0644));
    SHOW(mkdirat(folder, "inside", 0755));
    SHOW(faccessat(folder, ".", F_OK, 0));
    SHOW(faccessat(folder, "..", F_OK, 0));
    close(folder);
    close(file);
    unlink("file");
}

// The name of a folder without what is in front of the test's own one.
static const char *working_folder(const char *start) {
    static char path[PATH_MAX];
    if (!getcwd(path, sizeof path)) return error_name(errno);
    return strncmp(path, start, strlen(start)) ? path : path + strlen(start);
}

TEST(working_folder) {
    char start[PATH_MAX], text[4];
    MUST(getcwd(start, sizeof start) ? 0 : -1);
    MUST(mkdir("folder", 0755));
    MUST(mkdir("folder/inside", 0755));
    MUST(symlink("folder/inside", "link"));
    write_file("file", "");
    SHOW(chdir("link"));
    // The kernel does not remember the link.
    say("%s", working_folder(start));
    SHOW(chdir(".."));
    say("%s", working_folder(start));
    SHOW(chdir("../file"));
    SHOW(chdir("none"));
    say("%s", working_folder(start));
    say("too small: %s", getcwd(text, sizeof text) ? text : error_name(errno));
    int above = MUST(open("..", O_RDONLY)), file = MUST(open("../file", O_RDONLY));
    SHOW(chdir("inside"));
    SHOW(rename("../inside", "../renamed"));
    say("%s", working_folder(start));
    SHOW(fchdir(file));
    SHOW(fchdir(above));
    say("%s", working_folder(start)[0] ? "elsewhere" : "back");
    SHOW(chdir("/"));
    say("%s", working_folder(start));
    MUST(chdir(start));
    close(above);
    close(file);
    unlink("link");
    unlink("file");
    rmdir("folder/renamed");
    rmdir("folder");
}

TEST(removed_working_folder) {
    char start[PATH_MAX], path[64];
    struct stat st;
    MUST(getcwd(start, sizeof start) ? 0 : -1);
    MUST(mkdir("folder", 0755));
    MUST(chdir("folder"));
    MUST(rmdir("../folder"));
    say("%s", working_folder(start));
    SHOW(syscall(SYS_getcwd, path, sizeof path));
    SHOW(stat(".", &st));
    say("%d links", (int)st.st_nlink);
    SHOW(opens("file", O_WRONLY | O_CREAT));
    SHOW(opens(".", O_RDONLY));
    say("%s", listing("."));
    SHOW(mkdir("inside", 0755));
    // A new folder with the same name is another one.
    MUST(mkdir("../folder", 0755));
    say("%s", working_folder(start));
    SHOW(chdir(".."));
    say("%s", working_folder(start)[0] ? "elsewhere" : "back");
    rmdir("folder");
}

TEST(new_root) {
    MUST(mkdir("jail", 0755));
    MUST(mkdir("jail/folder", 0755));
    write_file("jail/file", "inside");
    write_file("file", "outside");
    MUST(symlink("/file", "jail/folder/link"));
    MUST(symlink("../../../file", "jail/folder/up"));
    say("%s", outcome(CHILD(
        char path[PATH_MAX];
        SHOW(chroot("jail"));
        // The working folder is still outside.
        say("%s", read_file("file"));
        SHOW(chdir("/"));
        say("%s", listing("/"));
        say("%s", getcwd(path, sizeof path));
        say("%s", read_file("file"));
        say("%s", read_file("../../file"));
        say("%s", read_file("folder/link"));
        say("%s", read_file("folder/up"));
        SHOW(opens("/tmp", O_RDONLY));
        SHOW(chroot("none"));
        SHOW(chroot("file"));
        MUST(setuid(1000));
        SHOW(chroot("folder"));
    )));
    say("%s", read_file("file"));
    unlink("jail/folder/link");
    unlink("jail/folder/up");
    rmdir("jail/folder");
    unlink("jail/file");
    rmdir("jail");
    unlink("file");
}

static long open_within(int folder, const char *path, int resolve) {
    struct open_how how = {.flags = O_RDONLY, .resolve = resolve};
    int fd = syscall(SYS_openat2, folder, path, &how, sizeof how);
    return fd == -1 ? -1 : close(fd);
}

TEST(openat2) {
    MUST(mkdir("folder", 0755));
    MUST(mkdir("folder/inside", 0755));
    write_file("folder/file", "");
    write_file("file", "");
    MUST(symlink("file", "folder/good"));
    MUST(symlink("../file", "folder/bad"));
    MUST(symlink("/file", "folder/absolute"));
    int folder = MUST(open("folder", O_PATH | O_DIRECTORY));
    SHOW(open_within(folder, "file", RESOLVE_BENEATH));
    SHOW(open_within(folder, "inside/../file", RESOLVE_BENEATH));
    SHOW(open_within(folder, "good", RESOLVE_BENEATH));
    SHOW(open_within(folder, "../file", RESOLVE_BENEATH));
    SHOW(open_within(folder, "bad", RESOLVE_BENEATH));
    SHOW(open_within(folder, "absolute", RESOLVE_BENEATH));
    SHOW(open_within(folder, "/file", RESOLVE_BENEATH));
    // Here the folder is the root.
    SHOW(open_within(folder, "absolute", RESOLVE_IN_ROOT));
    SHOW(open_within(folder, "../../file", RESOLVE_IN_ROOT));
    SHOW(open_within(folder, "good", RESOLVE_NO_SYMLINKS));
    SHOW(open_within(folder, "file", RESOLVE_NO_SYMLINKS));
    SHOW(open_within(folder, "/proc/self/exe", RESOLVE_NO_MAGICLINKS));
    SHOW(open_within(folder, "/proc/self/comm", RESOLVE_NO_XDEV));
    SHOW(open_within(folder, "file", 0x1000));
    struct { struct open_how how; uint64_t more; } large = {.how = {.flags = O_RDONLY}};
    SHOW(close(syscall(SYS_openat2, folder, "file", &large, sizeof large)));
    large.more = 1;
    SHOW(syscall(SYS_openat2, folder, "file", &large, sizeof large));
    close(folder);
    const char *names[] = {"folder/good", "folder/bad", "folder/absolute", "folder/file", "file"};
    for (int i = 0; i < COUNT(names); i++) unlink(names[i]);
    rmdir("folder/inside");
    rmdir("folder");
}
