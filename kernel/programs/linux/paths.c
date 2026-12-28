// Tries every call that takes a path with every kind of path, and prints the
// result and what is there afterwards.
#include "common.h"

static char long_name[300], long_path[5000];

static const char *const PATHS[] = {
    "file", "dir", "empty", "to-file", "to-dir", "to-nothing", "loop", "to-inside", "missing",
    "file/", "dir/", "empty/", "to-file/", "to-dir/", "to-nothing/", "missing/",
    "dir/file", "dir/missing", "to-dir/file", "missing/x", "file/x", "file/..", "to-nothing/x", "loop/x",
    ".", "..", "dir/.", "dir/..", "empty/.", "", "/", "./file", ".//file", "dir//file", "dir/../file",
    "to-dir/../file", "absolute", "absolute/file", long_name, long_path,
};

static void make(const char *path, const char *content) {
    int fd = open(path, O_CREAT | O_WRONLY | O_TRUNC, 0644);
    if (write(fd, content, strlen(content)) < 0) exit(9);
    close(fd);
}

static char start[PATH_MAX];

static void clear(const char *path) {
    DIR *directory = opendir(path);
    if (!directory) return;
    for (struct dirent *entry; (entry = readdir(directory));) {
        char name[PATH_MAX];
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        snprintf(name, sizeof name, "%s/%s", path, entry->d_name);
        if (unlink(name)) {
            clear(name);
            rmdir(name);
        }
    }
    closedir(directory);
}

// Every call starts with the same files.
static void prepare(void) {
    if (chdir(start)) exit(9);
    clear(".");
    char target[PATH_MAX + 8];
    snprintf(target, sizeof target, "%s/dir", start);
    make("file", "content");
    bool ok = !mkdir("dir", 0755) && !mkdir("empty", 0755) && !symlink("file", "to-file") && !symlink("dir", "to-dir")
        && !symlink("nothing", "to-nothing") && !symlink("loop", "loop") && !symlink("dir/file", "to-inside")
        && !symlink(target, "absolute");
    if (!ok) exit(9);
    make("dir/file", "inside");
}

static int compare_names(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }

// Prints names, types, sizes, link counts and permissions, sorted by name.
static void show(const char *path, const char *prefix) {
    DIR *directory = opendir(path);
    if (!directory) return;
    char *names[64];
    int count = 0;
    for (struct dirent *entry; (entry = readdir(directory)) && count < 64;) {
        if (strcmp(entry->d_name, ".") && strcmp(entry->d_name, "..")) names[count++] = strdup(entry->d_name);
    }
    closedir(directory);
    qsort(names, count, sizeof *names, compare_names);
    for (int i = 0; i < count; i++) {
        char name[PATH_MAX];
        struct stat st;
        snprintf(name, sizeof name, "%s/%s", path, names[i]);
        lstat(name, &st);
        char type = S_ISDIR(st.st_mode) ? '/' : S_ISLNK(st.st_mode) ? '@' : S_ISREG(st.st_mode) ? '-' : '?';
        // The target of one of the links depends on where this runs.
        long size = S_ISREG(st.st_mode) ? st.st_size : 0;
        printf(" %s%.20s%c%o,%d,%ld", prefix, names[i], type, st.st_mode & 07777, (int)st.st_nlink, size);
        if (S_ISDIR(st.st_mode)) {
            char inside[64];
            snprintf(inside, sizeof inside, "%s%.20s/", prefix, names[i]);
            show(name, inside);
        }
        free(names[i]);
    }
}

static long opened(int fd) {
    if (fd < 0) return -1;
    struct stat st;
    fstat(fd, &st);
    close(fd);
    return st.st_mode & S_IFMT;
}

static long described(int failed, const struct stat *st) {
    return failed ? -1 : (long)(S_ISREG(st->st_mode) ? st->st_mode + st->st_size : st->st_mode);
}

int main(void) {
    memset(long_name, 'n', sizeof long_name - 1);
    for (size_t i = 0; i < sizeof long_path - 1; i++) long_path[i] = i % 2 ? '/' : '.';
    umask(022);
    if (!getcwd(start, sizeof start)) return 9;
    struct stat st;
    char text[PATH_MAX];
    const struct timespec times[2] = {{1, 2}, {3, 4}};

#define TRY(name, call)                                                                                   \
    for (size_t i = 0; i < sizeof PATHS / sizeof *PATHS; i++) {                                           \
        const char *path = PATHS[i];                                                                      \
        prepare();                                                                                        \
        errno = 0;                                                                                        \
        const char *outcome = result(call);                                                               \
        printf("%s %.30s: %s\n", name, path, outcome);                                                    \
    }
#define CHANGE(name, call)                                                                                \
    for (size_t i = 0; i < sizeof PATHS / sizeof *PATHS; i++) {                                           \
        const char *path = PATHS[i];                                                                      \
        prepare();                                                                                        \
        errno = 0;                                                                                        \
        const char *outcome = result(call);                                                               \
        printf("%s %.30s: %s |", name, path, outcome);                                                    \
        if (chdir(start)) return 9;                                                                       \
        show(".", "");                                                                                    \
        printf("\n");                                                                                     \
    }

    TRY("stat", described(stat(path, &st), &st));
    TRY("lstat", described(lstat(path, &st), &st));
    TRY("open to read", opened(open(path, O_RDONLY)));
    TRY("open to write", opened(open(path, O_WRONLY)));
    TRY("open for both", opened(open(path, O_RDWR)));
    TRY("open directory", opened(open(path, O_RDONLY | O_DIRECTORY)));
    TRY("open without links", opened(open(path, O_RDONLY | O_NOFOLLOW)));
    CHANGE("create", opened(open(path, O_WRONLY | O_CREAT, 0666)));
    CHANGE("create new", opened(open(path, O_WRONLY | O_CREAT | O_EXCL, 0600)));
    CHANGE("create to read", opened(open(path, O_RDONLY | O_CREAT, 0400)));
    CHANGE("create without links", opened(open(path, O_WRONLY | O_CREAT | O_NOFOLLOW, 0666)));
    CHANGE("truncate on open", opened(open(path, O_WRONLY | O_TRUNC)));
    CHANGE("truncate", truncate(path, 3));
    TRY("access", access(path, F_OK));
    TRY("access to run", access(path, X_OK));
    TRY("access to write", access(path, R_OK | W_OK));
    TRY("readlink", readlink(path, text, 6));
    TRY("chdir", chdir(path));
    TRY("opendir", (long)(opendir(path) ? 1 : -1));
    CHANGE("mkdir", mkdir(path, 0777));
    CHANGE("rmdir", rmdir(path));
    CHANGE("unlink", unlink(path));
    CHANGE("remove", remove(path));
    CHANGE("chmod", chmod(path, 0751));
    CHANGE("symlink", symlink("somewhere", path));
    CHANGE("link from", link(path, "new"));
    CHANGE("link to", link("file", path));
    CHANGE("link through", linkat(AT_FDCWD, path, AT_FDCWD, "new", AT_SYMLINK_FOLLOW));
    CHANGE("rename from", rename(path, "new"));
    CHANGE("rename from to new/", rename(path, "new/"));
    CHANGE("rename file to", rename("file", path));
    CHANGE("rename dir to", rename("dir", path));
    CHANGE("rename empty to", rename("empty", path));
    CHANGE("rename link to", rename("to-file", path));
    TRY("utimensat", utimensat(AT_FDCWD, path, times, 0));
    TRY("utimensat without links", utimensat(AT_FDCWD, path, times, AT_SYMLINK_NOFOLLOW));
    TRY("chown", chown(path, -1, -1));
    TRY("lchown", lchown(path, 0, 0));

    // Relative to an open directory, and to something that is not one.
    prepare();
    int dir = open("dir", O_RDONLY), file = open("file", O_RDONLY);
    printf("openat dir: %s\n", result(opened(openat(dir, "file", O_RDONLY))));
    printf("openat file: %s\n", result(opened(openat(file, "file", O_RDONLY))));
    printf("openat closed: %s\n", result(opened(openat(99, "file", O_RDONLY))));
    printf("openat absolute: %s\n", result(opened(openat(99, "/", O_RDONLY))));
    printf("mkdirat: %s\n", result(mkdirat(dir, "new", 0700)));
    printf("fstatat: %s\n", result(described(fstatat(dir, "new", &st, 0), &st)));
    printf("renameat: %s\n", result(renameat(dir, "file", AT_FDCWD, "moved")));
    printf("unlinkat file: %s\n", result(unlinkat(dir, "new", 0)));
    printf("unlinkat directory: %s\n", result(unlinkat(dir, "new", AT_REMOVEDIR)));
    printf("fchdir: %s\n", result(fchdir(dir)));
    printf("fchdir to a file: %s\n", result(fchdir(file)));
    printf("getcwd: %s\n", getcwd(text, sizeof text) && !strcmp(text + strlen(start), "/dir") ? "right" : "wrong");
    printf("getcwd, too small: %s\n", getcwd(text, 3) ? "?" : error_name(errno));
    // The current directory can move, and it can go away.
    printf("rename the current directory: %s\n", result(rename("../dir", "../other")));
    printf("getcwd: %s\n", getcwd(text, sizeof text) && !strcmp(text + strlen(start), "/other") ? "right" : "wrong");
    printf("rmdir the current directory: %s\n", result(rmdir("../other")));
    printf("getcwd: %s\n", getcwd(text, sizeof text) ? "?" : error_name(errno));
    printf("create in a removed directory: %s\n", result(opened(open("x", O_CREAT | O_WRONLY, 0644))));
    printf("mkdir in a removed directory: %s\n", result(mkdir("x", 0755)));
    printf("stat .: %s\n", result(described(stat(".", &st), &st)));
    printf("links of a removed directory: %d\n", (int)st.st_nlink);
    if (chdir(start)) return 9;

    // A directory cannot move into itself.
    prepare();
    printf("rename into itself: %s\n", result(rename("dir", "dir/inside")));
    if (mkdir("dir/a", 0755) || mkdir("dir/a/b", 0755)) return 9;
    printf("rename far into itself: %s\n", result(rename("dir", "dir/a/b/c")));
    printf("rename out: %s\n", result(rename("dir/a/b", "b")));
    printf("rename over something full: %s\n", result(rename("empty", "dir")));
    printf("rename over its parent: %s\n", result(rename("dir/a", "dir")));
    // Two names of one file.
    printf("link: %s\n", result(link("file", "same")));
    printf("rename to another name of the file: %s\n", result(rename("file", "same")));
    printf("both are there: %d %d\n", access("file", F_OK), access("same", F_OK));

    // The parts of a mode that open and mkdir use.
    umask(0);
    mkdir("all", 07777);
    stat("all", &st);
    printf("mkdir with all bits: %o\n", st.st_mode & 07777);
    close(open("bits", O_CREAT | O_WRONLY, 07777));
    stat("bits", &st);
    printf("create with all bits: %o\n", st.st_mode & 07777);
    printf("umask: %o %o\n", umask(07777), umask(022));
    clear(".");
    return 0;
}
