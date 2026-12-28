// Programs that work for a while, and whose result says whether anything went wrong on the
// way. By themselves they are easy. But with `tests/run.ts --rewind SEED`, the machine is saved
// while they run, and goes back to there again and again.
//
// With SCALE=5 everything takes about five times as long, and has another result.
#include "test.h"
#include <arpa/inet.h>
#include <linux/aio_abi.h>
#include <linux/futex.h>
#include <netinet/in.h>
#include <pthread.h>
#include <spawn.h>
#include <stdatomic.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/sendfile.h>
#include <sys/timerfd.h>
#include <sys/un.h>
#include <termios.h>

static int scale(void) {
    const char *text = getenv("SCALE");
    return text ? atoi(text) : 1;
}

// A digest that depends on the order.
static uint64_t mix(uint64_t digest, uint64_t value) {
    digest = (digest ^ value) * 0x9E3779B97F4A7C15;
    return digest ^ digest >> 29;
}

static uint64_t mix_bytes(uint64_t digest, const void *data, size_t length) {
    const uint8_t *bytes = data;
    uint64_t word;
    for (; length >= sizeof word; bytes += sizeof word, length -= sizeof word) {
        memcpy(&word, bytes, sizeof word);
        digest = mix(digest, word);
    }
    while (length--) digest = mix(digest, *bytes++);
    return digest;
}

static uint32_t pick(uint64_t *state, uint32_t below) {
    *state = *state * 0x5851F42D4C957F2D + 0x14057B7EF767814F;
    return (*state >> 33) % below;
}

static void fill(uint64_t *state, void *data, size_t length) {
    uint8_t *bytes = data;
    for (size_t i = 0; i < length; i++) bytes[i] = pick(state, 256);
}

static void read_all(int fd, void *data, size_t length) {
    for (size_t done = 0; done < length;) {
        ssize_t got = read(fd, (char *)data + done, length - done);
        if (got == -1 && errno == EINTR) continue;
        if (got <= 0) {
            say("read: %s", got ? error_name(errno) : "the end");
            _exit(99);
        }
        done += got;
    }
}

static void write_all(int fd, const void *data, size_t length) {
    for (size_t done = 0; done < length;) {
        ssize_t put = write(fd, (const char *)data + done, length - done);
        if (put == -1 && errno == EINTR) continue;
        if (put == -1) {
            say("write: %s", error_name(errno));
            _exit(99);
        }
        done += put;
    }
}

// --- One process ------------------------------------------------------------------------

TEST(memory) {
    enum { WORDS = 1 << 18, BLOCKS = 40 };
    uint64_t state = 1, digest = 0;
    uint64_t *table = malloc(WORDS * sizeof *table);
    for (int i = 0; i < WORDS; i++) table[i] = mix(i, 7);
    // Mappings come and go, so the program uses other addresses at each moment.
    struct { uint64_t *at, value; size_t words; } blocks[BLOCKS] = {};
    int wrong = 0;
    for (int round = 0; round < 400 * scale(); round++) {
        for (int i = 0; i < 2000; i++) {
            uint32_t from = pick(&state, WORDS), to = pick(&state, WORDS);
            digest = mix(digest, table[from]);
            table[to] = digest;
        }
        int index = pick(&state, BLOCKS);
        if (blocks[index].at) {
            for (size_t i = 0; i < blocks[index].words; i += 97) wrong += blocks[index].at[i] != blocks[index].value + i;
            munmap(blocks[index].at, blocks[index].words * 8);
            blocks[index].at = NULL;
        } else {
            blocks[index].words = 512 * (1 + pick(&state, 64));
            blocks[index].value = digest;
            blocks[index].at = MUST(mmap(NULL, blocks[index].words * 8, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
            for (size_t i = 0; i < blocks[index].words; i++) {
                wrong += blocks[index].at[i] != 0;
                blocks[index].at[i] = digest + i;
            }
        }
    }
    for (int i = 0; i < BLOCKS; i++) if (blocks[i].at) munmap(blocks[i].at, blocks[i].words * 8);
    say("%016" PRIx64 ", %d wrong", mix_bytes(digest, table, WORDS * sizeof *table), wrong);
    free(table);
}

// --- Several processes ---------------------------------------------------------------------

// Passes blocks of different sizes on, and changes every byte.
static void pass_on(int from, int to, uint8_t key) {
    static uint8_t data[9000];
    for (ssize_t got; (got = read(from, data, 1 + (key * 37 + data[0]) % sizeof data)) != 0;) {
        if (got == -1 && errno == EINTR) continue;
        if (got == -1) _exit(98);
        for (ssize_t i = 0; i < got; i++) data[i] ^= key;
        write_all(to, data, got);
    }
}

TEST(pipes) {
    enum { STAGES = 3 };
    size_t total = 300000 * scale();
    Gate gates[STAGES + 1];
    for (int i = 0; i <= STAGES; i++) gates[i] = gate();
    pid_t children[STAGES + 1];
    for (int stage = 0; stage < STAGES; stage++) {
        children[stage] = FORK(
            for (int i = 0; i <= STAGES; i++) {
                if (i != stage) close(gates[i].wait);
                if (i != stage + 1) close(gates[i].give);
            }
            pass_on(gates[stage].wait, gates[stage + 1].give, stage + 11);
        );
    }
    children[STAGES] = FORK(
        static uint8_t data[5000];
        uint64_t state = 3;
        for (size_t left = total; left > 0;) {
            size_t size = 1 + pick(&state, sizeof data);
            if (size > left) size = left;
            fill(&state, data, size);
            write_all(gates[0].give, data, size);
            left -= size;
        }
    );
    for (int i = 0; i <= STAGES; i++) close(gates[i].give);
    for (int i = 0; i < STAGES; i++) close(gates[i].wait);
    static uint8_t data[8192];
    uint64_t digest = 0;
    size_t length = 0;
    for (ssize_t got; (got = read(gates[STAGES].wait, data, sizeof data)) != 0;) {
        if (got == -1 && errno == EINTR) continue;
        if (got == -1) break;
        for (ssize_t i = 0; i < got; i++) digest = mix(digest, data[i]);
        length += got;
    }
    close(gates[STAGES].wait);
    for (int i = 0; i <= STAGES; i++) if (strcmp(outcome(children[i]), "exit 0")) say("A child failed");
    say("%zu bytes, %016" PRIx64, length, digest);
}

ROLE(answer) {
    uint64_t digest = 0;
    int number = atoi(argv[0]);
    for (int i = 0; i < 3000; i++) digest = mix(digest, number + i);
    write_all(1, &digest, sizeof digest);
    return number % 100;
}

TEST(children) {
    uint64_t digest = 0;
    int wrong = 0;
    for (int round = 0; round < 24 * scale(); round++) {
        Gate results = gate();
        char number[12];
        snprintf(number, sizeof number, "%d", round);
        pid_t child = -1;
        if (round % 3 == 2) {
            posix_spawn_file_actions_t actions;
            posix_spawn_file_actions_init(&actions);
            posix_spawn_file_actions_adddup2(&actions, results.give, 1);
            char *arguments[] = {(char *)self, "@answer", number, NULL};
            errno = posix_spawn(&child, self, &actions, NULL, arguments, environ);
            if (errno) say("posix_spawn: %s", error_name(errno));
            posix_spawn_file_actions_destroy(&actions);
        } else {
            child = round % 3 ? vfork() : fork();
            if (child == 0) {
                dup2(results.give, 1);
                execl(self, self, "@answer", number, NULL);
                _exit(97);
            }
        }
        // A second one that never becomes another program, and has a child itself.
        pid_t other = FORK(
            pid_t third = FORK(_exit(round % 50));
            int status = 0;
            while (waitpid(third, &status, 0) == -1 && errno == EINTR) {}
            _exit(WEXITSTATUS(status) + 1);
        );
        close(results.give);
        uint64_t value;
        read_all(results.wait, &value, sizeof value);
        close(results.wait);
        digest = mix(digest, value);
        int status = 0;
        while (waitpid(child, &status, 0) == -1 && errno == EINTR) {}
        wrong += !WIFEXITED(status) || WEXITSTATUS(status) != round % 100;
        while (waitpid(other, &status, 0) == -1 && errno == EINTR) {}
        wrong += !WIFEXITED(status) || WEXITSTATUS(status) != round % 50 + 1;
    }
    say("%016" PRIx64 ", %d wrong", digest, wrong);
}

// --- Threads ---------------------------------------------------------------------------------

enum { WORKERS = 4, ITEMS = 24 };

static struct {
    pthread_mutex_t mutex;
    pthread_cond_t has_work, is_done;
    int next, done, round;
    bool is_over;
    uint64_t values[ITEMS];
} work = {.mutex = PTHREAD_MUTEX_INITIALIZER, .has_work = PTHREAD_COND_INITIALIZER, .is_done = PTHREAD_COND_INITIALIZER};

static _Thread_local uint64_t own;

static void *do_work(void *number) {
    own = (uintptr_t)number;
    pthread_mutex_lock(&work.mutex);
    for (;;) {
        while (work.next == ITEMS && !work.is_over) pthread_cond_wait(&work.has_work, &work.mutex);
        if (work.is_over) break;
        int item = work.next++;
        uint64_t value = work.values[item];
        pthread_mutex_unlock(&work.mutex);
        for (int i = 0; i < 300; i++) value = mix(value, i);
        own++;
        pthread_mutex_lock(&work.mutex);
        work.values[item] = value;
        if (++work.done == ITEMS) pthread_cond_signal(&work.is_done);
    }
    pthread_mutex_unlock(&work.mutex);
    return (void *)(uintptr_t)(own - (uintptr_t)number);
}

TEST(threads) {
    work.is_over = false;
    work.next = ITEMS;
    for (int i = 0; i < ITEMS; i++) work.values[i] = i;
    pthread_t threads[WORKERS];
    for (uintptr_t i = 0; i < WORKERS; i++) pthread_create(&threads[i], NULL, do_work, (void *)(i * 1000000));
    int rounds = 150 * scale();
    uint64_t digest = 0;
    for (int round = 0; round < rounds; round++) {
        pthread_mutex_lock(&work.mutex);
        work.next = work.done = 0;
        pthread_cond_broadcast(&work.has_work);
        while (work.done < ITEMS) pthread_cond_wait(&work.is_done, &work.mutex);
        for (int i = 0; i < ITEMS; i++) digest = mix(digest, work.values[i]);
        pthread_mutex_unlock(&work.mutex);
        // Threads that only live for a moment.
        if (round % 10 == 0) {
            pthread_t thread;
            void *result;
            pthread_create(&thread, NULL, do_work, NULL);
            pthread_mutex_lock(&work.mutex);
            work.is_over = true;
            pthread_cond_broadcast(&work.has_work);
            pthread_mutex_unlock(&work.mutex);
            pthread_join(thread, &result);
            for (int i = 0; i < WORKERS; i++) pthread_join(threads[i], &result);
            work.is_over = false;
            for (uintptr_t i = 0; i < WORKERS; i++) pthread_create(&threads[i], NULL, do_work, (void *)(i * 1000000));
        }
    }
    pthread_mutex_lock(&work.mutex);
    work.is_over = true;
    pthread_cond_broadcast(&work.has_work);
    pthread_mutex_unlock(&work.mutex);
    for (int i = 0; i < WORKERS; i++) pthread_join(threads[i], NULL);
    say("%016" PRIx64, digest);
}

// --- Shared memory --------------------------------------------------------------------------------

struct shared {
    _Atomic uint32_t turn;
    atomic_uint sum;
    uint64_t digest;
    uint64_t data[4096];
};

static void take_turns(struct shared *shared, uint32_t number, uint32_t count, uint32_t turns) {
    for (uint32_t mine = number; mine < turns; mine += count) {
        for (uint32_t now; (now = shared->turn) != mine;) syscall(SYS_futex, &shared->turn, FUTEX_WAIT, now, NULL, NULL, 0);
        shared->digest = mix(shared->digest, number + shared->data[mine % 4096]);
        shared->data[(mine * 7 + 1) % 4096] = shared->digest;
        shared->sum += number;
        shared->turn++;
        syscall(SYS_futex, &shared->turn, FUTEX_WAKE, INT_MAX, NULL, NULL, 0);
    }
}

TEST(shared_memory) {
    enum { PROCESSES = 3 };
    uint32_t turns = 600 * scale();
    struct shared *shared = MUST(mmap(NULL, sizeof *shared, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t children[PROCESSES];
    for (int i = 0; i < PROCESSES; i++) children[i] = FORK(take_turns(shared, i, PROCESSES, turns));
    for (int i = 0; i < PROCESSES; i++) if (strcmp(outcome(children[i]), "exit 0")) say("A child failed");
    say("%016" PRIx64 ", sum %u", mix_bytes(shared->digest, shared->data, sizeof shared->data), (unsigned)shared->sum);
    munmap(shared, sizeof *shared);
}

// --- Files --------------------------------------------------------------------------------------------

enum { FILES = 12, LARGEST = 40000 };

// What each file has to contain.
static struct { bool exists; size_t size; uint8_t data[LARGEST]; } model[FILES];

static bool is_right(int number) {
    static uint8_t data[LARGEST + 1];
    char name[20];
    snprintf(name, sizeof name, "back%d", number);
    int fd = open(name, O_RDONLY | O_CLOEXEC);
    if (fd == -1) return !model[number].exists && errno == ENOENT;
    size_t size = 0;
    for (ssize_t got; (got = read(fd, data + size, sizeof data - size)) > 0;) size += got;
    close(fd);
    return model[number].exists && size == model[number].size && !memcmp(data, model[number].data, size);
}

TEST(files) {
    memset(model, 0, sizeof model);
    uint64_t state = 5, digest = 0;
    int wrong = 0;
    for (int round = 0; round < 500 * scale(); round++) {
        int number = pick(&state, FILES), other = pick(&state, FILES);
        char name[20], other_name[20];
        snprintf(name, sizeof name, "back%d", number);
        snprintf(other_name, sizeof other_name, "back%d", other);
        switch (pick(&state, 8)) {
            case 0:
                wrong += unlink(name) != (model[number].exists ? 0 : -1);
                memset(&model[number], 0, sizeof model[number]);
                break;
            case 1:
                if (!model[number].exists || number == other) break;
                wrong += rename(name, other_name) != 0;
                model[other] = model[number];
                memset(&model[number], 0, sizeof model[number]);
                break;
            case 2: {
                size_t size = pick(&state, LARGEST);
                wrong += truncate(name, size) != (model[number].exists ? 0 : -1);
                if (!model[number].exists) break;
                if (size < model[number].size) memset(model[number].data + size, 0, model[number].size - size);
                model[number].size = size;
                break;
            }
            case 3:
            case 4:
                wrong += !is_right(number);
                break;
            default: {
                size_t size = 1 + pick(&state, 6000), at = pick(&state, LARGEST - size);
                fill(&state, model[number].data + at, size);
                int fd = MUST(open(name, O_WRONLY | O_CREAT | O_CLOEXEC, 0644));
                wrong += pwrite(fd, model[number].data + at, size, at) != (ssize_t)size;
                close(fd);
                model[number].exists = true;
                if (at + size > model[number].size) model[number].size = at + size;
            }
        }
    }
    for (int i = 0; i < FILES; i++) {
        wrong += !is_right(i);
        digest = mix_bytes(mix(digest, model[i].size), model[i].data, model[i].size);
        char name[20];
        snprintf(name, sizeof name, "back%d", i);
        unlink(name);
    }
    say("%016" PRIx64 ", %d wrong", digest, wrong);
}

// --- Signals ----------------------------------------------------------------------------------------

static atomic_int alarms;
static double spoiled;

static void on_alarm(UNUSED int signal) {
    int error = errno;
    alarms++;
    // Uses the same registers as the computation.
    double values[8];
    for (int i = 0; i < 8; i++) values[i] = alarms * 1.5 + i;
    for (int i = 0; i < 8; i++) spoiled += values[i] * values[(i + 3) % 8];
    errno = error;
}

TEST(signals) {
    struct sigaction action = {.sa_handler = on_alarm, .sa_flags = SA_RESTART}, before;
    sigaction(SIGVTALRM, &action, &before);
    // An own timer, because the alarm belongs to the test.
    timer_t timer;
    struct sigevent event = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGVTALRM};
    MUST(timer_create(CLOCK_MONOTONIC, &event, &timer));
    struct itimerspec every = {{0, 1000000}, {0, 1000000}};
    MUST(timer_settime(timer, 0, &every, NULL));
    Gate numbers = gate();
    pid_t child = FORK(
        for (int i = 0; i < 40 * scale(); i++) {
            sleep_ms(1);
            uint64_t value = mix(i, i);
            write_all(numbers.give, &value, sizeof value);
        }
    );
    close(numbers.give);
    uint64_t digest = 0;
    double values[6] = {1.25, 2.5, 3.75, 5, 6.25, 7.5};
    for (int i = 0; i < 40 * scale(); i++) {
        uint64_t value;
        read_all(numbers.wait, &value, sizeof value);
        digest = mix(digest, value);
        for (int j = 0; j < 20000; j++) {
            values[j % 6] = values[(j + 1) % 6] * 0.999 + values[(j + 4) % 6] * 0.0009 + 0.001;
        }
        digest = mix_bytes(digest, values, sizeof values);
    }
    close(numbers.wait);
    if (strcmp(outcome(child), "exit 0")) say("The child failed");
    timer_delete(timer);
    sigaction(SIGVTALRM, &before, NULL);
    say("%016" PRIx64 ", %s", digest, alarms > 5 ? "many signals" : "few signals");
}

// --- Sockets -------------------------------------------------------------------------------------------

// Sends everything back that arrives, from as many clients as there are.
static void echo(int listener, int clients) {
    static uint8_t data[7000];
    int events = MUST(epoll_create1(EPOLL_CLOEXEC));
    struct epoll_event event = {.events = EPOLLIN, .data.fd = listener};
    MUST(epoll_ctl(events, EPOLL_CTL_ADD, listener, &event));
    while (clients > 0) {
        struct epoll_event ready[4];
        int count = epoll_wait(events, ready, 4, -1);
        for (int i = 0; i < count; i++) {
            int fd = ready[i].data.fd;
            if (fd == listener) {
                event.data.fd = MUST(accept4(listener, NULL, NULL, SOCK_CLOEXEC));
                MUST(epoll_ctl(events, EPOLL_CTL_ADD, event.data.fd, &event));
                continue;
            }
            ssize_t got = read(fd, data, sizeof data);
            if (got == -1 && errno == EINTR) continue;
            if (got <= 0) {
                close(fd);
                clients--;
                continue;
            }
            write_all(fd, data, got);
        }
    }
    close(events);
}

static uint64_t talk(int fd, uint64_t seed, int rounds) {
    uint8_t data[3000], back[3000];
    uint64_t state = seed, digest = 0;
    for (int round = 0; round < rounds; round++) {
        size_t size = 1 + pick(&state, sizeof data);
        fill(&state, data, size);
        write_all(fd, data, size);
        read_all(fd, back, size);
        if (memcmp(data, back, size)) say("Something else came back");
        digest = mix_bytes(digest, back, size);
    }
    close(fd);
    return digest;
}

TEST(sockets) {
    enum { CLIENTS = 3 };
    int listeners[2] = {MUST(socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0)), MUST(socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0))};
    struct sockaddr_in place = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    socklen_t length = sizeof place;
    MUST(bind(listeners[0], (struct sockaddr *)&place, sizeof place));
    MUST(getsockname(listeners[0], (struct sockaddr *)&place, &length));
    struct sockaddr_un path = {.sun_family = AF_UNIX, .sun_path = "echo"};
    MUST(bind(listeners[1], (struct sockaddr *)&path, sizeof path));
    uint64_t digest = 0;
    for (int kind = 0; kind < 2; kind++) {
        MUST(listen(listeners[kind], 8));
        pid_t server = FORK(echo(listeners[kind], CLIENTS));
        Gate results[CLIENTS];
        pid_t clients[CLIENTS];
        for (int i = 0; i < CLIENTS; i++) {
            results[i] = gate();
            clients[i] = FORK(
                int fd = MUST(socket(kind ? AF_UNIX : AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0));
                MUST(kind ? connect(fd, (struct sockaddr *)&path, sizeof path) : connect(fd, (struct sockaddr *)&place, sizeof place));
                uint64_t value = talk(fd, i + 1, 60 * scale());
                write_all(results[i].give, &value, sizeof value);
            );
        }
        for (int i = 0; i < CLIENTS; i++) {
            uint64_t value;
            read_all(results[i].wait, &value, sizeof value);
            digest = mix(digest, value);
            if (strcmp(outcome(clients[i]), "exit 0")) say("A client failed");
            close_gate(results[i]);
        }
        if (strcmp(outcome(server), "exit 0")) say("The server failed");
        close(listeners[kind]);
    }
    unlink("echo");
    say("%016" PRIx64, digest);
}

// --- Calls that want all of it ---------------------------------------------------------------------------

// For a terminal, all pieces together have to be shorter than 64 bytes. Linux never waits for more.
enum { PIECE = 50, SMALL_PIECE = 6, PIECES = 10 };

// Writes in small pieces, so that whoever wants ten of them has to wait in the middle.
static void dribble(int fd, uint64_t seed, int count, size_t size) {
    uint8_t data[PIECE];
    uint64_t state = seed;
    for (int i = 0; i < count; i++) {
        fill(&state, data, size);
        if (write(fd, data, size) != (ssize_t)size) _exit(97);
        if (i % 3 == 0) sleep_ms(1);
    }
}

static aio_context_t context;
static int results_file;

static void *submit_slowly(void *count) {
    static char byte = 'x';
    struct iocb request = {.aio_lio_opcode = IOCB_CMD_PWRITE, .aio_buf = (uintptr_t)&byte, .aio_nbytes = 1};
    struct iocb *list = &request;
    request.aio_fildes = results_file;
    for (int i = 0; i < (int)(uintptr_t)count; i++) {
        request.aio_data = i;
        request.aio_offset = i;
        if (syscall(SYS_io_submit, context, 1, &list) != 1) say("io_submit: %s", error_name(errno));
        sleep_ms(1);
    }
    return NULL;
}

// Without a signal, none of these calls may return a part of what the program wants.
TEST(whole_calls) {
    int rounds = 8 * scale(), wrong = 0;
    uint64_t digest = 0;
    uint8_t data[PIECES * PIECE];

    int streams[2], packets[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, streams));
    MUST(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0, packets));
    pid_t writer = FORK(dribble(streams[1], 5, rounds * PIECES, PIECE));
    for (int i = 0; i < rounds; i++) {
        wrong += recv(streams[0], data, sizeof data, MSG_WAITALL) != sizeof data;
        digest = mix_bytes(digest, data, sizeof data);
    }
    if (strcmp(outcome(writer), "exit 0")) say("The writer of the stream failed");

    writer = FORK(dribble(packets[1], 6, rounds * PIECES, PIECE));
    for (int i = 0; i < rounds; i++) {
        struct iovec pieces[PIECES];
        struct mmsghdr messages[PIECES] = {};
        for (int j = 0; j < PIECES; j++) {
            pieces[j] = (struct iovec){data + j * PIECE, PIECE};
            messages[j].msg_hdr = (struct msghdr){.msg_iov = pieces + j, .msg_iovlen = 1};
        }
        wrong += recvmmsg(packets[0], messages, PIECES, 0, NULL) != PIECES;
        for (int j = 0; j < PIECES; j++) wrong += messages[j].msg_len != PIECE;
        digest = mix_bytes(digest, data, sizeof data);
    }
    if (strcmp(outcome(writer), "exit 0")) say("The writer of the packets failed");

    // A terminal that gives at least so many bytes to each read.
    int master = MUST(posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC));
    MUST(grantpt(master));
    MUST(unlockpt(master));
    int terminal = MUST(open(ptsname(master), O_RDWR | O_NOCTTY | O_CLOEXEC));
    struct termios settings;
    MUST(tcgetattr(terminal, &settings));
    cfmakeraw(&settings);
    size_t least = PIECES * SMALL_PIECE;
    settings.c_cc[VMIN] = least;
    MUST(tcsetattr(terminal, TCSANOW, &settings));
    writer = FORK(dribble(master, 7, rounds * PIECES, SMALL_PIECE));
    for (int i = 0; i < rounds; i++) {
        wrong += read(terminal, data, least) != (ssize_t)least;
        digest = mix_bytes(digest, data, least);
    }
    if (strcmp(outcome(writer), "exit 0")) say("The writer of the terminal failed");

    results_file = MUST(open("results", O_RDWR | O_CREAT | O_TRUNC | O_CLOEXEC, 0644));
    MUST(syscall(SYS_io_setup, 2 * PIECES * rounds, &context));
    pthread_t thread;
    pthread_create(&thread, NULL, submit_slowly, (void *)(uintptr_t)(PIECES * rounds));
    for (int i = 0; i < rounds; i++) {
        struct io_event events[PIECES];
        wrong += syscall(SYS_io_getevents, context, PIECES, PIECES, events, NULL) != PIECES;
        for (int j = 0; j < PIECES; j++) digest = mix(digest, events[j].data);
    }
    pthread_join(thread, NULL);
    MUST(syscall(SYS_io_destroy, context));

    // Now the reader is slow: a large write to a pipe, and a file that goes into a socket.
    size_t size = 20000 * rounds;
    uint8_t *large = malloc(size);
    uint64_t state = 8;
    fill(&state, large, size);
    Gate pipes = gate();
    pid_t readers[2];
    for (int i = 0; i < 2; i++) {
        readers[i] = FORK(
            close(i ? streams[1] : pipes.give);
            uint8_t some[3000];
            uint64_t sum = 0;
            for (size_t left = size; left > 0; left -= sizeof some < left ? sizeof some : left) {
                size_t count = sizeof some < left ? sizeof some : left;
                read_all(i ? streams[0] : pipes.wait, some, count);
                sum = mix_bytes(sum, some, count);
                if (left % 5 == 0) sleep_ms(1);
            }
            write_all(packets[1], &sum, sizeof sum);
        );
        if (i == 0) {
            wrong += write(pipes.give, large, size) != (ssize_t)size;
        } else {
            MUST(pwrite(results_file, large, size, 0));
            off_t offset = 0;
            while (offset < (off_t)size) {
                if (sendfile(streams[1], results_file, &offset, size - offset) <= 0) {
                    say("sendfile: %s", error_name(errno));
                    break;
                }
            }
        }
        uint64_t sum = 0;
        MUST(read(packets[0], &sum, sizeof sum));
        digest = mix(digest, sum);
        if (strcmp(outcome(readers[i]), "exit 0")) say("A slow reader failed");
    }
    say("%016" PRIx64 ", %d wrong", digest, wrong);
    free(large);
    close_gate(pipes);
    for (int i = 0; i < 2; i++) {
        close(streams[i]);
        close(packets[i]);
    }
    close(terminal);
    close(master);
    close(results_file);
    unlink("results");
}

// --- Waiting ---------------------------------------------------------------------------------------------

static void *sleep_there(UNUSED void *nothing) {
    pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
    pthread_cond_t never = PTHREAD_COND_INITIALIZER;
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_nsec += 7000000;
    if (until.tv_nsec >= 1000000000) {
        until.tv_nsec -= 1000000000;
        until.tv_sec++;
    }
    pthread_mutex_lock(&mutex);
    int error = pthread_cond_timedwait(&never, &mutex, &until);
    pthread_mutex_unlock(&mutex);
    return (void *)(uintptr_t)(error == ETIMEDOUT);
}

// No sleep may be shorter than it should be, whatever happens to the clock.
TEST(sleeps) {
    int early = 0, wrong = 0;
    int events = MUST(epoll_create1(EPOLL_CLOEXEC));
    Gate never = gate();
    for (int round = 0; round < 12 * scale(); round++) {
        struct timespec begin, end;
        clock_gettime(CLOCK_MONOTONIC, &begin);
        int kind = round % 6;
        struct pollfd waiting = {.fd = never.wait, .events = POLLIN};
        fd_set set;
        FD_ZERO(&set);
        FD_SET(never.wait, &set);
        struct timeval seven = {0, 7000};
        void *result = NULL;
        pthread_t thread;
        switch (kind) {
            case 0: sleep_ms(7); break;
            case 1: wrong += poll(&waiting, 1, 7) != 0; break;
            case 2: wrong += epoll_wait(events, &(struct epoll_event){}, 1, 7) != 0; break;
            case 3: wrong += select(never.wait + 1, &set, NULL, NULL, &seven) != 0; break;
            case 4:
                pthread_create(&thread, NULL, sleep_there, NULL);
                pthread_join(thread, &result);
                wrong += !result;
                break;
            case 5: {
                uint64_t count = 0;
                int timer = MUST(timerfd_create(CLOCK_MONOTONIC, TFD_CLOEXEC));
                timerfd_settime(timer, 0, &(struct itimerspec){{0, 0}, {0, 7000000}}, NULL);
                read_all(timer, &count, sizeof count);
                wrong += count != 1;
                close(timer);
            }
        }
        clock_gettime(CLOCK_MONOTONIC, &end);
        // The one with the other clock may be off by a little.
        early += (end.tv_sec - begin.tv_sec) * 1000000000LL + end.tv_nsec - begin.tv_nsec < (kind == 4 ? 6500000 : 7000000);
    }
    close(events);
    close_gate(never);
    say("%d were too short, %d were wrong", early, wrong);
}

static void nothing(UNUSED int signal) {}

// One child for each way to wait. All of them wait for a while, and then get what they wait
// for, one after the other.
TEST(waits) {
    enum { WAYS = 12 };
    struct words { _Atomic uint32_t futex, ready; } *words =
        MUST(mmap(NULL, sizeof *words, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    Gate gates[WAYS];
    for (int i = 0; i < WAYS; i++) gates[i] = gate();
    int counter = MUST(eventfd(0, EFD_CLOEXEC));
    int locked = MUST(open("lock", O_RDWR | O_CREAT | O_CLOEXEC, 0644));
    MUST(flock(locked, LOCK_EX));
    MUST(mkfifo("fifo", 0644));
    int listener = MUST(socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0));
    struct sockaddr_un path = {.sun_family = AF_UNIX, .sun_path = "waits"};
    MUST(bind(listener, (struct sockaddr *)&path, sizeof path));
    MUST(listen(listener, 1));
    Gate full = gate();
    static char data[65536];
    write_all(full.give, data, sizeof data);
    signal(SIGUSR1, nothing);
    sigset_t blocked, before;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGUSR2);
    sigprocmask(SIG_BLOCK, &blocked, &before);
    pid_t children[WAYS];
    for (int way = 0; way < WAYS; way++) {
        children[way] = FORK(
            for (int i = 0; i < WAYS; i++) close(gates[i].give);
            words->ready++;
            char byte;
            uint64_t count;
            struct pollfd waiting = {.fd = gates[way].wait, .events = POLLIN};
            bool is_right = false;
            switch (way) {
                case 0: is_right = await(gates[way]); break;
                case 1: is_right = poll(&waiting, 1, -1) == 1; break;
                case 2: {
                    int events = MUST(epoll_create1(EPOLL_CLOEXEC));
                    struct epoll_event event = {.events = EPOLLIN, .data.u32 = 17};
                    MUST(epoll_ctl(events, EPOLL_CTL_ADD, gates[way].wait, &event));
                    event.data.u32 = 0;
                    is_right = epoll_wait(events, &event, 1, -1) == 1 && event.data.u32 == 17;
                    break;
                }
                case 3:
                    while (!words->futex) syscall(SYS_futex, &words->futex, FUTEX_WAIT, 0, NULL, NULL, 0);
                    is_right = true;
                    break;
                case 4: is_right = read(counter, &count, sizeof count) == sizeof count && count == 5; break;
                case 5: {
                    int own_lock = MUST(open("lock", O_RDWR | O_CLOEXEC));
                    is_right = flock(own_lock, LOCK_EX) == 0;
                    break;
                }
                case 6: is_right = open("fifo", O_RDONLY | O_CLOEXEC) >= 0; break;
                case 7: is_right = accept(listener, NULL, NULL) >= 0; break;
                case 8: is_right = write(full.give, data, 1) == 1; break;
                case 9: {
                    pid_t child = FORK(await(gates[way]));
                    is_right = !strcmp(outcome(child), "exit 0");
                    break;
                }
                case 10: is_right = pause() == -1 && errno == EINTR; break;
                case 11: {
                    int signal = 0;
                    is_right = sigwait(&blocked, &signal) == 0 && signal == SIGUSR2;
                    break;
                }
            }
            (void)byte;
            _exit(is_right ? 0 : 1);
        );
    }
    while (words->ready < WAYS) sleep_ms(1);
    sleep_ms(300 * scale());
    int still = 0;
    for (int way = 0; way < WAYS; way++) still += waitpid(children[way], NULL, WNOHANG) == 0;
    say("%d of %d wait", still, WAYS);
    for (int way = 0; way < WAYS; way++) {
        int fd = -1;
        uint64_t five = 5;
        switch (way) {
            case 3:
                words->futex = 1;
                syscall(SYS_futex, &words->futex, FUTEX_WAKE, INT_MAX, NULL, NULL, 0);
                break;
            case 4: MUST(write(counter, &five, sizeof five)); break;
            case 5: flock(locked, LOCK_UN); break;
            case 6: fd = MUST(open("fifo", O_WRONLY | O_CLOEXEC)); break;
            case 7:
                fd = MUST(socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0));
                MUST(connect(fd, (struct sockaddr *)&path, sizeof path));
                break;
            case 8: read_all(full.wait, data, 4096); break;
            case 10: kill(children[way], SIGUSR1); break;
            case 11: kill(children[way], SIGUSR2); break;
            default: give(gates[way]);
        }
        say("%d: %s", way, outcome(children[way]));
        if (fd != -1) close(fd);
    }
    signal(SIGUSR1, SIG_DFL);
    sigprocmask(SIG_SETMASK, &before, NULL);
    for (int i = 0; i < WAYS; i++) close_gate(gates[i]);
    close_gate(full);
    close(counter);
    close(locked);
    close(listener);
    unlink("lock");
    unlink("fifo");
    unlink("waits");
    munmap(words, sizeof *words);
}
