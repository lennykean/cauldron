// What becomes of a call that waits when the process is stopped and continued, as with ^Z and `fg`.
// There is no handler for any signal, but Linux ends some calls anyway. See signal(7).
// limit: 90
#include "events.h"
#include "signals.h"
#include "terminal.h"
#include "threads.h"
#include "unix.h"
#include <linux/aio_abi.h>
#include <linux/futex.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/ipc.h>
#include <sys/msg.h>
#include <sys/prctl.h>
#include <sys/sem.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>

static const struct timespec LONG = {60, 0};

// S if it sleeps, T if it is stopped, Z if it has ended.
static char state_of(pid_t pid) {
    char path[64], text[512];
    snprintf(path, sizeof path, "/proc/%d/stat", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    ssize_t length = fd == -1 ? 0 : read(fd, text, sizeof text - 1);
    if (fd != -1) close(fd);
    text[length > 0 ? length : 0] = 0;
    const char *name_end = strrchr(text, ')');
    return name_end ? name_end[2] : 0;
}

static char settled(pid_t pid) {
    char state;
    while (state = state_of(pid), state != 'S' && state != 'Z' && state != 0) sleep_ms(5);
    return state;
}

// Runs a call in a child, stops that and lets it go on. A call that ends says how.
#define CONTINUED(call) do { \
    pid_t child = FORK(say("%s: %s", #call, result(call))); \
    settled(child); \
    kill(child, SIGSTOP); \
    int status; \
    MUST(waitpid(child, &status, WUNTRACED)); \
    CHECK(WIFSTOPPED(status)); \
    kill(child, SIGCONT); \
    if (settled(child) == 'S') { \
        say("%s goes on", #call); \
        kill(child, SIGKILL); \
    } \
    MUST(waitpid(child, &status, 0)); \
} while (0)

TEST(time) {
    struct timespec later = from_now(CLOCK_MONOTONIC, 60000);
    CONTINUED(nanosleep(&LONG, NULL));
    CONTINUED(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &later, NULL));
    CONTINUED(pause());
}

TEST(events) {
    int ends[2], set = MUST(epoll_create1(0));
    struct epoll_event event = {.events = EPOLLIN};
    struct timeval time = {60, 0};
    MUST(pipe(ends));
    struct pollfd one = {ends[0], POLLIN, 0};
    MUST(epoll_ctl(set, EPOLL_CTL_ADD, ends[0], &event));
    CONTINUED(poll(&one, 1, -1));
    CONTINUED(poll(&one, 1, 60000));
    CONTINUED(ppoll(&one, 1, &LONG, NULL));
    CONTINUED(select(0, NULL, NULL, NULL, &time));
    CONTINUED(pselect(0, NULL, NULL, NULL, &LONG, NULL));
    CONTINUED(epoll_wait(set, &event, 1, -1));
    CONTINUED(epoll_wait(set, &event, 1, 60000));
    CONTINUED(syscall(SYS_epoll_pwait2, set, &event, 1, &LONG, NULL, 8));
}

TEST(signals) {
    sigset_t set = only(SIGUSR1);
    CONTINUED(sigsuspend(&set));
    // Not sigwaitinfo, because that waits again by itself in musl.
    CONTINUED(syscall(SYS_rt_sigtimedwait, &set, NULL, NULL, 8));
    CONTINUED(syscall(SYS_rt_sigtimedwait, &set, NULL, &LONG, 8));
}

TEST(files) {
    int ends[2], terminal = open_pty().slave;
    uint64_t number;
    static char bytes[200000];
    sigset_t set = only(SIGUSR1);
    MUST(pipe(ends));
    CONTINUED(read(ends[0], bytes, 1));
    CONTINUED(read(terminal, bytes, 1));
    // The part that has fit counts.
    CONTINUED(write(ends[1], bytes, sizeof bytes));
    CONTINUED(write(ends[1], bytes, 1));
    int events = MUST(eventfd(0, 0)), timer = MUST(timerfd_create(CLOCK_MONOTONIC, 0));
    int taken = MUST(signalfd(-1, &set, 0)), watch = MUST(inotify_init1(0));
    CONTINUED(read(events, &number, 8));
    CONTINUED(read(timer, &number, 8));
    CONTINUED(read(taken, bytes, sizeof bytes));
    CONTINUED(read(watch, bytes, sizeof bytes));
    MUST(mkfifo("fifo", 0600));
    CONTINUED(open("fifo", O_RDONLY));
    int file = MUST(open("file", O_RDWR | O_CREAT, 0600)), other = MUST(open("file", O_RDWR));
    struct flock all = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
    MUST(flock(file, LOCK_EX)), MUST(fcntl(file, F_SETLK, &all));
    CONTINUED(flock(other, LOCK_EX));
    CONTINUED(fcntl(other, F_SETLKW, &all));
}

TEST(sockets) {
    int pair[2], server = serve("socket", SOCK_STREAM);
    char bytes[100];
    static char many[1000000];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    CONTINUED(recv(pair[0], bytes, sizeof bytes, 0));
    CONTINUED(accept(server, NULL, NULL));
    MUST(send(pair[1], "abc", 3, 0));
    CONTINUED(recv(pair[0], bytes, sizeof bytes, MSG_WAITALL));
    // With a time limit, a signal ends the call in any case.
    struct timeval time = {60, 0};
    MUST(setsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &time, sizeof time));
    MUST(setsockopt(pair[0], SOL_SOCKET, SO_SNDTIMEO, &time, sizeof time));
    MUST(setsockopt(server, SOL_SOCKET, SO_RCVTIMEO, &time, sizeof time));
    CONTINUED(recv(pair[0], bytes, sizeof bytes, 0));
    CONTINUED(read(pair[0], bytes, sizeof bytes));
    CONTINUED(accept(server, NULL, NULL));
    CONTINUED(send(pair[0], many, sizeof many, 0) > 0);
    CONTINUED(send(pair[0], many, sizeof many, 0));
}

TEST(futexes) {
    int word = 0;
    CONTINUED(syscall(SYS_futex, &word, FUTEX_WAIT, 0, NULL, NULL, 0));
    CONTINUED(syscall(SYS_futex, &word, FUTEX_WAIT, 0, &LONG, NULL, 0));
}

TEST(children) {
    // The child of the child ends together with it.
    CONTINUED(waitpid(FORK(prctl(PR_SET_PDEATHSIG, SIGKILL); sleep_ms(60000)), NULL, 0));
}

TEST(system_v) {
    struct sembuf down = {0, -1, 0};
    struct { long type; char text[8192]; } message = {1, ""};
    int semaphores = MUST(semget(IPC_PRIVATE, 1, 0600)), queue = MUST(msgget(IPC_PRIVATE, 0600));
    CONTINUED(semop(semaphores, &down, 1));
    CONTINUED(semtimedop(semaphores, &down, 1, &LONG));
    CONTINUED(msgrcv(queue, &message, sizeof message.text, 0, 0));
    while (msgsnd(queue, &message, sizeof message.text, IPC_NOWAIT) == 0) {}
    CONTINUED(msgsnd(queue, &message, sizeof message.text, 0));
    MUST(semctl(semaphores, 0, IPC_RMID));
    MUST(msgctl(queue, IPC_RMID, NULL));
}

TEST(asynchronous_files) {
    aio_context_t ring = 0;
    struct io_event done;
    struct timespec time = LONG;
    // A child does not get the ring of its parent.
    CONTINUED(syscall(SYS_io_setup, 1, &ring) == 0 ? syscall(SYS_io_getevents, ring, 1, 1, &done, NULL) : -1);
    CONTINUED(syscall(SYS_io_setup, 1, &ring) == 0 ? syscall(SYS_io_getevents, ring, 1, 1, &done, &time) : -1);
    CONTINUED(syscall(SYS_io_setup, 1, &ring) == 0 ? syscall(SYS_io_pgetevents, ring, 1, 1, &done, &time, NULL) : -1);
}
