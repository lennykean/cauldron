// What users may do with files and folders of their own, of their group, and of others.
#include "users.h"

// The files belong to user 1000 and group 2000.
enum { OWNER = 1000, GROUP = 2000 };

static const struct { const char *name; uid_t user; gid_t group, another; } people[] = {
    {"owner", OWNER, 1000, 0},
    {"group", 1001, GROUP, 0},
    {"also in the group", 1001, 1001, GROUP},
    {"somebody else", 1002, 1002, 0},
};

static void make(const char *path, mode_t mode) {
    write_file(path, "content");
    MUST(chown(path, OWNER, GROUP));
    MUST(chmod(path, mode));
}

static void make_folder(const char *path, mode_t mode) {
    MUST(mkdir(path, 0700));
    MUST(chown(path, OWNER, GROUP));
    MUST(chmod(path, mode));
}

static const char *rights(const char *path) {
    static char text[4];
    text[0] = opens(path, O_RDONLY) == 0 ? 'r' : '-';
    text[1] = opens(path, O_WRONLY) == 0 ? 'w' : '-';
    text[2] = access(path, X_OK) == 0 ? 'x' : '-';
    bool agree = (access(path, R_OK) == 0) == (text[0] == 'r') && (access(path, W_OK) == 0) == (text[1] == 'w');
    return agree ? text : "access() says something else";
}

TEST(files) {
    static const mode_t modes[] = {0777, 0700, 0070, 0007, 0640, 0604, 0421, 0444, 0222, 0111, 0};
    char name[16];
    for (int i = 0; i < COUNT(modes); i++) {
        snprintf(name, sizeof name, "%o", modes[i]);
        make(name, modes[i]);
    }
    for (int p = 0; p < COUNT(people); p++) {
        IN_CHILD(
            char line[256];
            int length = 0;
            become(people[p].user, people[p].group, people[p].another);
            for (int i = 0; i < COUNT(modes); i++) {
                snprintf(name, sizeof name, "%o", modes[i]);
                length += sprintf(line + length, " %o:%s", modes[i], rights(name));
            }
            say("%s:%s", people[p].name, line);
        );
    }
    for (int i = 0; i < COUNT(modes); i++) {
        snprintf(name, sizeof name, "%o", modes[i]);
        MUST(unlink(name));
    }
}

static void try_folder(const char *name, const char *title) {
    struct stat st;
    char path[64], line[256];
    int length = sprintf(line, "%s:", title);
#define TRY(what, call) length += sprintf(line + length, " %s %s,", what, result(call))
    TRY("list", opens(name, O_RDONLY | O_DIRECTORY));
    int here = MUST(open(".", O_RDONLY));
    TRY("enter", chdir(name));
    MUST(fchdir(here));
    close(here);
    snprintf(path, sizeof path, "%s/file", name);
    TRY("stat", stat(path, &st));
    TRY("read", opens(path, O_RDONLY));
    snprintf(path, sizeof path, "%s/none", name);
    TRY("stat nothing", stat(path, &st));
    TRY("create", opens(path, O_WRONLY | O_CREAT));
    // It does not matter whose file it is, or what its mode says.
    snprintf(path, sizeof path, "%s/other", name);
    TRY("delete", unlink(path));
    line[length - 1] = 0;
    say("%s", line);
}

TEST(folders) {
    static const mode_t modes[] = {0777, 0755, 0711, 0744, 0722, 0700};
    char title[16];
    umask(0);
    for (int i = 0; i < COUNT(modes); i++) {
        MUST(mkdir("folder", 0755));
        make("folder/file", 0644);
        write_file("folder/other", "root's");
        MUST(chmod("folder", modes[i]));
        snprintf(title, sizeof title, "%o", modes[i]);
        IN_CHILD(become(1002, 1002, 0); try_folder("folder", title));
        unlink("folder/none");
        unlink("folder/other");
        unlink("folder/file");
        rmdir("folder");
    }
    umask(022);
}

TEST(folder_on_the_way) {
    make_folder("closed", 0600);
    make_folder("closed/open", 0777);
    make("closed/open/file", 0666);
    IN_CHILD(
        become(OWNER, 1000, 0);
        SHOW(opens("closed/open/file", O_RDONLY));
        SHOW(opens("closed/none/file", O_RDONLY));
        SHOW(opens("closed", O_RDONLY));
        SHOW(chmod("closed", 0700));
        SHOW(opens("closed/open/file", O_RDONLY));
    );
    unlink("closed/open/file");
    rmdir("closed/open");
    rmdir("closed");
}

// root is not asked, except for running something that nobody can run.
TEST(root) {
    make("file", 0);
    make_folder("folder", 0);
    SHOW(opens("file", O_RDWR));
    SHOW(access("file", R_OK | W_OK));
    SHOW(access("file", X_OK));
    SHOW(chmod("file", 0001));
    SHOW(access("file", X_OK));
    SHOW(opens("folder/new", O_WRONLY | O_CREAT));
    SHOW(access("folder", R_OK | W_OK | X_OK));
    SHOW(unlink("folder/new"));
    SHOW(rmdir("folder"));
    SHOW(unlink("file"));
}

// A server opens its log as root, and then becomes somebody else.
TEST(opened_before) {
    make("log", 0600);
    MUST(chown("log", 0, 0));
    int fd = MUST(open("log", O_RDWR | O_APPEND));
    IN_CHILD(
        char text[16];
        become(OWNER, GROUP, 0);
        SHOW(opens("log", O_RDONLY));
        SHOW(write(fd, " more", 5));
        SHOW(pread(fd, text, sizeof text, 0));
        SHOW(ftruncate(fd, 3));
        SHOW(fchmod(fd, 0666));
    );
    say("%s", read_file("log"));
    close(fd);
    unlink("log");
}

TEST(only_for_the_owner) {
    const struct timespec times[2] = {{1, 0}, {2, 0}};
    make("file", 0666);
    make("readable", 0644);
    IN_CHILD(
        become(1002, 1002, 0);
        SHOW(chmod("file", 0777));
        SHOW(chown("file", 1002, -1));
        SHOW(utimensat(AT_FDCWD, "file", times, 0));
        // Who may write to a file may also say that it has just changed.
        SHOW(utimensat(AT_FDCWD, "file", NULL, 0));
        SHOW(utimensat(AT_FDCWD, "readable", NULL, 0));
        SHOW(truncate("readable", 0));
    );
    IN_CHILD(
        become(OWNER, 1000, GROUP);
        SHOW(chmod("file", 0600));
        SHOW(utimensat(AT_FDCWD, "file", times, 0));
        SHOW(chown("file", 0, -1));
        SHOW(chown("file", -1, 1000));
        SHOW(chown("file", -1, 2000));
        SHOW(chown("file", -1, 3000));
    );
    unlink("file");
    unlink("readable");
}

static void show_file(const char *path) {
    struct stat st;
    if (lstat(path, &st)) say("%s: %s", path, error_name(errno));
    else say("%s: %o %d:%d", path, st.st_mode, st.st_uid, st.st_gid);
}

TEST(new_files) {
    MUST(mkdir("folder", 0777));
    MUST(chmod("folder", 0777));
    IN_CHILD(
        MUST(setegid(2000));
        MUST(seteuid(1000));
        write_file("folder/file", "x");
        MUST(mkdir("folder/inside", 0755));
        MUST(symlink("x", "folder/link"));
    );
    show_file("folder/file");
    show_file("folder/inside");
    show_file("folder/link");
    unlink("folder/file");
    unlink("folder/link");
    rmdir("folder/inside");
    rmdir("folder");
}

// In a folder with the setgid bit, everything new gets the folder's group.
TEST(folder_for_a_group) {
    MUST(mkdir("folder", 0777));
    MUST(chown("folder", 0, 2000));
    MUST(chmod("folder", 02777));
    IN_CHILD(
        become(1000, 1000, 0);
        write_file("folder/file", "x");
        MUST(mkdir("folder/inside", 0755));
    );
    show_file("folder");
    show_file("folder/file");
    show_file("folder/inside");
    unlink("folder/file");
    rmdir("folder/inside");
    rmdir("folder");
}

// What the image of Postgres does before and after it stops being root.
TEST(database_folder) {
    struct stat st;
    MUST(mkdir("data", 0755));
    SHOW(chmod("data", 0700));
    SHOW(chown("data", OWNER, -1));
    MUST(mkdir("run", 0755));
    SHOW(chmod("run", 03775));
    SHOW(chown("run", OWNER, OWNER));
    show_file("data");
    show_file("run");
    IN_CHILD(
        become(OWNER, 1000, 0);
        MUST(stat("data", &st));
        say("belongs to %s: %d", getpwuid(geteuid())->pw_name, st.st_uid == geteuid());
        umask(077);
        SHOW(chmod("data", 0700));
        SHOW(chdir("data"));
        SHOW(mkdir("base", 0777));
        write_file("PG_VERSION", "17");
        write_file("../run/lock", "1");
        show_file("base");
        show_file("PG_VERSION");
        show_file("../run/lock");
    );
    IN_CHILD(become(1001, 1001, 0); SHOW(chdir("data")); SHOW(opens("run/lock", O_RDONLY)));
    unlink("run/lock");
    unlink("data/PG_VERSION");
    rmdir("data/base");
    rmdir("data");
    rmdir("run");
}

ROLE(started) {
    say("started");
    return 0;
}

static void start(const char *path) {
    IN_CHILD(
        execl(path, "program", "@started", NULL);
        say("exec of %s: %s", path, error_name(errno));
    );
}

TEST(running_programs) {
    MUST(mkdir("closed", 0700));
    copy_program("closed/program", 0, 0, 0755);
    copy_program("plain", 0, 0, 0644);
    copy_program("private", 0, 0, 0700);
    // Nobody but root can read this one, but everybody can run it.
    copy_program("secret", 0, 0, 0711);
    start("plain");
    start("private");
    IN_CHILD(
        become(1000, 1000, 0);
        start("plain");
        start("private");
        start("closed/program");
        SHOW(opens("secret", O_RDONLY));
        start("secret");
    );
    unlink("closed/program");
    unlink("plain");
    unlink("private");
    unlink("secret");
    rmdir("closed");
}

// `access` is for programs that run with the rights of somebody else.
TEST(access_asks_for_the_real_user) {
    make("file", 0600);
    IN_CHILD(
        MUST(setreuid(1002, OWNER));
        SHOW(opens("file", O_RDONLY));
        SHOW(access("file", R_OK));
        SHOW(faccessat(AT_FDCWD, "file", R_OK, 0));
    );
    unlink("file");
}

TEST(access_for_the_effective_user) {
    make("file", 0600);
    IN_CHILD(
        MUST(setreuid(1002, OWNER));
        SHOW(faccessat(AT_FDCWD, "file", R_OK, AT_EACCESS));
        SHOW(faccessat(AT_FDCWD, "file", X_OK, AT_EACCESS));
        MUST(setreuid(OWNER, 1002));
        SHOW(faccessat(AT_FDCWD, "file", R_OK, AT_EACCESS));
    );
    unlink("file");
}

// What a user finds in an ordinary image.
TEST(system_folders) {
    IN_CHILD(
        become(1000, 1000, 2000);
        SHOW(opens("/etc/passwd", O_RDONLY));
        SHOW(opens("/etc/passwd", O_WRONLY));
        SHOW(opens("/etc/shadow", O_RDONLY));
        SHOW(opens("/etc/new", O_WRONLY | O_CREAT));
        SHOW(mkdir("/data", 0755));
        SHOW(unlink("/bin/busybox"));
        SHOW(chdir("/root"));
        SHOW(opens("/home/user/new", O_WRONLY | O_CREAT));
        SHOW(unlink("/home/user/new"));
        SHOW(opens("/tmp/new", O_WRONLY | O_CREAT));
        SHOW(unlink("/tmp/new"));
        SHOW(opens("/dev/shm/new", O_WRONLY | O_CREAT));
        SHOW(unlink("/dev/shm/new"));
        SHOW(opens("/dev/null", O_RDWR));
        SHOW(opens("/dev/new", O_WRONLY | O_CREAT));
    );
}

// This is why logs to /dev/stdout fail in containers that start as root and then become somebody else.
TEST(standard_output) {
    SHOW(opens("/dev/stdout", O_WRONLY));
    IN_CHILD(
        become(1000, 1000, 0);
        SHOW(opens("/dev/stdout", O_WRONLY));
        SHOW(opens("/proc/self/fd/1", O_WRONLY));
        SHOW(write(1, "", 0));
    );
}
