// Watching files and folders for changes, as development servers, editors and `tail -f` do.
#include "events.h"
#include <sys/inotify.h>
#include <sys/sendfile.h>

static const char *mask_names(uint32_t mask) {
    static const struct { uint32_t bit; const char *name; } names[] = {
        {IN_ACCESS, "ACCESS"}, {IN_MODIFY, "MODIFY"}, {IN_ATTRIB, "ATTRIB"}, {IN_CLOSE_WRITE, "CLOSE_WRITE"},
        {IN_CLOSE_NOWRITE, "CLOSE_NOWRITE"}, {IN_OPEN, "OPEN"}, {IN_MOVED_FROM, "MOVED_FROM"},
        {IN_MOVED_TO, "MOVED_TO"}, {IN_CREATE, "CREATE"}, {IN_DELETE, "DELETE"}, {IN_DELETE_SELF, "DELETE_SELF"},
        {IN_MOVE_SELF, "MOVE_SELF"}, {IN_UNMOUNT, "UNMOUNT"}, {IN_Q_OVERFLOW, "Q_OVERFLOW"}, {IN_IGNORED, "IGNORED"},
        {IN_ISDIR, "ISDIR"},
    };
    static char text[200];
    size_t length = 0;
    text[0] = 0;
    for (int i = 0; i < COUNT(names); i++) {
        if (!(mask & names[i].bit)) continue;
        length += snprintf(text + length, sizeof text - length, "%s%s", length ? "|" : "", names[i].name);
        mask &= ~names[i].bit;
    }
    if (mask) snprintf(text + length, sizeof text - length, "|%#x", mask);
    return text;
}

// Shows everything that has happened, and says what caused it.
static void show_events(const char *what, int fd) {
    static _Alignas(struct inotify_event) char buffer[65536];
    static uint32_t last_cookie;
    say("%s:", what);
    ssize_t got;
    while ((got = read(fd, buffer, sizeof buffer)) > 0) {
        for (char *at = buffer; at < buffer + got;) {
            struct inotify_event *event = (void *)at;
            const char *cookie = !event->cookie ? "" : event->cookie == last_cookie ? ", the same cookie" : ", a cookie";
            last_cookie = event->cookie;
            say("  %d %s%s%s%s", event->wd, mask_names(event->mask), event->len ? " " : "",
                event->len ? event->name : "", cookie);
            at += sizeof *event + event->len;
        }
    }
    if (got == 0) say("  the end of the file");
    else if (errno != EAGAIN) say("  %s", error_name(errno));
}

static int new_watcher(void) {
    return MUST(inotify_init1(IN_NONBLOCK | IN_CLOEXEC));
}

static void add_file(const char *path) {
    close(MUST(open(path, O_WRONLY | O_CREAT | O_CLOEXEC, 0644)));
}

TEST(write_a_file) {
    int fd = new_watcher();
    SHOW(inotify_add_watch(fd, ".", IN_ALL_EVENTS));
    show_events("nothing", fd);
    int file = MUST(open("file", O_WRONLY | O_CREAT, 0644));
    show_events("created", fd);
    MUST(write(file, "one", 3));
    MUST(write(file, "two", 3));
    show_events("written twice", fd);
    MUST(write(file, "", 0));
    show_events("written nothing", fd);
    MUST(ftruncate(file, 2));
    show_events("made shorter", fd);
    close(file);
    show_events("closed", fd);
    file = MUST(open("file", O_WRONLY | O_TRUNC));
    show_events("opened and emptied", fd);
    close(file);
    MUST(unlink("file"));
    show_events("deleted", fd);
    close(fd);
}

TEST(read_a_file) {
    write_file("file", "text");
    int fd = new_watcher();
    MUST(inotify_add_watch(fd, ".", IN_ALL_EVENTS));
    char text[10];
    int file = MUST(open("file", O_RDONLY));
    show_events("opened", fd);
    MUST(read(file, text, 10));
    show_events("read", fd);
    MUST(read(file, text, 10));
    show_events("read at the end", fd);
    struct stat stat;
    MUST(fstat(file, &stat));
    show_events("asked about", fd);
    close(file);
    show_events("closed", fd);
    DIR *folder = MUST(opendir("."));
    while (readdir(folder)) {}
    closedir(folder);
    show_events("listed", fd);
    close(fd);
    unlink("file");
}

TEST(moves) {
    // Both halves of a move have the same number, so that they can be put together.
    MUST(mkdir("in", 0755)), MUST(mkdir("out", 0755)), MUST(mkdir("in/folder", 0755));
    add_file("in/a"), add_file("in/other"), add_file("out/new");
    int fd = new_watcher();
    MUST(inotify_add_watch(fd, "in", IN_ALL_EVENTS));
    MUST(rename("in/a", "in/b"));
    show_events("a new name", fd);
    MUST(rename("in/b", "in/other"));
    show_events("over another file", fd);
    MUST(rename("in/other", "out/other"));
    show_events("out", fd);
    MUST(rename("out/new", "in/new"));
    show_events("in", fd);
    MUST(rename("in/folder", "in/moved"));
    show_events("a folder", fd);
    SHOW(inotify_add_watch(fd, "out", IN_MOVE));
    MUST(rename("in/new", "out/new"));
    show_events("between two watched folders", fd);
    close(fd);
    unlink("out/other"), unlink("out/new"), rmdir("in/moved"), rmdir("in"), rmdir("out");
}

TEST(folders) {
    // Only what is directly in the folder counts.
    int fd = new_watcher();
    MUST(inotify_add_watch(fd, ".", IN_ALL_EVENTS & ~(IN_OPEN | IN_ACCESS | IN_CLOSE_NOWRITE)));
    MUST(mkdir("sub", 0755));
    show_events("a new folder", fd);
    add_file("sub/file");
    show_events("a file in it", fd);
    SHOW(inotify_add_watch(fd, "sub", IN_CREATE | IN_DELETE));
    add_file("sub/other");
    show_events("another file, now watched", fd);
    unlink("sub/file"), unlink("sub/other");
    show_events("deleted", fd);
    MUST(rmdir("sub"));
    show_events("the folder is deleted", fd);
    MUST(symlink("nowhere", "link"));
    MUST(mkfifo("fifo", 0600));
    show_events("other kinds of files", fd);
    unlink("link"), unlink("fifo");
    close(fd);
}

TEST(attributes) {
    add_file("file");
    int fd = new_watcher();
    MUST(inotify_add_watch(fd, ".", IN_ALL_EVENTS));
    MUST(chmod("file", 0600));
    show_events("permissions", fd);
    MUST(utimensat(AT_FDCWD, "file", NULL, 0));
    show_events("times", fd);
    MUST(chown("file", 1000, 1000));
    show_events("owner", fd);
    MUST(link("file", "second"));
    show_events("a second name", fd);
    MUST(unlink("second"));
    show_events("one name less", fd);
    MUST(chmod(".", 0700));
    show_events("the folder itself", fd);
    MUST(chmod(".", 0755));
    close(fd);
    unlink("file");
}

TEST(one_file) {
    // The names are only for what is in a folder.
    write_file("file", "text");
    int fd = new_watcher();
    SHOW(inotify_add_watch(fd, "file", IN_ALL_EVENTS & ~(IN_OPEN | IN_CLOSE)));
    int file = MUST(open("file", O_RDWR | O_APPEND));
    MUST(write(file, "more", 4));
    show_events("written", fd);
    MUST(rename("file", "moved"));
    show_events("moved", fd);
    MUST(unlink("moved"));
    show_events("deleted, but still open", fd);
    MUST(write(file, "more", 4));
    show_events("written", fd);
    close(file);
    show_events("closed", fd);
    SHOW(inotify_rm_watch(fd, 1));
    close(fd);
}

TEST(the_watched_folder_goes_away) {
    MUST(mkdir("sub", 0755));
    int fd = new_watcher();
    MUST(inotify_add_watch(fd, "sub", IN_ALL_EVENTS));
    MUST(rename("sub", "moved"));
    show_events("moved", fd);
    add_file("moved/file");
    show_events("a file in it", fd);
    unlink("moved/file");
    show_events("deleted", fd);
    MUST(rmdir("moved"));
    show_events("the folder is deleted", fd);
    // A new folder with the same name is another one.
    MUST(mkdir("sub", 0755));
    add_file("sub/file");
    show_events("a new one", fd);
    SHOW(inotify_add_watch(fd, "sub", IN_ALL_EVENTS));
    close(fd);
    unlink("sub/file"), rmdir("sub");
}

TEST(an_editor_saves) {
    // Many programs write a new file and move it over the old one.
    write_file("file", "old");
    int fd = new_watcher();
    SHOW(inotify_add_watch(fd, "file", IN_MODIFY | IN_ATTRIB | IN_MOVE_SELF | IN_DELETE_SELF));
    SHOW(inotify_add_watch(fd, ".", IN_CREATE | IN_MOVE | IN_CLOSE_WRITE | IN_DELETE));
    write_file("file.tmp", "new");
    MUST(rename("file.tmp", "file"));
    show_events("saved", fd);
    write_file("file", "newer");
    show_events("written in place", fd);
    close(fd);
    unlink("file");
}

TEST(masks) {
    add_file("file");
    MUST(symlink("file", "link"));
    int fd = new_watcher();
    SHOW(inotify_add_watch(fd, "file", IN_ATTRIB));
    write_file("file", "text");
    show_events("not asked for", fd);
    // The same file again: no new watch, but new wishes.
    SHOW(inotify_add_watch(fd, "file", IN_CLOSE_WRITE));
    MUST(chmod("file", 0600));
    write_file("file", "text");
    show_events("replaced", fd);
    SHOW(inotify_add_watch(fd, "file", IN_ATTRIB | IN_MASK_ADD));
    MUST(chmod("file", 0644));
    write_file("file", "text");
    show_events("added", fd);
    SHOW(inotify_add_watch(fd, "file", IN_ATTRIB | IN_MASK_CREATE));
    SHOW(inotify_add_watch(fd, "link", IN_ATTRIB));
    SHOW(inotify_add_watch(fd, "link", IN_ATTRIB | IN_DONT_FOLLOW));
    SHOW(inotify_add_watch(fd, "file", IN_ATTRIB | IN_ONLYDIR));
    SHOW(inotify_add_watch(fd, ".", IN_CREATE | IN_ONLYDIR | IN_ONESHOT));
    add_file("one"), add_file("two");
    show_events("only once", fd);
    close(fd);
    unlink("file"), unlink("link"), unlink("one"), unlink("two");
}

TEST(remove_a_watch) {
    int fd = new_watcher();
    SHOW(inotify_add_watch(fd, ".", IN_CREATE | IN_DELETE));
    add_file("file");
    SHOW(inotify_rm_watch(fd, 1));
    unlink("file");
    // What had happened before is still there.
    show_events("removed", fd);
    SHOW(inotify_rm_watch(fd, 1));
    SHOW(inotify_rm_watch(fd, 77));
    // Numbers are not used again.
    SHOW(inotify_add_watch(fd, ".", IN_CREATE));
    close(fd);
}

TEST(errors) {
    int fd = new_watcher();
    say("non-blocking %d, close on exec %d", !!(fcntl(fd, F_GETFL) & O_NONBLOCK), fcntl(fd, F_GETFD));
    SHOW(inotify_init1(1));
    SHOW(inotify_add_watch(fd, "missing", IN_CREATE));
    SHOW(inotify_add_watch(fd, "", IN_CREATE));
    SHOW(inotify_add_watch(fd, ".", 0));
    SHOW(inotify_add_watch(999, ".", IN_CREATE));
    SHOW(inotify_add_watch(0, ".", IN_CREATE));
    SHOW(inotify_rm_watch(0, 1));
    SHOW(write(fd, "x", 1));
    close(fd);
    // Programs tell people to raise this one when there are not enough.
    say("limits: %d %d %d", atoi(read_file("/proc/sys/fs/inotify/max_user_watches")) > 1000,
        atoi(read_file("/proc/sys/fs/inotify/max_user_instances")) > 100,
        atoi(read_file("/proc/sys/fs/inotify/max_queued_events")));
}

TEST(sizes) {
    int fd = new_watcher(), bytes = -1;
    MUST(inotify_add_watch(fd, ".", IN_CREATE));
    char buffer[200];
    SHOW(read(fd, buffer, sizeof buffer));
    SHOW(ioctl(fd, FIONREAD, &bytes));
    say("%d bytes", bytes);
    add_file("a"), add_file("name with 18 bytes"), add_file("c");
    SHOW(ioctl(fd, FIONREAD, &bytes));
    say("%d bytes", bytes);
    // Too small for the next event. It stays.
    SHOW(read(fd, buffer, 16));
    SHOW(read(fd, buffer, 31));
    SHOW(read(fd, buffer, 32));
    say("%s, %d bytes for the name", ((struct inotify_event *)buffer)->name, ((struct inotify_event *)buffer)->len);
    // As many as fit, but only whole ones.
    SHOW(read(fd, buffer, 32 + 47));
    say("%s, %d bytes for the name", ((struct inotify_event *)buffer)->name, ((struct inotify_event *)buffer)->len);
    SHOW(read(fd, buffer, sizeof buffer));
    SHOW(read(fd, buffer, sizeof buffer));
    close(fd);
    unlink("a"), unlink("name with 18 bytes"), unlink("c");
}

TEST(other_ways_to_use_a_file) {
    write_file("file", "text");
    MUST(mkdir("sub", 0755));
    int fd = new_watcher();
    MUST(inotify_add_watch(fd, ".", IN_ALL_EVENTS));
    // Only the place of a file, not the file.
    close(MUST(open("file", O_PATH)));
    MUST(access("file", R_OK));
    MUST(readlink("/proc/self/exe", (char[100]){0}, 100));
    show_events("not opened", fd);
    int from = MUST(open("file", O_RDONLY)), to = MUST(open("copy", O_WRONLY | O_CREAT, 0644));
    MUST(sendfile(to, from, NULL, 10));
    close(from), close(to);
    show_events("copied", fd);
    // The folder has its name above, whatever the program calls it.
    MUST(chdir("sub"));
    DIR *folder = MUST(opendir("."));
    while (readdir(folder)) {}
    closedir(folder);
    MUST(chdir(".."));
    show_events("listed from inside", fd);
    MUST(syscall(SYS_renameat2, AT_FDCWD, "file", AT_FDCWD, "copy", 2 /* RENAME_EXCHANGE */));
    show_events("exchanged", fd);
    close(fd);
    unlink("file"), unlink("copy"), rmdir("sub");
}

TEST(a_program_starts) {
    MUST(mkdir("bin", 0755));
    int in = MUST(open("/proc/self/exe", O_RDONLY)), out = MUST(open("bin/program", O_WRONLY | O_CREAT, 0755));
    while (MUST(sendfile(out, in, NULL, 1 << 20)) > 0) {}
    close(in), close(out);
    int fd = new_watcher();
    MUST(inotify_add_watch(fd, "bin", IN_OPEN | IN_CLOSE));
    pid_t child = MUST(fork());
    if (child == 0) {
        // Without a test of this name, it ends at once.
        close(STDOUT_FILENO), close(STDERR_FILENO);
        execl("bin/program", "program", "no-such-test", NULL);
        _exit(1);
    }
    MUST(waitpid(child, NULL, 0));
    show_events("run", fd);
    close(fd);
    unlink("bin/program"), rmdir("bin");
}

TEST(deleted_but_open) {
    // Temporary files. IN_EXCL_UNLINK is there for programs that do not want to hear of them.
    int fd = new_watcher(), without = new_watcher();
    MUST(inotify_add_watch(fd, ".", IN_ALL_EVENTS));
    MUST(inotify_add_watch(without, ".", IN_ALL_EVENTS | IN_EXCL_UNLINK));
    int file = MUST(open("file", O_RDWR | O_CREAT, 0644));
    MUST(unlink("file"));
    show_events("deleted", fd), show_events("the other one", without);
    char byte;
    MUST(pread(file, &byte, 1, 0));
    close(file);
    show_events("closed", fd), show_events("the other one", without);
    close(fd), close(without);
}

TEST(two_watchers) {
    // Each has its own numbers, and its own wishes.
    add_file("file");
    int one = new_watcher(), two = new_watcher();
    SHOW(inotify_add_watch(one, "file", IN_ATTRIB));
    SHOW(inotify_add_watch(two, ".", IN_ATTRIB));
    SHOW(inotify_add_watch(two, "file", IN_ATTRIB | IN_CLOSE_WRITE));
    MUST(chmod("file", 0600));
    write_file("file", "text");
    show_events("one", one), show_events("two", two);
    close(one);
    MUST(chmod("file", 0644));
    show_events("two", two);
    close(two);
    unlink("file");
}

TEST(waiting) {
    int fd = MUST(inotify_init1(IN_CLOEXEC)), epoll = MUST(epoll_create1(EPOLL_CLOEXEC));
    MUST(inotify_add_watch(fd, ".", IN_CREATE));
    say("%s", state(fd));
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        add_file("first");
        _exit(0);
    }
    char buffer[200];
    MUST(read(fd, buffer, sizeof buffer));
    say("read: %s", ((struct inotify_event *)buffer)->name);
    say("%s", outcome(child));

    struct epoll_event event = {.events = EPOLLIN | EPOLLET}, found;
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event));
    child = MUST(fork());
    if (child == 0) {
        until_asleep(parent);
        add_file("second");
        _exit(0);
    }
    int count = epoll_wait(epoll, &found, 1, -1);
    say("epoll: %d, %s", count, events(found.events));
    say("%s", state(fd));
    MUST(read(fd, buffer, sizeof buffer));
    say("read: %s", ((struct inotify_event *)buffer)->name);
    say("%s", state(fd));
    say("%s", outcome(child));
    close(epoll), close(fd);
    unlink("first"), unlink("second");
}

TEST(too_many_events) {
    // Beyond the limit, there is one event that says so.
    int fd = new_watcher(), events_seen = 0;
    add_file("a"), add_file("b");
    MUST(inotify_add_watch(fd, ".", IN_ATTRIB));
    for (int i = 0; i < 17000; i++) MUST(chmod(i % 2 ? "a" : "b", 0600));
    static _Alignas(struct inotify_event) char buffer[65536];
    struct inotify_event last = {0};
    for (ssize_t got; (got = read(fd, buffer, sizeof buffer)) > 0;) {
        for (char *at = buffer; at < buffer + got; events_seen++) {
            last = *(struct inotify_event *)at;
            at += sizeof last + last.len;
        }
    }
    say("%d events, the last one: %d %s", events_seen, last.wd, mask_names(last.mask));
    MUST(chmod("a", 0644));
    show_events("then", fd);
    close(fd);
    unlink("a"), unlink("b");
}
