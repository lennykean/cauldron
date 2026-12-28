// Every call that can wait: until something happens, while data comes in parts, or until a time is
// over. Pausing and saving interrupt all of them, and the program must not notice. So the more
// important check is `node tests/run.ts waiting_calls --rewind 1`.
// limit: 90
#include "signals.h"
#include "terminal.h"
#include "threads.h"
#include "unix.h"
#include <linux/futex.h>
#include <semaphore.h>
#include <spawn.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/ipc.h>
#include <sys/msg.h>
#include <sys/sem.h>
#include <sys/sendfile.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>

// After MOMENT something happens, or nothing does until TIME is up.
enum { MOMENT = 120, TIME = 250, A_LOT = 400000 };
static const struct timespec IN_TIME = {0, TIME * 1000000};

static char data[A_LOT], received[A_LOT];
static int ends[2];

// Runs something in a child process, and a moment later something here:
//   WAITS { SHOW(read(fd, text, 1)); } MEANWHILE { write(other, "x", 1); }
#define WAITS for (bool is_over = false; !is_over; is_over = true, end_wait()) \
    if ((waiter = MUST(fork())) == 0) for (;; _exit(0))
#define MEANWHILE else if (sleep_ms(MOMENT), true)

static pid_t waiter;

static void end_wait(void) {
    const char *how = outcome(waiter);
    if (strcmp(how, "exit 0")) say("%s", how);
}

// For calls that end by themselves. A busy PC can make them late, but not by that much.
#define SHOW_TIMED(call) do { \
    int64_t since = now_ms(); \
    const char *got = result(call); \
    int64_t took = now_ms() - since; \
    say("%s = %s, %s", #call, got, took < TIME ? "too early" : took > 8000 ? "much too late" : "in time"); \
} while (0)

static void open_ends(void) { MUST(pipe2(ends, O_CLOEXEC)); }
static void close_ends(void) { close_pair(ends); }

// Reads as slowly as somebody who has other things to do, and compares with what `fill` writes.
static void receive_slowly(int fd, size_t size) {
    size_t length = 0;
    ssize_t got;
    while (length < size && (got = read(fd, received + length, 7000 < size - length ? 7000 : size - length)) > 0) {
        length += got;
        sleep_ms(1);
    }
    fill(data, size, 0);
    say("%zu bytes arrived, %s", length, memcmp(data, received, size) ? "but not the right ones" : "in order");
}

// --- Data ----------------------------------------------------------------------------------------

TEST(reading) {
    char text[16] = {0};
    struct iovec parts[] = {{text, 2}, {text + 4, 4}};
    open_ends();
    WAITS {
        SHOW(read(ends[0], text, sizeof text));
        say("%s", text);
    } MEANWHILE {
        MUST(write(ends[1], "abc", 3));
    }
    WAITS {
        SHOW(readv(ends[0], parts, 2));
        say("%s %s", text, text + 4);
    } MEANWHILE {
        MUST(write(ends[1], "abcde", 5));
    }
    // The end is an answer too.
    WAITS {
        close(ends[1]);
        SHOW(read(ends[0], text, sizeof text));
    } MEANWHILE {
        close(ends[1]);
    }
    close(ends[0]);
}

TEST(writing_a_lot) {
    struct iovec parts[] = {{data, 100000}, {data + 100000, 1}, {data + 100001, A_LOT - 100001}};
    open_ends();
    fill(data, A_LOT, 0);
    WAITS { SHOW(write(ends[1], data, A_LOT)); } MEANWHILE { receive_slowly(ends[0], A_LOT); }
    WAITS { SHOW(writev(ends[1], parts, 3)); } MEANWHILE { receive_slowly(ends[0], A_LOT); }
    close_ends();
}

TEST(sending_a_lot) {
    int pair[2];
    struct iovec parts[] = {{data, 150000}, {data + 150000, A_LOT - 150000}};
    struct msghdr message = {.msg_iov = parts, .msg_iovlen = 2};
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    fill(data, A_LOT, 0);
    WAITS { SHOW(send(pair[1], data, A_LOT, 0)); } MEANWHILE { receive_slowly(pair[0], A_LOT); }
    WAITS { SHOW(sendmsg(pair[1], &message, 0)); } MEANWHILE { receive_slowly(pair[0], A_LOT); }
    close_pair(pair);
}

TEST(copying_a_lot) {
    fill(data, A_LOT, 0);
    int file = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(file, data, A_LOT));
    open_ends();
    WAITS {
        off_t from = 0;
        while (from < A_LOT && MUST(sendfile(ends[1], file, &from, A_LOT - from)) > 0) {}
        say("sendfile until %d", (int)from);
    } MEANWHILE {
        receive_slowly(ends[0], A_LOT);
    }
    WAITS {
        off_t from = 0;
        while (from < A_LOT && MUST(splice(file, &from, ends[1], NULL, A_LOT - from, 0)) > 0) {}
        say("splice until %d", (int)from);
    } MEANWHILE {
        receive_slowly(ends[0], A_LOT);
    }
    close_ends();
    close(file);
}

TEST(receiving) {
    int pair[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    fill(data, 100000, 0);
    // Several parts for one call.
    WAITS {
        SHOW(recv(pair[0], received, 100000, MSG_WAITALL));
        say("the same: %d", !memcmp(received, data, 100000));
    } MEANWHILE {
        for (int i = 0; i < 10; i++) {
            MUST(send(pair[1], data + i * 10000, 10000, 0));
            sleep_ms(10);
        }
    }
    WAITS { say("%s", take(pair[0], 100, 0)); } MEANWHILE { MUST(send(pair[1], "hello", 5, 0)); }
    close_pair(pair);
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
    WAITS { say("%s", take(pair[0], 100, 0)); } MEANWHILE { MUST(send(pair[1], "datagram", 8, 0)); }
    close_pair(pair);
}

// The call has to go on with the message where it was, in the middle of it.
TEST(sending_a_list) {
    int pair[2];
    enum { MESSAGES = 4, LENGTH = A_LOT / MESSAGES };
    struct iovec parts[MESSAGES];
    struct mmsghdr list[MESSAGES] = {0};
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    fill(data, A_LOT, 0);
    for (int i = 0; i < MESSAGES; i++) {
        parts[i] = (struct iovec){data + i * LENGTH, LENGTH};
        list[i].msg_hdr = (struct msghdr){.msg_iov = &parts[i], .msg_iovlen = 1};
    }
    WAITS {
        SHOW(sendmmsg(pair[1], list, MESSAGES, 0));
        for (int i = 0; i < MESSAGES; i++) say("%u", list[i].msg_len);
    } MEANWHILE {
        receive_slowly(pair[0], A_LOT);
    }
    close_pair(pair);
}

TEST(receiving_a_list) {
    int pair[2];
    enum { MESSAGES = 4 };
    char texts[MESSAGES][8] = {0};
    struct iovec parts[MESSAGES];
    struct mmsghdr list[MESSAGES] = {0};
    for (int i = 0; i < MESSAGES; i++) {
        parts[i] = (struct iovec){texts[i], sizeof texts[i]};
        list[i].msg_hdr = (struct msghdr){.msg_iov = &parts[i], .msg_iovlen = 1};
    }
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair));
    WAITS {
        SHOW(recvmmsg(pair[0], list, MESSAGES, 0, NULL));
        for (int i = 0; i < MESSAGES; i++) say("%u: %s", list[i].msg_len, texts[i]);
    } MEANWHILE {
        for (int i = 0; i < MESSAGES; i++) {
            MUST(send(pair[1], &"one\0two\0six\0ten"[i * 4], 3, 0));
            sleep_ms(20);
        }
    }
    // Whether the time is up only counts when a message has come. A busy PC can make the first one
    // late, so there is a lot of time.
    WAITS {
        struct timespec time = {1, 500000000};
        SHOW(recvmmsg(pair[0], list, MESSAGES, 0, &time));
        say("left: %d", (int)(time.tv_sec + time.tv_nsec));
    } MEANWHILE {
        MUST(send(pair[1], "soon", 4, 0));
        sleep_ms(2000);
        MUST(send(pair[1], "late", 4, 0));
    }
    close_pair(pair);
}

// All of it, with what the program gets to know besides the data.
TEST(receiving_a_message) {
    int pair[2];
    char control[CMSG_SPACE(sizeof(int))];
    struct iovec part = {received, 40000};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control};
    fill(data, 40000, 0);
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    WAITS {
        SHOW(recvmsg(pair[0], &message, MSG_WAITALL));
        say("the same: %d, control %zu, flags %#x", !memcmp(received, data, 40000), (size_t)message.msg_controllen, message.msg_flags);
    } MEANWHILE {
        for (int i = 0; i < 4; i++) {
            MUST(send(pair[1], data + i * 10000, 10000, 0));
            sleep_ms(20);
        }
    }
    // Looking takes nothing, and does not wait for the rest.
    Gate has_looked = gate();
    WAITS {
        SHOW(recv(pair[0], received, 40000, MSG_PEEK | MSG_WAITALL));
        give(has_looked);
        SHOW(recv(pair[0], received, 40000, MSG_WAITALL));
        say("the same: %d", !memcmp(received, data, 40000));
    } MEANWHILE {
        MUST(send(pair[1], data, 10000, 0));
        await(has_looked);
        for (int i = 1; i < 4; i++) {
            MUST(send(pair[1], data + i * 10000, 10000, 0));
            sleep_ms(20);
        }
    }
    close_gate(has_looked);
    // A file ends the call, although more could come.
    WAITS {
        message.msg_controllen = sizeof control;
        SHOW(recvmsg(pair[0], &message, MSG_WAITALL));
        say("control %zu", (size_t)message.msg_controllen);
    } MEANWHILE {
        struct cmsghdr *header = (struct cmsghdr *)control;
        *header = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
        memcpy(CMSG_DATA(header), &pair[0], sizeof(int));
        message.msg_controllen = sizeof control;
        part.iov_len = 3;
        MUST(sendmsg(pair[1], &message, 0));
    }
    close_pair(pair);
}

TEST(sockets_with_a_time) {
    int pair[2];
    struct timeval time = {0, TIME * 1000};
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    MUST(setsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &time, sizeof time));
    MUST(setsockopt(pair[0], SOL_SOCKET, SO_SNDTIMEO, &time, sizeof time));
    WAITS {
        ssize_t got = 0;
        const char *how = WAIT_IN_TICKS(TIME, got = recv(pair[0], received, 100, 0));
        say("receiving: %s, %s", result(got), how);
    }
    while (send(pair[0], data, 1000, MSG_DONTWAIT) > 0) {}
    WAITS {
        ssize_t got = 0;
        const char *how = WAIT_IN_TICKS(TIME, got = send(pair[0], data, 1000, 0));
        say("sending: %s, %s", result(got), how);
    }
    close_pair(pair);
}

TEST(connections) {
    int server = serve("socket", SOCK_STREAM), client = -1;
    WAITS {
        CHECK(MUST(accept(server, NULL, NULL)) > 0);
        say("accepted");
    } MEANWHILE {
        client = connected("socket", SOCK_STREAM);
    }
    close(client);
    // One fits into this queue. The next one waits.
    MUST(listen(server, 0));
    int first = connected("socket", SOCK_STREAM);
    WAITS {
        client = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
        SHOW(connect_to(client, "socket"));
    } MEANWHILE {
        close(MUST(accept(server, NULL, NULL)));
    }
    close(first), close(server);
}

TEST(opening_a_fifo) {
    char text[8] = {0};
    MUST(mkfifo("fifo", 0600));
    WAITS {
        int fd = MUST(open("fifo", O_RDONLY));
        SHOW(read(fd, text, sizeof text));
    } MEANWHILE {
        int fd = MUST(open("fifo", O_WRONLY));
        MUST(write(fd, "x", 1));
        close(fd);
    }
    WAITS {
        int fd = MUST(open("fifo", O_WRONLY));
        MUST(write(fd, "back", 4));
    } MEANWHILE {
        int fd = MUST(open("fifo", O_RDONLY));
        SHOW(read(fd, text, sizeof text));
        close(fd);
    }
}

TEST(a_terminal) {
    Pty pty = open_pty();
    char text[32];
    WAITS {
        say("%s", quote(text, read(pty.slave, text, sizeof text)));
    } MEANWHILE {
        MUST(write(pty.master, "half", 4));
        sleep_ms(30);
        MUST(write(pty.master, " a line\n", 8));
    }
    // A read that ends after some time without input.
    struct termios settings;
    make_raw(pty.slave);
    MUST(tcgetattr(pty.slave, &settings));
    settings.c_cc[VMIN] = 0, settings.c_cc[VTIME] = 3;
    MUST(tcsetattr(pty.slave, TCSANOW, &settings));
    WAITS { say("%s", WAIT_IN_TICKS(300, CHECK(read(pty.slave, text, sizeof text) == 0))); }
    close_pty(pty);
}

// --- Time -------------------------------------------------------------------------------------------

TEST(sleeping) {
    struct timespec until;
    WAITS { SHOW_TIMED(nanosleep(&IN_TIME, NULL)); }
    WAITS { SHOW_TIMED(clock_nanosleep(CLOCK_REALTIME, 0, &IN_TIME, NULL)); }
    WAITS {
        until = from_now(CLOCK_MONOTONIC, TIME);
        SHOW_TIMED(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &until, NULL));
    }
    WAITS {
        until = from_now(CLOCK_REALTIME, TIME);
        SHOW_TIMED(clock_nanosleep(CLOCK_REALTIME, TIMER_ABSTIME, &until, NULL));
    }
    WAITS {
        int64_t start = now_ms();
        for (int i = 0; i < 50; i++) sleep_ms(5);
        say("50 short ones: %s", waited(start, 250));
    }
}

TEST(waiting_in_vain) {
    struct epoll_event event;
    int set = MUST(epoll_create1(0));
    open_ends();
    struct pollfd one = {ends[0], POLLIN, 0};
    MUST(epoll_ctl(set, EPOLL_CTL_ADD, ends[0], &(struct epoll_event){.events = EPOLLIN}));
    WAITS { SHOW_TIMED(poll(&one, 1, TIME)); }
    WAITS { SHOW_TIMED(ppoll(&one, 1, &IN_TIME, NULL)); }
    WAITS { SHOW_TIMED(epoll_wait(set, &event, 1, TIME)); }
    WAITS { SHOW_TIMED(pselect(0, NULL, NULL, NULL, &IN_TIME, NULL)); }
    WAITS {
        struct timeval limit = {0, TIME * 1000};
        SHOW_TIMED(select(0, NULL, NULL, NULL, &limit));
        say("left: %d", (int)(limit.tv_sec + limit.tv_usec));
    }
    close(set);
    close_ends();
}

TEST(waiting_for_events) {
    char byte;
    struct epoll_event event;
    int set = MUST(epoll_create1(0));
    open_ends();
    struct pollfd one = {ends[0], POLLIN, 0};
    MUST(epoll_ctl(set, EPOLL_CTL_ADD, ends[0], &(struct epoll_event){.events = EPOLLIN, .data.u32 = 7}));
    WAITS {
        SHOW(poll(&one, 1, 9000));
        say("%s", events((unsigned short)one.revents));
    } MEANWHILE {
        MUST(write(ends[1], "x", 1));
    }
    MUST(read(ends[0], &byte, 1));
    WAITS {
        SHOW(epoll_wait(set, &event, 1, -1));
        say("%s for %u", events(event.events), event.data.u32);
    } MEANWHILE {
        MUST(write(ends[1], "x", 1));
    }
    MUST(read(ends[0], &byte, 1));
    WAITS {
        fd_set files;
        struct timeval limit = {9, 0};
        FD_ZERO(&files);
        FD_SET(ends[0], &files);
        SHOW(select(ends[0] + 1, &files, NULL, NULL, &limit));
        say("time is left: %d", limit.tv_sec < 9 && limit.tv_sec >= 1);
    } MEANWHILE {
        MUST(write(ends[1], "x", 1));
    }
    close(set);
    close_ends();
}

TEST(files_for_events) {
    uint64_t number = 0;
    int fd = MUST(eventfd(0, 0));
    WAITS {
        SHOW(read(fd, &number, 8));
        say("%d", (int)number);
    } MEANWHILE {
        number = 5;
        MUST(write(fd, &number, 8));
    }
    number = UINT64_MAX - 1;
    MUST(write(fd, &number, 8));
    WAITS {
        number = 3;
        SHOW(write(fd, &number, 8));
    } MEANWHILE {
        MUST(read(fd, &number, 8));
    }
    MUST(read(fd, &number, 8));
    say("then %d", (int)number);
    close(fd);

    WAITS {
        fd = MUST(timerfd_create(CLOCK_MONOTONIC, 0));
        MUST(timerfd_settime(fd, 0, &(struct itimerspec){.it_value = IN_TIME}, NULL));
        SHOW_TIMED(read(fd, &number, 8));
        say("%d time", (int)number);
    }

    block(SIGUSR1);
    WAITS {
        sigset_t set = only(SIGUSR1);
        struct signalfd_siginfo info;
        fd = MUST(signalfd(-1, &set, 0));
        SHOW(read(fd, &info, sizeof info));
        say("%s", signal_name(info.ssi_signo));
    } MEANWHILE {
        MUST(kill(waiter, SIGUSR1));
    }
    unblock(SIGUSR1);

    fd = MUST(inotify_init1(0));
    MUST(mkdir("folder", 0755));
    MUST(inotify_add_watch(fd, "folder", IN_CREATE));
    WAITS {
        char buffer[512] __attribute__((aligned(8)));
        CHECK(MUST(read(fd, buffer, sizeof buffer)) > 0);
        say("created: %s", ((struct inotify_event *)buffer)->name);
    } MEANWHILE {
        write_file("folder/new", "");
    }
    close(fd);
}

// An alarm neither stops nor starts again.
TEST(alarms) {
    block(SIGALRM);
    WAITS {
        sigset_t set = only(SIGALRM);
        int64_t start = now_ms();
        int number = 0;
        MUST(setitimer(ITIMER_REAL, &(struct itimerval){{0, 50000}, {0, 50000}}, NULL));
        for (int i = 0; i < 5; i++) sigwait(&set, &number);
        say("five times %s, %s", signal_name(number), waited(start, 250));
    }
    unblock(SIGALRM);
}

// --- Other processes and threads -------------------------------------------------------------------

static _Atomic int calls;
static void count(UNUSED int number, UNUSED siginfo_t *info, UNUSED void *context) { calls++; }

TEST(signals) {
    WAITS {
        handle(SIGUSR1, count, 0);
        SHOW(pause());
        say("%d", calls);
    } MEANWHILE {
        MUST(kill(waiter, SIGUSR1));
    }
    WAITS {
        sigset_t others = only(SIGUSR2);
        handle(SIGUSR1, count, 0), handle(SIGUSR2, count, 0);
        block(SIGUSR1);
        SHOW(sigsuspend(&others));
        say("%d, blocked again: %d, the other one is pending: %d", calls, is_blocked(SIGUSR1), is_pending(SIGUSR2));
    } MEANWHILE {
        // This one is blocked for as long as the call takes.
        MUST(kill(waiter, SIGUSR2));
        sleep_ms(30);
        MUST(kill(waiter, SIGUSR1));
    }
    block(SIGUSR1);
    WAITS {
        sigset_t set = only(SIGUSR1);
        say("sigwaitinfo: %s", signal_name(sigwaitinfo(&set, NULL)));
    } MEANWHILE {
        MUST(kill(waiter, SIGUSR1));
    }
    unblock(SIGUSR1);
    WAITS {
        sigset_t set = only(SIGUSR1);
        SHOW_TIMED(sigtimedwait(&set, NULL, &IN_TIME));
    }
}

ROLE(leave) { return 6; }

TEST(children) {
    WAITS { say("%s", outcome(FORK(sleep_ms(TIME); _exit(4)))); }
    WAITS {
        siginfo_t info = {0};
        FORK(sleep_ms(TIME); _exit(5));
        SHOW(waitid(P_ALL, 0, &info, WEXITED));
        say("%d", info.si_status);
    }
    // The parent waits until the child has a program of its own.
    WAITS {
        for (int i = 0; i < 20; i++) {
            pid_t child = -1;
            char *arguments[] = {"program", "@leave", NULL};
            int error = posix_spawn(&child, self, NULL, NULL, arguments, environ);
            const char *how = error ? error_name(error) : outcome(child);
            if (strcmp(how, "exit 6")) say("%s", how);
        }
        say("20 programs");
    }
}

static long futex(int *word, int operation, int value, const struct timespec *time, int bits) {
    return syscall(SYS_futex, word, operation, value, time, NULL, bits);
}

TEST(futexes) {
    int *word = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    WAITS { SHOW_TIMED(futex(word, FUTEX_WAIT, 0, &IN_TIME, 0)); }
    WAITS {
        struct timespec until = from_now(CLOCK_MONOTONIC, TIME);
        SHOW_TIMED(futex(word, FUTEX_WAIT_BITSET, 0, &until, FUTEX_BITSET_MATCH_ANY));
    }
    WAITS {
        while (__atomic_load_n(word, __ATOMIC_SEQ_CST) == 0) futex(word, FUTEX_WAIT, 0, NULL, 0);
        say("woken with %d", *word);
    } MEANWHILE {
        __atomic_store_n(word, 1, __ATOMIC_SEQ_CST);
        futex(word, FUTEX_WAKE, 1, NULL, 0);
    }
    MUST(munmap(word, 4096));
}

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t condition = PTHREAD_COND_INITIALIZER;
static int turn;

// Two threads take turns. A lost wake-up would stop them for ever.
static void *take_turns(void *argument) {
    int own = (int)(long)argument;
    for (int i = 0; i < 1000; i++) {
        pthread_mutex_lock(&mutex);
        while (turn != own) pthread_cond_wait(&condition, &mutex);
        turn = !own;
        pthread_cond_broadcast(&condition);
        pthread_mutex_unlock(&mutex);
    }
    return NULL;
}

TEST(threads) {
    WAITS {
        pthread_t one = start(take_turns, 0), other = start(take_turns, 1);
        join(one), join(other);
        say("2000 turns");
    }
    WAITS {
        struct timespec until = from_now(CLOCK_REALTIME, TIME);
        pthread_mutex_lock(&mutex);
        SHOW_TIMED(pthread_cond_timedwait(&condition, &mutex, &until));
    }
    WAITS {
        struct timespec until = from_now(CLOCK_REALTIME, TIME);
        sem_t semaphore;
        sem_init(&semaphore, 0, 0);
        SHOW_TIMED(sem_timedwait(&semaphore, &until));
    }
}

TEST(file_locks) {
    struct flock all = {.l_type = F_WRLCK, .l_whence = SEEK_SET}, none = {.l_type = F_UNLCK, .l_whence = SEEK_SET};
    int fd = MUST(open("lock", O_RDWR | O_CREAT, 0600));
    MUST(flock(fd, LOCK_EX));
    WAITS {
        int own = MUST(open("lock", O_RDWR));
        SHOW(flock(own, LOCK_EX));
    } MEANWHILE {
        MUST(flock(fd, LOCK_UN));
    }
    MUST(fcntl(fd, F_SETLK, &all));
    WAITS { SHOW(fcntl(fd, F_SETLKW, &all)); } MEANWHILE { MUST(fcntl(fd, F_SETLK, &none)); }
    MUST(fcntl(fd, F_OFD_SETLK, &all));
    WAITS {
        int own = MUST(open("lock", O_RDWR));
        SHOW(fcntl(own, F_OFD_SETLKW, &all));
    } MEANWHILE {
        MUST(fcntl(fd, F_OFD_SETLK, &none));
    }
    close(fd);
}

TEST(semaphores) {
    struct sembuf down = {0, -1, 0}, up = {0, 2, 0};
    int id = MUST(semget(IPC_PRIVATE, 1, 0600));
    WAITS { SHOW(semop(id, &down, 1)); } MEANWHILE { MUST(semop(id, &up, 1)); }
    say("%d is left", semctl(id, 0, GETVAL));
    MUST(semop(id, &down, 1));
    WAITS { SHOW_TIMED(semtimedop(id, &down, 1, &IN_TIME)); }
    WAITS { SHOW(semop(id, &down, 1)); } MEANWHILE { MUST(semctl(id, 0, IPC_RMID)); }
}

TEST(messages) {
    struct { long type; char text[4096]; } message = {3, "a message"};
    int id = MUST(msgget(IPC_PRIVATE, 0600)), sent = 0, left = 0;
    WAITS {
        SHOW(msgrcv(id, &message, sizeof message.text, 0, 0));
        say("%ld: %s", message.type, message.text);
    } MEANWHILE {
        MUST(msgsnd(id, &message, 10, 0));
    }
    while (msgsnd(id, &message, sizeof message.text, IPC_NOWAIT) == 0) sent++;
    WAITS {
        SHOW(msgsnd(id, &message, sizeof message.text, 0));
    } MEANWHILE {
        MUST(msgrcv(id, &message, sizeof message.text, 0, 0));
    }
    while (msgrcv(id, &message, sizeof message.text, 0, IPC_NOWAIT) > 0) left++;
    say("as many as before: %d", left == sent);
    MUST(msgctl(id, IPC_RMID, NULL));
}
