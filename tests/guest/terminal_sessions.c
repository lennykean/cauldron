// Sessions and their controlling terminals: how programs get one and lose it, and what
// happens when the window is closed or the shell ends.
#include "terminal.h"

static void check_session(int fd, pid_t leader) {
    say("the right session: %d", tcgetsid(fd) == leader);
}

static const char *controlling_terminal(void) {
    int fd = open("/dev/tty", O_RDWR | O_CLOEXEC);
    if (fd == -1) return error_name(errno);
    close(fd);
    return "yes";
}

TEST(controlling) {
    Pty pty = open_pty();
    pid_t child = fork();
    if (child == 0) {
        say("no session leader: %s", ioctl(pty.slave, TIOCSCTTY, 0) == -1 ? error_name(errno) : "0");
        say("setsid: %d", setsid() == getpid());
        say("a controlling terminal: %s", controlling_terminal());
        SHOW(tcgetsid(pty.slave));
        SHOW(tcgetpgrp(pty.slave));
        SHOW(ioctl(pty.slave, TIOCSCTTY, 0));
        say("a controlling terminal: %s", controlling_terminal());
        check_session(pty.slave, getpid());
        say("the right foreground group: %d", tcgetpgrp(pty.slave) == getpid());
        SHOW(ioctl(pty.slave, TIOCSCTTY, 0));
        // /dev/tty is the same terminal, but has its own name.
        int tty = MUST(open("/dev/tty", O_RDWR));
        MUST(write(tty, "through /dev/tty", 16));
        say("%s", arrived(pty.master));
        const char *name = ttyname(tty);
        say("%s", name ? name : error_name(errno));
        _exit(0);
    }
    say("%s", outcome(child));
    close_pty(pty);
}

TEST(controlling_by_opening) {
    // The first terminal that a session leader opens without O_NOCTTY is its controlling one.
    Pty first = open_pty(), second = open_pty();
    pid_t child = fork();
    if (child == 0) {
        setsid();
        close(MUST(open(ptsname(first.master), O_RDWR | O_NOCTTY)));
        say("opened with O_NOCTTY: %s", controlling_terminal());
        close(MUST(open(ptsname(first.master), O_RDWR)));
        say("opened without: %s", controlling_terminal());
        close(MUST(open(ptsname(second.master), O_RDWR)));
        check_session(first.slave, getpid());
        SHOW(tcgetsid(second.slave));
        SHOW(ioctl(second.slave, TIOCSCTTY, 0));
        // Another session cannot have the same terminal.
        pid_t other = fork();
        if (other == 0) {
            setsid();
            SHOW(ioctl(first.slave, TIOCSCTTY, 0));
            close(MUST(open(ptsname(first.master), O_RDWR)));
            say("a controlling terminal: %s", controlling_terminal());
            _exit(0);
        }
        say("%s", outcome(other));
        _exit(0);
    }
    say("%s", outcome(child));
    close_pty(first);
    close_pty(second);
}

TEST(giving_it_up) {
    // How daemons get rid of their terminal, if they do not use setsid.
    Pty pty = open_pty();
    pid_t child = fork();
    if (child == 0) {
        setsid();
        MUST(ioctl(pty.slave, TIOCSCTTY, 0));
        on(SIGHUP, count_signal);
        on(SIGCONT, count_signal);
        pid_t other = fork();
        if (other == 0) {
            SHOW(ioctl(pty.slave, TIOCNOTTY));
            say("a controlling terminal: %s", controlling_terminal());
            _exit(0);
        }
        say("%s", outcome(other));
        say("the leader still has it: %s", controlling_terminal());
        SHOW(ioctl(pty.slave, TIOCNOTTY));
        say("SIGHUP %d, SIGCONT %d", seen[SIGHUP], seen[SIGCONT]);
        say("a controlling terminal: %s", controlling_terminal());
        SHOW(ioctl(pty.slave, TIOCNOTTY));
        SHOW(write(pty.slave, "still open", 10));
        _exit(0);
    }
    say("%s", outcome(child));
    close_pty(pty);
}

static void say_hello(void) {
    struct winsize size;
    MUST(ioctl(0, TIOCGWINSZ, &size));
    say("terminals: %d %d %d", isatty(0), isatty(1), isatty(2));
    say("leader: %d, in the foreground: %d", getsid(0) == getpid(), tcgetpgrp(0) == getpid());
    say("%d rows, %d columns", size.ws_row, size.ws_col);
    say("a controlling terminal: %s", controlling_terminal());
}

TEST(forkpty) {
    struct winsize size = {40, 120, 0, 0};
    memset(&session, 0, sizeof session);
    session.pid = forkpty(&session.master, NULL, NULL, &size);
    if (session.pid == 0) {
        say_hello();
        _exit(3);
    }
    finish();
}

static void ask_password(void) {
    int tty = MUST(open("/dev/tty", O_RDWR | O_CLOEXEC));
    struct termios before, hidden;
    char buffer[100];
    MUST(tcgetattr(tty, &before));
    hidden = before;
    hidden.c_lflag &= ~ECHO;
    hidden.c_lflag |= ECHONL;
    MUST(tcsetattr(tty, TCSAFLUSH, &hidden));
    MUST(write(tty, "Password: ", 10));
    ssize_t got = read(tty, buffer, sizeof buffer);
    MUST(tcsetattr(tty, TCSAFLUSH, &before));
    say("got %s", quote(buffer, got));
}

// ssh, psql and `docker login` ask in this way.
TEST(password) {
    begin(ask_password);
    expect("Password: ");
    press("secret\n");
    finish();
}

static void name_the_foreground(void) {
    on(SIGTTOU, SIG_IGN);
    pid_t child = in_background((void (*)(void))pause);
    MUST(tcsetpgrp(0, child));
    say("ready");
    outcome(child);
}

TEST(foreground_group_seen_from_the_window) {
    // tmux asks for it, to show the name of the program.
    begin(name_the_foreground);
    expect("ready\r\n");
    pid_t group = tcgetpgrp(session.master);
    say("another process of the session: %d", group > 0 && group != session.pid && getsid(group) == session.pid);
    check_session(session.master, session.pid);
    MUST(kill(group, SIGTERM));
    finish();
}

static void wrong_groups(void) {
    SHOW(tcsetpgrp(0, -5));
    SHOW(tcsetpgrp(0, 4000000));
    SHOW(tcsetpgrp(0, getpgid(getppid())));
    int null = MUST(open("/dev/null", O_RDWR));
    SHOW(tcsetpgrp(null, getpgrp()));
    SHOW(tcgetpgrp(null));
    Pty pty = open_pty();
    SHOW(tcsetpgrp(pty.slave, getpgrp()));
    SHOW(tcgetpgrp(pty.slave));
    say("still right: %d", tcgetpgrp(0) == getpgrp());
}

TEST(wrong_foreground_groups) {
    begin(wrong_groups);
    finish();
}

static void wait_for_the_end(void) {
    say("ready");
    pause();
}

static void survive_hangup(void) {
    on(SIGHUP, count_signal);
    on(SIGCONT, count_signal);
    say("ready");
    MUST(dup2(outside, 1));
    CHECK(SOON(seen[SIGHUP] && seen[SIGCONT]));
    say("SIGHUP %d, SIGCONT %d", seen[SIGHUP], seen[SIGCONT]);
    char byte;
    SHOW(read(0, &byte, 1));
    SHOW(write(0, "x", 1));
    say("a controlling terminal: %s", controlling_terminal());
}

TEST(closed_window) {
    begin(survive_hangup);
    expect("ready\r\n");
    close(session.master);
    say("%s", outcome(session.pid));
    begin(wait_for_the_end);
    expect("ready\r\n");
    close(session.master);
    say("by default: %s", outcome(session.pid));
}

static Gate reported, question, other_question;

static void job_in_front(void) {
    on(SIGHUP, count_signal);
    MUST(dup2(outside, 1));
    give(reported);
    CHECK(SOON(seen[SIGHUP]));
    await(other_question);
    say("the job in the foreground: SIGHUP %d", seen[SIGHUP]);
    give(reported);
}

static void job_behind(void) {
    on(SIGHUP, count_signal);
    MUST(dup2(outside, 1));
    give(reported);
    await(question);
    say("the job in the background: SIGHUP %d", seen[SIGHUP]);
}

static void leader_with_jobs(void) {
    in_background(job_behind);
    pid_t front = in_background(job_in_front);
    await(reported);
    await(reported);
    MUST(tcsetpgrp(0, front));
    say("ready");
    pause();
}

// What happens to the jobs of a shell that ends, because its window is closed or for another reason.
static void lose_leader(bool close_window) {
    reported = gate();
    question = gate();
    other_question = gate();
    begin(leader_with_jobs);
    expect("ready\r\n");
    if (close_window) close(session.master);
    else MUST(kill(session.pid, SIGKILL));
    say("the leader: %s", outcome(session.pid));
    give(other_question);
    await(reported);
    give(question);
    // The jobs have a new parent. That is this test, if it is process 1. Waits until both have ended.
    close(reported.give);
    CHECK(!await(reported));
    while (waitpid(-1, NULL, 0) > 0) {}
    if (!close_window) close(session.master);
    close(reported.wait);
    close_gate(question);
    close_gate(other_question);
}

TEST(closed_window_with_jobs) {
    lose_leader(true);
}

TEST(jobs_without_their_leader) {
    lose_leader(false);
}
