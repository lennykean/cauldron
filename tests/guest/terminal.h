// For programs about terminals.
//
// Linux hands over what one side writes to the other side a moment later. Reading and
// polling wait for that, but only if there is nothing to read yet. So the output is always
// the same if a test reads until nothing is left: first the slave, because reading there
// makes sure that the echo is complete, then the master.
#pragma once
#include "events.h"
#include <pty.h>
#include <termios.h>
#include <utmp.h>

// Both sides of a terminal: the window is the master, the program in it has the slave.
typedef struct { int master, slave; } Pty;

UNUSED static Pty open_pty(void) {
    int master = MUST(posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC));
    MUST(grantpt(master));
    MUST(unlockpt(master));
    const char *name = ptsname(master);
    return (Pty){master, MUST(open(name ? name : "no name", O_RDWR | O_NOCTTY))};
}

UNUSED static void close_pty(Pty pty) {
    close(pty.slave);
    close(pty.master);
}

// Bytes in the notation of C, or the name of the error if the length is -1. So it can take
// what read returns: quote(buffer, read(fd, buffer, sizeof buffer))
UNUSED static const char *quote(const char *bytes, ssize_t length) {
    static char texts[4][3000];
    static unsigned next;
    if (length < 0) return error_name(errno);
    char *text = texts[next++ % 4], *to = text;
    *to++ = '"';
    for (ssize_t i = 0; i < length && to < text + sizeof texts[0] - 10; i++) {
        static const char special[] = "\n\r\t\b\"\\", letters[] = "nrtb\"\\";
        unsigned char c = bytes[i];
        const char *found = c ? strchr(special, c) : NULL;
        if (found) to += sprintf(to, "\\%c", letters[found - special]);
        else if (c < 32 || c >= 127) to += sprintf(to, "\\x%02x", c);
        else *to++ = c;
    }
    strcpy(to, "\"");
    return text;
}

// Everything that can be read at this moment.
UNUSED static const char *arrived(int fd) {
    static char buffer[16384];
    ssize_t length = 0, got;
    set_nonblocking(fd, true);
    while ((got = read(fd, buffer + length, sizeof buffer - length)) > 0) length += got;
    int error = errno;
    set_nonblocking(fd, false);
    errno = error;
    return length == 0 && got == -1 && error != EAGAIN ? error_name(error) : quote(buffer, length);
}

// Types something. Shows what the program gets with each read, and what the window shows.
UNUSED static void type(Pty pty, const char *text) {
    char buffer[256];
    ssize_t got;
    MUST(write(pty.master, text, strlen(text)));
    say("typed %s", quote(text, strlen(text)));
    set_nonblocking(pty.slave, true);
    for (int i = 0; i < 10 && (got = read(pty.slave, buffer, sizeof buffer)) != -1; i++) say("  read %s", quote(buffer, got));
    set_nonblocking(pty.slave, false);
    say("  shown %s", arrived(pty.master));
}

// Changes one group of settings at once: TURN(fd, c_lflag, off, on)
#define TURN(fd, group, off, on) do { \
    struct termios settings; \
    MUST(tcgetattr(fd, &settings)); \
    settings.group = (settings.group & ~(off)) | (on); \
    MUST(tcsetattr(fd, TCSANOW, &settings)); \
} while (0)

UNUSED static void make_raw(int fd) {
    struct termios settings;
    MUST(tcgetattr(fd, &settings));
    cfmakeraw(&settings);
    MUST(tcsetattr(fd, TCSANOW, &settings));
}

// Prints all settings, like `stty -a`.
UNUSED static void show_settings(int fd) {
    static const struct { char group; tcflag_t bit; const char *name; } flags[] = {
#define F(group, name) {group, name, #name}
        F('i', IGNBRK), F('i', BRKINT), F('i', IGNPAR), F('i', PARMRK), F('i', INPCK), F('i', ISTRIP), F('i', INLCR),
        F('i', IGNCR), F('i', ICRNL), F('i', IUCLC), F('i', IXON), F('i', IXANY), F('i', IXOFF), F('i', IMAXBEL), F('i', IUTF8),
        F('o', OPOST), F('o', OLCUC), F('o', ONLCR), F('o', OCRNL), F('o', ONOCR), F('o', ONLRET), F('o', OFILL), F('o', OFDEL),
        F('o', TAB3),
        F('c', CS8), F('c', CSTOPB), F('c', CREAD), F('c', PARENB), F('c', PARODD), F('c', HUPCL), F('c', CLOCAL), F('c', CRTSCTS),
        F('l', ISIG), F('l', ICANON), F('l', ECHO), F('l', ECHOE), F('l', ECHOK), F('l', ECHONL), F('l', NOFLSH), F('l', TOSTOP),
        F('l', ECHOCTL), F('l', ECHOPRT), F('l', ECHOKE), F('l', FLUSHO), F('l', PENDIN), F('l', IEXTEN), F('l', EXTPROC),
#undef F
    };
    static const struct { int index; const char *name; } keys[] = {
        {VINTR, "intr"}, {VQUIT, "quit"}, {VERASE, "erase"}, {VKILL, "kill"}, {VEOF, "eof"}, {VSTART, "start"}, {VSTOP, "stop"},
        {VSUSP, "susp"}, {VEOL, "eol"}, {VREPRINT, "reprint"}, {VDISCARD, "discard"}, {VWERASE, "werase"}, {VLNEXT, "lnext"},
        {VEOL2, "eol2"}, {VMIN, "min"}, {VTIME, "time"},
    };
    struct termios settings;
    if (tcgetattr(fd, &settings) == -1) {
        say("tcgetattr: %s", error_name(errno));
        return;
    }
    const struct { char group; const char *name; tcflag_t value; } groups[] = {
        {'i', "input", settings.c_iflag}, {'o', "output", settings.c_oflag},
        {'c', "control", settings.c_cflag}, {'l', "local", settings.c_lflag},
    };
    for (int i = 0; i < COUNT(groups); i++) {
        char text[300] = "";
        for (int j = 0; j < COUNT(flags); j++) {
            if (flags[j].group != groups[i].group || (groups[i].value & flags[j].bit) != flags[j].bit) continue;
            strcat(strcat(text, " "), flags[j].name);
        }
        say("%s:%s", groups[i].name, text);
    }
    char text[300] = "";
    for (int i = 0; i < COUNT(keys); i++) {
        int value = settings.c_cc[keys[i].index];
        size_t length = strlen(text);
        if (keys[i].index == VMIN || keys[i].index == VTIME) sprintf(text + length, " %s=%d", keys[i].name, value);
        else if (value == 0) sprintf(text + length, " %s=none", keys[i].name);
        else sprintf(text + length, " %s=^%c", keys[i].name, value ^ 64);
    }
    say("keys:%s", text);
    say("speed: %s", cfgetospeed(&settings) == B38400 ? "38400" : "another one");
}

// How often each signal came, for those that count_signal handles.
static volatile sig_atomic_t seen[65] UNUSED;

UNUSED static void count_signal(int number) {
    seen[number]++;
}

// Sets a handler that interrupts calls, or SIG_IGN or SIG_DFL.
UNUSED static void on(int number, void (*handler)(int)) {
    struct sigaction action = {.sa_handler = handler};
    sigemptyset(&action.sa_mask);
    MUST(sigaction(number, &action, NULL));
}

// Does something in a process group of its own, which is not in the foreground.
UNUSED static pid_t in_background(void (*work)(void)) {
    pid_t child = MUST(fork());
    if (child == 0) {
        setpgid(0, 0);
        work();
        _exit(0);
    }
    setpgid(child, child);
    return child;
}

// When a key sends a signal, Linux throws away what the program has printed and the window
// has not read yet, and shows the key after it has sent the signal. So a program only prints
// after the window has seen the key, or it turns both off with this.
UNUSED static void quiet(void) {
    TURN(0, c_lflag, ECHO, NOFLSH);
}

// A program with a terminal of its own, and this test as the window. One at a time.
static struct {
    pid_t pid;
    int master;
    // What the window has shown so far, and where the last search ended.
    char text[16384];
    size_t length, searched;
} session;

// The standard output of the test, for a program whose terminal is gone.
static int outside UNUSED = -1;

// Starts it as the leader of a new session. The terminal is its standard input and output.
// Errors go where those of the test go, because QEMU writes there when a signal ends a program.
UNUSED static void begin(void (*program)(void)) {
    Pty pty = open_pty();
    memset(&session, 0, sizeof session);
    session.master = pty.master;
    session.pid = MUST(fork());
    if (session.pid == 0) {
        close(pty.master);
        outside = MUST(fcntl(1, F_DUPFD_CLOEXEC, 100));
        int errors = MUST(fcntl(2, F_DUPFD_CLOEXEC, 100));
        MUST(login_tty(pty.slave));
        MUST(dup2(errors, 2));
        program();
        _exit(0);
    }
    close(pty.slave);
}

// Reads more of what the terminal shows. Returns false at the end, or if nothing comes.
UNUSED static bool show_more(void) {
    struct pollfd one = {session.master, POLLIN, 0};
    size_t room = sizeof session.text - 1 - session.length;
    if (room == 0 || poll(&one, 1, 8000) != 1) return false;
    ssize_t got = read(session.master, session.text + session.length, room);
    if (got <= 0) return false;
    session.length += got;
    session.text[session.length] = 0;
    return true;
}

// Waits until the terminal shows this, after what was found the last time.
UNUSED static void expect(const char *text) {
    char *found;
    while (!(found = strstr(session.text + session.searched, text))) {
        if (show_more()) continue;
        say("the terminal never showed %s", quote(text, strlen(text)));
        return;
    }
    session.searched = found + strlen(text) - session.text;
}

UNUSED static void press(const char *keys) {
    MUST(write(session.master, keys, strlen(keys)));
}

// Prints everything that the terminal showed until its last program ended, and how the first one did.
UNUSED static void finish(void) {
    while (show_more()) {}
    if (!strstr(state(session.master), "HUP")) say("a program still has the terminal");
    for (char *line = strtok(session.text, "\r\n"); line; line = strtok(NULL, "\r\n")) say("| %s", line);
    say("%s", outcome(session.pid));
    close(session.master);
}
