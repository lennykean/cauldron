// What an ordinary user may do with files that belong to different people. The
// test starts this as user 1000 with the groups 1000 and 2000, in a directory
// with the files that test/linux.mjs describes.
#include "common.h"

static char *names[256];
static int count;

static int compare_names(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

static void show(const char *what, long value) { printf(" %s %s,", what, result(value)); }

// 0 if the file could be opened.
static long opens(const char *path, int flags) {
    int fd = open(path, flags, 0666);
    return fd < 0 ? -1 : close(fd);
}

static void show_owner(const char *path) {
    struct stat st;
    if (lstat(path, &st)) printf(" [%s]", error_name(errno));
    else printf(" [%o %d:%d %d]", st.st_mode, (int)st.st_uid, (int)st.st_gid, (int)st.st_nlink);
}

static void try_file(const char *name) {
    const struct timespec times[2] = {{1, 2}, {3, 4}};
    char *arguments[] = {(char *)name, nullptr};
    char other[300];
    pid_t pid;
    printf("%s:", name);
    show("read", opens(name, O_RDONLY));
    show("write", opens(name, O_WRONLY));
    show("both", opens(name, O_RDWR));
    show("access r", access(name, R_OK));
    show("w", access(name, W_OK));
    show("x", access(name, X_OK));
    show("rx", faccessat(AT_FDCWD, name, R_OK | X_OK, AT_EACCESS));
    int error = posix_spawn(&pid, name, nullptr, nullptr, arguments, environ);
    printf(" run %s,", error_name(error));
    show("times", utimensat(AT_FDCWD, name, nullptr, 0));
    show("chosen times", utimensat(AT_FDCWD, name, times, 0));
    show("keep owner", chown(name, -1, -1));
    show_owner(name);
    show("own group", chown(name, -1, 2000));
    show_owner(name);
    show("other group", chown(name, -1, 3000));
    show("other owner", chown(name, 0, -1));
    show("truncate", truncate(name, 1));
    show("truncate on open", opens(name, O_RDONLY | O_TRUNC));
    show("chmod", chmod(name, 06755));
    show_owner(name);
    show("group back", chown(name, 1000, 1000));
    show_owner(name);
    snprintf(other, sizeof other, "d-mine-777/%s", name);
    show("link", link(name, other));
    unlink(other);
    show("unlink", unlink(name));
    printf("\n");
}

static void try_directory(const char *name) {
    struct stat st;
    printf("%s:", name);
    show("list", opens(name, O_RDONLY | O_DIRECTORY));
    show("access", access(name, W_OK | X_OK));
    int here = open(".", O_RDONLY);
    int failed = chdir(name);
    show("chdir", failed);
    if (!failed && fchdir(here)) exit(9);
    close(here);
    if ((here = open(name, O_RDONLY)) >= 0) {
        show("fchdir", failed = fchdir(here));
        close(here);
        if (!failed && chdir("/t")) exit(9);
    }
    char path[8][300];
    const char *const parts[] = {"theirs", "mine", "sub", "new", "newdir", "moved", "link", "nothing"};
    for (int i = 0; i < 8; i++) snprintf(path[i], sizeof path[i], "%s/%s", name, parts[i]);
    show("stat", stat(path[0], &st));
    show("nothing", stat(path[7], &st));
    show("read", opens(path[0], O_RDONLY));
    show("create", opens(path[3], O_CREAT | O_WRONLY));
    show_owner(path[3]);
    show("mkdir", mkdir(path[4], 0777));
    show_owner(path[4]);
    show("symlink", symlink("x", path[6]));
    show_owner(path[6]);
    show("exclusive", opens(path[0], O_CREAT | O_EXCL | O_WRONLY));
    show("rename mine", rename(path[1], path[5]));
    show("rename theirs", rename(path[0], path[1]));
    show("rename over", rename(path[1], path[5]));
    show("move out", rename(path[1], "d-mine-777/out"));
    show("unlink theirs", unlink(path[0]));
    show("unlink mine", unlink(path[1]));
    show("unlink moved", unlink(path[5]));
    show("rmdir", rmdir(path[2]));
    show("chmod", chmod(name, 02755));
    show_owner(name);
    show("rename", rename(name, "elsewhere"));
    printf("\n");
}

int main(void) {
    gid_t groups[32];
    int group_count = getgroups(32, groups);
    printf("user %d %d, group %d %d, groups", (int)getuid(), (int)geteuid(), (int)getgid(), (int)getegid());
    for (int i = 0; i < group_count; i++) printf(" %d", (int)groups[i]);
    printf("\ngetgroups, too small: %s\n", result(getgroups(1, groups)));
    umask(022);
    DIR *directory = opendir(".");
    for (struct dirent *entry; (entry = readdir(directory)) && count < 256;) {
        if (entry->d_name[0] != '.') names[count++] = strdup(entry->d_name);
    }
    closedir(directory);
    qsort(names, count, sizeof *names, compare_names);
    for (int i = 0; i < count; i++) {
        if (names[i][0] == 'f') try_file(names[i]);
    }
    for (int i = 0; i < count; i++) {
        // The first one is needed for all others.
        if (names[i][0] == 'd' && strcmp(names[i], "d-mine-777")) try_directory(names[i]);
    }
    try_directory("d-mine-777");
    printf("a file in /: %s\n", result(opens("/file", O_CREAT | O_WRONLY)));
    printf("a file in /tmp: %s\n", result(opens("/tmp/file", O_CREAT | O_WRONLY)));
    return 0;
}
