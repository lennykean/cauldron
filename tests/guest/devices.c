// The files in /dev, random numbers, and what `ioctl` says about files that are not terminals.
#include "tools.h"
#include <linux/fs.h>
#include <sys/random.h>
#include <sys/sysmacros.h>
#include <termios.h>

static char large[100000];

static bool all_are(const char *data, size_t length, char wanted) {
    for (size_t i = 0; i < length; i++) if (data[i] != wanted) return false;
    return true;
}

TEST(null) {
    char text[4];
    int fd = MUST(open("/dev/null", O_RDWR));
    SHOW(write(fd, large, sizeof large));
    SHOW(read(fd, text, 1));
    SHOW(lseek(fd, 100, SEEK_SET));
    SHOW(ftruncate(fd, 0));
    SHOW(fsync(fd));
    close(fd);
    SHOW(opens("/dev/null", O_WRONLY | O_CREAT | O_TRUNC));
    SHOW(opens("/dev/null", O_WRONLY | O_APPEND));
}

TEST(zero) {
    char *memory;
    int fd = MUST(open("/dev/zero", O_RDWR));
    memset(large, 'x', sizeof large);
    SHOW(read(fd, large, sizeof large));
    say("all are zero: %d", all_are(large, sizeof large, 0));
    SHOW(write(fd, large, sizeof large));
    // How programs got memory before there was MAP_ANONYMOUS.
    memory = MUST(mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0));
    close(fd);
    say("mapped, all are zero: %d", all_are(memory, 8192, 0));
    memory[5000] = 1;
    munmap(memory, 8192);
}

TEST(full) {
    char text[4] = "abc";
    int fd = MUST(open("/dev/full", O_RDWR));
    SHOW(write(fd, "x", 1));
    SHOW(read(fd, text, 4));
    say("%s", visible(text, 4));
    close(fd);
}

static void try_random(const char *path) {
    static unsigned char first[5000], second[5000];
    int counts[256] = {0}, most = 0;
    int fd = MUST(open(path, O_RDONLY));
    say("%s: %s %s", path, result(read(fd, first, sizeof first)), result(read(fd, second, sizeof second)));
    for (int i = 0; i < COUNT(first); i++) counts[first[i]]++;
    for (int i = 0; i < 256; i++) if (counts[i] > most) most = counts[i];
    // 5000 bytes have each value about 20 times.
    say("another one each time: %d, all kinds of numbers: %d", memcmp(first, second, sizeof first) != 0, most < 60);
    close(fd);
}

TEST(random) {
    try_random("/dev/urandom");
    try_random("/dev/random");
    int fd = MUST(open("/dev/urandom", O_WRONLY));
    SHOW(write(fd, "more chance", 11));
    close(fd);
    // The C library's way to the same numbers. See system.c for getrandom.
    unsigned char bytes[257];
    SHOW(getentropy(bytes, 256));
    SHOW(getentropy(bytes, 257));
}

TEST(kinds) {
    static const char *const names[] = {"null", "zero", "full", "random", "urandom", "tty"};
    for (int i = 0; i < COUNT(names); i++) {
        char path[32];
        struct stat st;
        snprintf(path, sizeof path, "/dev/%s", names[i]);
        MUST(stat(path, &st));
        say("%s: %o, number %d:%d, size %ld", names[i], st.st_mode, major(st.st_rdev), minor(st.st_rdev), (long)st.st_size);
    }
}

static int compare_names(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}

TEST(list) {
    char *names[50], line[512];
    int count = 0, length = 0;
    DIR *list = opendir("/dev");
    for (struct dirent *entry; (entry = readdir(list)) && count < COUNT(names);) {
        if (entry->d_name[0] != '.') names[count++] = strdup(entry->d_name);
    }
    closedir(list);
    qsort(names, count, sizeof *names, compare_names);
    for (int i = 0; i < count; i++) {
        length += snprintf(line + length, sizeof line - length, " %s", names[i]);
        free(names[i]);
    }
    say("%s", line + 1);
}

static void show_isatty(const char *what, int fd) {
    errno = 0;
    int is = isatty(fd);
    say("%s is a terminal: %d %s", what, is, error_name(errno));
}

// This container has no terminal. `ssh`, `sudo` and others look for one to ask a person.
TEST(no_terminal) {
    SHOW(access("/dev/tty", F_OK));
    SHOW(open("/dev/tty", O_RDWR));
    SHOW(access("/dev/console", F_OK));
    show_isatty("stdin", 0);
    show_isatty("stdout", 1);
    SHOW(tcgetpgrp(1));
}

TEST(new_terminals) {
    char target[32] = "";
    MUST(readlink("/dev/ptmx", target, sizeof target - 1));
    say("/dev/ptmx is a link to %s", target);
    struct stat st;
    MUST(stat("/dev/pts", &st));
    say("/dev/pts: %o", st.st_mode);
    int fd = MUST(open("/dev/ptmx", O_RDWR | O_NOCTTY));
    SHOW(isatty(fd));
    close(fd);
}

// The C library asks this for each stream, to decide whether it writes line by line.
TEST(not_a_terminal) {
    struct termios settings;
    struct winsize size;
    int ends[2];
    MUST(pipe(ends));
    int file = MUST(open("file", O_RDWR | O_CREAT, 0644)), null = MUST(open("/dev/null", O_RDWR)), folder = MUST(open(".", O_RDONLY));
    SHOW(ioctl(file, TIOCGWINSZ, &size));
    SHOW(ioctl(null, TIOCGWINSZ, &size));
    SHOW(ioctl(folder, TIOCGWINSZ, &size));
    SHOW(ioctl(ends[0], TIOCGWINSZ, &size));
    SHOW(tcgetattr(file, &settings));
    SHOW(tcsetattr(null, TCSANOW, &settings));
    SHOW(tcgetattr(999, &settings));
    close(ends[0]);
    close(ends[1]);
    close(file);
    close(null);
    close(folder);
    unlink("file");
}

TEST(ioctl_on_files) {
    int left = -1, on = 1, off = 0;
    uint64_t size = 0;
    write_file("file", "0123456789");
    int fd = MUST(open("file", O_RDWR)), other = MUST(open("other", O_RDWR | O_CREAT | O_TRUNC, 0644));
    lseek(fd, 3, SEEK_SET);
    SHOW(ioctl(fd, FIONREAD, &left));
    say("left %d", left);
    SHOW(ioctl(fd, FIONBIO, &on));
    say("O_NONBLOCK: %d", (fcntl(fd, F_GETFL) & O_NONBLOCK) != 0);
    SHOW(ioctl(fd, FIONBIO, &off));
    say("O_NONBLOCK: %d", (fcntl(fd, F_GETFL) & O_NONBLOCK) != 0);
    SHOW(ioctl(fd, FIOCLEX));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(ioctl(fd, FIONCLEX));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(ioctl(fd, 0x12345678, &on));
    SHOW(ioctl(fd, BLKGETSIZE64, &size));
    SHOW(ioctl(999, FIONREAD, &left));
    SHOW(ioctl(fd, FIONREAD, (void *)-4096L));
    // `cp` tries this first. If it does not work, nothing may have happened.
    bool copied = ioctl(other, FICLONE, fd) == 0;
    say("a copy without copying works or does nothing: %d", size_of("other") == (copied ? 10 : 0));
    close(fd);
    close(other);
    unlink("file");
    unlink("other");
}
