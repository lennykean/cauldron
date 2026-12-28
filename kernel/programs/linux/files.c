// Open files: positions, sizes, flags, pipes and waiting.
#include "common.h"

#define SHOW(call) printf("%s = %s\n", #call, result(call))

static char data[100000];

static const char *events(int found) {
    static char text[64];
    snprintf(text, sizeof text, "%s%s%s%s%s", found & POLLIN ? " IN" : "", found & POLLOUT ? " OUT" : "",
        found & POLLERR ? " ERR" : "", found & POLLHUP ? " HUP" : "", found & POLLNVAL ? " NVAL" : "");
    return text;
}

static void show_poll(const char *what, int fd, int wanted, int timeout) {
    struct pollfd item = {.fd = fd, .events = wanted};
    int count = poll(&item, 1, timeout);
    printf("poll %s: %s,%s\n", what, result(count), events(item.revents));
}

static long long elapsed(const struct timespec *from) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (now.tv_sec - from->tv_sec) * 1000LL + (now.tv_nsec - from->tv_nsec) / 1000000;
}

int main(void) {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    char text[64] = {0};
    struct stat st;
    for (size_t i = 0; i < sizeof data; i++) data[i] = 'a' + i % 26;

    puts("-- positions");
    int fd = open("f", O_CREAT | O_RDWR | O_TRUNC, 0644);
    SHOW(write(fd, "0123456789", 10));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(lseek(fd, -3, SEEK_END));
    SHOW(read(fd, text, 10));
    printf("%.3s\n", text);
    SHOW(lseek(fd, -1, SEEK_SET));
    SHOW(lseek(fd, 0, 7));
    SHOW(lseek(fd, 100, SEEK_SET));
    SHOW(read(fd, text, 10));
    SHOW(write(fd, "x", 1));
    fstat(fd, &st);
    printf("size %ld\n", (long)st.st_size);
    SHOW(pread(fd, text, 4, 98));
    printf("%d %d %c\n", text[0], text[1], text[2]);
    SHOW(pread(fd, text, 4, -1));
    SHOW(pread(fd, text, 4, 1000));
    SHOW(pwrite(fd, "AB", 2, 0));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(pread(fd, text, 4, 0));
    printf("%.4s\n", text);
    SHOW(write(fd, "", 0));
    SHOW(read(fd, text, 0));

    puts("-- sizes");
    SHOW(ftruncate(fd, 5));
    SHOW(lseek(fd, 0, SEEK_END));
    SHOW(ftruncate(fd, 8));
    SHOW(pread(fd, text, 10, 0));
    printf("%d %d %d\n", text[4], text[5], text[7]);
    SHOW(ftruncate(fd, -1));
    SHOW(truncate("f", 2));
    SHOW(lseek(fd, 0, SEEK_END));
    int reader = open("f", O_RDONLY);
    SHOW(ftruncate(reader, 0));
    SHOW(write(reader, "x", 1));
    int writer = open("f", O_WRONLY);
    SHOW(read(writer, text, 1));
    SHOW(ftruncate(99, 0));

    puts("-- two numbers of one file, and two openings of one file");
    int copy = dup(fd);
    lseek(fd, 1, SEEK_SET);
    SHOW(lseek(copy, 0, SEEK_CUR));
    SHOW(lseek(reader, 0, SEEK_CUR));
    SHOW(fcntl(copy, F_GETFL) & (O_ACCMODE | O_APPEND | O_NONBLOCK));
    SHOW(fcntl(fd, F_SETFL, O_APPEND | O_NONBLOCK | O_WRONLY));
    SHOW(fcntl(copy, F_GETFL) & (O_ACCMODE | O_APPEND | O_NONBLOCK));
    lseek(fd, 0, SEEK_SET);
    SHOW(write(fd, "end", 3));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(fcntl(fd, F_SETFD, FD_CLOEXEC));
    SHOW(fcntl(fd, F_GETFD));
    SHOW(fcntl(copy, F_GETFD));
    int high = fcntl(fd, F_DUPFD, 40);
    printf("F_DUPFD %d, F_DUPFD_CLOEXEC %d\n", high, fcntl(fd, F_DUPFD_CLOEXEC, 40));
    SHOW(fcntl(fd, F_DUPFD, -1));
    SHOW(fcntl(41, F_GETFD));
    SHOW(fcntl(99, F_GETFD));
    SHOW(fcntl(fd, 12345));
    SHOW(dup2(fd, fd));
    SHOW(dup2(99, 5));
    SHOW(dup2(fd, -1));
    SHOW(dup3(fd, fd, 0));
    SHOW(dup(99));
    SHOW(fsync(fd));
    SHOW(fsync(99));

    puts("-- a removed file goes on until it is closed");
    SHOW(unlink("f"));
    fstat(fd, &st);
    printf("links %d, size %ld\n", (int)st.st_nlink, (long)st.st_size);
    SHOW(write(fd, "more", 4));
    SHOW(open("f", O_RDONLY));

    puts("-- a large file with a hole");
    fd = open("large", O_CREAT | O_RDWR, 0600);
    SHOW(pwrite(fd, data, sizeof data, 1000000));
    fstat(fd, &st);
    printf("size %ld, has a hole %d\n", (long)st.st_size, st.st_blocks * 512 < st.st_size);
    SHOW(pread(fd, text, 5, 999998));
    printf("%d %d %c\n", text[0], text[1], text[2]);
    unlink("large");

    puts("-- directories as files");
    mkdir("d", 0755);
    close(open("d/one", O_CREAT | O_WRONLY, 0644));
    int dir = open("d", O_RDONLY);
    SHOW(read(dir, text, 1));
    SHOW(open("d", O_RDWR));
    SHOW(pread(dir, text, 1, 0));
    SHOW(ftruncate(dir, 0));
    DIR *list = fdopendir(dir);
    int seen = 0;
    while (readdir(list)) seen++;
    rewinddir(list);
    int again = 0;
    while (readdir(list)) again++;
    printf("entries %d, again %d\n", seen, again);
    closedir(list);

    // Removing files while reading the directory must not skip any.
    for (int i = 0; i < 500; i++) {
        snprintf(text, sizeof text, "d/file-%d", i);
        close(open(text, O_CREAT | O_WRONLY, 0644));
    }
    list = opendir("d");
    int removed = 0;
    for (struct dirent *entry; (entry = readdir(list));) {
        snprintf(text, sizeof text, "d/%.40s", entry->d_name);
        if (entry->d_name[0] != '.') removed += !unlink(text);
    }
    closedir(list);
    printf("removed %d, then rmdir: %s\n", removed, result(rmdir("d")));

    puts("-- pipes");
    int ends[2];
    SHOW(pipe(ends));
    SHOW(lseek(ends[0], 0, SEEK_SET));
    SHOW(pread(ends[0], text, 1, 0));
    SHOW(ftruncate(ends[1], 0));
    SHOW(fsync(ends[0]));
    fstat(ends[0], &st);
    printf("is a pipe %d\n", S_ISFIFO(st.st_mode));
    show_poll("an empty pipe", ends[0], POLLIN, 0);
    show_poll("its writing end", ends[1], POLLOUT, 0);
    show_poll("the wrong way", ends[1], POLLIN, 0);
    SHOW(fcntl(ends[1], F_SETFL, O_NONBLOCK));
    SHOW(write(ends[1], data, 65536));
    SHOW(write(ends[1], "x", 1));
    show_poll("a full pipe", ends[1], POLLOUT, 0);
    show_poll("a full pipe to read", ends[0], POLLIN, 0);
    SHOW(read(ends[0], data, sizeof data));
    SHOW(fcntl(ends[0], F_SETFL, O_NONBLOCK));
    SHOW(read(ends[0], text, 1));
    close(ends[1]);
    show_poll("a pipe that nobody writes to", ends[0], POLLIN, -1);
    show_poll("the same without events", ends[0], 0, -1);
    SHOW(read(ends[0], text, 1));
    close(ends[0]);
    SHOW(pipe2(ends, 1));
    signal(SIGPIPE, SIG_IGN);
    SHOW(pipe2(ends, O_CLOEXEC));
    SHOW(fcntl(ends[0], F_GETFD));
    close(ends[0]);
    show_poll("a pipe that nobody reads from", ends[1], POLLOUT, 0);
    SHOW(write(ends[1], "x", 1));
    close(ends[1]);

    puts("-- poll and select");
    SHOW(pipe(ends));
    struct timespec before;
    clock_gettime(CLOCK_MONOTONIC, &before);
    show_poll("with a timeout", ends[0], POLLIN, 50);
    printf("waited %d\n", elapsed(&before) >= 49 && elapsed(&before) < 500);
    struct pollfd items[3] = {{.fd = -1, .events = POLLIN}, {.fd = 99, .events = POLLIN}, {.fd = ends[1], .events = POLLOUT}};
    SHOW(poll(items, 3, -1));
    printf("%s,%s,%s\n", events(items[0].revents) + 0, events(items[1].revents), "");
    printf("the last one:%s\n", events(items[2].revents));
    SHOW(poll(nullptr, 0, 10));
    fd = open("/dev/null", O_RDWR);
    show_poll("/dev/null", fd, POLLIN | POLLOUT, 0);
    fd_set reads, writes;
    FD_ZERO(&reads);
    FD_ZERO(&writes);
    FD_SET(ends[0], &reads), FD_SET(ends[1], &writes);
    struct timeval none = {0, 0};
    printf("select %d: %d %d\n", select(ends[1] + 1, &reads, &writes, nullptr, &none), !!FD_ISSET(ends[0], &reads),
        !!FD_ISSET(ends[1], &writes));
    FD_ZERO(&reads);
    FD_SET(50, &reads);
    SHOW(select(51, &reads, nullptr, nullptr, &none));

    puts("-- devices");
    SHOW(write(fd, "x", 1));
    SHOW(read(fd, text, 1));
    SHOW(lseek(fd, 5, SEEK_SET));
    SHOW(ioctl(fd, TIOCGWINSZ, text));
    SHOW(isatty(fd));
    int full = open("/dev/full", O_RDWR);
    SHOW(write(full, "x", 1));
    SHOW(read(full, text, 1));
    int zero = open("/dev/zero", O_RDONLY);
    text[0] = 1;
    SHOW(read(zero, text, 1));
    printf("%d\n", text[0]);
    unsigned char a[16], b[16];
    int random = open("/dev/urandom", O_RDONLY);
    SHOW(read(random, a, 16));
    SHOW(read(random, b, 16));
    printf("random %d\n", memcmp(a, b, 16) != 0);

    puts("-- bad addresses");
    void *volatile bad = (void *)-4096L;
    int plain = open("g", O_CREAT | O_RDWR, 0644);
    SHOW(write(plain, bad, 1));
    SHOW(write(plain, "x", 1));
    lseek(plain, 0, SEEK_SET);
    SHOW(read(plain, bad, 1));
    SHOW(pipe(bad));
    unlink("g");

    puts("-- time");
    clock_gettime(CLOCK_MONOTONIC, &before);
    struct timespec wait = {0, 20000000}, wrong = {0, 1000000000}, left = {7, 7};
    SHOW(nanosleep(&wait, &left));
    printf("slept %d, left %ld\n", elapsed(&before) >= 20 && elapsed(&before) < 500, (long)left.tv_sec);
    SHOW(nanosleep(&wrong, nullptr));
    printf("clock_nanosleep: %s\n", error_name(clock_nanosleep(12345, 0, &wait, nullptr)));
    SHOW(clock_gettime(12345, &wait));
    clock_gettime(CLOCK_MONOTONIC, &before);
    wait = before;
    wait.tv_nsec += 20000000;
    if (wait.tv_nsec >= 1000000000) wait.tv_sec++, wait.tv_nsec -= 1000000000;
    printf("until a moment: %d", clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &wait, nullptr));
    printf(" %d\n", elapsed(&before) >= 19);
    return 0;
}
