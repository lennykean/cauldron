// libc
// Does with a folder what `npm install`, `git status`, `git checkout` and `rm -rf` do, with the
// same calls, and says how long each of them takes:
//   packages <directory> <files> [install|status|read|checkout|remove]...
// Without the emulator, this is what the kernel and the disk need for them. Two more are for tests:
// after `tell`, `install` says how far it is, and `verify` looks at what is left of it when the
// machine has stopped in the middle.
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

enum { FILES_IN_PACKAGE = 10, PACKAGES_IN_FOLDER = 200, LARGEST = 400000 };

static char buffer[LARGEST];
static long files, bytes;
static int tells;

static double now(void) {
    struct timespec time;
    clock_gettime(CLOCK_MONOTONIC, &time);
    return time.tv_sec * 1e3 + time.tv_nsec / 1e6;
}

static void check(int result, const char *what, const char *path) {
    if (result >= 0) return;
    printf("%s %s: %s\n", what, path, strerror(errno));
    exit(1);
}

// Like the files of real packages: half of them are below 1.5 KB, and the mean is about 8 KB.
static int size_of(int number) {
    static const int sizes[] = {180, 320, 540, 850, 1300, 1900, 3200, 6000, 14000, 28000};
    return number % 499 == 0 ? LARGEST - 1000 : sizes[number * 7 % 10] + number % 90;
}

static void write_file(const char *path, int number) {
    int size = size_of(number), fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0644);
    check(fd, "open", path);
    for (int done = 0; done < size;) {
        // Node writes what it has unpacked in pieces.
        int piece = size - done < 65536 ? size - done : 65536;
        int written = write(fd, buffer + number % 1000, piece);
        check(written, "write", path);
        done += written;
    }
    struct timespec times[2] = {{499162500, 0}, {499162500, 0}};
    check(futimens(fd, times), "futimens", path);
    check(close(fd), "close", path);
    files++;
    bytes += size;
}

// npm unpacks each package in a folder with another name, and renames it when it is complete.
static const char *path_of(const char *top, int package, int is_complete) {
    static char path[400];
    snprintf(path, sizeof path, is_complete ? "%s/%d/package-%d" : "%s/%d/.package-%d-x7Hq", top,
        package / PACKAGES_IN_FOLDER, package);
    return path;
}

static const char *file_in(const char *package, int file) {
    static char path[500];
    snprintf(path, sizeof path, "%s/%s%d.js", package, file < 3 ? "" : "dist/", file);
    return path;
}

static void install(const char *top, int count) {
    char folder[300], hidden[400], dist[420];
    for (int package = 0; package * FILES_IN_PACKAGE < count; package++) {
        snprintf(folder, sizeof folder, "%s/%d", top, package / PACKAGES_IN_FOLDER);
        if (package % PACKAGES_IN_FOLDER == 0) check(mkdir(folder, 0755), "mkdir", folder);
        strcpy(hidden, path_of(top, package, 0));
        check(mkdir(hidden, 0755), "mkdir", hidden);
        snprintf(dist, sizeof dist, "%s/dist", hidden);
        check(mkdir(dist, 0755), "mkdir", dist);
        for (int file = 0; file < FILES_IN_PACKAGE; file++) {
            write_file(file_in(hidden, file), package * FILES_IN_PACKAGE + file);
        }
        check(rename(hidden, path_of(top, package, 1)), "rename", hidden);
        if (tells && files % 1000 == 0) dprintf(2, "%ld files\n", files);
    }
}

// Is all of the file there? What is there must be right in any case.
static int is_whole(const char *path, int number) {
    static char content[LARGEST];
    int fd = open(path, O_RDONLY | O_CLOEXEC), size = 0;
    if (fd < 0) return 0;
    for (int piece; (piece = read(fd, content + size, LARGEST - size)) > 0;) size += piece;
    close(fd);
    for (int index = 0; index < size; index++) {
        // Each piece began at the same place.
        if (content[index] == buffer[number % 1000 + index % 65536]) continue;
        printf("%s has wrong contents at %d of %d\n", path, index, size);
        exit(1);
    }
    return size == size_of(number);
}

static int entries(const char *path) {
    DIR *directory = opendir(path);
    int count = -2;
    while (directory && readdir(directory)) count++;
    if (directory) closedir(directory);
    return directory ? count : 0;
}

// Whatever a machine has done last can be missing, but only that.
static void verify(const char *top, int count) {
    char folder[400];
    int package = 0, file = 0, total = count / FILES_IN_PACKAGE;
    for (; package < total; package++) {
        strcpy(folder, path_of(top, package, 1));
        if (access(folder, F_OK)) break;
        for (file = 0; file < FILES_IN_PACKAGE; file++, files++) {
            if (is_whole(file_in(folder, file), package * FILES_IN_PACKAGE + file)) continue;
            printf("%s is not complete\n", file_in(folder, file));
            exit(1);
        }
    }
    // The last one.
    strcpy(folder, path_of(top, package, 0));
    int is_begun = !access(folder, F_OK);
    for (file = 0; is_begun && is_whole(file_in(folder, file), package * FILES_IN_PACKAGE + file); file++) files++;
    while (is_begun && ++file < FILES_IN_PACKAGE) {
        if (access(file_in(folder, file), F_OK)) continue;
        printf("%s is there, but not one before it\n", file_in(folder, file));
        exit(1);
    }
    // There is nothing after it.
    int last = package / PACKAGES_IN_FOLDER, folders = entries(top);
    snprintf(folder, sizeof folder, "%s/%d", top, last);
    if (folders > last + 1 || entries(folder) > package % PACKAGES_IN_FOLDER + is_begun) {
        printf("After package %d there are others: %d folders, %d in %s\n", package, folders, entries(folder), folder);
        exit(1);
    }
}

enum task { STATUS, READ, CHECKOUT, REMOVE };

static void walk(const char *folder, enum task task) {
    DIR *directory = opendir(folder);
    if (!directory) check(-1, "opendir", folder);
    // Whoever changes a folder while reading it can miss something.
    struct dirent **names = 0;
    int count = 0;
    for (struct dirent *entry; (entry = readdir(directory));) {
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        if (count % 64 == 0) names = realloc(names, (count + 64) * sizeof *names);
        names[count] = malloc(entry->d_reclen);
        memcpy(names[count++], entry, entry->d_reclen);
    }
    closedir(directory);
    for (int index = 0; index < count; index++) {
        char path[600];
        snprintf(path, sizeof path, "%s/%s", folder, names[index]->d_name);
        int is_folder = names[index]->d_type == DT_DIR;
        free(names[index]);
        if (is_folder) {
            walk(path, task);
            if (task == REMOVE) check(rmdir(path), "rmdir", path);
            continue;
        }
        files++;
        if (task == REMOVE) {
            check(unlink(path), "unlink", path);
        } else if (task == CHECKOUT) {
            // Every sixth file is different in the other branch.
            if (files % 6) continue;
            check(unlink(path), "unlink", path);
            write_file(path, files);
            files--;
        } else {
            struct stat status;
            check(lstat(path, &status), "lstat", path);
            if (task == STATUS) continue;
            int fd = open(path, O_RDONLY | O_CLOEXEC);
            check(fd, "open", path);
            for (int size; (size = read(fd, buffer, sizeof buffer)) > 0;) bytes += size;
            close(fd);
        }
    }
    free(names);
}

int main(int argc, char **argv) {
    if (argc < 4) return 2;
    const char *top = argv[1];
    int count = atoi(argv[2]);
    for (int index = 0; index < LARGEST; index++) buffer[index] = 'a' + index * 31 % 26;
    for (int index = 3; index < argc; index++) {
        const char *task = argv[index];
        double begin = now();
        files = bytes = 0;
        if (!strcmp(task, "install")) {
            check(mkdir(top, 0755), "mkdir", top);
            install(top, count);
        } else if (!strcmp(task, "tell")) {
            tells = 1;
            continue;
        } else if (!strcmp(task, "verify")) verify(top, count);
        else if (!strcmp(task, "status")) walk(top, STATUS);
        else if (!strcmp(task, "read")) walk(top, READ);
        else if (!strcmp(task, "checkout")) walk(top, CHECKOUT);
        else {
            walk(top, REMOVE);
            check(rmdir(top), "rmdir", top);
        }
        double time = now() - begin;
        printf("%s: %ld files, %.1f MB, %.0f ms, %.0f us for each file\n", task, files, bytes / 1e6, time,
            time * 1000 / (files ? files : 1));
        fflush(stdout);
    }
    return 0;
}
