// Pseudo terminals: how one gets them, their names, settings and sizes, and what happens
// when one side is closed. What script, tmux, sshd and `docker exec -t` do.
// terminal_modes.c is about lines and keys, terminal_sessions.c about sessions, and
// terminal_signals.c about signals.
#include "terminal.h"
#include <sys/sysmacros.h>

// Whether /dev/pts has an entry with this name.
static bool listed(const char *name) {
    DIR *folder = opendir("/dev/pts");
    bool found = false;
    for (struct dirent *entry; folder && (entry = readdir(folder));) found |= !strcmp(entry->d_name, name);
    if (folder) closedir(folder);
    return found;
}

// What poll says, and then what there is to read.
static void look(const char *when, int fd) {
    const char *now = state(fd);
    say("%s: %s, %s", when, now, arrived(fd));
}

TEST(open) {
    int master = MUST(posix_openpt(O_RDWR | O_NOCTTY));
    char name[64] = "";
    SHOW(ptsname_r(master, name, sizeof name));
    say("starts with /dev/pts/: %d", !strncmp(name, "/dev/pts/", 9));
    // It is locked at first.
    SHOW(open(name, O_RDWR | O_NOCTTY));
    SHOW(grantpt(master));
    SHOW(unlockpt(master));
    int slave = open(name, O_RDWR | O_NOCTTY);
    say("open after unlockpt: %s", slave == -1 ? error_name(errno) : "yes");
    SHOW(write(slave, "hello", 5));
    say("%s", arrived(master));
    close(slave);
    close(master);
}

TEST(numbers) {
    Pty first = open_pty(), second = open_pty();
    int one = -1, two = -1;
    SHOW(ioctl(first.master, TIOCGPTN, &one));
    SHOW(ioctl(second.master, TIOCGPTN, &two));
    say("different: %d", one != two);
    char name[64];
    snprintf(name, sizeof name, "/dev/pts/%d", one);
    say("the number is in the name: %d", !strcmp(name, ptsname(first.master)));
    // The number of a terminal that is gone is given to the next one.
    close_pty(first);
    first = open_pty();
    int again = -1;
    MUST(ioctl(first.master, TIOCGPTN, &again));
    say("the same number again: %d", again == one);
    close_pty(first);
    close_pty(second);
}

TEST(folder) {
    Pty pty = open_pty();
    char name[64];
    snprintf(name, sizeof name, "%s", ptsname(pty.master));
    say("listed: %d, ptmx: %d", listed(name + 9), listed("ptmx"));
    struct stat info;
    MUST(stat(name, &info));
    say("character device: %d, major %u, rights %o, owner %u, group %u", S_ISCHR(info.st_mode), major(info.st_rdev),
        info.st_mode & 07777, info.st_uid, info.st_gid);
    say("the minor number is in the name: %d", (int)minor(info.st_rdev) == atoi(name + 9));
    MUST(fstat(pty.master, &info));
    say("master: character device %u:%u", major(info.st_rdev), minor(info.st_rdev));
    // sshd and login do this for the user who logs in.
    SHOW(fchown(pty.slave, 1000, 5));
    SHOW(fchmod(pty.slave, 0600));
    MUST(stat(name, &info));
    say("rights %o, owner %u, group %u", info.st_mode & 07777, info.st_uid, info.st_gid);
    // It exists as long as the master is open.
    close(pty.slave);
    say("slave closed, listed: %d", listed(name + 9));
    close(pty.master);
    say("master closed, listed: %d", listed(name + 9));
    SHOW(open(name, O_RDWR | O_NOCTTY));
}

TEST(names) {
    Pty pty = open_pty();
    char name[64] = "", path[64], link[64] = "";
    SHOW(ttyname_r(pty.slave, name, sizeof name));
    say("ttyname is ptsname: %d", !strcmp(name, ptsname(pty.master)));
    snprintf(path, sizeof path, "/proc/self/fd/%d", pty.slave);
    MUST(readlink(path, link, sizeof link - 1));
    say("the same in /proc/self/fd: %d", !strcmp(name, link));
    int copy = dup(pty.slave);
    MUST(ttyname_r(copy, name, sizeof name));
    say("the same for a duplicate: %d", !strcmp(name, link));
    close(copy);
    // Opened again in this way, for example with /dev/stdin.
    int again = MUST(open(path, O_RDWR | O_NOCTTY));
    MUST(ttyname_r(again, name, sizeof name));
    say("the same after opening it again: %d", !strcmp(name, link));
    close(again);
    close_pty(pty);
}

static const char *is_terminal(int fd) {
    return isatty(fd) ? "yes" : error_name(errno);
}

TEST(what_is_a_terminal) {
    Pty pty = open_pty();
    int null = MUST(open("/dev/null", O_RDWR)), ends[2], file = MUST(open("file", O_RDWR | O_CREAT, 0644));
    MUST(pipe(ends));
    say("slave: %s", is_terminal(pty.slave));
    say("master: %s", is_terminal(pty.master));
    say("/dev/null: %s", is_terminal(null));
    say("pipe: %s", is_terminal(ends[0]));
    say("file: %s", is_terminal(file));
    say("closed: %s", is_terminal(-1));
    struct winsize size;
    SHOW(ioctl(file, TIOCGWINSZ, &size));
    SHOW(lseek(pty.slave, 0, SEEK_CUR));
    unlink("file");
    close(null);
    close(file);
    close(ends[0]);
    close(ends[1]);
    close_pty(pty);
}

// How glibc's openpty gets the slave, also if /dev/pts is that of another container.
TEST(peer) {
    int master = MUST(posix_openpt(O_RDWR | O_NOCTTY));
    SHOW(ioctl(master, TIOCGPTPEER, O_RDWR | O_NOCTTY));
    MUST(unlockpt(master));
    int slave = MUST(ioctl(master, TIOCGPTPEER, O_RDWR | O_NOCTTY | O_CLOEXEC));
    struct stat by_name, by_number;
    MUST(stat(ptsname(master), &by_name));
    MUST(fstat(slave, &by_number));
    say("the same file: %d", by_name.st_ino == by_number.st_ino && by_name.st_dev == by_number.st_dev);
    say("closes on exec: %d", fcntl(slave, F_GETFD));
    const char *name = ttyname(slave);
    say("ttyname is ptsname: %d", name && !strcmp(name, ptsname(master)));
    MUST(write(slave, "hello", 5));
    say("%s", arrived(master));
    SHOW(ioctl(slave, TIOCGPTPEER, O_RDWR));
    close(slave);
    close(master);
}

TEST(settings) {
    Pty pty = open_pty();
    show_settings(pty.slave);
    make_raw(pty.slave);
    say("after cfmakeraw, and seen from the master:");
    show_settings(pty.master);
    // What the window sets counts for the program too.
    TURN(pty.master, c_lflag, 0, ICANON | ECHO);
    struct termios settings;
    MUST(tcgetattr(pty.slave, &settings));
    say("the slave has ICANON %d, ECHO %d, ISIG %d", !!(settings.c_lflag & ICANON), !!(settings.c_lflag & ECHO), !!(settings.c_lflag & ISIG));
    close_pty(pty);
}

TEST(settings_stay) {
    // They belong to the terminal, not to an open file. They stay until the master is closed.
    Pty pty = open_pty();
    struct termios settings;
    MUST(tcgetattr(pty.slave, &settings));
    settings.c_lflag &= ~ECHO;
    settings.c_cc[VERASE] = 8;
    settings.c_cc[VEOL] = 'x';
    cfsetspeed(&settings, B115200);
    SHOW(tcsetattr(pty.slave, TCSADRAIN, &settings));
    close(pty.slave);
    pty.slave = MUST(open(ptsname(pty.master), O_RDWR | O_NOCTTY));
    memset(&settings, 0, sizeof settings);
    SHOW(tcgetattr(pty.slave, &settings));
    say("ECHO %d, erase %d, eol %c", !!(settings.c_lflag & ECHO), settings.c_cc[VERASE], settings.c_cc[VEOL]);
    say("speed is 115200: %d", cfgetospeed(&settings) == B115200);
    close_pty(pty);
    pty = open_pty();
    MUST(tcgetattr(pty.slave, &settings));
    say("a new one has ECHO %d, erase %d", !!(settings.c_lflag & ECHO), settings.c_cc[VERASE]);
    int null = MUST(open("/dev/null", O_RDWR));
    SHOW(tcgetattr(null, &settings));
    SHOW(tcsetattr(null, TCSANOW, &settings));
    close(null);
    close_pty(pty);
}

// The newer calls, which take any speed. glibc 2.42 and later uses them for everything.
TEST(settings_with_speed) {
    struct {
        unsigned iflag, oflag, cflag, lflag;
        unsigned char line, keys[19];
        unsigned input_speed, output_speed;
    } settings = {};
    const unsigned long get = _IOR('T', 0x2a, settings), set = _IOW('T', 0x2b, settings);
    const unsigned speed_bits = 0x100f, other_speed = 0x1000;
    Pty pty = open_pty();
    SHOW(ioctl(pty.slave, get, &settings));
    say("ECHO %d, erase %d, speed %u %u", !!(settings.lflag & ECHO), settings.keys[VERASE], settings.input_speed, settings.output_speed);
    settings.cflag = (settings.cflag & ~speed_bits) | other_speed;
    settings.input_speed = settings.output_speed = 12345;
    settings.lflag &= ~ECHO;
    SHOW(ioctl(pty.slave, set, &settings));
    memset(&settings, 0, sizeof settings);
    MUST(ioctl(pty.slave, get, &settings));
    say("ECHO %d, erase %d, speed %u %u", !!(settings.lflag & ECHO), settings.keys[VERASE], settings.input_speed, settings.output_speed);
    close_pty(pty);
}

TEST(window_size) {
    Pty pty = open_pty();
    struct winsize size = {1, 1, 1, 1};
    SHOW(ioctl(pty.slave, TIOCGWINSZ, &size));
    say("%d rows, %d columns, %d by %d pixels", size.ws_row, size.ws_col, size.ws_xpixel, size.ws_ypixel);
    size = (struct winsize){24, 80, 640, 480};
    SHOW(ioctl(pty.master, TIOCSWINSZ, &size));
    size = (struct winsize){};
    MUST(ioctl(pty.slave, TIOCGWINSZ, &size));
    say("%d rows, %d columns, %d by %d pixels", size.ws_row, size.ws_col, size.ws_xpixel, size.ws_ypixel);
    size = (struct winsize){50, 132, 0, 0};
    SHOW(ioctl(pty.slave, TIOCSWINSZ, &size));
    size = (struct winsize){};
    MUST(ioctl(pty.master, TIOCGWINSZ, &size));
    say("%d rows, %d columns, %d by %d pixels", size.ws_row, size.ws_col, size.ws_xpixel, size.ws_ypixel);
    close_pty(pty);
}

TEST(openpty) {
    struct termios settings;
    Pty pty = open_pty();
    MUST(tcgetattr(pty.slave, &settings));
    close_pty(pty);
    settings.c_lflag &= ~ECHO;
    struct winsize size = {30, 100, 0, 0};
    char name[64] = "";
    SHOW(openpty(&pty.master, &pty.slave, name, &settings, &size));
    say("name right: %d", !strcmp(name, ptsname(pty.master)));
    MUST(tcgetattr(pty.slave, &settings));
    MUST(ioctl(pty.slave, TIOCGWINSZ, &size));
    say("ECHO %d, %d rows, %d columns", !!(settings.c_lflag & ECHO), size.ws_row, size.ws_col);
    type(pty, "quiet\n");
    close_pty(pty);
}

TEST(counts) {
    Pty pty = open_pty();
    int count = -1;
    make_raw(pty.slave);
    MUST(write(pty.master, "12345", 5));
    say("%s", state(pty.slave));
    SHOW(ioctl(pty.slave, FIONREAD, &count));
    say("%d to read", count);
    MUST(write(pty.slave, "123", 3));
    say("%s", state(pty.master));
    MUST(ioctl(pty.master, FIONREAD, &count));
    say("%d to read for the master", count);
    SHOW(ioctl(pty.slave, TIOCOUTQ, &count));
    say("%d on their way out", count);
    SHOW(tcdrain(pty.slave));
    close_pty(pty);
}

TEST(full) {
    Pty pty = open_pty();
    make_raw(pty.slave);
    char block[1000], buffer[4096];
    size_t written = 0, got = 0;
    bool full = false;
    // Nobody reads what the program writes. The kernel has two buffers in a row, so there
    // can be room again a moment after it was full.
    set_nonblocking(pty.slave, true);
    for (int i = 0; i < 1000 && !full; i++) {
        fill(block, sizeof block, written);
        ssize_t part = write(pty.slave, block, sizeof block);
        if (part > 0) written += part;
        else if (errno != EAGAIN) say("%s", error_name(errno));
        else full = !strcmp(state(pty.slave), "nothing");
    }
    say("full: %d, more than 4096 and less than 100000: %d", full, written > 4096 && written < 100000);
    set_nonblocking(pty.master, true);
    bool right = true;
    for (ssize_t part; (part = read(pty.master, buffer, sizeof buffer)) > 0; got += part) right &= is_filled(buffer, part, got);
    say("got everything: %d, right: %d", got == written, right);
    say("slave %s", state(pty.slave));
    close_pty(pty);
}

// Reads this much of the pattern from a terminal, which has no end.
static bool read_exactly(int fd, size_t total) {
    char buffer[5000];
    for (size_t done = 0; done < total;) {
        size_t left = total - done;
        ssize_t got = read(fd, buffer, left < sizeof buffer ? left : sizeof buffer);
        if (got <= 0 || !is_filled(buffer, got, done)) return false;
        done += got;
    }
    return true;
}

TEST(large_output) {
    Pty pty = open_pty();
    make_raw(pty.slave);
    pid_t child = fork();
    if (child == 0) {
        close(pty.master);
        _exit(write_pattern(pty.slave, 1000000, 7000) == 1000000 ? 0 : 1);
    }
    close(pty.slave);
    // Up to the error at the end.
    say("%zd bytes", read_pattern(pty.master, 5000));
    say("%s", outcome(child));
    close(pty.master);
}

TEST(large_input) {
    Pty pty = open_pty();
    make_raw(pty.slave);
    pid_t child = fork();
    if (child == 0) {
        close(pty.master);
        _exit(read_exactly(pty.slave, 300000) ? 0 : 1);
    }
    // Like pasting a long text.
    say("%zu bytes", write_pattern(pty.master, 300000, 9000));
    say("all of it was right: %s", outcome(child));
    close_pty(pty);
}

TEST(both_directions) {
    // The program sends back what it gets, and the window reads and writes at the same time.
    Pty pty = open_pty();
    make_raw(pty.slave);
    pid_t child = fork();
    if (child == 0) {
        close(pty.master);
        char buffer[3000];
        for (ssize_t got; (got = read(pty.slave, buffer, sizeof buffer)) > 0;) {
            for (ssize_t done = 0; done < got;) done += write(pty.slave, buffer + done, got - done);
        }
        _exit(0);
    }
    close(pty.slave);
    set_nonblocking(pty.master, true);
    const size_t total = 200000;
    size_t sent = 0, received = 0;
    bool right = true;
    while (received < total && right) {
        struct pollfd one = {pty.master, POLLIN | (sent < total ? POLLOUT : 0), 0};
        if (poll(&one, 1, 5000) != 1) break;
        char buffer[4000];
        if (one.revents & POLLOUT) {
            size_t length = total - sent < sizeof buffer ? total - sent : sizeof buffer;
            fill(buffer, length, sent);
            ssize_t written = write(pty.master, buffer, length);
            if (written > 0) sent += written;
        }
        if (one.revents & POLLIN) {
            ssize_t got = read(pty.master, buffer, sizeof buffer);
            if (got > 0) right = is_filled(buffer, got, received);
            if (got > 0) received += got;
        }
    }
    say("sent %zu, received %zu, right: %d", sent, received, right);
    close(pty.master);
    say("%s", outcome(child));
}

TEST(slave_closes) {
    int master = MUST(posix_openpt(O_RDWR | O_NOCTTY));
    MUST(unlockpt(master));
    look("before anybody opened it", master);
    int slave = MUST(open(ptsname(master), O_RDWR | O_NOCTTY));
    int second = dup(slave);
    MUST(write(slave, "last words", 10));
    close(slave);
    look("one of two closed", master);
    look("again", master);
    MUST(write(second, "bye", 3));
    close(second);
    look("both closed", master);
    look("again", master);
    // tmux and script see the end in this way. But another program can still open it.
    slave = MUST(open(ptsname(master), O_RDWR | O_NOCTTY));
    MUST(write(slave, "again", 5));
    look("opened again", master);
    close(slave);
    close(master);
}

TEST(master_closes) {
    Pty pty = open_pty();
    char buffer[10];
    struct termios settings;
    struct winsize size;
    MUST(write(pty.master, "unread\n", 7));
    close(pty.master);
    say("%s", state(pty.slave));
    SHOW(read(pty.slave, buffer, sizeof buffer));
    SHOW(write(pty.slave, "hello", 5));
    SHOW(tcgetattr(pty.slave, &settings));
    SHOW(ioctl(pty.slave, TIOCGWINSZ, &size));
    say("a terminal: %s", is_terminal(pty.slave));
    close(pty.slave);
}

TEST(waiting_reader_when_master_closes) {
    Pty pty = open_pty();
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        char buffer[10];
        close(pty.master);
        give(ready);
        SHOW(read(pty.slave, buffer, sizeof buffer));
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    close_pty(pty);
    say("%s", outcome(child));
    close_gate(ready);
}

// Programs could type commands into the terminal that they share with a shell. So Linux
// can forbid it, and in a container it does.
TEST(typing_for_the_user) {
    Pty pty = open_pty();
    SHOW(ioctl(pty.slave, TIOCSTI, "x"));
    close_pty(pty);
}

// Each read of the master starts with a byte that says what happened. screen uses it.
TEST(packet_mode) {
    Pty pty = open_pty();
    int on = 1;
    char buffer[100];
    SHOW(ioctl(pty.master, TIOCPKT, &on));
    MUST(write(pty.slave, "text", 4));
    say("%s", quote(buffer, read(pty.master, buffer, sizeof buffer)));
    SHOW(tcflush(pty.slave, TCIFLUSH));
    say("%s", state(pty.master));
    say("%s, FLUSHREAD is %d", quote(buffer, read(pty.master, buffer, sizeof buffer)), TIOCPKT_FLUSHREAD);
    // The output stops and goes on.
    SHOW(tcflow(pty.slave, TCOOFF));
    say("%s, STOP is %d", quote(buffer, read(pty.master, buffer, sizeof buffer)), TIOCPKT_STOP);
    SHOW(tcflow(pty.slave, TCOON));
    say("%s, START is %d", quote(buffer, read(pty.master, buffer, sizeof buffer)), TIOCPKT_START);
    on = 0;
    SHOW(ioctl(pty.master, TIOCPKT, &on));
    MUST(write(pty.slave, "text", 4));
    say("%s", arrived(pty.master));
    close_pty(pty);
}
