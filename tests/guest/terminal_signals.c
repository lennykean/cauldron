// The signals that terminals send: for keys such as ^C and ^Z, for a new window size, and
// to programs in the background that use the terminal. job_control.c has a shell that uses
// all of it.
#include "terminal.h"

// Reads a line, also if signals come in between.
static const char *read_line(void) {
    static char buffer[100];
    ssize_t got;
    while ((got = read(0, buffer, sizeof buffer)) == -1 && errno == EINTR) {}
    return quote(buffer, got);
}

static void count_keys(void) {
    on(SIGINT, count_signal);
    on(SIGQUIT, count_signal);
    on(SIGTSTP, count_signal);
    for (int i = 0; i < 3; i++) {
        say("ready");
        const char *line = read_line();
        say("%s, SIGINT %d, SIGQUIT %d, SIGTSTP %d", line, seen[SIGINT], seen[SIGQUIT], seen[SIGTSTP]);
    }
}

TEST(keys) {
    begin(count_keys);
    expect("ready\r\n");
    // What was typed before is lost, but not what comes after.
    press("lost\x03");
    expect("^C");
    press("kept\n");
    expect("ready\r\n");
    press("\x1c");
    expect("^\\");
    press("\n");
    expect("ready\r\n");
    press("\x1a");
    expect("^Z");
    press("\n");
    finish();
}

static void no_signals(void) {
    TURN(0, c_lflag, ISIG, 0);
    say("ready");
    say("%s", read_line());
}

TEST(keys_without_isig) {
    begin(no_signals);
    expect("ready\r\n");
    press("\x03\x1a\x1c\n");
    finish();
}

static void other_key(void) {
    struct termios settings;
    on(SIGINT, count_signal);
    MUST(tcgetattr(0, &settings));
    settings.c_cc[VINTR] = 'q';
    MUST(tcsetattr(0, TCSANOW, &settings));
    say("ready");
    const char *line = read_line();
    say("%s, SIGINT %d", line, seen[SIGINT]);
}

TEST(another_key_for_interrupt) {
    begin(other_key);
    expect("ready\r\n");
    press("q");
    expect("q");
    press("\x03\n");
    finish();
}

static void do_nothing(void) {
    quiet();
    say("ready");
    pause();
}

TEST(interrupt_ends_a_program) {
    begin(do_nothing);
    expect("ready\r\n");
    press("\x03");
    finish();
    begin(do_nothing);
    expect("ready\r\n");
    press("\x1c");
    finish();
}

static void read_two_lines(void) {
    say("ready");
    say("%s", read_line());
    say("%s", read_line());
}

TEST(suspend_without_a_shell) {
    // Nobody in this session could continue the program, so ^Z does not stop it.
    begin(read_two_lines);
    expect("ready\r\n");
    press("\x1a");
    expect("^Z");
    press("one\n");
    expect("\"one\\n\"\r\n");
    press("two\n");
    finish();
}

// Waits for a child to stop or end.
static const char *change_of(pid_t pid) {
    int status = 0;
    MUST(waitpid(pid, &status, WUNTRACED));
    return describe(status);
}

// What a shell does for `fg`.
static void to_foreground(pid_t group) {
    MUST(tcsetpgrp(0, group));
    MUST(kill(-group, SIGCONT));
}

static Gate reported, question;

static void wait_for_question(void) {
    on(SIGINT, count_signal);
    await(question);
    say("in the background: SIGINT %d", seen[SIGINT]);
}

static void two_groups(void) {
    quiet();
    on(SIGTTOU, SIG_IGN);
    question = gate();
    pid_t behind = in_background(wait_for_question);
    pid_t front = in_background((void (*)(void))pause);
    MUST(tcsetpgrp(0, front));
    say("ready");
    say("in the foreground: %s", outcome(front));
    MUST(tcsetpgrp(0, getpgrp()));
    give(question);
    say("%s", outcome(behind));
}

TEST(only_the_foreground_group) {
    begin(two_groups);
    expect("ready\r\n");
    press("\x03");
    finish();
}

static void read_in_background(void) {
    say("%s", read_line());
}

static void read_without_sigttin(void) {
    on(SIGTTIN, SIG_IGN);
    say("SIGTTIN ignored: %s", read_line());
    on(SIGTTIN, SIG_DFL);
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGTTIN);
    sigprocmask(SIG_BLOCK, &set, NULL);
    say("SIGTTIN blocked: %s", read_line());
}

static void background_reader(void) {
    pid_t child = in_background(read_in_background);
    say("%s", change_of(child));
    on(SIGTTOU, SIG_IGN);
    to_foreground(child);
    say("ready");
    // It repeats its read, which waits for the line now.
    say("%s", outcome(child));
    MUST(tcsetpgrp(0, getpgrp()));
    say("%s", outcome(in_background(read_without_sigttin)));
}

TEST(background_read) {
    begin(background_reader);
    expect("ready\r\n");
    press("hello\n");
    finish();
}

static void write_in_background(void) {
    say("from the background");
}

static void write_without_sigttou(void) {
    on(SIGTTOU, SIG_IGN);
    say("SIGTTOU ignored");
}

static void background_writer(void) {
    say("%s", outcome(in_background(write_in_background)));
    TURN(0, c_lflag, 0, TOSTOP);
    pid_t child = in_background(write_in_background);
    say("with TOSTOP: %s", change_of(child));
    on(SIGTTOU, SIG_IGN);
    to_foreground(child);
    say("%s", outcome(child));
    MUST(tcsetpgrp(0, getpgrp()));
    say("%s", outcome(in_background(write_without_sigttou)));
}

TEST(background_write) {
    begin(background_writer);
    finish();
}

static void change_settings(void) {
    struct termios settings;
    MUST(tcgetattr(0, &settings));
    say("tcgetattr works");
    MUST(tcsetattr(0, TCSANOW, &settings));
    say("tcsetattr works");
}

static void take_the_foreground(void) {
    MUST(tcsetpgrp(0, getpgrp()));
    say("tcsetpgrp works");
}

static void take_it_blocked(void) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGTTOU);
    sigprocmask(SIG_BLOCK, &set, NULL);
    take_the_foreground();
    sigpending(&set);
    say("SIGTTOU is pending: %d", sigismember(&set, SIGTTOU));
}

static void background_changes(void) {
    pid_t child = in_background(change_settings);
    say("%s", change_of(child));
    kill(-child, SIGKILL);
    say("%s", outcome(child));
    child = in_background(take_the_foreground);
    say("%s", change_of(child));
    kill(-child, SIGKILL);
    say("%s", outcome(child));
    // This is how a shell puts itself or a job in the foreground.
    say("%s", outcome(in_background(take_it_blocked)));
}

TEST(background_settings) {
    begin(background_changes);
    finish();
}

static pid_t first_parent;

static void read_as_orphan(void) {
    CHECK(SOON(getppid() != first_parent));
    say("%s", read_line());
    give(reported);
}

static void leader_with_an_orphan(void) {
    reported = gate();
    pid_t parent = fork();
    if (parent == 0) {
        first_parent = getpid();
        in_background(read_as_orphan);
        _exit(0);
    }
    outcome(parent);
    await(reported);
}

TEST(background_read_of_an_orphan) {
    // Its parent has ended. Nobody could continue it, so nothing may stop it.
    begin(leader_with_an_orphan);
    finish();
}

static void watch_size(void) {
    on(SIGWINCH, count_signal);
    for (int i = 0; i < 3; i++) {
        struct winsize size;
        char byte;
        MUST(ioctl(0, TIOCGWINSZ, &size));
        say("%d rows, %d columns, SIGWINCH %d", size.ws_row, size.ws_col, seen[SIGWINCH]);
        say("ready");
        if (i < 2) SHOW(read(0, &byte, 1));
    }
}

TEST(window_size_changes) {
    begin(watch_size);
    for (int i = 0; i < 2; i++) {
        expect("ready\r\n");
        until_asleep(session.pid);
        struct winsize size = {30 + i, 100, 0, 0};
        MUST(ioctl(session.master, TIOCSWINSZ, &size));
        // The same size again is no change.
        MUST(ioctl(session.master, TIOCSWINSZ, &size));
    }
    finish();
}
