// What happens to files that come from the image, when a container changes, moves or deletes them.
// There is no way back to the files of the image. So each test has files of its own, and
// leaves them changed.
#include "tools.h"
#include <sys/xattr.h>

static const char *facts(const char *path) {
    static char text[2][100];
    static int next;
    struct stat st;
    if (lstat(path, &st)) return error_name(errno);
    char *to = text[next++ % 2];
    snprintf(to, sizeof text[0], "%o, %d links, owner %d:%d, size %ld", st.st_mode, (int)st.st_nlink, (int)st.st_uid,
        (int)st.st_gid, (long)st.st_size);
    return to;
}

static struct stat stat_of(const char *path) {
    struct stat st = {0};
    MUST(lstat(path, &st));
    return st;
}

// The part of a file that no test changes.
static char original[20000];

static size_t keep(const char *path) {
    int fd = MUST(open(path, O_RDONLY));
    ssize_t length = MUST(read(fd, original, sizeof original));
    close(fd);
    return length;
}

TEST(read) {
    char text[32] = "";
    say("%s", facts("/etc/shells"));
    say("%s", read_file("/etc/shells"));
    int fd = MUST(open("/etc/shells", O_RDONLY));
    SHOW(lseek(fd, -9, SEEK_END));
    SHOW(read(fd, text, sizeof text));
    say("%s", text);
    SHOW(write(fd, "x", 1));
    close(fd);
    SHOW(opens("/etc/nothing", O_RDONLY));
    // In a folder that exists as well.
    say("%s", listing("/etc/network"));
}

// Opening a file for writing does not change it.
TEST(open_for_writing) {
    size_t length = keep("/etc/modules");
    struct stat before = stat_of("/etc/modules");
    SHOW(opens("/etc/modules", O_RDWR));
    struct stat after = stat_of("/etc/modules");
    say("the same size, time and number: %d %d %d", after.st_size == before.st_size, after.st_mtime == before.st_mtime,
        after.st_ino == before.st_ino);
    say("the same contents: %d", !memcmp(read_file("/etc/modules"), original, length));
}

TEST(change) {
    size_t length = keep("/etc/services");
    struct stat before = stat_of("/etc/services");
    // Who has the file open for reading sees the change too.
    int reader = MUST(open("/etc/services", O_RDONLY)), fd = MUST(open("/etc/services", O_WRONLY));
    SHOW(pwrite(fd, "CHANGED", 7, 5000));
    memcpy(original + 5000, "CHANGED", 7);
    const char *text = read_file("/etc/services");
    struct stat after = stat_of("/etc/services");
    say("the rest is the same: %d", strlen(text) == length && !memcmp(text, original, length));
    say("the same size, owner and number: %d %d %d", after.st_size == before.st_size,
        after.st_uid == before.st_uid && after.st_mode == before.st_mode, after.st_ino == before.st_ino);
    say("newer: %d", after.st_mtime > before.st_mtime);
    char part[8] = "";
    SHOW(pread(reader, part, 7, 5000));
    say("%s", part);
    close(reader);
    close(fd);
}

TEST(append) {
    size_t length = keep("/etc/sysctl.conf");
    int fd = MUST(open("/etc/sysctl.conf", O_WRONLY | O_APPEND));
    SHOW(write(fd, "added\n", 6));
    close(fd);
    const char *text = read_file("/etc/sysctl.conf");
    say("%zu more, the old part is there: %d, then %s", strlen(text) - length, !memcmp(text, original, length), text + length);
}

TEST(truncate) {
    size_t length = keep("/etc/protocols");
    SHOW(truncate("/etc/protocols", 1000));
    const char *text = read_file("/etc/protocols");
    say("shorter: %d, the start is the same: %d", strlen(text) == 1000 && length > 1000, !memcmp(text, original, 1000));
    SHOW(truncate("/etc/protocols", 1010));
    int fd = MUST(open("/etc/protocols", O_RDONLY));
    char end[16];
    SHOW(pread(fd, end, sizeof end, 1000));
    say("%s", visible(end, 10));
    close(fd);
    SHOW(opens("/etc/protocols", O_WRONLY | O_TRUNC));
    say("%s", facts("/etc/protocols"));
}

TEST(change_facts) {
    size_t length = keep("/etc/inittab");
    struct stat before = stat_of("/etc/inittab");
    SHOW(chmod("/etc/inittab", 0600));
    SHOW(chown("/etc/inittab", 1000, 2000));
    struct stat after = stat_of("/etc/inittab");
    say("%o %d:%d", after.st_mode, (int)after.st_uid, (int)after.st_gid);
    say("the same time of change: %d, of the facts: %d", after.st_mtime == before.st_mtime, after.st_ctime == before.st_ctime);
    SHOW(setxattr("/etc/inittab", "user.note", "mine", 4, 0));
    SHOW(getxattr("/etc/inittab", "user.note", NULL, 0));
    say("the same contents: %d", !memcmp(read_file("/etc/inittab"), original, length));
    const struct timespec times[2] = {{1000000000, 5}, {1100000000, 6}};
    SHOW(utimensat(AT_FDCWD, "/etc/inittab", times, 0));
    after = stat_of("/etc/inittab");
    say("changed %ld.%09ld", (long)after.st_mtim.tv_sec, after.st_mtim.tv_nsec);
}

TEST(rename) {
    size_t length = keep("/etc/profile");
    SHOW(rename("/etc/profile", "/etc/profile.old"));
    SHOW(opens("/etc/profile", O_RDONLY));
    say("the same contents: %d", !memcmp(read_file("/etc/profile.old"), original, length));
    SHOW(rename("/etc/profile.old", "/tmp/profile"));
    SHOW(opens("/etc/profile.old", O_RDONLY));
    say("the same contents: %d", !memcmp(read_file("/tmp/profile"), original, length));
    SHOW(rename("/tmp/profile", "/etc/profile"));
    say("%d", !memcmp(read_file("/etc/profile"), original, length));
}

// What package managers and `sed -i` do.
TEST(replace) {
    char text[4] = "";
    int old = MUST(open("/etc/securetty", O_RDONLY));
    write_file("/etc/securetty.new", "new contents");
    SHOW(rename("/etc/securetty.new", "/etc/securetty"));
    say("%s", read_file("/etc/securetty"));
    SHOW(opens("/etc/securetty.new", O_RDONLY));
    SHOW(read(old, text, 3));
    say("the old one: %s", text);
    close(old);
}

TEST(delete) {
    struct stat st;
    char text[4];
    int fd = MUST(open("/etc/fstab", O_RDONLY));
    SHOW(unlink("/etc/fstab"));
    SHOW(stat("/etc/fstab", &st));
    SHOW(opens("/etc/fstab", O_RDONLY));
    SHOW(unlink("/etc/fstab"));
    SHOW(access("/etc/fstab", F_OK));
    // Still open.
    SHOW(read(fd, text, sizeof text));
    close(fd);
    // A new one has nothing of the old one.
    SHOW(opens("/etc/fstab", O_WRONLY | O_CREAT | O_EXCL));
    say("%s", facts("/etc/fstab"));
    SHOW(unlink("/etc/fstab"));
    SHOW(mkdir("/etc/fstab", 0755));
    SHOW(rmdir("/etc/fstab"));
    SHOW(opens("/etc/fstab", O_RDONLY));
}

TEST(listing) {
    say("%s", listing("/etc/profile.d"));
    write_file("/etc/profile.d/a-new-one.sh", "");
    say("%s", listing("/etc/profile.d"));
    MUST(unlink("/etc/profile.d/README"));
    MUST(rename("/etc/profile.d/20locale.sh", "/etc/profile.d/30locale.sh"));
    say("%s", listing("/etc/profile.d"));
    write_file("/etc/profile.d/color_prompt.sh.disabled", "changed");
    write_file("/etc/profile.d/README", "again");
    say("%s", listing("/etc/profile.d"));
    MUST(unlink("/etc/profile.d/README"));
    say("%s", listing("/etc/profile.d"));
    int count = 0;
    DIR *folder = opendir("/etc/profile.d");
    while (readdir(folder)) count++;
    closedir(folder);
    say("with . and ..: %d", count);
}

TEST(remove_a_folder) {
    say("%s", listing("/etc/apk"));
    SHOW(rmdir("/etc/apk"));
    say("in the first one: %d", strcmp(listing("/etc/apk/keys"), "empty") != 0);
    DIR *folder = opendir("/etc/apk/keys");
    for (struct dirent *entry; (entry = readdir(folder));) {
        if (entry->d_name[0] != '.') MUST(unlinkat(dirfd(folder), entry->d_name, 0));
    }
    closedir(folder);
    say("%s", listing("/etc/apk/keys"));
    SHOW(rmdir("/etc/apk/keys"));
    SHOW(rmdir("/etc/apk/keys"));
    say("%s", listing("/etc/apk"));
    // A new folder with the same name does not show what was in the old one.
    SHOW(mkdir("/etc/apk/keys", 0700));
    say("%s", listing("/etc/apk/keys"));
    say("%o", stat_of("/etc/apk/keys").st_mode);
    write_file("/etc/apk/keys/own", "x");
    say("%s", listing("/etc/apk/keys"));
}

TEST(new_things_in_old_folders) {
    MUST(mkdir("/etc/logrotate.d/folder", 0755));
    write_file("/etc/logrotate.d/folder/file", "content");
    MUST(symlink("folder/file", "/etc/logrotate.d/link"));
    MUST(mkfifo("/etc/logrotate.d/pipe", 0600));
    say("%s", read_file("/etc/logrotate.d/link"));
    int seen = 0;
    DIR *folder = opendir("/etc/logrotate.d");
    for (struct dirent *entry; (entry = readdir(folder));) {
        if (!strcmp(entry->d_name, "folder") || !strcmp(entry->d_name, "link") || !strcmp(entry->d_name, "pipe")) seen++;
    }
    closedir(folder);
    say("seen %d", seen);
    // Moving a folder that is not from the image works.
    SHOW(rename("/etc/logrotate.d/folder", "/etc/crontabs/moved"));
    say("%s", read_file("/etc/crontabs/moved/file"));
}

TEST(links_of_the_image) {
    char text[64] = "";
    SHOW(readlink("/etc/ssl/cert.pem", text, sizeof text));
    say("%s", text);
    say("points to a file: %d", size_of("/etc/ssl/cert.pem") > 100000);
    SHOW(rename("/etc/ssl/cert.pem", "/etc/ssl/moved.pem"));
    say("still a link: %d, a file: %d", S_ISLNK(stat_of("/etc/ssl/moved.pem").st_mode), size_of("/etc/ssl/moved.pem") > 100000);
    SHOW(unlink("/etc/ssl/moved.pem"));
    SHOW(symlink("openssl.cnf", "/etc/ssl/cert.pem"));
    say("another file: %d", size_of("/etc/ssl/cert.pem") == size_of("/etc/ssl/openssl.cnf"));
}

TEST(hard_link) {
    size_t length = keep("/etc/nsswitch.conf");
    SHOW(link("/etc/nsswitch.conf", "/etc/second"));
    struct stat first = stat_of("/etc/nsswitch.conf"), second = stat_of("/etc/second");
    say("%d links, the same number: %d", (int)first.st_nlink, first.st_ino == second.st_ino);
    say("the same contents: %d", !memcmp(read_file("/etc/second"), original, length));
    write_file("/etc/second", "changed");
    say("%s", read_file("/etc/nsswitch.conf"));
    SHOW(unlink("/etc/nsswitch.conf"));
    say("%s, %d links", read_file("/etc/second"), (int)stat_of("/etc/second").st_nlink);
}

// Docker cannot move a folder of the image, because its files stay where they are. The error is
// EXDEV, and `mv` copies it then. A machine that can move it is fine too.
TEST(move_a_folder) {
    bool moves = !rename("/etc/periodic", "/etc/moved");
    say("moves, or is said to be on another file system: %d", moves || errno == EXDEV);
    say("%s", listing(moves ? "/etc/moved" : "/etc/periodic"));
    say("at the other place: %s", listing(moves ? "/etc/periodic" : "/etc/moved"));
}

// Docker puts these files over those of the image. There, they cannot be removed or replaced
// (EBUSY), which nobody depends on. But they can change.
TEST(files_from_docker) {
    say("%s", read_file("/etc/hostname"));
    int fd = MUST(open("/etc/hosts", O_WRONLY | O_APPEND));
    SHOW(write(fd, "10.0.0.1 added\n", 15));
    close(fd);
    say("it is there: %d", strstr(read_file("/etc/hosts"), "\n10.0.0.1 added\n") != NULL);
    char text[64] = "";
    SHOW(readlink("/etc/mtab", text, sizeof text));
    say("%s", text);
}
