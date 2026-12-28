// Random calls on a few files and folders. See random.h.
// trace: yes
#include "random.h"
#include <sys/file.h>

enum { FILES = 6, STEPS = 400, SEEDS = 12 };

static int open_files[FILES];

enum { ANY, FOLDER, FILE_NAME };

// A path of up to three names. Most of them exist, or could be created.
static const char *random_path(int kind) {
    static char paths[4][64];
    static int next;
    static const char *const folders[] = {"d1", "d2", "s", "d1/d2", "d1/s", "d2/d1"};
    static const char *const files[] = {"a", "b", "c", "d"};
    char *path = paths[next++ % 4];
    path[0] = 0;
    if (pick(2)) {
        strcat(path, pick(12) ? folders[pick(6)] : files[pick(4)]);
        strcat(path, "/");
    }
    bool folder = kind == FOLDER || (kind == ANY && !pick(3));
    if (!pick(10)) folder = !folder;
    strcat(path, folder ? folders[pick(3)] : files[pick(4)]);
    switch (pick(50)) {
        case 0: strcat(path, "/"); break;
        case 1: strcat(path, "/."); break;
        case 2: strcat(path, "/.."); break;
        case 3: path[0] = 0; break;
    }
    return path;
}

static int random_file(void) {
    for (int tries = 0; tries < 5; tries++) {
        int slot = pick(FILES);
        if (open_files[slot] != -1) return open_files[slot];
    }
    return open_files[pick(FILES)];
}

static const char *slot_name(int fd) {
    static const char *const names[] = {"f0", "f1", "f2", "f3", "f4", "f5"};
    for (int i = 0; i < FILES; i++) if (open_files[i] == fd && fd != -1) return names[i];
    return "closed";
}

static const char *kind(mode_t mode) {
    return S_ISREG(mode) ? "file" : S_ISDIR(mode) ? "folder" : S_ISLNK(mode) ? "symlink" : S_ISFIFO(mode) ? "fifo" : "other";
}

static void show_stat(const struct stat *info) {
    if (S_ISDIR(info->st_mode)) step("  folder %o", info->st_mode & 07777);
    else step("  %s %o, %lld bytes, %d links", kind(info->st_mode), info->st_mode & 07777, (long long)info->st_size, (int)info->st_nlink);
}

static void random_open(void) {
    static const int access[] = {O_RDONLY, O_WRONLY, O_RDWR, O_RDWR};
    static const struct { int flag; const char *name; } options[] = {
        {O_CREAT, "creat"}, {O_CREAT, "creat"}, {O_EXCL, "excl"}, {O_TRUNC, "trunc"}, {O_APPEND, "append"},
        {O_DIRECTORY, "directory"}, {O_NOFOLLOW, "nofollow"}, {O_PATH, "path"},
    };
    int slot = pick(FILES), flags = access[pick(4)];
    char text[128] = "";
    snprintf(text, sizeof text, "%s", flags == O_RDONLY ? "r" : flags == O_WRONLY ? "w" : "rw");
    for (int i = 0; i < COUNT(options); i++) {
        // O_CREAT without O_CREAT's partner is common, the rest is rare. O_EXCL alone means nothing.
        if (pick(i < 2 ? 2 : 8)) continue;
        if (options[i].flag == O_EXCL && !(flags & O_CREAT)) continue;
        if (options[i].flag == O_DIRECTORY && flags & O_CREAT) continue;
        flags |= options[i].flag;
        snprintf(text + strlen(text), sizeof text - strlen(text), " %s", options[i].name);
    }
    const char *path = random_path(flags & O_DIRECTORY ? FOLDER : FILE_NAME);
    int mode = pick(4) ? 0644 : 0600;
    int fd = open(path, flags | O_NONBLOCK, mode);
    int error = errno;
    if (open_files[slot] != -1) close(open_files[slot]);
    open_files[slot] = fd;
    errno = error;
    step("f%d = open(%s, %s, %o): %s", slot, path, text, mode, fd == -1 ? result(-1) : "ok");
}

static char data[70000];

static void random_write(void) {
    int fd = random_file();
    size_t length = pick(3) ? pick(100) : pick(20000);
    uint8_t first = (uint8_t)pick(256);
    for (size_t i = 0; i < length; i++) data[i] = (char)(first + i * 7);
    // On a file that was opened with O_APPEND, pwrite depends on the version of Linux and the C library.
    if (pick(3) || fcntl(fd, F_GETFL) & O_APPEND) {
        ssize_t done = write(fd, data, length);
        step("write(%s, %zu): %s", slot_name(fd), length, result(done));
    } else {
        off_t at = pick(3) ? pick(5000) : pick(100000);
        ssize_t done = pwrite(fd, data, length, at);
        step("pwrite(%s, %zu, %lld): %s", slot_name(fd), length, (long long)at, result(done));
    }
}

static void random_read(void) {
    int fd = random_file();
    size_t length = pick(3) ? pick(200) : pick(sizeof data);
    ssize_t done;
    if (pick(2)) {
        done = read(fd, data, length);
        step("read(%s, %zu): %s", slot_name(fd), length, result(done));
    } else {
        off_t at = pick(3) ? pick(5000) : pick(100000);
        done = pread(fd, data, length, at);
        step("pread(%s, %zu, %lld): %s", slot_name(fd), length, (long long)at, result(done));
    }
    if (done > 0) step("  %016" PRIx64, hash_of(data, done));
}

static int by_name(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}

static void list(const char *path) {
    DIR *folder = opendir(path);
    if (!folder) {
        step("opendir(%s): %s", path, result(-1));
        return;
    }
    char *names[64];
    int count = 0;
    for (struct dirent *entry; (entry = readdir(folder)) && count < 64;) {
        char text[300];
        const char *type = entry->d_type == DT_DIR ? "/" : entry->d_type == DT_LNK ? "@" : entry->d_type == DT_REG ? "" : "?";
        snprintf(text, sizeof text, "%s%s", entry->d_name, type);
        names[count++] = strdup(text);
    }
    closedir(folder);
    qsort(names, count, sizeof *names, by_name);
    char all[1000] = "";
    for (int i = 0; i < count; i++) {
        snprintf(all + strlen(all), sizeof all - strlen(all), " %s", names[i]);
        free(names[i]);
    }
    step("list(%s):%s", path, all);
}

static void one_step(void) {
    struct stat info;
    int code;
    switch (pick(32)) {
        case 0: case 1: case 2: case 3: case 4:
            random_open();
            break;
        case 5: case 6: case 7: case 8:
            random_write();
            break;
        case 9: case 10: case 11:
            random_read();
            break;
        case 12: {
            int fd = random_file(), way = pick(3);
            off_t by = (off_t)pick(6000) - (way ? 3000 : 0);
            off_t at = lseek(fd, by, way == 0 ? SEEK_SET : way == 1 ? SEEK_CUR : SEEK_END);
            // The position in a folder is a number that only the file system understands.
            struct stat own;
            if (at != -1 && fstat(fd, &own) == 0 && S_ISDIR(own.st_mode)) at = 0, lseek(fd, 0, SEEK_SET);
            step("lseek(%s, %lld, %d): %s", slot_name(fd), (long long)by, way, result(at));
            break;
        }
        case 13: {
            int fd = random_file();
            off_t size = pick(3) ? pick(3000) : pick(200000);
            code = ftruncate(fd, size);
            step("ftruncate(%s, %lld): %s", slot_name(fd), (long long)size, result(code));
            break;
        }
        case 14: {
            const char *path = random_path(FILE_NAME);
            off_t size = pick(3000);
            code = truncate(path, size);
            step("truncate(%s, %lld): %s", path, (long long)size, result(code));
            break;
        }
        case 15: case 16: {
            const char *path = random_path(FOLDER);
            int mode = pick(5) ? 0755 : 01777;
            code = mkdir(path, mode);
            step("mkdir(%s, %o): %s", path, mode, result(code));
            break;
        }
        case 17: {
            const char *path = random_path(FOLDER);
            code = rmdir(path);
            step("rmdir(%s): %s", path, result(code));
            break;
        }
        case 18: {
            const char *path = random_path(FILE_NAME);
            code = unlink(path);
            step("unlink(%s): %s", path, result(code));
            break;
        }
        case 19: case 20: {
            const char *from = random_path(ANY), *to = random_path(ANY);
            code = rename(from, to);
            step("rename(%s, %s): %s", from, to, result(code));
            break;
        }
        case 21: {
            const char *from = random_path(ANY), *to = random_path(ANY);
            int flags = pick(2) ? AT_SYMLINK_FOLLOW : 0;
            code = linkat(AT_FDCWD, from, AT_FDCWD, to, flags);
            step("linkat(%s, %s, %d): %s", from, to, flags != 0, result(code));
            break;
        }
        case 22: {
            const char *from = random_path(ANY), *to = random_path(ANY);
            code = symlink(from, to);
            step("symlink(%s, %s): %s", from, to, result(code));
            break;
        }
        case 23: {
            const char *path = random_path(ANY);
            char target[100];
            ssize_t length = readlink(path, target, sizeof target - 1);
            step("readlink(%s): %s", path, result(length));
            if (length > 0) target[length] = 0, step("  %s", target);
            break;
        }
        case 24: case 25: {
            const char *path = random_path(ANY);
            bool link = pick(2);
            code = link ? lstat(path, &info) : stat(path, &info);
            step("%s(%s): %s", link ? "lstat" : "stat", path, result(code));
            if (code == 0) show_stat(&info);
            break;
        }
        case 26: {
            int fd = random_file();
            code = fstat(fd, &info);
            step("fstat(%s): %s", slot_name(fd), result(code));
            if (code == 0) show_stat(&info);
            break;
        }
        case 27: {
            const char *path = random_path(ANY);
            int mode = (int[]){0644, 0600, 0755, 0700, 04755, 0444}[pick(6)];
            code = chmod(path, mode);
            step("chmod(%s, %o): %s", path, mode, result(code));
            break;
        }
        case 28: {
            // Two descriptors for one open file.
            int from = pick(FILES), to = pick(FILES);
            if (from == to || open_files[from] == -1) break;
            if (open_files[to] != -1) close(open_files[to]);
            open_files[to] = dup(open_files[from]);
            step("f%d = dup(f%d)", to, from);
            break;
        }
        case 29: case 30:
            list(pick(3) ? "." : random_path(FOLDER));
            break;
        case 31: {
            // Closing is what makes files that have no name any more vanish.
            int slot = pick(FILES);
            if (open_files[slot] == -1) break;
            close(open_files[slot]);
            open_files[slot] = -1;
            step("close(f%d)", slot);
            break;
        }
    }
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
    MUST(mkdir("work", 0755));
    MUST(chdir("work"));
    MUST(mkdir("d1", 0755));
    MUST(mkdir("d2", 0755));
    MUST(mkdir("d1/d2", 0755));
    MUST(symlink("d1", "s"));
    write_file("a", "some text");
    write_file("d1/b", "more text");
    for (int i = 0; i < FILES; i++) open_files[i] = -1;
    for (int i = 0; i < steps; i++) {
        one_step();
        if (i % 50 == 49) block_done();
    }
    list(".");
    list("d1");
    list("d2");
    for (int i = 0; i < FILES; i++) if (open_files[i] != -1) close(open_files[i]);
    MUST(chdir(".."));
    remove_all("work");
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
    umask(022);
    run_seed(atoi(argv[1]), STEPS, work);
    return 0;
}
