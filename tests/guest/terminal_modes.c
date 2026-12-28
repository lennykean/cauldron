// What a terminal does with what is typed and printed: echo, lines, keys for editing, and
// raw mode, which bash, vim and everything with a full screen use.
#include "terminal.h"

TEST(typing) {
    Pty pty = open_pty();
    type(pty, "hello\n");
    // The Enter key sends \r.
    type(pty, "hello\r");
    type(pty, "\n");
    close_pty(pty);
}

TEST(lines) {
    // Nothing can be read before the line is complete. Then each read returns one line.
    Pty pty = open_pty();
    char buffer[100];
    int count = -1;
    MUST(write(pty.master, "unfinished", 10));
    say("%s", state(pty.slave));
    MUST(ioctl(pty.slave, FIONREAD, &count));
    say("%d to read", count);
    MUST(write(pty.master, " line\nnext\nlast", 15));
    // Everything is there when the echo is.
    CHECK(SOON(state(pty.slave) && !ioctl(pty.slave, FIONREAD, &count) && count == 21));
    say("%s, %d to read", state(pty.slave), count);
    say("%s", quote(buffer, read(pty.slave, buffer, 4)));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    set_nonblocking(pty.slave, true);
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    set_nonblocking(pty.slave, false);
    close_pty(pty);
}

TEST(waiting_for_a_line) {
    Pty pty = open_pty();
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        char buffer[100];
        give(ready);
        ssize_t got = read(pty.slave, buffer, sizeof buffer);
        say("%s", quote(buffer, got));
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    MUST(write(pty.master, "no", 2));
    state(pty.slave);
    until_asleep(child);
    say("typing the rest");
    MUST(write(pty.master, "w\n", 2));
    say("%s", outcome(child));
    close_gate(ready);
    close_pty(pty);
}

TEST(erase) {
    Pty pty = open_pty();
    type(pty, "abc\x7f\x7f" "d\n");
    type(pty, "\x7f\n");
    // A control character takes two places.
    type(pty, "a\x01\x7f" "b\n");
    // Other programs than the terminal choose the key: stty erase ^H
    struct termios settings;
    MUST(tcgetattr(pty.slave, &settings));
    settings.c_cc[VERASE] = 8;
    MUST(tcsetattr(pty.slave, TCSANOW, &settings));
    type(pty, "abc\b\x7f\n");
    close_pty(pty);
}

TEST(erase_words_and_lines) {
    Pty pty = open_pty();
    type(pty, "one two\x17three\n");
    type(pty, "one two  \x17three\n");
    type(pty, "wrong\x15right\n");
    // Shows the line again.
    type(pty, "ab\x12" "c\n");
    close_pty(pty);
}

TEST(erase_utf8) {
    Pty pty = open_pty();
    TURN(pty.slave, c_iflag, 0, IUTF8);
    type(pty, "x\xc3\xa4\x7fy\n");
    type(pty, "x\xe2\x82\xac\x7fy\n");
    TURN(pty.slave, c_iflag, IUTF8, 0);
    type(pty, "x\xc3\xa4\x7fy\n");
    close_pty(pty);
}

TEST(literal_next) {
    // ^V takes away the meaning of the next key.
    Pty pty = open_pty();
    type(pty, "a\x16\x03" "b\n");
    type(pty, "a\x16\x7f\x16\x04" "b\n");
    // These keys only work with IEXTEN.
    TURN(pty.slave, c_lflag, IEXTEN, 0);
    type(pty, "one two\x17\x16" "b\n");
    close_pty(pty);
}

TEST(end_of_file) {
    Pty pty = open_pty();
    type(pty, "\x04");
    type(pty, "more\n");
    type(pty, "ab\x04");
    type(pty, "ab\x04\x04");
    type(pty, "a\nb\n\x04" "c\n");
    close_pty(pty);
}

TEST(other_ends_of_lines) {
    Pty pty = open_pty();
    struct termios settings;
    MUST(tcgetattr(pty.slave, &settings));
    settings.c_cc[VEOL] = ';';
    MUST(tcsetattr(pty.slave, TCSANOW, &settings));
    type(pty, "one;two\n");
    close_pty(pty);
}

TEST(echo) {
    Pty pty = open_pty();
    type(pty, "\x01\x1b[A\t.\n");
    say("ECHO off, as for a password:");
    TURN(pty.slave, c_lflag, ECHO, 0);
    type(pty, "secret\n");
    say("with ECHONL:");
    TURN(pty.slave, c_lflag, 0, ECHONL);
    type(pty, "secret\n");
    say("without ECHOCTL:");
    TURN(pty.slave, c_lflag, ECHOCTL | ECHONL, ECHO);
    type(pty, "\x01\x1b[A\n");
    say("without ECHOE and ECHOK:");
    TURN(pty.slave, c_lflag, ECHOE | ECHOK | ECHOKE, 0);
    type(pty, "ab\x7f" "c\n");
    close_pty(pty);
}

TEST(output) {
    Pty pty = open_pty();
    MUST(write(pty.slave, "one\ntwo\r\n\tthree\n", 16));
    say("%s", arrived(pty.master));
    say("without ONLCR:");
    TURN(pty.slave, c_oflag, ONLCR, 0);
    MUST(write(pty.slave, "one\ntwo\r\n", 9));
    say("%s", arrived(pty.master));
    say("ONLCR without OPOST:");
    TURN(pty.slave, c_oflag, OPOST, ONLCR);
    MUST(write(pty.slave, "one\ntwo\r\n", 9));
    say("%s", arrived(pty.master));
    say("with tabs as spaces:");
    TURN(pty.slave, c_oflag, 0, OPOST | TAB3);
    MUST(write(pty.slave, "\tone\ttwo\n", 9));
    say("%s", arrived(pty.master));
    close_pty(pty);
}

TEST(input_flags) {
    Pty pty = open_pty();
    say("without ICRNL:");
    TURN(pty.slave, c_iflag, ICRNL, 0);
    type(pty, "a\rb\n");
    say("with IGNCR:");
    TURN(pty.slave, c_iflag, 0, IGNCR);
    type(pty, "a\rb\n");
    say("with ICRNL again:");
    TURN(pty.slave, c_iflag, IGNCR, ICRNL);
    type(pty, "a\rb\n");
    close_pty(pty);
}

TEST(raw) {
    Pty pty = open_pty();
    make_raw(pty.slave);
    type(pty, "ab");
    type(pty, "\r\n\x03\x04\x1a\x7f\x15\x16\x11\x13\xc3\xa4");
    // All bytes pass in both directions.
    char all[256], buffer[256];
    for (int i = 0; i < 256; i++) all[i] = i;
    MUST(write(pty.master, all, 256));
    ssize_t got = 0;
    while (got < 256) got += read(pty.slave, buffer + got, sizeof buffer - got);
    say("%zd bytes, right: %d", got, !memcmp(all, buffer, 256));
    MUST(write(pty.slave, all, 256));
    for (got = 0; got < 256;) got += read(pty.master, buffer + got, sizeof buffer - got);
    say("%zd bytes, right: %d", got, !memcmp(all, buffer, 256));
    close_pty(pty);
}

// Sets raw mode with these two numbers.
static void set_minimum(Pty pty, int minimum, int tenths) {
    struct termios settings;
    MUST(tcgetattr(pty.slave, &settings));
    cfmakeraw(&settings);
    settings.c_cc[VMIN] = minimum;
    settings.c_cc[VTIME] = tenths;
    MUST(tcsetattr(pty.slave, TCSANOW, &settings));
}

TEST(no_minimum) {
    // MIN 0, TIME 0: read never waits.
    Pty pty = open_pty();
    char buffer[10];
    set_minimum(pty, 0, 0);
    say("%s", state(pty.slave));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    MUST(write(pty.master, "abc", 3));
    say("%s", state(pty.slave));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    close_pty(pty);
}

TEST(only_time) {
    // MIN 0, TIME 2: read waits for at most 0.2 seconds.
    Pty pty = open_pty();
    char buffer[10];
    set_minimum(pty, 0, 2);
    ssize_t got;
    const char *took = WAIT_IN_TICKS(200, got = read(pty.slave, buffer, sizeof buffer));
    say("%s, %s", quote(buffer, got), took);
    MUST(write(pty.master, "abc", 3));
    say("%s", state(pty.slave));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    close_pty(pty);
}

TEST(minimum) {
    // MIN 5, TIME 0: read waits for five bytes, or as many as fit.
    Pty pty = open_pty();
    char buffer[10];
    set_minimum(pty, 5, 0);
    MUST(write(pty.master, "abc", 3));
    say("after 3 bytes: %s", state(pty.slave));
    say("2 fit: %s", quote(buffer, read(pty.slave, buffer, 2)));
    pid_t child = fork();
    if (child == 0) {
        ssize_t got = read(pty.slave, buffer, sizeof buffer);
        say("%s", quote(buffer, got));
        _exit(0);
    }
    MUST(write(pty.master, "de", 2));
    state(pty.slave);
    until_asleep(child);
    say("two more");
    MUST(write(pty.master, "fg", 2));
    say("%s", outcome(child));
    close_pty(pty);
}

TEST(minimum_and_time) {
    // MIN 5, TIME 2: the time only starts to run after the first byte.
    Pty pty = open_pty();
    char buffer[10];
    set_minimum(pty, 5, 2);
    ssize_t got;
    const char *took = WAIT_IN_TICKS(200, {
        MUST(write(pty.master, "abc", 3));
        got = read(pty.slave, buffer, sizeof buffer);
    });
    say("%s, %s", quote(buffer, got), took);
    MUST(write(pty.master, "abcdef", 6));
    say("%s", state(pty.slave));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    close_pty(pty);
}

TEST(typed_too_early) {
    // Text that is typed while a command runs, before the shell turns on its own editing.
    Pty pty = open_pty();
    char buffer[100];
    struct termios lines, raw;
    MUST(tcgetattr(pty.slave, &lines));
    raw = lines;
    raw.c_lflag &= ~(ICANON | ECHO);
    MUST(write(pty.master, "ls", 2));
    say("%s", state(pty.slave));
    MUST(tcsetattr(pty.slave, TCSADRAIN, &raw));
    say("%s", state(pty.slave));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    // And the other way round. What was there counts as a line.
    MUST(write(pty.master, "cat", 3));
    say("%s", state(pty.slave));
    MUST(tcsetattr(pty.slave, TCSADRAIN, &lines));
    say("%s", state(pty.slave));
    MUST(write(pty.master, " file\n", 6));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    say("%s", quote(buffer, read(pty.slave, buffer, sizeof buffer)));
    close_pty(pty);
}

TEST(flush) {
    Pty pty = open_pty();
    struct termios settings;
    MUST(tcgetattr(pty.slave, &settings));
    MUST(write(pty.master, "old\n", 4));
    say("%s", state(pty.slave));
    SHOW(tcflush(pty.slave, TCIFLUSH));
    say("%s", state(pty.slave));
    type(pty, "new\n");
    MUST(write(pty.master, "old\nold", 7));
    say("%s", state(pty.slave));
    // getpass does this, so that nothing typed before the question counts.
    SHOW(tcsetattr(pty.slave, TCSAFLUSH, &settings));
    say("%s", state(pty.slave));
    type(pty, "new\n");
    SHOW(tcflush(pty.slave, TCIOFLUSH));
    SHOW(tcflush(pty.slave, 99));
    close_pty(pty);
}

TEST(stopped_output) {
    Pty pty = open_pty();
    set_nonblocking(pty.slave, true);
    MUST(write(pty.master, "\x13", 1));
    say("after ^S: %s", state(pty.slave));
    SHOW(write(pty.slave, "hello", 5));
    MUST(write(pty.master, "\x11", 1));
    say("after ^Q: %s", state(pty.slave));
    SHOW(write(pty.slave, "hello", 5));
    say("%s", arrived(pty.master));
    SHOW(tcflow(pty.slave, TCOOFF));
    SHOW(write(pty.slave, "hello", 5));
    SHOW(tcflow(pty.slave, TCOON));
    SHOW(write(pty.slave, "hello", 5));
    say("%s", arrived(pty.master));
    // stty -ixon gives the two keys back to programs.
    TURN(pty.slave, c_iflag, IXON, 0);
    type(pty, "\x13\x11\n");
    close_pty(pty);
}

TEST(stopped_writer) {
    Pty pty = open_pty();
    MUST(write(pty.master, "\x13", 1));
    say("after ^S: %s", state(pty.slave));
    Gate ready = gate();
    pid_t child = fork();
    if (child == 0) {
        give(ready);
        MUST(write(pty.slave, "finally\n", 8));
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("nothing arrives: %s", arrived(pty.master));
    MUST(write(pty.master, "\x11", 1));
    say("%s", outcome(child));
    say("%s", arrived(pty.master));
    close_gate(ready);
    close_pty(pty);
}

TEST(long_line) {
    // A line has at most 4095 characters and its end. More are lost.
    Pty pty = open_pty();
    TURN(pty.slave, c_lflag, ECHO, 0);
    static char line[5001], buffer[8192];
    memset(line, 'x', 5000);
    line[5000] = '\n';
    MUST(write(pty.master, line, 5001));
    ssize_t got = read(pty.slave, buffer, sizeof buffer);
    say("%zd bytes, the last one is %s", got, quote(buffer + got - 1, 1));
    type(pty, "next\n");
    close_pty(pty);
}
