// Which calls a signal interrupts, and which go on after the handler if it has SA_RESTART.
// limit: 60
#include "signals.h"
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/ipc.h>
#include <sys/sem.h>
#include <sys/un.h>
#include <linux/futex.h>
#include <semaphore.h>
#include <sys/file.h>

static volatile sig_atomic_t signals;
static void (*help)(void);

static void on_alarm(UNUSED int number) {
    int error = errno;
    if (++signals == 5 && help) help();
    errno = error;
}

static void interrupt_often(int flags) {
    signals = 0;
    struct sigaction action = {.sa_handler = on_alarm, .sa_flags = flags};
    sigaction(SIGALRM, &action, NULL);
    struct itimerval often = {{0, 5000}, {0, 5000}};
    setitimer(ITIMER_REAL, &often, NULL);
}

static void stop_interrupting(void) {
    struct itimerval never = {0};
    setitimer(ITIMER_REAL, &never, NULL);
    signal(SIGALRM, SIG_DFL);
}

// Makes a call that waits, twice. Signals come all the time. The first handler has no
// SA_RESTART. The second one has it, and gives the call what it waits for at the fifth signal.
#define INTERRUPT(name, call) do { \
    interrupt_often(0); \
    long answer = (call); \
    const char *first = result(answer); \
    stop_interrupting(); \
    interrupt_often(SA_RESTART); \
    answer = (call); \
    say("%s: %s, with SA_RESTART %s", name, first, result(answer)); \
    stop_interrupting(); } while (0)

static int ends[2];
static char zeros[1 << 20];

static void write_byte(void) { write(ends[1], "x", 1); }

TEST(reading) {
    char bytes[10];
    struct iovec part = {bytes, sizeof bytes};
    help = write_byte;
    MUST(pipe(ends));
    INTERRUPT("read from a pipe", read(ends[0], bytes, sizeof bytes));
    INTERRUPT("readv", readv(ends[0], &part, 1));
    close(ends[0]), close(ends[1]);
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, ends));
    INTERRUPT("read from a socket", read(ends[0], bytes, sizeof bytes));
    INTERRUPT("recv", recv(ends[0], bytes, sizeof bytes, 0));
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
    INTERRUPT("recvmsg", recvmsg(ends[0], &message, 0));
    struct timeval limit = {15, 0};
    setsockopt(ends[0], SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
    INTERRUPT("recv with a time limit", recv(ends[0], bytes, sizeof bytes, 0));
    close(ends[0]), close(ends[1]);
}

static int events;
static void add_event(void) { eventfd_write(events, 7); }

TEST(reading_an_event) {
    uint64_t value;
    help = add_event;
    events = MUST(eventfd(0, 0));
    INTERRUPT("read from an eventfd", read(events, &value, sizeof value));
    close(events);
}

static void drain(void) {
    static char sink[1 << 16];
    while (read(ends[0], sink, sizeof sink) > 0) {}
}

static void fill_pipe(void) {
    MUST(pipe(ends));
    fcntl(ends[0], F_SETFL, O_NONBLOCK);
    MUST(write(ends[1], zeros, 65536));
}

TEST(writing) {
    help = drain;
    fill_pipe();
    INTERRUPT("write to a full pipe", write(ends[1], zeros, 100));
    close(ends[0]), close(ends[1]);
}

// What is written already counts, so there is no error.
TEST(partial_write) {
    help = NULL;
    MUST(pipe(ends));
    interrupt_often(0);
    SHOW(write(ends[1], zeros, 200000));
    close(ends[0]), close(ends[1]);
    MUST(pipe(ends));
    interrupt_often(SA_RESTART);
    SHOW(write(ends[1], zeros, 200000));
    stop_interrupting();
    close(ends[0]), close(ends[1]);
}

TEST(partial_receive) {
    char bytes[10];
    help = NULL;
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, ends));
    MUST(write(ends[1], "abc", 3));
    interrupt_often(0);
    SHOW(recv(ends[0], bytes, sizeof bytes, MSG_WAITALL));
    stop_interrupting();
    close(ends[0]), close(ends[1]);
}

static struct sockaddr_un address = {AF_UNIX, "socket"};
static int listener, client;

static void connect_client(void) {
    client = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0);
    connect(client, (struct sockaddr *)&address, sizeof address);
}

static void accept_one(void) { close(accept(listener, NULL, NULL)); }

static int connected(int fd) {
    if (fd != -1) close(fd);
    return fd == -1 ? -1 : 0;
}

TEST(connecting) {
    listener = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    MUST(bind(listener, (struct sockaddr *)&address, sizeof address));
    MUST(listen(listener, 0));
    help = connect_client;
    INTERRUPT("accept", connected(accept(listener, NULL, NULL)));
    close(client);
    // One can wait in the queue, and the next one has to wait in front of it.
    connect_client();
    help = accept_one;
    int waiting = socket(AF_UNIX, SOCK_STREAM, 0);
    INTERRUPT("connect", connect(waiting, (struct sockaddr *)&address, sizeof address));
    close(waiting);
    close(client);
    close(listener);
    unlink("socket");
}

static void open_other_end(void) { client = open("fifo", O_RDWR | O_NONBLOCK); }

TEST(opening_a_fifo) {
    MUST(mkfifo("fifo", 0600));
    help = open_other_end;
    INTERRUPT("open", connected(open("fifo", O_RDONLY)));
    close(client);
    unlink("fifo");
}

// These never go on by themselves, whatever the handler says.
TEST(waiting_for_events) {
    help = NULL;
    MUST(pipe(ends));
    struct pollfd one = {.fd = ends[0], .events = POLLIN};
    INTERRUPT("poll", poll(&one, 1, 15000));
    INTERRUPT("poll without a limit", poll(&one, 1, -1));
    struct timespec limit = {15, 0};
    INTERRUPT("ppoll", ppoll(&one, 1, &limit, NULL));
    fd_set set;
    FD_ZERO(&set);
    FD_SET(ends[0], &set);
    INTERRUPT("select", select(ends[0] + 1, &set, NULL, NULL, NULL));
    INTERRUPT("pselect", pselect(ends[0] + 1, &set, NULL, NULL, &limit, NULL));
    int epoll = MUST(epoll_create1(0));
    struct epoll_event event = {.events = EPOLLIN};
    MUST(epoll_ctl(epoll, EPOLL_CTL_ADD, ends[0], &event));
    INTERRUPT("epoll_wait", epoll_wait(epoll, &event, 1, 15000));
    INTERRUPT("pause", pause());
    close(epoll);
    close(ends[0]), close(ends[1]);
}

TEST(sleeping) {
    help = NULL;
    struct timespec time = {15, 0}, left = {77, 0};
    INTERRUPT("nanosleep", nanosleep(&time, &left));
    say("the rest is less than 15 seconds and more than 5: %d", left.tv_sec < 15 && left.tv_sec >= 5);
    interrupt_often(0);
    say("clock_nanosleep: %s", error_name(clock_nanosleep(CLOCK_MONOTONIC, 0, &time, &left)));
    say("the rest is less than 15 seconds and more than 5: %d", left.tv_sec < 15 && left.tv_sec >= 5);
    clock_gettime(CLOCK_MONOTONIC, &time);
    time.tv_sec += 15;
    left.tv_sec = 77;
    say("clock_nanosleep until a time: %s", error_name(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &time, &left)));
    say("there is no rest: %d", left.tv_sec == 77);
    stop_interrupting();
}

TEST(sleeping_until_the_end) {
    help = NULL;
    interrupt_often(0);
    struct timespec left = {0, 300000000};
    int64_t start = now_ms();
    int parts = 0;
    while (nanosleep(&left, &left) == -1 && errno == EINTR) parts++;
    int64_t ms = now_ms() - start;
    stop_interrupting();
    say("several parts %d, together at least 299 ms %d", parts > 1, ms >= 299);
}

static Gate go;
static void let_child_end(void) { give(go); }

TEST(waiting_for_a_child) {
    go = gate();
    pid_t child = FORK(await(go); _exit(3));
    help = NULL;
    interrupt_often(0);
    SHOW(waitpid(child, NULL, 0));
    SHOW(wait(NULL));
    siginfo_t info;
    SHOW(waitid(P_PID, child, &info, WEXITED));
    stop_interrupting();
    help = let_child_end;
    interrupt_often(SA_RESTART);
    int status = 0;
    pid_t ended = waitpid(child, &status, 0);
    stop_interrupting();
    say("with SA_RESTART: it is the child %d, %s", ended == child, describe(status));
    close_gate(go);
}

static uint32_t word;
static void wake(void) {
    __atomic_store_n(&word, 1, __ATOMIC_SEQ_CST);
    syscall(SYS_futex, &word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
}

static long futex_wait(struct timespec *limit) { return syscall(SYS_futex, &word, FUTEX_WAIT_PRIVATE, 0, limit, NULL, 0); }

TEST(futex) {
    struct timespec limit = {15, 0};
    help = wake;
    word = 0;
    INTERRUPT("without a limit", futex_wait(NULL));
    help = NULL;
    word = 0;
    INTERRUPT("with a limit", futex_wait(&limit));
}

static sem_t semaphore;
static void post(void) { sem_post(&semaphore); }

TEST(semaphore_of_the_library) {
    sem_init(&semaphore, 0, 0);
    help = post;
    INTERRUPT("sem_wait", sem_wait(&semaphore));
    sem_destroy(&semaphore);
}

static int holder, waiter;
static void unlock_file(void) { flock(holder, LOCK_UN); }
static void unlock_range(void) {
    struct flock range = {.l_type = F_UNLCK, .l_whence = SEEK_SET};
    fcntl(holder, F_OFD_SETLK, &range);
}

TEST(file_locks) {
    holder = MUST(open("file", O_RDWR | O_CREAT, 0600));
    waiter = MUST(open("file", O_RDWR));
    MUST(flock(holder, LOCK_EX));
    help = unlock_file;
    INTERRUPT("flock", flock(waiter, LOCK_EX));
    flock(waiter, LOCK_UN);
    struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
    MUST(fcntl(holder, F_OFD_SETLK, &range));
    help = unlock_range;
    INTERRUPT("fcntl, lock of an open file", fcntl(waiter, F_OFD_SETLKW, &range));
    close(holder), close(waiter);
    unlink("file");
}

// The kind that belongs to a process.
TEST(process_locks) {
    int fd = MUST(open("file", O_RDWR | O_CREAT, 0600));
    struct flock range = {.l_type = F_WRLCK, .l_whence = SEEK_SET};
    go = gate();
    Gate ready = gate();
    pid_t child = FORK(MUST(fcntl(fd, F_SETLK, &range)); give(ready); await(go));
    await(ready);
    help = let_child_end;
    INTERRUPT("fcntl", fcntl(fd, F_SETLKW, &range));
    say("%s", outcome(child));
    close(fd);
    close_gate(go);
    close_gate(ready);
    unlink("file");
}

TEST(semop) {
    int set = MUST(semget(IPC_PRIVATE, 1, 0600));
    struct sembuf down = {0, -1, 0};
    help = NULL;
    INTERRUPT("semop", semop(set, &down, 1));
    MUST(semctl(set, 0, IPC_RMID));
}

// Signals without a handler wake nobody up, if they do nothing.
TEST(ignored_signals) {
    MUST(pipe(ends));
    signal(SIGUSR1, SIG_IGN);
    pid_t child = FORK(
        outcome(FORK());
        for (int i = 0; i < 5; i++) {
            kill(getppid(), SIGUSR1);
            kill(getppid(), SIGWINCH);
            kill(getppid(), SIGCHLD);
            sleep_ms(5);
        }
        write_byte();
    );
    struct pollfd one = {.fd = ends[0], .events = POLLIN};
    SHOW(poll(&one, 1, 15000));
    say("%s", outcome(child));
    signal(SIGUSR1, SIG_DFL);
    close(ends[0]), close(ends[1]);
}

// Stopping and continuing a process does not end its calls either.
TEST(stopped_calls) {
    MUST(pipe(ends));
    Gate ready = gate();
    pid_t child = FORK(
        give(ready);
        int64_t start = now_ms();
        SHOW(poll(NULL, 0, 200));
        struct timespec time = {0, 200000000};
        SHOW(nanosleep(&time, NULL));
        say("at least 398 ms: %d", now_ms() - start >= 398);
        char byte;
        SHOW(read(ends[0], &byte, 1));
    );
    await(ready);
    for (int i = 0; i < 20; i++) {
        kill(child, SIGSTOP);
        MUST(waitpid(child, NULL, WUNTRACED));
        sleep_ms(5);
        kill(child, SIGCONT);
        sleep_ms(20);
    }
    write_byte();
    int status;
    while (waitpid(child, &status, 0) == child && !WIFEXITED(status)) {}
    say("%s", describe(status));
    close(ends[0]), close(ends[1]);
    close_gate(ready);
}
