// Linux's own asynchronous input and output: io_setup, io_submit and io_getevents. nginx uses the
// calls as they are, and databases through libaio, which also looks into the ring of results.
// QEMU does not have these calls at all.
// wrong in qemu: contexts limits reads_and_writes mistakes cancel several_at_once full eventfd_tells pipes the_ring waiting interrupted signal_mask destroyed_while_waiting fork_and_exec
#include "test.h"
#include <linux/aio_abi.h>
#include <pthread.h>
#include <sys/eventfd.h>

typedef struct iocb Request;
typedef struct io_event Event;

// The beginning of what a context points to. libaio knows it too.
typedef struct {
    unsigned id, count, head, tail, magic, compatible, incompatible, header_length;
} Ring;

static int set_up(unsigned count, aio_context_t *context) { return syscall(SYS_io_setup, count, context); }
static int destroy(aio_context_t context) { return syscall(SYS_io_destroy, context); }
static int submit(aio_context_t context, long count, Request **requests) { return syscall(SYS_io_submit, context, count, requests); }

static int get_events(aio_context_t context, long least, long most, Event *events, struct timespec *timeout) {
    return syscall(SYS_io_getevents, context, least, most, events, timeout);
}

static aio_context_t new_context(unsigned count) {
    aio_context_t context = 0;
    MUST(set_up(count, &context));
    return context;
}

static int new_file(const char *content) {
    int fd = MUST(open("aio.txt", O_RDWR | O_CREAT | O_TRUNC, 0600));
    MUST(write(fd, content, strlen(content)));
    unlink("aio.txt");
    return fd;
}

static Request request(int operation, int fd, void *data, size_t length, off_t offset) {
    return (Request){
        .aio_data = 42, .aio_lio_opcode = operation, .aio_fildes = fd,
        .aio_buf = (uintptr_t)data, .aio_nbytes = length, .aio_offset = offset,
    };
}

static int submit_one(aio_context_t context, Request *request) {
    return submit(context, 1, &request);
}

// Submits one request, waits for it, and says what became of it.
static const char *result_of(aio_context_t context, Request request) {
    static char text[100];
    if (submit_one(context, &request) == -1) return error_name(errno);
    Event event;
    if (get_events(context, 1, 1, &event, NULL) != 1) return "no event";
    if (event.data != request.aio_data || event.obj != (uintptr_t)&request || event.res2) return "the wrong event";
    if (event.res < 0) snprintf(text, sizeof text, "event with %s", error_name(-event.res));
    else snprintf(text, sizeof text, "event with %d", (int)event.res);
    return text;
}

TEST(contexts) {
    aio_context_t context = 0;
    SHOW(set_up(0, &context));
    SHOW(set_up(10, &context));
    say("it has a value: %s", context ? "yes" : "no");
    aio_context_t same = context;
    SHOW(set_up(10, &same));
    aio_context_t second = new_context(1);
    say("another one: %s", second != context ? "yes" : "no");
    SHOW(destroy(second));
    SHOW(destroy(context));
    SHOW(destroy(context));
    SHOW(destroy(0));
    SHOW(submit(0, 0, NULL));
    SHOW(set_up(10, NULL));
    SHOW(set_up(10, (void *)8));
}

// In Docker, all containers share the limit of 65536 requests.
TEST(limits) {
    aio_context_t context = 0, second = 0;
    SHOW(set_up(1 << 30, &context));
    SHOW(set_up(65537, &context));
    say("no context: %s", context ? "no" : "yes");
    SHOW(set_up(40000, &context));
    SHOW(set_up(40000, &second));
    SHOW(destroy(context));
    SHOW(set_up(40000, &second));
    SHOW(destroy(second));
}

TEST(reads_and_writes) {
    aio_context_t context = new_context(10);
    int fd = new_file("hello world");
    char data[20] = "";
    say("read: %s", result_of(context, request(IOCB_CMD_PREAD, fd, data, 5, 6)));
    say("data: %s", data);
    say("read at the end: %s", result_of(context, request(IOCB_CMD_PREAD, fd, data, sizeof data, 8)));
    say("read behind it: %s", result_of(context, request(IOCB_CMD_PREAD, fd, data, sizeof data, 100)));
    say("write: %s", result_of(context, request(IOCB_CMD_PWRITE, fd, "WORLD!", 6, 6)));
    struct iovec parts[] = {{data, 3}, {data + 10, 4}};
    say("read in parts: %s", result_of(context, request(IOCB_CMD_PREADV, fd, parts, 2, 5)));
    say("data: %.3s, %.4s", data, data + 10);
    struct iovec texts[] = {{"HE", 2}, {"LLO", 3}};
    say("write in parts: %s", result_of(context, request(IOCB_CMD_PWRITEV, fd, texts, 2, 0)));
    say("sync: %s", result_of(context, request(IOCB_CMD_FSYNC, fd, NULL, 0, 0)));
    say("data only: %s", result_of(context, request(IOCB_CMD_FDSYNC, fd, NULL, 0, 0)));
    memset(data, 0, sizeof data);
    MUST(pread(fd, data, sizeof data, 0));
    say("the file: %s", data);
    say("its position: %d", (int)lseek(fd, 0, SEEK_CUR));
    close(fd);
    destroy(context);
}

TEST(mistakes) {
    aio_context_t context = new_context(4);
    int fd = new_file("text");
    int reader = MUST(open("/dev/null", O_RDONLY)), writer = MUST(open("/dev/null", O_WRONLY));
    char data[10];
    say("no file: %s", result_of(context, request(IOCB_CMD_PREAD, 999, data, 1, 0)));
    say("write to a reader: %s", result_of(context, request(IOCB_CMD_PWRITE, reader, data, 1, 0)));
    say("read from a writer: %s", result_of(context, request(IOCB_CMD_PREAD, writer, data, 1, 0)));
    say("unknown: %s", result_of(context, request(77, fd, data, 1, 0)));
    say("negative position: %s", result_of(context, request(IOCB_CMD_PREAD, fd, data, 1, -5)));
    say("bad buffer: %s", result_of(context, request(IOCB_CMD_PREAD, fd, (void *)8, 1, 0)));
    Request reserved = request(IOCB_CMD_PREAD, fd, data, 1, 0);
    reserved.aio_reserved2 = 1;
    say("reserved: %s", result_of(context, reserved));
    SHOW(submit(context, -1, NULL));
    SHOW(submit(context, 0, NULL));
    SHOW(submit(context, 1, (Request **)8));
    Request *nowhere = (Request *)8;
    SHOW(submit(context, 1, &nowhere));
    Event event;
    SHOW(get_events(context, 2, 1, &event, NULL));
    SHOW(get_events(context, -1, 1, &event, NULL));
    SHOW(get_events(context, 0, 1, &event, &(struct timespec){0}));
    SHOW(get_events(context, 1, 1, &event, (void *)8));
    SHOW(get_events(0, 1, 1, &event, (void *)8));
    SHOW(get_events(0, 1, 1, &event, NULL));
    Request sync = request(IOCB_CMD_FSYNC, fd, NULL, 1, 0);
    say("sync with a length: %s", result_of(context, sync));
    Request flags = request(IOCB_CMD_PREAD, fd, data, 1, 0);
    flags.aio_rw_flags = 1 << 20;
    say("unknown flags: %s", result_of(context, flags));
    say("a list that is not there: %s", result_of(context, request(IOCB_CMD_PREADV, fd, (void *)8, 1, 0)));
    int folder = MUST(open(".", O_RDONLY));
    say("a folder: %s", result_of(context, request(IOCB_CMD_PREAD, folder, data, 1, 0)));
    close(folder);
    close(fd);
    close(reader);
    close(writer);
    destroy(context);
}

TEST(cancel) {
    aio_context_t context = new_context(4);
    int fd = new_file("text");
    char data[4];
    Request one = request(IOCB_CMD_PREAD, fd, data, 4, 0);
    Event event;
    SHOW(syscall(SYS_io_cancel, context, &one, &event));
    MUST(submit_one(context, &one));
    SHOW(get_events(context, 1, 1, &event, NULL));
    SHOW(syscall(SYS_io_cancel, context, &one, &event));
    SHOW(syscall(SYS_io_cancel, 0, &one, &event));
    SHOW(syscall(SYS_io_cancel, context, NULL, &event));
    close(fd);
    destroy(context);
}

TEST(several_at_once) {
    aio_context_t context = new_context(8);
    int fd = new_file("0123456789");
    char data[8] = "";
    Request requests[8], *list[8];
    for (int i = 0; i < 8; i++) {
        requests[i] = request(IOCB_CMD_PREAD, fd, data + i, 1, i);
        requests[i].aio_data = i;
        list[i] = &requests[i];
    }
    SHOW(submit(context, 7, list));
    Event events[8];
    int count = 0, seen = 0;
    while (count < 7) {
        int got = MUST(get_events(context, 1, 3, events, NULL));
        if (got <= 0) break;
        for (int i = 0; i < got; i++) seen |= 1 << events[i].data;
        count += got;
    }
    say("%d events, for %x: %.7s", count, seen, data);
    // It stops at the first mistake, and the ones before that count.
    requests[2].aio_lio_opcode = 77;
    SHOW(submit(context, 4, list));
    SHOW(get_events(context, 2, 8, events, NULL));
    SHOW(submit(context, 1, list + 2));
    close(fd);
    destroy(context);
}

// Results that nobody takes keep their place. There are more places than were asked for.
TEST(full) {
    aio_context_t context = new_context(8);
    int fd = new_file("text"), count = 0;
    char data;
    Request one = request(IOCB_CMD_PREAD, fd, &data, 1, 0);
    while (count < 100000 && submit_one(context, &one) == 1) count++;
    say("at least 8: %s, then %s", count >= 8 ? "yes" : "no", error_name(errno));
    static Event events[100000];
    say("all are there: %s", get_events(context, count, 100000, events, NULL) == count ? "yes" : "no");
    say("again: %s", result_of(context, one));
    close(fd);
    destroy(context);
}

TEST(eventfd_tells) {
    aio_context_t context = new_context(8);
    int fd = new_file("0123456789"), told = MUST(eventfd(0, EFD_NONBLOCK));
    char data[3];
    Request requests[3], *list[3];
    for (int i = 0; i < 3; i++) {
        requests[i] = request(IOCB_CMD_PREAD, fd, data + i, 1, i);
        requests[i].aio_flags = IOCB_FLAG_RESFD;
        requests[i].aio_resfd = told;
        list[i] = &requests[i];
    }
    MUST(submit(context, 3, list));
    uint64_t sum = 0;
    for (uint64_t count; sum < 3; sum += count) {
        struct pollfd item = {.fd = told, .events = POLLIN};
        MUST(poll(&item, 1, 1000));
        if (MUST(read(told, &count, sizeof count)) < 0) break;
    }
    say("it counts %d", (int)sum);
    Event events[3];
    SHOW(get_events(context, 3, 3, events, NULL));
    requests[0].aio_resfd = fd;
    SHOW(submit(context, 1, list));
    requests[0].aio_resfd = 999;
    SHOW(submit(context, 1, list));
    close(fd);
    close(told);
    destroy(context);
}

// They have no position, so that of the request does not count.
TEST(pipes) {
    aio_context_t context = new_context(8);
    int ends[2];
    MUST(pipe2(ends, O_NONBLOCK));
    char data[10] = "";
    say("nothing to read: %s", result_of(context, request(IOCB_CMD_PREAD, ends[0], data, 9, 0)));
    say("write: %s", result_of(context, request(IOCB_CMD_PWRITE, ends[1], "hello", 5, 100)));
    say("read: %s", result_of(context, request(IOCB_CMD_PREAD, ends[0], data, 9, 100)));
    say("data: %s", data);
    say("sync: %s", result_of(context, request(IOCB_CMD_FSYNC, ends[1], NULL, 0, 0)));
    close(ends[0]);
    signal(SIGPIPE, SIG_IGN);
    say("nobody reads: %s", result_of(context, request(IOCB_CMD_PWRITE, ends[1], "hello", 5, 0)));
    signal(SIGPIPE, SIG_DFL);
    close(ends[1]);
    destroy(context);
}

TEST(the_ring) {
    aio_context_t context = new_context(5);
    if (!context) return;
    Ring *ring = (Ring *)context;
    say("magic %x, features %u and %u, header of %u bytes", ring->magic, ring->compatible, ring->incompatible, ring->header_length);
    say("empty: %s, room for 5: %s", ring->head == ring->tail ? "yes" : "no", ring->count >= 5 ? "yes" : "no");
    int fd = new_file("text");
    char data[4];
    Request one = request(IOCB_CMD_PREAD, fd, data, 4, 0);
    MUST(submit_one(context, &one));
    while (__atomic_load_n(&ring->tail, __ATOMIC_ACQUIRE) == ring->head) sched_yield();
    Event *event = (Event *)((char *)ring + ring->header_length) + ring->head;
    say("in the ring: %d for %d", (int)event->res, (int)event->data);
    Event events[1];
    SHOW(get_events(context, 1, 1, events, NULL));
    say("empty: %s", ring->head == ring->tail ? "yes" : "no");
    close(fd);
    destroy(context);
}

static void *submit_later(void *argument) {
    aio_context_t context = *(aio_context_t *)argument;
    sleep_ms(30);
    static char data[4];
    int fd = new_file("text");
    Request one = request(IOCB_CMD_PREAD, fd, data, 4, 0);
    MUST(submit_one(context, &one));
    sleep_ms(10);
    close(fd);
    return NULL;
}

TEST(waiting) {
    aio_context_t context = new_context(5);
    Event events[2];
    int64_t start = now_ms();
    SHOW(get_events(context, 1, 1, events, &(struct timespec){.tv_nsec = 20000000}));
    say("it waited: %s", now_ms() - start >= 19 ? "yes" : "no");
    pthread_t thread;
    pthread_create(&thread, NULL, submit_later, &context);
    SHOW(get_events(context, 1, 2, events, NULL));
    pthread_join(thread, NULL);
    destroy(context);
}

static volatile int alarms;
static void on_alarm(int signal) { (void)signal; alarms++; }

TEST(interrupted) {
    aio_context_t context = new_context(5);
    struct sigaction action = {.sa_handler = on_alarm, .sa_flags = SA_RESTART};
    MUST(sigaction(SIGALRM, &action, NULL));
    struct itimerval soon = {.it_value.tv_usec = 20000};
    MUST(setitimer(ITIMER_REAL, &soon, NULL));
    Event event;
    SHOW(get_events(context, 1, 1, &event, NULL));
    signal(SIGALRM, SIG_DFL);
    destroy(context);
}

TEST(signal_mask) {
    aio_context_t context = new_context(5);
    struct { const sigset_t *mask; size_t size; } mask;
    struct sigaction action = {.sa_handler = on_alarm};
    MUST(sigaction(SIGUSR1, &action, NULL));
    sigset_t blocked, before, none, now;
    sigemptyset(&none);
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGUSR1);
    MUST(sigprocmask(SIG_BLOCK, &blocked, &before));
    alarms = 0;
    raise(SIGUSR1);
    Event event;
    struct timespec soon = {.tv_nsec = 10000000};
    SHOW(syscall(SYS_io_pgetevents, context, 1, 1, &event, &soon, NULL));
    say("handled: %d", alarms);
    mask.mask = &none, mask.size = 8;
    SHOW(syscall(SYS_io_pgetevents, context, 1, 1, &event, NULL, &mask));
    say("handled: %d", alarms);
    MUST(sigprocmask(SIG_SETMASK, NULL, &now));
    say("blocked again: %s", sigismember(&now, SIGUSR1) ? "yes" : "no");
    mask.size = 4;
    SHOW(syscall(SYS_io_pgetevents, context, 1, 1, &event, NULL, &mask));
    SHOW(syscall(SYS_io_pgetevents, context, 1, 1, &event, NULL, (void *)8));
    MUST(sigprocmask(SIG_SETMASK, &before, NULL));
    signal(SIGUSR1, SIG_DFL);
    destroy(context);
}

static void *destroy_later(void *context) {
    sleep_ms(30);
    MUST(destroy(*(aio_context_t *)context));
    return NULL;
}

TEST(destroyed_while_waiting) {
    aio_context_t context = new_context(5);
    pthread_t thread;
    pthread_create(&thread, NULL, destroy_later, &context);
    Event event;
    SHOW(get_events(context, 1, 1, &event, NULL));
    pthread_join(thread, NULL);
}

ROLE(use_context) {
    aio_context_t context = strtoull(argv[0], NULL, 16);
    Event event;
    say("  after exec: %s", get_events(context, 0, 1, &event, NULL) == -1 ? error_name(errno) : "still there");
    return 0;
}

// A child has a copy of the memory, but the context stays with the parent.
TEST(fork_and_exec) {
    aio_context_t context = new_context(5);
    int fd = new_file("text");
    char data[4];
    Event event;
    Request one = request(IOCB_CMD_PREAD, fd, data, 4, 0);
    MUST(submit_one(context, &one));
    pid_t child = fork();
    if (!child) {
        say("  submit in the child: %s", submit_one(context, &one) == -1 ? error_name(errno) : "works");
        say("  events in the child: %s", get_events(context, 0, 1, &event, NULL) == -1 ? error_name(errno) : "work");
        say("  destroy in the child: %s", destroy(context) == -1 ? error_name(errno) : "works");
        say("  one of its own: %s", result_of(new_context(5), one));
        _exit(0);
    }
    waitpid(child, NULL, 0);
    SHOW(get_events(context, 1, 1, &event, NULL));
    say("the parent goes on: %s", result_of(context, one));
    child = fork();
    if (!child) {
        aio_context_t own = new_context(5);
        char number[20];
        snprintf(number, sizeof number, "%llx", (unsigned long long)own);
        execl(self, self, "@use_context", number, NULL);
        _exit(1);
    }
    waitpid(child, NULL, 0);
    close(fd);
    destroy(context);
}
