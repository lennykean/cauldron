// terminal: yes
// What a program sees when Docker gives it a terminal: `docker run -t`.
#include "terminal.h"
#include <sys/sysmacros.h>

TEST(names) {
    for (int fd = 0; fd < 3; fd++) {
        char path[64], link[64] = "";
        const char *name = ttyname(fd);
        snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
        MUST(readlink(path, link, sizeof link - 1));
        say("%d is %s, %s", fd, name ? name : error_name(errno), link);
    }
    struct stat info;
    MUST(fstat(0, &info));
    say("device %u:%u, rights %o, owner %u, group %u", major(info.st_rdev), minor(info.st_rdev), info.st_mode & 07777,
        info.st_uid, info.st_gid);
    say("open for reading and writing: %d", (fcntl(0, F_GETFL) & O_ACCMODE) == O_RDWR);
}

TEST(size) {
    struct winsize size;
    MUST(ioctl(0, TIOCGWINSZ, &size));
    say("%d rows, %d columns, %d by %d pixels", size.ws_row, size.ws_col, size.ws_xpixel, size.ws_ypixel);
}

TEST(settings) {
    show_settings(0);
}

TEST(session) {
    // The first process leads the session that the terminal belongs to.
    say("leader: %d", getsid(0) == getpid());
    say("in the foreground: %d", tcgetpgrp(0) == getpgrp());
    int tty = open("/dev/tty", O_RDWR);
    say("/dev/tty: %s", tty == -1 ? error_name(errno) : ttyname(tty));
    close(tty);
    // How ps finds out the terminal and the foreground group of a process.
    int terminal = 0, group = 0;
    const char *stat = strrchr(read_file("/proc/self/stat"), ')');
    if (stat) sscanf(stat + 2, "%*c %*d %*d %*d %d %d", &terminal, &group);
    say("in /proc/self/stat: terminal %u:%u, the right group %d", major(terminal), minor(terminal), group == getpgrp());
}

TEST(dev_console) {
    // The same terminal under another name. Without -t, there is no /dev/console.
    struct stat info;
    MUST(stat("/dev/console", &info));
    say("device %u:%u", major(info.st_rdev), minor(info.st_rdev));
    int console = MUST(open("/dev/console", O_RDWR | O_NOCTTY));
    MUST(write(console, "written to /dev/console\n", 24));
    say("%s", isatty(console) ? ttyname(console) : error_name(errno));
    close(console);
}

TEST(environment) {
    const char *names[] = {"TERM", "HOME", "HOSTNAME", "LINES", "COLUMNS"};
    for (int i = 0; i < COUNT(names); i++) say("%s: %s", names[i], getenv(names[i]) ?: "not set");
}

TEST(more_terminals) {
    // What `script` or tmux get in this container.
    Pty pty = open_pty();
    say("%s", ptsname(pty.master));
    DIR *folder = opendir("/dev/pts");
    bool found[3] = {};
    for (struct dirent *entry; folder && (entry = readdir(folder));) {
        found[0] |= !strcmp(entry->d_name, "0");
        found[1] |= !strcmp(entry->d_name, "1");
        found[2] |= !strcmp(entry->d_name, "ptmx");
    }
    if (folder) closedir(folder);
    say("listed in /dev/pts: 0 %d, 1 %d, ptmx %d", found[0], found[1], found[2]);
    close_pty(pty);
}

TEST(raw_mode_and_back) {
    // What every program with a full screen does.
    struct termios before, now;
    MUST(tcgetattr(0, &before));
    make_raw(0);
    MUST(tcgetattr(0, &now));
    bool raw = !(now.c_lflag & (ICANON | ECHO | ISIG)) && !(now.c_oflag & OPOST);
    MUST(tcsetattr(0, TCSADRAIN, &before));
    MUST(tcgetattr(0, &now));
    bool same = now.c_iflag == before.c_iflag && now.c_oflag == before.c_oflag && now.c_lflag == before.c_lflag;
    say("raw: %d, the same as before: %d", raw, same);
}
