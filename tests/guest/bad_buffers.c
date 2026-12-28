// Calls with buffers that the program may not use, or only in part. The kernel does what it can
// before the first forbidden page.
#include "tools.h"
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>

enum { PAGE = 4096, HALF = PAGE / 2 };

static const struct { const char *name; int protection; } kinds[] = {
    {"none", PROT_NONE}, {"read", PROT_READ}, {"write", PROT_WRITE}, {"run", PROT_EXEC},
    {"read and run", PROT_READ | PROT_EXEC},
};

// Two pages. The second one has another protection, or is not there at all.
static char *two_pages(int protection) {
    char *memory = MUST(mmap(NULL, 3 * PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    for (int i = 0; i < 2 * PAGE; i++) memory[i] = 'a' + i % 26;
    MUST(munmap(memory + 2 * PAGE, PAGE));
    if (protection >= 0) MUST(mprotect(memory + PAGE, PAGE, protection));
    else MUST(munmap(memory + PAGE, PAGE));
    return memory;
}

static void show(const char *what, ssize_t result) {
    if (result < 0) say("  %s: %s", what, error_name(errno));
    else say("  %s: %zd", what, result);
}

static long remaining(int fd) {
    int count = -1;
    ioctl(fd, FIONREAD, &count);
    return count;
}

// Each kind of protection, for a buffer that is completely in such a page.
TEST(whole) {
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, "0123456789", 10));
    for (int i = 0; i < COUNT(kinds); i++) {
        char *memory = two_pages(kinds[i].protection);
        say("%s", kinds[i].name);
        show("read", pread(fd, memory + PAGE, 10, 0));
        show("write", pwrite(fd, memory + PAGE, 10, 0));
        show("read nothing", pread(fd, memory + PAGE, 0, 0));
        show("read at the end of the file", pread(fd, memory + PAGE, 10, 100));
        show("stat", syscall(SYS_fstat, fd, memory + PAGE));
        MUST(munmap(memory, 2 * PAGE));
        MUST(pwrite(fd, "0123456789", 10, 0));
    }
    close(fd);
    unlink("file");
}

// The buffer begins in good memory.
TEST(files) {
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    for (int missing = 0; missing < 2; missing++) {
        char *memory = two_pages(missing ? -1 : PROT_NONE);
        SHOW(write(fd, memory + HALF, PAGE));
        SHOW(lseek(fd, 0, SEEK_CUR));
        SHOW(lseek(fd, 0, SEEK_SET));
        SHOW(write(fd, memory, PAGE));
        SHOW(lseek(fd, 0, SEEK_SET));
        SHOW(read(fd, memory + HALF, PAGE));
        SHOW(lseek(fd, 0, SEEK_CUR));
        SHOW(read(fd, memory + PAGE, 1));
        SHOW(lseek(fd, 0, SEEK_CUR));
        MUST(ftruncate(fd, 0));
        MUST(lseek(fd, 0, SEEK_SET));
        munmap(memory, 2 * PAGE);
    }
    close(fd);
    unlink("file");
}

// Many pages, and the bad one is far behind the start.
TEST(large) {
    enum { SIZE = 200000, GOOD = 40 * PAGE };
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    char *memory = MUST(mmap(NULL, 64 * PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    for (int i = 0; i < SIZE; i++) memory[i] = i / 100;
    SHOW(write(fd, memory, SIZE));
    MUST(mprotect(memory + GOOD, PAGE, PROT_NONE));
    SHOW(pwrite(fd, memory + 5, SIZE - 5, 5));
    SHOW(lseek(fd, 0, SEEK_END));
    SHOW(ftruncate(fd, 1000));
    SHOW(pwrite(fd, memory + 1000, SIZE - 1000, 1000));
    SHOW(lseek(fd, 0, SEEK_END));
    memset(memory, 0, GOOD);
    SHOW(pread(fd, memory + 7, SIZE, 7));
    int wrong = 0;
    for (int i = 7; i < GOOD; i++) wrong += memory[i] != (char)(i / 100);
    say("wrong bytes: %d", wrong);
    close(fd);
    fd = MUST(open("file", O_WRONLY | O_APPEND));
    SHOW(write(fd, memory + GOOD - 3000, 10000));
    SHOW(lseek(fd, 0, SEEK_END));
    close(fd);
    unlink("file");
    munmap(memory, 64 * PAGE);
}

TEST(pieces) {
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    char *memory = two_pages(PROT_NONE), good[8] = "";
    struct iovec out[] = {{memory, 10}, {memory + PAGE - 5, 10}, {memory, 10}};
    SHOW(writev(fd, out, 3));
    SHOW(lseek(fd, 0, SEEK_SET));
    struct iovec in[] = {{good, 8}, {memory + PAGE, 10}, {good, 8}};
    SHOW(readv(fd, in, 3));
    say("%.8s", good);
    struct iovec bad[] = {{memory + PAGE, 10}, {good, 8}};
    SHOW(readv(fd, bad, 2));
    SHOW(writev(fd, bad, 2));
    SHOW(readv(fd, (struct iovec *)(memory + PAGE - 16), 2));
    close(fd);
    unlink("file");
    munmap(memory, 2 * PAGE);
}

TEST(sockets) {
    int stream[2], messages[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, stream));
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, messages));
    char *memory = two_pages(PROT_NONE);
    SHOW(send(messages[0], memory + HALF, PAGE, 0));
    SHOW(recv(messages[1], memory, 10, MSG_DONTWAIT));
    SHOW(send(messages[0], memory, 100, 0));
    SHOW(recv(messages[1], memory + PAGE - 10, 100, MSG_DONTWAIT));
    SHOW(send(stream[0], memory + PAGE, 100, 0));
    SHOW(send(stream[0], memory, 100, 0));
    SHOW(recv(stream[1], memory + PAGE, 100, MSG_DONTWAIT));
    SHOW(recv(stream[1], memory, 100, MSG_DONTWAIT));
    close(stream[0]);
    close(stream[1]);
    close(messages[0]);
    close(messages[1]);
    munmap(memory, 2 * PAGE);
}

TEST(pipes) {
    int ends[2];
    MUST(pipe(ends));
    char *memory = two_pages(PROT_NONE);
    SHOW(write(ends[1], memory + PAGE, 10));
    say("in the pipe: %ld", remaining(ends[0]));
    SHOW(write(ends[1], memory, 10));
    SHOW(read(ends[0], memory + PAGE, 10));
    say("in the pipe: %ld", remaining(ends[0]));
    SHOW(read(ends[0], memory, 10));
    close(ends[0]);
    close(ends[1]);
    munmap(memory, 2 * PAGE);
}

// A text can end just before a forbidden page.
TEST(texts) {
    char *memory = two_pages(PROT_NONE);
    strcpy(memory + PAGE - 5, "file");
    SHOW(close(open(memory + PAGE - 5, O_WRONLY | O_CREAT, 0644)));
    memcpy(memory + PAGE - 4, "file", 4);
    SHOW(open(memory + PAGE - 4, O_RDONLY));
    SHOW(unlink(memory + PAGE - 4));
    SHOW(unlink("file"));
    SHOW(readlink("/proc/self/exe", memory + PAGE - 2, 100));
    SHOW(getcwd(memory + PAGE - 2, 100) ? 0 : -1);
    munmap(memory, 2 * PAGE);
}

// The structure that a call fills in is only partly there. The C library would touch some of them
// itself, so these are direct calls.
TEST(structures) {
    char *memory = two_pages(PROT_READ);
    SHOW(syscall(SYS_fstat, 0, memory + PAGE - 8));
    SHOW(syscall(SYS_clock_gettime, CLOCK_REALTIME, memory + PAGE - 8));
    SHOW(syscall(SYS_clock_gettime, CLOCK_REALTIME, memory + PAGE - 16));
    SHOW(syscall(SYS_uname, memory + PAGE - 65));
    SHOW(syscall(SYS_pipe2, memory + PAGE - 4, 0));
    int fd = MUST(open("/dev/null", O_RDONLY));
    say("the next number is %d", fd);
    close(fd);
    SHOW(syscall(SYS_rt_sigprocmask, SIG_BLOCK, NULL, memory + PAGE, 8));
    int child = fork();
    if (child == 0) _exit(3);
    SHOW(syscall(SYS_wait4, child, memory + PAGE, 0, NULL));
    SHOW(syscall(SYS_wait4, child, memory, 0, NULL));
    munmap(memory, 2 * PAGE);
}
