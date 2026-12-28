// Folders: creating and removing them, and reading what is in them.
#include "tools.h"

TEST(create) {
    write_file("file", "");
    MUST(symlink("nothing", "broken"));
    SHOW(mkdir("folder", 0755));
    SHOW(mkdir("folder", 0755));
    SHOW(mkdir("folder/inside/", 0755));
    SHOW(mkdir("file", 0755));
    SHOW(mkdir("broken", 0755));
    SHOW(mkdir("none/folder", 0755));
    SHOW(mkdir("file/folder", 0755));
    SHOW(mkdir("", 0755));
    // `mkdir -p` tries all of these.
    SHOW(mkdir("/", 0755));
    SHOW(mkdir(".", 0755));
    SHOW(mkdir("..", 0755));
    SHOW(mkdir("/tmp", 0755));
    say("%s", listing("."));
    say("in the folder: %s", listing("folder"));
    rmdir("folder/inside");
    rmdir("folder");
    unlink("broken");
    unlink("file");
}

TEST(remove) {
    write_file("file", "");
    MUST(mkdir("folder", 0755));
    MUST(symlink("folder", "link"));
    write_file("folder/file", "");
    SHOW(rmdir("folder"));
    SHOW(unlink("folder"));
    SHOW(rmdir("file"));
    SHOW(rmdir("link"));
    SHOW(rmdir("link/"));
    SHOW(rmdir("none"));
    SHOW(rmdir("folder/."));
    SHOW(rmdir("folder/.."));
    SHOW(rmdir("/"));
    SHOW(rmdir("/proc"));
    unlink("folder/file");
    SHOW(rmdir("folder/"));
    SHOW(rmdir("folder"));
    say("%s", listing("."));
    unlink("link");
    unlink("file");
}

TEST(remove_with_unlinkat) {
    MUST(mkdir("folder", 0755));
    write_file("folder/file", "");
    MUST(mkdir("folder/inside", 0755));
    int folder = MUST(open("folder", O_RDONLY | O_DIRECTORY));
    SHOW(unlinkat(folder, "inside", 0));
    SHOW(unlinkat(folder, "file", AT_REMOVEDIR));
    SHOW(unlinkat(folder, "inside", AT_REMOVEDIR));
    SHOW(unlinkat(folder, "file", 0));
    SHOW(unlinkat(folder, "file", 0));
    SHOW(unlinkat(folder, "file", 0x4000));
    close(folder);
    // This one decides by itself.
    write_file("file", "");
    SHOW(remove("folder"));
    SHOW(remove("file"));
}

TEST(types) {
    struct stat st;
    MUST(mkdir("folder", 0755));
    write_file("folder/file", "");
    MUST(mkdir("folder/inside", 0755));
    MUST(symlink("inside", "folder/link"));
    MUST(mkfifo("folder/pipe", 0600));
    MUST(mknod("folder/socket", S_IFSOCK | 0600, 0));
    say("%s", listing("folder"));
    DIR *folder = opendir("folder");
    int same = 0, dots = 0;
    for (struct dirent *entry; (entry = readdir(folder));) {
        MUST(fstatat(dirfd(folder), entry->d_name, &st, AT_SYMLINK_NOFOLLOW));
        same += st.st_ino == entry->d_ino;
        if (entry->d_name[0] == '.') dots += entry->d_type == DT_DIR;
    }
    closedir(folder);
    say("the same numbers as stat: %d, . and ..: %d", same, dots);
    unlink("folder/file");
    unlink("folder/link");
    unlink("folder/pipe");
    unlink("folder/socket");
    rmdir("folder/inside");
    rmdir("folder");
}

struct entry { uint64_t inode; int64_t offset; uint16_t length; uint8_t type; char name[]; };

TEST(small_buffers) {
    _Alignas(8) char buffer[100];
    char path[64];
    MUST(mkdir("folder", 0755));
    for (int i = 0; i < 20; i++) {
        snprintf(path, sizeof path, "folder/a-name-%d", i);
        write_file(path, "");
    }
    int folder = MUST(open("folder", O_RDONLY | O_DIRECTORY));
    // This is too small even for a single one.
    SHOW(syscall(SYS_getdents64, folder, buffer, 10));
    int seen = 0, calls = 0;
    long got;
    while ((got = syscall(SYS_getdents64, folder, buffer, sizeof buffer)) > 0) {
        calls++;
        for (long at = 0; at < got; seen++) {
            struct entry *entry = (struct entry *)(buffer + at);
            CHECK(entry->length % 8 == 0 && at + entry->length <= got && memchr(entry->name, 0, entry->length - 19));
            at += entry->length;
        }
    }
    say("%s: %d entries, in more than 5 calls: %d", result(got), seen, calls > 5);
    SHOW(syscall(SYS_getdents64, folder, buffer, sizeof buffer));
    SHOW(lseek(folder, 0, SEEK_SET));
    say("from the start again: %d", syscall(SYS_getdents64, folder, buffer, sizeof buffer) > 0);
    close(folder);
    SHOW(syscall(SYS_getdents64, folder, buffer, sizeof buffer));
    write_file("file", "");
    int file = MUST(open("file", O_RDONLY));
    SHOW(syscall(SYS_getdents64, file, buffer, sizeof buffer));
    close(file);
    unlink("file");
    for (int i = 0; i < 20; i++) {
        snprintf(path, sizeof path, "folder/a-name-%d", i);
        unlink(path);
    }
    rmdir("folder");
}

TEST(positions) {
    char path[64], name[64] = "";
    MUST(mkdir("folder", 0755));
    for (int i = 0; i < 300; i++) {
        snprintf(path, sizeof path, "folder/%d", i);
        write_file(path, "");
    }
    DIR *folder = opendir("folder");
    for (int i = 0; i < 100; i++) readdir(folder);
    long here = telldir(folder);
    struct dirent *entry = readdir(folder);
    if (entry) strcpy(name, entry->d_name);
    int rest = 1;
    while (readdir(folder)) rest++;
    say("after the first 100: %d", rest);
    seekdir(folder, here);
    entry = readdir(folder);
    say("the same one again: %d", entry && !strcmp(entry->d_name, name));
    // Going back to the start also shows what is new.
    write_file("folder/new", "");
    unlink("folder/0");
    rewinddir(folder);
    int all = 0, new_one = 0, old_one = 0;
    while ((entry = readdir(folder))) all++, new_one += !strcmp(entry->d_name, "new"), old_one += !strcmp(entry->d_name, "0");
    say("all: %d, new: %d, removed: %d", all, new_one, old_one);
    closedir(folder);
    unlink("folder/new");
    for (int i = 1; i < 300; i++) {
        snprintf(path, sizeof path, "folder/%d", i);
        unlink(path);
    }
    rmdir("folder");
}

TEST(remove_while_reading) {
    char path[300];
    MUST(mkdir("folder", 0755));
    for (int i = 0; i < 1000; i++) {
        snprintf(path, sizeof path, "folder/file-%d", i);
        write_file(path, "");
    }
    DIR *folder = opendir("folder");
    int removed = 0;
    for (struct dirent *entry; (entry = readdir(folder));) {
        if (entry->d_name[0] != '.') removed += !unlinkat(dirfd(folder), entry->d_name, 0);
    }
    closedir(folder);
    say("removed %d", removed);
    say("%s", listing("folder"));
    SHOW(rmdir("folder"));
}

// What was there before has to appear exactly once, whatever else happens in the folder.
TEST(add_while_reading) {
    char path[64];
    static unsigned char seen[500];
    MUST(mkdir("folder", 0755));
    memset(seen, 0, sizeof seen);
    for (int i = 0; i < COUNT(seen); i++) {
        snprintf(path, sizeof path, "folder/old-%d", i);
        write_file(path, "");
    }
    DIR *folder = opendir("folder");
    int number, added = 0;
    for (struct dirent *entry; (entry = readdir(folder));) {
        if (sscanf(entry->d_name, "old-%d", &number) != 1) continue;
        if (number >= 0 && number < COUNT(seen)) seen[number]++;
        snprintf(path, sizeof path, "folder/new-%d", added++);
        write_file(path, "");
    }
    closedir(folder);
    int once = 0;
    for (int i = 0; i < COUNT(seen); i++) once += seen[i] == 1;
    say("seen exactly once: %d", once);
    for (int i = 0; i < COUNT(seen); i++) {
        snprintf(path, sizeof path, "folder/old-%d", i);
        unlink(path);
        snprintf(path, sizeof path, "folder/new-%d", i);
        unlink(path);
    }
    SHOW(rmdir("folder"));
}

TEST(many_files) {
    enum { FILES = 3000 };
    static unsigned char seen[FILES];
    char path[64];
    struct stat st;
    MUST(mkdir("folder", 0755));
    memset(seen, 0, sizeof seen);
    for (int i = 0; i < FILES; i++) {
        snprintf(path, sizeof path, "folder/package-%05d.json", i);
        write_file(path, i % 2 ? "odd" : "even");
    }
    DIR *folder = opendir("folder");
    int number, once = 0, sizes = 0;
    for (struct dirent *entry; (entry = readdir(folder));) {
        if (sscanf(entry->d_name, "package-%d", &number) == 1 && number < FILES) seen[number]++;
    }
    closedir(folder);
    for (int i = 0; i < FILES; i++) {
        snprintf(path, sizeof path, "folder/package-%05d.json", i);
        once += seen[i] == 1;
        if (!stat(path, &st)) sizes += st.st_size;
    }
    say("seen exactly once: %d, all sizes together: %d", once, sizes);
    SHOW(opens("folder/package-03000.json", O_RDONLY));
    for (int i = 0; i < FILES; i++) {
        snprintf(path, sizeof path, "folder/package-%05d.json", i);
        MUST(unlink(path));
    }
    SHOW(rmdir("folder"));
}

TEST(names) {
    // Names are bytes. Two forms of a letter, or upper and lower case, are different names.
    const char *names[] = {"a", "A", " ", "...", "-rf", "two\nlines", "\xc3\xa4", "a\xcc\x88", "\xff\xfe", "\x01\x7f", "*", "\\", "\"'"};
    MUST(mkdir("folder", 0755));
    MUST(chdir("folder"));
    for (int i = 0; i < COUNT(names); i++) write_file(names[i], names[i]);
    say("%s", listing("."));
    int right = 0;
    for (int i = 0; i < COUNT(names); i++) right += !strcmp(read_file(names[i]), names[i]);
    say("right contents: %d of %d", right, COUNT(names));
    // Everything except / and zero is allowed.
    char all[254];
    for (int i = 0, byte = 1; byte < 256; byte++) if (byte != '/') all[i++] = byte;
    SHOW(mknod(memcpy((char[255]){0}, all, 254), S_IFREG | 0600, 0));
    unlink(memcpy((char[255]){0}, all, 254));
    for (int i = 0; i < COUNT(names); i++) MUST(unlink(names[i]));
    MUST(chdir(".."));
    SHOW(rmdir("folder"));
}

TEST(long_names) {
    char name[300];
    memset(name, 'n', sizeof name);
    name[255] = 0;
    SHOW(mkdir(name, 0755));
    say("length in the listing: %zu", strlen(listing(".")));
    SHOW(rmdir(name));
    name[255] = 'n';
    name[256] = 0;
    SHOW(mkdir(name, 0755));
    SHOW(opens(name, O_RDONLY));
    SHOW(unlink(name));
}

TEST(deep) {
    char path[2600] = "";
    const char *part = "/a-folder-with-a-name-of-50-characters-in-each-level";
    MUST(mkdir("deep", 0755));
    strcpy(path, "deep");
    int depth = 0;
    while (strlen(path) + strlen(part) < sizeof path && depth < 45) {
        strcat(path, part);
        if (mkdir(path, 0755)) break;
        depth++;
    }
    say("%d levels, the path has %zu characters", depth, strlen(path));
    char file[2700];
    snprintf(file, sizeof file, "%s/file", path);
    write_file(file, "far down");
    say("%s", read_file(file));
    unlink(file);
    int removed = 0;
    for (; strlen(path) > 4; path[strlen(path) - strlen(part)] = 0) removed += !rmdir(path);
    say("removed %d", removed);
    SHOW(rmdir("deep"));
}

// Programs use this for lock files: of all that try at the same time, one can create the file.
TEST(created_by_many) {
    enum { PROCESSES = 4, ROUNDS = 100 };
    pid_t children[PROCESSES];
    int results[2], won = 0;
    char path[64];
    Gate begin = gate();
    MUST(pipe(results));
    MUST(mkdir("folder", 0755));
    for (int child = 0; child < PROCESSES; child++) {
        children[child] = CHILD(
            int first = 0;
            await(begin);
            for (int i = 0; i < ROUNDS; i++) {
                snprintf(path, sizeof path, "folder/lock-%d", i);
                int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0644);
                if (fd != -1) first++, close(fd);
                snprintf(path, sizeof path, "folder/own-%d-%d", child, i);
                write_file(path, "");
            }
            MUST(write(results[1], &first, sizeof first));
        );
    }
    for (int i = 0; i < PROCESSES; i++) give(begin);
    for (int i = 0; i < PROCESSES; i++) CHECK(!strcmp(outcome(children[i]), "exit 0"));
    for (int i = 0, first; i < PROCESSES; i++) {
        MUST(read(results[0], &first, sizeof first));
        won += first;
    }
    int files = 0;
    DIR *folder = opendir("folder");
    for (struct dirent *entry; (entry = readdir(folder));) {
        if (entry->d_name[0] != '.') files += !unlinkat(dirfd(folder), entry->d_name, 0);
    }
    closedir(folder);
    say("%d of %d locks, %d files", won, ROUNDS, files);
    SHOW(rmdir("folder"));
    close_gate(begin);
    close(results[0]);
    close(results[1]);
}

// In a folder like /tmp, people can only remove what is theirs.
TEST(sticky) {
    MUST(mkdir("shared", 0777));
    MUST(chmod("shared", 01777));
    MUST(chmod(".", 0755));
    write_file("shared/roots", "");
    say("%s", outcome(CHILD(MUST(setuid(1000)); write_file("shared/own", ""); write_file("shared/second", ""))));
    say("%s", outcome(CHILD(
        MUST(setuid(2000));
        SHOW(unlink("shared/own"));
        SHOW(rename("shared/own", "shared/taken"));
        SHOW(unlink("shared/roots"));
        write_file("shared/other", "");
        SHOW(rename("shared/other", "shared/own"));
        SHOW(unlink("shared/other"));
    )));
    say("%s", outcome(CHILD(MUST(setuid(1000)); SHOW(unlink("shared/own")))));
    say("%s", listing("shared"));
    // The owner of the folder may remove everything.
    SHOW(unlink("shared/second"));
    SHOW(unlink("shared/roots"));
    SHOW(rmdir("shared"));
}
