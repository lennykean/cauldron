// Moving files and folders, and giving them more names.
#include "tools.h"

#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE 1
#define RENAME_EXCHANGE 2
#endif

static ino_t number_of(const char *path) {
    struct stat st;
    return MUST(lstat(path, &st)) ? 0 : st.st_ino;
}

static int links_of(const char *path) {
    struct stat st;
    return MUST(lstat(path, &st)) ? -1 : (int)st.st_nlink;
}

TEST(file) {
    write_file("file", "content");
    ino_t number = number_of("file");
    SHOW(rename("file", "moved"));
    say("%s: %s, still the same file: %d", listing("."), read_file("moved"), number_of("moved") == number);
    MUST(mkdir("folder", 0755));
    SHOW(rename("moved", "folder/file"));
    say("%s, %s", listing("."), listing("folder"));
    SHOW(rename("folder/file", "file"));
    SHOW(rename("file", "file"));
    say("%s", listing("."));
    unlink("file");
    rmdir("folder");
}

// The way to change a file safely: write a new one, and put it in the place of the old one.
TEST(replace_a_file) {
    char text[8] = "";
    write_file("file", "old");
    write_file("new", "new");
    int fd = MUST(open("file", O_RDONLY));
    SHOW(rename("new", "file"));
    say("%s: %s", listing("."), read_file("file"));
    // Who has the old one open still sees that.
    SHOW(read(fd, text, sizeof text));
    say("%s, it has %d links", text, ({ struct stat st; fstat(fd, &st); (int)st.st_nlink; }));
    close(fd);
    unlink("file");
}

// Whoever opens the file at that moment gets the old one or the new one, never nothing.
TEST(replace_while_reading) {
    char a[1001], b[1001];
    memset(a, 'a', 1000);
    memset(b, 'b', 1000);
    a[1000] = b[1000] = 0;
    write_file("file", a);
    Gate begin = gate();
    pid_t child = CHILD(
        await(begin);
        for (int i = 0; i < 400; i++) {
            write_file("new", i % 2 ? a : b);
            MUST(rename("new", "file"));
        }
    );
    int wrong = 0, status;
    give(begin);
    do {
        const char *text = read_file("file");
        wrong += strcmp(text, a) && strcmp(text, b);
    } while (waitpid(child, &status, WNOHANG) == 0);
    say("%s, something else than the two texts: %d", describe(status), wrong);
    close_gate(begin);
    unlink("file");
}

TEST(folder) {
    MUST(mkdir("folder", 0755));
    MUST(mkdir("folder/inside", 0755));
    write_file("folder/inside/file", "content");
    SHOW(rename("folder", "moved"));
    say("%s", read_file("moved/inside/file"));
    SHOW(opens("folder/inside/file", O_RDONLY));
    // It can take the place of an empty folder.
    MUST(mkdir("empty", 0755));
    SHOW(rename("moved", "empty"));
    say("%s, %s", listing("."), listing("empty/inside"));
    MUST(mkdir("other", 0755));
    SHOW(rename("other", "empty"));
    unlink("empty/inside/file");
    rmdir("empty/inside");
    rmdir("empty");
    rmdir("other");
}

TEST(into_itself) {
    MUST(mkdir("folder", 0755));
    MUST(mkdir("folder/a", 0755));
    MUST(mkdir("folder/a/b", 0755));
    SHOW(rename("folder", "folder/inside"));
    SHOW(rename("folder", "folder/a/b/c"));
    SHOW(rename("folder/a", "folder/a/b"));
    // The other way round there is something in the way.
    SHOW(rename("folder/a/b", "folder"));
    SHOW(rename("folder", "folder"));
    SHOW(rename("folder/a/b", "b"));
    say("%s, %s", listing("."), listing("folder/a"));
    rmdir("b");
    rmdir("folder/a");
    rmdir("folder");
}

TEST(files_and_folders) {
    write_file("file", "");
    MUST(mkdir("folder", 0755));
    SHOW(rename("folder", "file"));
    SHOW(rename("file", "folder"));
    SHOW(rename("file", "folder/file/"));
    SHOW(rename("file", "new/"));
    SHOW(rename("folder", "new/"));
    SHOW(rename("new/", "folder"));
    SHOW(rename("file/", "new"));
    say("%s", listing("."));
    unlink("file");
    rmdir("folder");
}

TEST(errors) {
    write_file("file", "");
    MUST(mkdir("folder", 0755));
    SHOW(rename("none", "new"));
    SHOW(rename("none", "file"));
    SHOW(rename("file", "none/file"));
    SHOW(rename("file", "file/x"));
    SHOW(rename("file/x", "new"));
    SHOW(rename("", "new"));
    SHOW(rename("file", ""));
    SHOW(rename(".", "new"));
    SHOW(rename("folder", "."));
    SHOW(rename("folder/.", "new"));
    SHOW(rename("folder", "folder/.."));
    SHOW(rename("/proc", "new"));
    say("%s", listing("."));
    unlink("file");
    rmdir("folder");
}

TEST(two_names_of_one_file) {
    write_file("file", "content");
    MUST(link("file", "second"));
    // This does nothing, and it is not an error.
    SHOW(rename("file", "second"));
    say("%s", listing("."));
    SHOW(rename("second", "third"));
    say("%s, %d links", listing("."), links_of("file"));
    unlink("file");
    unlink("third");
}

TEST(symbolic_links) {
    write_file("file", "content");
    write_file("other", "other");
    MUST(symlink("file", "link"));
    // It is the link that moves, and the link that is replaced.
    SHOW(rename("link", "moved"));
    say("%s, %s", listing("."), read_file("moved"));
    SHOW(rename("other", "moved"));
    say("%s, %s", listing("."), read_file("moved"));
    say("%s", read_file("file"));
    unlink("file");
    unlink("moved");
}

TEST(links_of_folders) {
    MUST(mkdir("a", 0755));
    MUST(mkdir("b", 0755));
    MUST(mkdir("a/folder", 0755));
    say("a %d, b %d", links_of("a"), links_of("b"));
    MUST(rename("a/folder", "b/folder"));
    say("a %d, b %d", links_of("a"), links_of("b"));
    say(".. is the new parent: %d", number_of("b/folder/..") == number_of("b"));
    rmdir("b/folder");
    rmdir("a");
    rmdir("b");
}

TEST(do_not_replace) {
    write_file("file", "content");
    write_file("other", "other");
    MUST(mkdir("empty", 0755));
    MUST(mkdir("folder", 0755));
    SHOW(renameat2(AT_FDCWD, "file", AT_FDCWD, "other", RENAME_NOREPLACE));
    SHOW(renameat2(AT_FDCWD, "folder", AT_FDCWD, "empty", RENAME_NOREPLACE));
    SHOW(renameat2(AT_FDCWD, "file", AT_FDCWD, "new", RENAME_NOREPLACE));
    SHOW(renameat2(AT_FDCWD, "none", AT_FDCWD, "new", RENAME_NOREPLACE));
    say("%s", listing("."));
    unlink("new");
    unlink("other");
    rmdir("empty");
    rmdir("folder");
}

TEST(exchange) {
    write_file("a", "from a");
    write_file("b", "from b");
    MUST(mkdir("folder", 0755));
    write_file("folder/inside", "");
    SHOW(renameat2(AT_FDCWD, "a", AT_FDCWD, "b", RENAME_EXCHANGE));
    say("%s", read_file("a"));
    say("%s", read_file("b"));
    SHOW(renameat2(AT_FDCWD, "a", AT_FDCWD, "folder", RENAME_EXCHANGE));
    say("%s, %s", listing("."), listing("a"));
    SHOW(renameat2(AT_FDCWD, "a", AT_FDCWD, "none", RENAME_EXCHANGE));
    SHOW(renameat2(AT_FDCWD, "a", AT_FDCWD, "a/inside", RENAME_EXCHANGE));
    SHOW(renameat2(AT_FDCWD, "a", AT_FDCWD, "b", RENAME_EXCHANGE | RENAME_NOREPLACE));
    SHOW(renameat2(AT_FDCWD, "a", AT_FDCWD, "b", 0x100));
    unlink("a/inside");
    rmdir("a");
    unlink("b");
    unlink("folder");
}

// `mv` copies and removes then.
TEST(to_another_file_system) {
    write_file("file", "");
    MUST(mkdir("folder", 0755));
    SHOW(rename("file", ELSEWHERE "/moved"));
    SHOW(rename("folder", ELSEWHERE "/moved"));
    SHOW(link("file", ELSEWHERE "/moved"));
    SHOW(rename("file", "/proc/moved"));
    say("%s", listing("."));
    unlink("file");
    rmdir("folder");
}

TEST(link) {
    write_file("file", "content");
    MUST(mkdir("folder", 0755));
    MUST(symlink("file", "symbolic"));
    MUST(symlink("none", "broken"));
    SHOW(link("file", "folder/second"));
    say("%d links", links_of("file"));
    SHOW(link("file", "folder/second"));
    SHOW(link("file", "file"));
    SHOW(link("none", "new"));
    SHOW(link("file", "none/new"));
    SHOW(link("file", "broken"));
    SHOW(link("folder", "new"));
    SHOW(link("file/", "new"));
    SHOW(link("file", "new/"));
    // Linux makes a second name of the link itself, unless somebody wants something else.
    SHOW(link("symbolic", "of-the-link"));
    SHOW(linkat(AT_FDCWD, "symbolic", AT_FDCWD, "of-the-file", AT_SYMLINK_FOLLOW));
    SHOW(linkat(AT_FDCWD, "broken", AT_FDCWD, "new", AT_SYMLINK_FOLLOW));
    say("%s, %d links", listing("."), links_of("file"));
    const char *names[] = {"folder/second", "of-the-link", "of-the-file", "symbolic", "broken", "file"};
    for (int i = 0; i < COUNT(names); i++) unlink(names[i]);
    rmdir("folder");
}

TEST(with_open_folders) {
    MUST(mkdir("a", 0755));
    MUST(mkdir("b", 0755));
    write_file("a/file", "content");
    int a = MUST(open("a", O_RDONLY | O_DIRECTORY)), b = MUST(open("b", O_RDONLY | O_DIRECTORY));
    SHOW(renameat(a, "file", b, "moved"));
    SHOW(linkat(b, "moved", a, "second", 0));
    say("%s, %s", listing("a"), listing("b"));
    SHOW(renameat(999, "file", b, "moved"));
    SHOW(renameat(a, "second", 999, "moved"));
    close(a);
    close(b);
    unlink("a/second");
    unlink("b/moved");
    rmdir("a");
    rmdir("b");
}
