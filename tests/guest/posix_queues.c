// POSIX message queues, and their files in /dev/mqueue.
#include "threads.h"
#include "signals.h"
#include "users.h"
#include <mqueue.h>

#define NAME "/queue"
#define FILE_OF_IT "/dev/mqueue/queue"

static mqd_t create(int flags) {
    return MUST(mq_open(NAME, O_CREAT | O_EXCL | O_RDWR | flags, 0600, NULL));
}

static void finish(mqd_t queue) {
    MUST(mq_close(queue));
    MUST(mq_unlink(NAME));
}

static void send_text(mqd_t queue, const char *text, unsigned priority) {
    MUST(mq_send(queue, text, strlen(text), priority));
}

static void receive_all(mqd_t queue) {
    char data[8192];
    unsigned priority;
    struct mq_attr attributes;
    while (MUST(mq_getattr(queue, &attributes)) == 0 && attributes.mq_curmsgs > 0) {
        ssize_t length = MUST(mq_receive(queue, data, sizeof data, &priority));
        say("priority %u: %s", priority, visible(data, length));
    }
}

static void show_attributes(mqd_t queue) {
    struct mq_attr attributes;
    MUST(mq_getattr(queue, &attributes));
    say("flags %#lx, %ld of %ld messages, up to %ld bytes each",
        attributes.mq_flags, attributes.mq_curmsgs, attributes.mq_maxmsg, attributes.mq_msgsize);
}

static struct timespec date_in(int milliseconds) {
    return from_now(CLOCK_REALTIME, milliseconds);
}

TEST(order) {
    mqd_t queue = create(0);
    show_attributes(queue);
    send_text(queue, "first of 1", 1);
    send_text(queue, "0", 0);
    send_text(queue, "second of 1", 1);
    send_text(queue, "the highest", 32767);
    send_text(queue, "", 5);
    send_text(queue, "third of 1", 1);
    show_attributes(queue);
    receive_all(queue);
    finish(queue);
}

TEST(attributes) {
    struct mq_attr attributes = {.mq_flags = O_NONBLOCK, .mq_maxmsg = 3, .mq_msgsize = 20, .mq_curmsgs = 7}, old;
    mqd_t queue = MUST(mq_open(NAME, O_CREAT | O_RDWR, 0600, &attributes));
    show_attributes(queue);
    // Every other value but O_NONBLOCK stays.
    attributes.mq_maxmsg = 5;
    SHOW(mq_setattr(queue, &attributes, &old));
    say("before: %#lx", old.mq_flags);
    show_attributes(queue);
    say("%#x", fcntl(queue, F_GETFL) & ~O_LARGEFILE);
    say("closes on exec: %d", fcntl(queue, F_GETFD));
    attributes.mq_flags = O_NONBLOCK | O_APPEND;
    SHOW(mq_setattr(queue, &attributes, NULL));
    SHOW(fcntl(queue, F_SETFL, 0));
    show_attributes(queue);
    // An existing queue keeps what it has.
    attributes = (struct mq_attr){.mq_maxmsg = 8, .mq_msgsize = 8};
    mqd_t again = MUST(mq_open(NAME, O_CREAT | O_RDONLY | O_NONBLOCK, 0600, &attributes));
    show_attributes(again);
    MUST(mq_close(again));
    finish(queue);
    SHOW(mq_getattr(queue, &attributes));
    SHOW(mq_getattr(0, &attributes));
}

static void try_size(long messages, long bytes) {
    struct mq_attr attributes = {.mq_maxmsg = messages, .mq_msgsize = bytes};
    mqd_t queue = mq_open(NAME, O_CREAT | O_EXCL | O_RDWR, 0600, &attributes);
    say("%ld messages, %ld bytes: %s", messages, bytes, queue == -1 ? error_name(errno) : "works");
    if (queue != -1) finish(queue);
}

TEST(sizes) {
    try_size(10, 8192);
    try_size(1, 1);
    try_size(11, 8192);
    try_size(10, 8193);
    try_size(0, 10);
    try_size(10, 0);
    try_size(-1, 10);
    try_size(10, -1);
    try_size(LONG_MAX, LONG_MAX);
}

TEST(limit_of_a_user) {
    mqd_t queues[20];
    char name[20];
    int count = 0;
    struct rlimit limit;
    MUST(getrlimit(RLIMIT_MSGQUEUE, &limit));
    say("%ld %ld", (long)limit.rlim_cur, (long)limit.rlim_max);
    while (count < COUNT(queues)) {
        snprintf(name, sizeof name, "/queue%d", count);
        queues[count] = mq_open(name, O_CREAT | O_RDWR, 0600, NULL);
        if (queues[count] == -1) break;
        count++;
    }
    say("%d queues, then %s", count, error_name(errno));
    SHOW(access("/dev/mqueue/queue9", F_OK));
    // One that nobody finds any more still counts, until it is closed.
    MUST(mq_unlink("/queue0"));
    SHOW(mq_open(name, O_CREAT | O_RDWR, 0600, NULL));
    MUST(mq_close(queues[0]));
    mqd_t another = MUST(mq_open(name, O_CREAT | O_RDWR, 0600, NULL));
    MUST(mq_close(another));
    MUST(mq_unlink(name));
    for (int i = 1; i < count; i++) {
        snprintf(name, sizeof name, "/queue%d", i);
        MUST(mq_close(queues[i]));
        MUST(mq_unlink(name));
    }
    limit.rlim_cur = 1000;
    MUST(setrlimit(RLIMIT_MSGQUEUE, &limit));
    try_size(1, 904);
    try_size(1, 905);
    limit.rlim_cur = limit.rlim_max;
    MUST(setrlimit(RLIMIT_MSGQUEUE, &limit));
}

// The calls themselves, because C libraries look at the first character.
static long open_name(const char *name, int flags) {
    long queue = syscall(SYS_mq_open, name, flags, 0600, NULL);
    if (queue == -1) return -1;
    close(queue);
    return 0;
}

static long remove_name(const char *name) {
    return syscall(SYS_mq_unlink, name);
}

TEST(names) {
    char longest[257] = {0};
    memset(longest, 'x', 256);
    SHOW(open_name("", O_CREAT | O_RDWR));
    SHOW(open_name("/a", O_CREAT | O_RDWR));
    SHOW(open_name("a/b", O_CREAT | O_RDWR));
    SHOW(open_name(".", O_CREAT | O_RDWR));
    SHOW(open_name("..", O_RDONLY));
    SHOW(open_name(longest, O_CREAT | O_RDWR));
    SHOW(open_name(longest + 1, O_CREAT | O_RDWR));
    SHOW(remove_name(longest + 1));
    SHOW(open_name((char *)1, O_CREAT | O_RDWR));
    SHOW(open_name("a", O_RDWR));
    SHOW(open_name("a", O_CREAT | O_EXCL | O_RDWR));
    SHOW(open_name("a", O_CREAT | O_EXCL | O_RDWR));
    SHOW(open_name("a", O_EXCL | O_RDWR));
    SHOW(open_name("a", O_CREAT | O_RDONLY));
    SHOW(open_name("a", O_ACCMODE));
    SHOW(syscall(SYS_mq_open, "a", O_CREAT | O_RDWR, 0600, 1));
    SHOW(remove_name("a"));
    SHOW(remove_name("a"));
    SHOW(remove_name(""));
    SHOW(remove_name("a/b"));
    SHOW(remove_name(".."));
}

TEST(errors) {
    struct mq_attr attributes = {.mq_maxmsg = 2, .mq_msgsize = 4};
    char data[4] = "abcd";
    unsigned priority;
    mqd_t queue = MUST(mq_open(NAME, O_CREAT | O_RDWR | O_NONBLOCK, 0600, &attributes));
    mqd_t reader = MUST(mq_open(NAME, O_RDONLY | O_NONBLOCK));
    mqd_t writer = MUST(mq_open(NAME, O_WRONLY | O_NONBLOCK));
    SHOW(mq_receive(queue, data, 4, NULL));
    SHOW(mq_receive(queue, data, 3, NULL));
    SHOW(mq_receive(writer, data, 4, NULL));
    SHOW(mq_send(queue, "abcde", 5, 0));
    SHOW(mq_send(queue, "abcd", 4, 32768));
    SHOW(mq_send(reader, "abcd", 4, 0));
    SHOW(mq_send(queue, (char *)1, 4, 0));
    SHOW(mq_send(writer, "abcd", 4, 0));
    SHOW(mq_send(writer, "ef", 2, 0));
    SHOW(mq_send(writer, "g", 1, 0));
    // The message is gone, although the program does not get it.
    SHOW(mq_receive(queue, (char *)1, 4, NULL));
    SHOW(mq_receive(queue, data, 4, &priority));
    say("%s", visible(data, 4));
    SHOW(mq_receive(-1, data, 4, NULL));
    SHOW(mq_receive(1, data, 4, NULL));
    SHOW(syscall(SYS_mq_timedsend, queue, "", 0, 0, &(struct timespec){0, 1000000000}));
    SHOW(syscall(SYS_mq_timedsend, queue, "", 0, 0, &(struct timespec){-1, 0}));
    SHOW(syscall(SYS_mq_timedsend, queue, "", 0, 0, 1));
    SHOW(syscall(SYS_mq_timedreceive, -1, data, 4, NULL, 1));
    SHOW(write(queue, "abc", 3));
    MUST(mq_close(reader));
    MUST(mq_close(writer));
    finish(queue);
}

TEST(end_of_a_wait) {
    char data[8192];
    mqd_t queue = create(0);
    struct timespec past = {0, 0}, soon = date_in(60);
    SHOW(mq_timedreceive(queue, data, sizeof data, NULL, &past));
    int64_t before = now_ms();
    SHOW(mq_timedreceive(queue, data, sizeof data, NULL, &soon));
    CHECK(now_ms() - before >= 50);
    for (int i = 0; i < 10; i++) send_text(queue, "x", i);
    soon = date_in(60);
    before = now_ms();
    SHOW(mq_timedsend(queue, "y", 1, 0, &soon));
    CHECK(now_ms() - before >= 50);
    // If it does not have to wait, the time does not matter.
    SHOW(mq_timedreceive(queue, data, sizeof data, NULL, &past));
    show_attributes(queue);
    finish(queue);
}

TEST(two_processes) {
    char data[8192];
    unsigned priority;
    long sum = 0;
    mqd_t queue = create(0);
    // The queue has room for ten, so the child has to wait.
    pid_t child = CHILD(for (int i = 1; i <= 500; i++) MUST(mq_send(queue, (char *)&i, sizeof i, 0)));
    for (int expected = 1; expected <= 500; expected++) {
        int got = 0;
        if (MUST(mq_receive(queue, data, sizeof data, &priority)) != sizeof got) break;
        memcpy(&got, data, sizeof got);
        CHECK(got == expected);
        sum += got;
    }
    say("%ld, %s", sum, outcome(child));
    // Now the other one waits first.
    child = CHILD(say("the child got %s", visible(data, mq_receive(queue, data, sizeof data, NULL))));
    sleep_ms(30);
    send_text(queue, "a message", 0);
    say("%s", outcome(child));
    finish(queue);
}

static atomic_int handled;

static void count_signal(int, siginfo_t *, void *) {
    handled++;
}

static void *poke(void *thread) {
    sleep_ms(50);
    pthread_kill((pthread_t)thread, SIGUSR1);
    SOON(handled > 0);
    sleep_ms(30);
    mqd_t queue = MUST(mq_open(NAME, O_WRONLY | O_NONBLOCK));
    mq_send(queue, "after it", 8, 0);
    mq_close(queue);
    return NULL;
}

TEST(signals) {
    char data[8192];
    mqd_t queue = create(0);
    for (int flags = 0; flags <= SA_RESTART; flags += SA_RESTART) {
        handle(SIGUSR1, count_signal, flags);
        handled = 0;
        pthread_t thread = start(poke, (long)pthread_self());
        ssize_t length = mq_receive(queue, data, sizeof data, NULL);
        say("%s: %s", flags ? "goes on" : "ends", length == -1 ? error_name(errno) : visible(data, length));
        join(thread);
        receive_all(queue);
    }
    signal(SIGUSR1, SIG_DFL);
    finish(queue);
}

static volatile sig_atomic_t notices;
static siginfo_t notice;

static void keep_notice(int, siginfo_t *info, void *) {
    notice = *info;
    notices++;
}

static int ask_for_notice(mqd_t queue, int value) {
    struct sigevent event = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGUSR2, .sigev_value.sival_int = value};
    return mq_notify(queue, &event);
}

static void show_notices(void) {
    if (notices > 0) {
        const char *sender = notice.si_pid == getpid() ? "itself" : "another process";
        say("%d with code %d and value %d, from %s", notices, notice.si_code, notice.si_value.sival_int, sender);
    } else {
        say("no notice");
    }
    notices = 0;
}

TEST(notices) {
    char data[8192];
    handle(SIGUSR2, keep_notice, SA_RESTART);
    mqd_t queue = create(0);
    SHOW(ask_for_notice(queue, 5));
    SHOW(ask_for_notice(queue, 6));
    send_text(queue, "1", 0);
    show_notices();
    // Once is all, and only if the queue was empty.
    MUST(mq_receive(queue, data, sizeof data, NULL));
    send_text(queue, "2", 0);
    show_notices();
    SHOW(ask_for_notice(queue, 7));
    send_text(queue, "3", 0);
    show_notices();
    receive_all(queue);
    say("%s", outcome(CHILD(send_text(queue, "4", 0))));
    CHECK(SOON(notices > 0));
    show_notices();
    receive_all(queue);
    // Whoever waits for a message gets it, and there is no notice.
    MUST(ask_for_notice(queue, 8));
    pid_t child = CHILD(say("%s", visible(data, mq_receive(queue, data, sizeof data, NULL))));
    sleep_ms(50);
    send_text(queue, "5", 0);
    say("%s", outcome(child));
    show_notices();
    // Another process cannot have one now, and cannot take it away.
    say("%s", outcome(CHILD(SHOW(ask_for_notice(queue, 9)); SHOW(mq_notify(queue, NULL)))));
    SHOW(ask_for_notice(queue, 10));
    SHOW(mq_notify(queue, NULL));
    SHOW(mq_notify(queue, NULL));
    send_text(queue, "6", 0);
    show_notices();
    receive_all(queue);
    // It ends with any descriptor that the process closes.
    MUST(ask_for_notice(queue, 11));
    close(MUST(dup(queue)));
    SHOW(ask_for_notice(queue, 12));
    MUST(mq_notify(queue, NULL));
    // Somebody who only wants to keep others from asking.
    SHOW(mq_notify(queue, &(struct sigevent){.sigev_notify = SIGEV_NONE}));
    SHOW(ask_for_notice(queue, 13));
    MUST(mq_notify(queue, NULL));
    SHOW(mq_notify(queue, &(struct sigevent){.sigev_notify = SIGEV_SIGNAL, .sigev_signo = 65}));
    SHOW(mq_notify(queue, &(struct sigevent){.sigev_notify = 9}));
    SHOW(mq_notify(1, &(struct sigevent){.sigev_notify = SIGEV_NONE}));
    SHOW(mq_notify(-1, NULL));
    signal(SIGUSR2, SIG_DFL);
    finish(queue);
}

static atomic_int value_of_thread;

static void run_by_notice(union sigval value) {
    value_of_thread = value.sival_int;
}

TEST(a_thread_for_a_notice) {
    mqd_t queue = create(0);
    struct sigevent event = {.sigev_notify = SIGEV_THREAD, .sigev_notify_function = run_by_notice, .sigev_value.sival_int = 42};
    SHOW(mq_notify(queue, &event));
    send_text(queue, "x", 0);
    CHECK(SOON(value_of_thread == 42));
    receive_all(queue);
    // The call itself wants a socket of a special kind.
    char bytes[32] = {0};
    int sockets[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, sockets));
    event = (struct sigevent){.sigev_notify = SIGEV_THREAD, .sigev_value.sival_ptr = bytes, .sigev_signo = sockets[0]};
    SHOW(syscall(SYS_mq_notify, queue, &event));
    event.sigev_signo = queue;
    SHOW(syscall(SYS_mq_notify, queue, &event));
    event.sigev_signo = -1;
    SHOW(syscall(SYS_mq_notify, queue, &event));
    event.sigev_value.sival_ptr = NULL;
    SHOW(syscall(SYS_mq_notify, queue, &event));
    event.sigev_value.sival_ptr = bytes;
    // What arrives: the same bytes, and at the end whether there is a message.
    int netlink = MUST(socket(AF_NETLINK, SOCK_RAW, 0));
    memcpy(bytes, "cookie", 6);
    event.sigev_signo = netlink;
    for (int with_message = 0; with_message <= 1; with_message++) {
        char got[40];
        SHOW(syscall(SYS_mq_notify, queue, &event));
        if (with_message) send_text(queue, "x", 0);
        else MUST(mq_notify(queue, NULL));
        say("%s", visible(got, recv(netlink, got, sizeof got, MSG_DONTWAIT)));
    }
    close(netlink);
    close(sockets[0]);
    close(sockets[1]);
    finish(queue);
}

static short ready(mqd_t queue) {
    struct pollfd wanted = {.fd = queue, .events = POLLIN | POLLOUT};
    MUST(poll(&wanted, 1, 0));
    return wanted.revents;
}

TEST(waiting_with_poll) {
    char data[8192];
    mqd_t queue = create(0);
    say("empty: %#x", ready(queue));
    send_text(queue, "x", 0);
    say("one: %#x", ready(queue));
    for (int i = 1; i < 10; i++) send_text(queue, "x", 0);
    say("full: %#x", ready(queue));
    for (int i = 0; i < 10; i++) MUST(mq_receive(queue, data, sizeof data, NULL));
    pid_t child = CHILD(sleep_ms(30); send_text(queue, "y", 0));
    struct pollfd wanted = {.fd = queue, .events = POLLIN};
    SHOW(poll(&wanted, 1, 5000));
    say("%#x, %s", wanted.revents, outcome(child));
    finish(queue);
}

static void show_file(void) {
    struct stat file;
    if (stat(FILE_OF_IT, &file)) say("%s", error_name(errno));
    else say("mode %o, %d %d, %ld bytes, %ld links", file.st_mode, file.st_uid, file.st_gid, (long)file.st_size, (long)file.st_nlink);
}

TEST(files) {
    handle(SIGUSR2, keep_notice, SA_RESTART);
    say("%s", listing("/dev/mqueue"));
    mqd_t queue = create(0);
    say("%s", listing("/dev/mqueue"));
    show_file();
    printf("%s", read_file(FILE_OF_IT)), fflush(stdout);
    send_text(queue, "abc", 0);
    send_text(queue, "defgh", 1);
    printf("%s", read_file(FILE_OF_IT)), fflush(stdout);
    receive_all(queue);
    // A file that is opened like any other
    int file = MUST(open(FILE_OF_IT, O_RDWR));
    send_text(file, "through a file", 0);
    receive_all(queue);
    char some[8] = {0};
    MUST(read(file, some, 7));
    say("%s", some);
    close(file);
    MUST(chmod(FILE_OF_IT, 0640));
    show_file();
    MUST(unlink(FILE_OF_IT));
    show_file();
    // It is still a queue.
    send_text(queue, "nobody else finds it", 0);
    receive_all(queue);
    SHOW(mq_unlink(NAME));
    MUST(mq_close(queue));
    // A new file here is a queue too.
    file = MUST(open(FILE_OF_IT, O_CREAT | O_RDWR, 0600));
    show_attributes(file);
    finish(file);
    signal(SIGUSR2, SIG_DFL);
}

TEST(other_users) {
    mqd_t queue = create(0);
    MUST(chmod(FILE_OF_IT, 0604));
    IN_CHILD(
        become(1000, 1000, 0);
        SHOW(mq_open(NAME, O_RDWR));
        SHOW(mq_open(NAME, O_WRONLY));
        SHOW(mq_open(NAME, O_CREAT | O_WRONLY, 0600, NULL));
        MUST(mq_close(MUST(mq_open(NAME, O_RDONLY))));
        SHOW(remove_name("queue"));
        umask(077);
        MUST(mq_close(MUST(mq_open("/own", O_CREAT | O_RDWR, 0666, NULL))));
    );
    struct stat file;
    MUST(stat("/dev/mqueue/own", &file));
    say("mode %o, %d %d", file.st_mode, file.st_uid, file.st_gid);
    SHOW(mq_unlink("/own"));
    finish(queue);
}
