// Calls that copy between files, pipes and sockets without the data passing through the program.
// Linux gives a pipe room for only two pieces if there are many pipes on the PC. So no test here
// has more than one piece in a pipe when it makes a call that needs room.
#include "tools.h"
#include <pthread.h>
#include <sys/sendfile.h>

static char data[300000];

// A file with contents that show if something is missing or in the wrong place.
static int large_file(void) {
    for (int i = 0; i < COUNT(data); i++) data[i] = 'a' + (i + i / 1000) % 26;
    int fd = MUST(open("large", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, data, sizeof data));
    MUST(lseek(fd, 0, SEEK_SET));
    return fd;
}

static int small_file(void) {
    write_file("small", "0123456789");
    return MUST(open("small", O_RDONLY));
}

// What is in a pipe or socket at the moment.
static const char *drain(int fd) {
    char text[256];
    ssize_t got = recv(fd, text, sizeof text, MSG_DONTWAIT);
    if (got == -1 && errno == ENOTSOCK) {
        int waiting = 0;
        ioctl(fd, FIONREAD, &waiting);
        got = waiting ? read(fd, text, sizeof text) : 0;
    }
    return got == -1 ? error_name(errno) : visible(text, got);
}

TEST(sendfile_to_pipe) {
    int ends[2], fd = small_file();
    off_t from = 6;
    MUST(pipe(ends));
    // Without an offset, the position of the file moves. With one, only that does.
    SHOW(sendfile(ends[1], fd, NULL, 4));
    say("%s", drain(ends[0]));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(sendfile(ends[1], fd, &from, 100));
    say("%s, next offset %ld", drain(ends[0]), (long)from);
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(sendfile(ends[1], fd, &from, 100));
    SHOW(sendfile(ends[1], fd, NULL, 0));
    close(ends[0]);
    close(ends[1]);
    close(fd);
    unlink("small");
}

// What a web server does with a large file and a slow client.
TEST(sendfile_to_socket) {
    static char piece[50000];
    int ends[2], fd = large_file();
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, ends));
    MUST(fcntl(ends[0], F_SETFL, O_NONBLOCK));
    size_t sent = 0, received = 0, wrong = 0;
    ssize_t part;
    // The same file again and again, until nothing fits any more.
    do {
        off_t from = sent % sizeof data;
        part = sendfile(ends[0], fd, &from, sizeof data - from);
        if (part > 0) sent += part;
        CHECK(from == (off_t)(sent % sizeof data) || from == sizeof data);
    } while (part > 0);
    say("when it is full: %s", result(part));
    while (received < sent && (part = read(ends[1], piece, sizeof piece)) > 0) {
        for (ssize_t i = 0; i < part; i++) wrong += piece[i] != data[(received + i) % sizeof data];
        received += part;
    }
    say("received everything: %d, wrong %zu", received == sent && sent > 0, wrong);
    SHOW(sendfile(ends[0], fd, NULL, 1000));
    close(ends[0]);
    close(ends[1]);
    close(fd);
    unlink("large");
}

// This is how Python's shutil copies files.
TEST(sendfile_to_file) {
    static char copy[sizeof data];
    int fd = large_file(), to = MUST(open("copy", O_RDWR | O_CREAT | O_TRUNC, 0644));
    off_t from = 0;
    ssize_t sent;
    while ((sent = sendfile(to, fd, &from, 1 << 23)) > 0) {}
    say("the last one: %s", result(sent));
    say("size %ld", size_of("copy"));
    MUST(pread(to, copy, sizeof copy, 0));
    say("the same: %d", !memcmp(copy, data, sizeof data));
    SHOW(sendfile(to, fd, NULL, 10));
    say("size %ld", size_of("copy"));
    close(to);
    close(fd);
    unlink("copy");
    unlink("large");
}

// `cat` in busybox uses it for everything.
TEST(sendfile_from_proc) {
    int ends[2], fd = MUST(open("/proc/sys/kernel/ostype", O_RDONLY));
    MUST(pipe(ends));
    SHOW(sendfile(ends[1], fd, NULL, 1 << 24));
    SHOW(sendfile(ends[1], fd, NULL, 1 << 24));
    say("%s", drain(ends[0]));
    close(fd);
    close(ends[0]);
    close(ends[1]);
}

// It refuses pipes, and `cat` in busybox then goes on with read and write.
TEST(sendfile_from_pipe) {
    int from[2], to[2], fd = MUST(open("to", O_WRONLY | O_CREAT | O_TRUNC, 0644));
    MUST(pipe(from));
    MUST(pipe(to));
    MUST(write(from[1], "abc", 3));
    SHOW(sendfile(to[1], from[0], NULL, 100));
    SHOW(sendfile(fd, from[0], NULL, 100));
    say("%s", drain(from[0]));
    close(fd);
    close_gate((Gate){from[0], from[1]});
    close_gate((Gate){to[0], to[1]});
    unlink("to");
}

static void *pass_on(void *ends) {
    int *fds = ends;
    return (void *)splice(fds[0], NULL, fds[1], NULL, 100, 0);
}

// Two programs write into the same pipe. While one of them waits for its own input, the other
// one has to get through.
TEST(two_into_one_pipe) {
    int from[2], to[2];
    MUST(pipe(from));
    MUST(pipe(to));
    pthread_t thread;
    pthread_create(&thread, NULL, pass_on, (int[]){from[0], to[1]});
    usleep(50000);
    SHOW(write(to[1], "first", 5));
    say("%s", drain(to[0]));
    MUST(write(from[1], "second", 6));
    void *moved;
    pthread_join(thread, &moved);
    say("moved %ld: %s", (long)moved, drain(to[0]));
    close_gate((Gate){from[0], from[1]});
    close_gate((Gate){to[0], to[1]});
}

TEST(sendfile_errors) {
    int ends[2], others[2], fd = small_file();
    off_t from = 0, negative = -1;
    MUST(pipe(ends));
    MUST(pipe(others));
    int to = MUST(open("to", O_WRONLY | O_CREAT | O_TRUNC, 0644)), end = MUST(open("to", O_WRONLY | O_APPEND));
    MUST(write(ends[1], "abc", 3));
    // A pipe has no position.
    SHOW(sendfile(others[1], ends[0], &from, 3));
    SHOW(sendfile(end, fd, NULL, 3));
    SHOW(sendfile(others[1], to, NULL, 3));
    SHOW(sendfile(fd, fd, NULL, 3));
    SHOW(sendfile(999, fd, NULL, 3));
    SHOW(sendfile(others[1], 999, NULL, 3));
    SHOW(sendfile(others[1], fd, &negative, 3));
    close(end);
    close(to);
    close(fd);
    close_gate((Gate){ends[0], ends[1]});
    close_gate((Gate){others[0], others[1]});
    unlink("to");
    unlink("small");
}

TEST(copy_file_range) {
    int fd = small_file(), to = MUST(open("copy", O_RDWR | O_CREAT | O_TRUNC, 0644));
    off_t from = 8, at = 20;
    SHOW(copy_file_range(fd, NULL, to, NULL, 4, 0));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(lseek(to, 0, SEEK_CUR));
    SHOW(copy_file_range(fd, &from, to, NULL, 100, 0));
    SHOW(copy_file_range(fd, &from, to, NULL, 100, 0));
    say("next offset %ld", (long)from);
    from = 0;
    SHOW(copy_file_range(fd, &from, to, &at, 3, 0));
    say("next offsets %ld %ld", (long)from, (long)at);
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(lseek(to, 0, SEEK_CUR));
    char text[32];
    ssize_t got = pread(to, text, sizeof text, 0);
    say("%s", visible(text, got));
    close(fd);
    close(to);
    unlink("copy");
    unlink("small");
}

TEST(copy_file_range_large) {
    static char copy[sizeof data];
    int fd = large_file(), to = MUST(open("copy", O_RDWR | O_CREAT | O_TRUNC, 0644));
    ssize_t part, all = 0;
    while ((part = copy_file_range(fd, NULL, to, NULL, 1 << 30, 0)) > 0) all += part;
    say("copied %zd, the last one: %s", all, result(part));
    MUST(pread(to, copy, sizeof copy, 0));
    say("the same: %d", !memcmp(copy, data, sizeof data));
    close(fd);
    close(to);
    unlink("copy");
    unlink("large");
}

TEST(copy_file_range_errors) {
    int ends[2], fd = small_file(), folder = MUST(open(".", O_RDONLY));
    MUST(pipe(ends));
    int to = MUST(open("to", O_WRONLY | O_CREAT | O_TRUNC, 0644)), end = MUST(open("to", O_WRONLY | O_APPEND));
    int both = MUST(open("small", O_RDWR));
    int elsewhere = MUST(open("/dev/shm/to", O_WRONLY | O_CREAT | O_TRUNC, 0644));
    off_t from = 0, at = 2;
    SHOW(copy_file_range(fd, NULL, to, NULL, 3, 1));
    SHOW(copy_file_range(to, NULL, to, NULL, 3, 0));
    SHOW(copy_file_range(fd, NULL, fd, NULL, 3, 0));
    SHOW(copy_file_range(fd, NULL, end, NULL, 3, 0));
    SHOW(copy_file_range(fd, NULL, ends[1], NULL, 3, 0));
    SHOW(copy_file_range(folder, NULL, to, NULL, 3, 0));
    // Within a file, the two parts must not overlap.
    SHOW(copy_file_range(both, &from, both, &at, 3, 0));
    SHOW(copy_file_range(both, &from, both, &at, 2, 0));
    say("%s", read_file("small"));
    // `cp` has to copy in the usual way then.
    SHOW(copy_file_range(fd, NULL, elsewhere, NULL, 3, 0));
    close(elsewhere);
    close(both);
    close(end);
    close(to);
    close(fd);
    close(folder);
    close(ends[0]);
    close(ends[1]);
    unlink("/dev/shm/to");
    unlink("to");
    unlink("small");
}

TEST(splice_with_file) {
    int ends[2], fd = small_file(), to = MUST(open("copy", O_WRONLY | O_CREAT | O_TRUNC, 0644));
    off_t from = 7, at = 12;
    MUST(pipe(ends));
    SHOW(splice(fd, NULL, ends[1], NULL, 5, 0));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(splice(ends[0], NULL, to, NULL, 3, 0));
    SHOW(splice(ends[0], NULL, to, NULL, 100, 0));
    SHOW(splice(fd, &from, ends[1], NULL, 100, 0));
    say("next offset %ld", (long)from);
    SHOW(splice(fd, &from, ends[1], NULL, 100, 0));
    SHOW(splice(ends[0], NULL, to, &at, 100, 0));
    say("next offset %ld", (long)at);
    SHOW(splice(ends[0], NULL, to, NULL, 6, SPLICE_F_NONBLOCK));
    close(ends[1]);
    SHOW(splice(ends[0], NULL, to, NULL, 6, 0));
    close(ends[0]);
    close(fd);
    close(to);
    fd = MUST(open("copy", O_RDONLY));
    char text[32];
    ssize_t got = read(fd, text, sizeof text);
    say("%s", visible(text, got));
    close(fd);
    unlink("copy");
    unlink("small");
}

TEST(splice_between_pipes_and_sockets) {
    int a[2], b[2], sockets[2];
    MUST(pipe(a));
    MUST(pipe(b));
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, sockets));
    MUST(write(a[1], "hello world", 11));
    SHOW(splice(a[0], NULL, b[1], NULL, 5, 0));
    say("%s", drain(b[0]));
    // A proxy does it like this: from one socket to a pipe, and from there to the other one.
    SHOW(splice(a[0], NULL, sockets[0], NULL, 100, 0));
    SHOW(splice(sockets[1], NULL, b[1], NULL, 100, 0));
    say("%s", drain(b[0]));
    close_gate((Gate){a[0], a[1]});
    close_gate((Gate){b[0], b[1]});
    close_gate((Gate){sockets[0], sockets[1]});
}

TEST(splice_errors) {
    int ends[2], fd = small_file(), to = MUST(open("to", O_WRONLY | O_CREAT | O_TRUNC | O_APPEND, 0644));
    off_t from = 0;
    MUST(pipe(ends));
    MUST(write(ends[1], "abc", 3));
    SHOW(splice(fd, NULL, to, NULL, 3, 0));
    SHOW(splice(fd, NULL, ends[1], &from, 3, 0));
    SHOW(splice(ends[0], NULL, to, NULL, 3, 0));
    SHOW(splice(ends[0], NULL, ends[1], NULL, 3, 0));
    SHOW(splice(ends[1], NULL, to, NULL, 3, 0));
    SHOW(splice(fd, NULL, 999, NULL, 3, 0));
    SHOW(splice(fd, NULL, ends[1], NULL, 0, 0));
    close(ends[0]);
    close(ends[1]);
    close(fd);
    close(to);
    unlink("to");
    unlink("small");
}

TEST(tee) {
    int a[2], b[2], fd = small_file();
    MUST(pipe(a));
    MUST(pipe(b));
    MUST(write(a[1], "hello", 5));
    SHOW(tee(a[0], b[1], 3, 0));
    say("%s", drain(b[0]));
    SHOW(tee(a[0], b[1], 100, 0));
    // It is still in the first one.
    say("%s, %s", drain(b[0]), drain(a[0]));
    SHOW(tee(a[0], b[1], 100, SPLICE_F_NONBLOCK));
    SHOW(tee(a[0], a[1], 100, 0));
    SHOW(tee(fd, b[1], 100, 0));
    close(a[1]);
    SHOW(tee(a[0], b[1], 100, 0));
    close(a[0]);
    close_gate((Gate){b[0], b[1]});
    close(fd);
    unlink("small");
}

TEST(vmsplice) {
    int ends[2];
    char text[8] = "";
    struct iovec from[] = {{"one ", 4}, {"two", 3}}, to = {text, 7};
    MUST(pipe(ends));
    SHOW(vmsplice(ends[1], from, 2, 0));
    SHOW(vmsplice(ends[0], &to, 1, 0));
    say("%s", text);
    close(ends[0]);
    close(ends[1]);
}
