// A small tree of files with one of each kind, to try calls on. It is made new for
// each try, and compared by looking for the names that can be there.
#pragma once
#include "linux.h"

static char long_name[300], long_path[4200];

static const char *const names[] = {
    "file", "dir", "dir/x", "full", "full/x", "lf", "ld", "gone", "nowhere", "loop", "pipe", "none",
};

static void remove_all(const char *path) {
    Stat st;
    if (lstat(path, &st) < 0) return;
    if ((st.mode & S_IFMT) != S_IFDIR) {
        MUST(unlink(path));
        return;
    }
    i64 fd = MUST(open(path, O_RDONLY | O_DIRECTORY, 0));
    // One entry for each look, because removing it changes the list.
    for (bool found = true; found;) {
        char buffer[1024], inner[512];
        found = false;
        lseek(fd, 0, SEEK_SET);
        for (i64 length; !found && (length = MUST(sys(NR_getdents64, fd, buffer, sizeof buffer))) > 0;) {
            for (i64 at = 0; !found && at < length;) {
                Dirent *entry = (Dirent *)(buffer + at);
                at += entry->reclen;
                if (!strcmp(entry->name, ".") || !strcmp(entry->name, "..")) continue;
                format(inner, sizeof inner, "%s/%s", path, entry->name);
                found = true;
            }
        }
        if (found) remove_all(inner);
    }
    close(fd);
    MUST(rmdir(path));
}

/// Makes the tree in the current directory. Whatever was there before is gone.
static void build(void) {
    static bool is_ready;
    if (!is_ready) {
        memset(long_name, 'n', 256);
        for (int at = 0; at < 4100; at += 2) memcpy(long_path + at, "./", 2);
        is_ready = true;
    }
    MUST(sys(NR_chdir, "/t"));
    remove_all("w");
    MUST(mkdir("w", 0755));
    MUST(sys(NR_chdir, "w"));
    write_file("file", "content");
    MUST(mkdir("dir", 0755));
    MUST(mkdir("full", 0755));
    write_file("full/x", "x");
    MUST(symlink("file", "lf"));
    MUST(symlink("full", "ld"));
    MUST(symlink("nowhere", "gone"));
    MUST(symlink("loop", "loop"));
    MUST(sys(NR_mknodat, AT_FDCWD, "pipe", S_IFIFO | 0644, 0));
}

/// Describes every file of the tree in a few letters: its kind, its links, its size.
static const char *describe(void) {
    static char text[1024];
    size_t at = 0;
    text[0] = 0;
    for (size_t i = 0; i < COUNT(names); i++) {
        Stat st;
        if (lstat(names[i], &st) < 0) continue;
        u32 kind = st.mode & S_IFMT;
        const char *letter = kind == S_IFREG ? "f" : kind == S_IFDIR ? "d" : kind == S_IFLNK ? "l" : "p";
        at += format(text + at, sizeof text - at, " %s:%s%d", names[i], letter, st.nlink);
        if (kind == S_IFREG) at += format(text + at, sizeof text - at, ",%lld", st.size);
    }
    return text;
}

static const char *const paths[] = {
    "file", "file/", "file/x", "file/.", "file/..", "dir", "dir/", "dir/.", "dir/..", "dir/x", "dir/x/", "full",
    "full/", "full/x", "full/x/", "full/.", "lf", "lf/", "lf/x", "ld", "ld/", "ld/x", "ld/.", "ld/..", "gone",
    "gone/", "gone/x", "loop", "loop/", "loop/x", "pipe", "pipe/", "none", "none/", "none/x", "none/..", ".", "./",
    "..", "../w", "/", "/..", "//", "", "./file", "dir//", "/t/w/file", "../w/dir", long_name, long_path,
};

static const char *shorten(const char *path) {
    return path == long_name ? "LONG_NAME" : path == long_path ? "LONG_PATH" : path;
}
