// Named pipes: who waits for whom when they are opened, and when a reader sees the end.
// What happens to the data is in pipes.c.
#include "events.h"
#include <sys/time.h>

static void show_read(int fd, size_t size) {
    char text[100];
    ssize_t got = read(fd, text, size);
    if (got == -1) say("read(%zu) = %s", size, error_name(errno));
    else say("read(%zu) = %zd <%.*s>", size, got, (int)got, text);
}

// Opens the fifo and only says whether that worked, because the numbers of files say nothing.
static int show_open(const char *how, int flags) {
    int fd = open("fifo", flags, 0644);
    say("open for %s: %s", how, fd == -1 ? error_name(errno) : "done");
    return fd;
}

TEST(make) {
    SHOW(mkfifo("fifo", 0666));
    SHOW(mkfifo("fifo", 0666));
    struct stat stat;
    SHOW(lstat("fifo", &stat));
    say("a fifo: %d, permissions %o, size %d", S_ISFIFO(stat.st_mode), stat.st_mode & 07777, (int)stat.st_size);
    SHOW(mknod("other", S_IFIFO | 0600, 0));
    SHOW(mkfifo("no/fifo", 0600));
    DIR *folder = MUST(opendir("."));
    int found = 0;
    for (struct dirent *entry; (entry = readdir(folder));) found += entry->d_type == DT_FIFO;
    closedir(folder);
    say("%d fifos in the folder", found);
    SHOW(unlink("fifo"));
    SHOW(unlink("other"));
}

TEST(both_ways) {
    // Linux allows this without anybody else. Some programs use it to never see the end.
    MUST(mkfifo("fifo", 0600));
    int fd = show_open("both", O_RDWR | O_NONBLOCK);
    show_read(fd, 50);
    SHOW(write(fd, "to myself", 9));
    say("%s", state(fd));
    show_read(fd, 50);
    SHOW(lseek(fd, 0, SEEK_SET));
    close(fd);
    unlink("fifo");
}

TEST(open_without_waiting) {
    MUST(mkfifo("fifo", 0600));
    show_open("writing", O_WRONLY | O_NONBLOCK);
    // What a shell does for `echo x > fifo`.
    show_open("writing as a shell does", O_WRONLY | O_CREAT | O_TRUNC | O_NONBLOCK);
    show_open("a new file", O_WRONLY | O_CREAT | O_EXCL | O_NONBLOCK);
    int reader = show_open("reading", O_RDONLY | O_NONBLOCK);
    int writer = show_open("writing", O_WRONLY | O_NONBLOCK);
    SHOW(write(writer, "hello", 5));
    show_read(reader, 50);
    show_read(reader, 50);
    close(writer);
    close(reader);
    unlink("fifo");
}

TEST(before_and_after_a_writer) {
    MUST(mkfifo("fifo", 0600));
    int reader = show_open("reading", O_RDONLY | O_NONBLOCK);
    // Nobody has opened it for writing yet: a read finds the end, but poll does not say so.
    show_read(reader, 50);
    say("%s", state(reader));
    int writer = show_open("writing", O_WRONLY);
    show_read(reader, 50);
    say("%s, %s", state(reader), state(writer));
    SHOW(write(writer, "one", 3));
    close(writer);
    say("%s", state(reader));
    show_read(reader, 50);
    say("%s", state(reader));
    show_read(reader, 50);
    // The same reader sees the next writer.
    writer = show_open("writing", O_WRONLY);
    say("%s", state(reader));
    show_read(reader, 50);
    SHOW(write(writer, "two", 3));
    show_read(reader, 50);
    close(reader);
    say("%s", state(writer));
    close(writer);
    unlink("fifo");
}

TEST(reader_waits_for_a_writer) {
    MUST(mkfifo("fifo", 0600));
    Gate ready = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        give(ready);
        int reader = show_open("reading", O_RDONLY);
        show_read(reader, 50);
        show_read(reader, 50);
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("now a writer comes");
    int writer = MUST(open("fifo", O_WRONLY));
    // The reader has said its line before it gets the text.
    MUST(write(writer, "hello", 5));
    close(writer);
    say("%s", outcome(child));
    close_gate(ready);
    unlink("fifo");
}

TEST(writer_waits_for_a_reader) {
    MUST(mkfifo("fifo", 0600));
    Gate ready = gate(), go = gate();
    pid_t child = MUST(fork());
    if (child == 0) {
        give(ready);
        int writer = show_open("writing", O_WRONLY);
        give(ready);
        await(go);
        MUST(write(writer, "hello", 5));
        _exit(0);
    }
    await(ready);
    until_asleep(child);
    say("now a reader comes");
    int reader = MUST(open("fifo", O_RDONLY));
    await(ready);
    give(go);
    show_read(reader, 50);
    show_read(reader, 50);
    close(reader);
    say("%s", outcome(child));
    close_gate(ready), close_gate(go);
    unlink("fifo");
}

TEST(both_waiters_meet) {
    // Two programs that open two fifos in the same order, as a request and its answer.
    MUST(mkfifo("question", 0600));
    MUST(mkfifo("answer", 0600));
    pid_t child = MUST(fork());
    if (child == 0) {
        int from = MUST(open("question", O_RDONLY)), to = MUST(open("answer", O_WRONLY));
        char text[50];
        for (ssize_t got; (got = read(from, text, sizeof text)) > 0;) {
            for (int i = 0; i < got; i++) if (text[i] >= 'a') text[i] -= 'a' - 'A';
            MUST(write(to, text, got));
        }
        _exit(0);
    }
    int to = MUST(open("question", O_WRONLY)), from = MUST(open("answer", O_RDONLY));
    MUST(write(to, "first", 5));
    show_read(from, 50);
    MUST(write(to, "second", 6));
    show_read(from, 50);
    close(to);
    show_read(from, 50);
    close(from);
    say("%s", outcome(child));
    unlink("question"), unlink("answer");
}

static volatile sig_atomic_t signals;

static void count_signal(int) {
    signals++;
}

TEST(open_is_interrupted) {
    MUST(mkfifo("fifo", 0600));
    struct sigaction action = {.sa_handler = count_signal};
    MUST(sigaction(SIGUSR1, &action, NULL));
    signals = 0;
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        for (;;) {
            until_asleep(parent);
            kill(parent, SIGUSR1);
            sleep_ms(20);
        }
    }
    show_open("reading", O_RDONLY);
    show_open("writing", O_WRONLY);
    kill(child, SIGKILL);
    say("%s, signals: %d", outcome(child), signals > 0);
    signal(SIGUSR1, SIG_DFL);
    // Nobody is left who counts as a reader.
    show_open("writing", O_WRONLY | O_NONBLOCK);
    unlink("fifo");
}

TEST(unlinked) {
    MUST(mkfifo("fifo", 0600));
    int reader = MUST(open("fifo", O_RDONLY | O_NONBLOCK)), writer = MUST(open("fifo", O_WRONLY));
    SHOW(unlink("fifo"));
    SHOW(write(writer, "still here", 10));
    show_read(reader, 50);
    // A new one with the same name is another pipe.
    MUST(mkfifo("fifo", 0600));
    show_open("writing", O_WRONLY | O_NONBLOCK);
    close(writer);
    close(reader);
    unlink("fifo");
}

TEST(nothing_is_kept) {
    // The data lives as long as somebody has the fifo open, not as long as its name.
    MUST(mkfifo("fifo", 0600));
    int fd = MUST(open("fifo", O_RDWR));
    MUST(write(fd, "lost", 4));
    int second = MUST(open("fifo", O_RDONLY | O_NONBLOCK));
    close(fd);
    int bytes = -1;
    MUST(ioctl(second, FIONREAD, &bytes));
    say("%d bytes while one is open", bytes);
    close(second);
    fd = MUST(open("fifo", O_RDWR));
    MUST(ioctl(fd, FIONREAD, &bytes));
    say("%d bytes after all were closed", bytes);
    close(fd);
    unlink("fifo");
}

TEST(opened_through_a_descriptor) {
    // O_PATH gives a handle that does not count as a reader. The open through it does.
    MUST(mkfifo("fifo", 0600));
    int handle = MUST(open("fifo", O_PATH));
    SHOW(read(handle, NULL, 0));
    show_open("writing", O_WRONLY | O_NONBLOCK);
    char path[64];
    snprintf(path, sizeof path, "/proc/self/fd/%d", handle);
    int reader = MUST(open(path, O_RDONLY | O_NONBLOCK));
    int writer = show_open("writing", O_WRONLY | O_NONBLOCK);
    SHOW(write(writer, "found", 5));
    show_read(reader, 50);
    close(reader), close(writer), close(handle);
    unlink("fifo");
}

TEST(restarted_open_meets_short_writers) {
    // A reader with SA_RESTART interrupted often by a timer still meets every short writer
    // and receives all bytes without hanging or seeing an empty pipe.
    enum { WRITERS = 200 };
    char name[32];
    for (int i = 0; i < WRITERS; i++) {
        snprintf(name, sizeof name, "f%d", i);
        MUST(mkfifo(name, 0600));
    }
    struct sigaction action = {.sa_handler = count_signal, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGALRM, &action, NULL));
    signals = 0;
    pid_t child = MUST(fork());
    if (child == 0) {
        for (int i = 0; i < WRITERS; i++) {
            snprintf(name, sizeof name, "f%d", i);
            int writer = MUST(open(name, O_WRONLY));
            MUST(write(writer, "hello\n", 6) == 6 ? 0 : -1);
            close(writer);
        }
        _exit(0);
    }
    struct itimerval every = {.it_interval = {0, 500}, .it_value = {0, 500}};
    MUST(setitimer(ITIMER_REAL, &every, NULL));
    int complete = 0;
    for (int i = 0; i < WRITERS; i++) {
        snprintf(name, sizeof name, "f%d", i);
        int reader = MUST(open(name, O_RDONLY));
        char text[16];
        size_t total = 0;
        for (;;) {
            ssize_t got = read(reader, text + total, sizeof text - total);
            MUST(got >= 0 ? 0 : -1);
            if (got == 0) break;
            total += (size_t)got;
        }
        close(reader);
        if (total == 6 && memcmp(text, "hello\n", 6) == 0) complete++;
    }
    struct itimerval off = {{0, 0}, {0, 0}};
    MUST(setitimer(ITIMER_REAL, &off, NULL));
    signal(SIGALRM, SIG_DFL);
    say("%d of %d complete, %s, signals: %d", complete, WRITERS, outcome(child), signals > 0);
    for (int i = 0; i < WRITERS; i++) {
        snprintf(name, sizeof name, "f%d", i);
        unlink(name);
    }
}
