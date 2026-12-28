// Programs that do nothing for a while, and what happens to them meanwhile. On our machine, a process that rests gives up
// its workers and then its memory, see machine/src/asleep.ts. With `--asleep`, each of these pauses is long enough for
// that. Nobody may notice.
// limit: 90
#include "events.h"
#include "ptrace.h"
#include "threads.h"
#include "tools.h"
#include <math.h>
#include <sched.h>
#include <semaphore.h>
#include <sys/epoll.h>
#include <sys/file.h>
#include <sys/shm.h>
#include <sys/timerfd.h>

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE, REST = 400 };

// Long enough for a process that waits to fall asleep.
static void rest(void) { sleep_ms(REST); }

// A child that rests until somebody gives something, or for good.
#define RESTING(until, before, ...) ({ Gate ready = gate(); \
    pid_t resting = CHILD(before; give(ready); await(until); __VA_ARGS__); \
    await(ready); close_gate(ready); until_asleep(resting); rest(); \
    resting; })

static void *map(size_t length, int protection, int flags, int fd) {
    return MUST(mmap(NULL, length, protection, flags | (fd == -1 ? MAP_ANONYMOUS : 0), fd, 0));
}

static unsigned sum(const void *data, size_t length) {
    unsigned result = 0;
    for (size_t i = 0; i < length; i++) result = result * 31 + ((const unsigned char *)data)[i];
    return result;
}

static void scatter(void *data, size_t length, unsigned seed) {
    for (size_t i = 0; i < length; i++) ((unsigned char *)data)[i] = seed = seed * 1103515245 + 12345;
}

// --- Its own memory -------------------------------------------------------------------------------

static int changed = 1, untouched = 2, zero;
static const int constant = 3;
static __thread int own = 4;

TEST(everything_is_there) {
    enum { SIZE = 3 << 20 };
    char on_stack[5000];
    char *heap = malloc(SIZE), *pages = map(SIZE, RW, MAP_PRIVATE, -1);
    scatter(on_stack, sizeof on_stack, 1);
    scatter(heap, SIZE, 2);
    // Only a few pages of this one are in use, and one has a single byte at its end.
    scatter(pages + 7 * PAGE, 100, 3);
    pages[20 * PAGE - 1] = 9;
    changed = 10; own = 11;
    unsigned before[] = {sum(on_stack, sizeof on_stack), sum(heap, SIZE), sum(pages, SIZE)};
    // These are only in registers, as far as the compiler can.
    double a = sqrt(changed), b = a * 3, c = b / 7;
    rest();
    unsigned after[] = {sum(on_stack, sizeof on_stack), sum(heap, SIZE), sum(pages, SIZE)};
    say("%s", memcmp(before, after, sizeof before) ? "something is different" : "the same");
    say("%d %d %d %d %d, %.12f", changed, untouched, zero, constant, own, a + b + c);
    // What it gets afterwards works as always.
    char *more = malloc(SIZE);
    memcpy(more, heap, SIZE);
    say("%s", sum(more, SIZE) == before[1] ? "a copy" : "not a copy");
    changed = 1; own = 4;
    free(more); free(heap); munmap(pages, SIZE);
}

TEST(pages_that_were_given_back) {
    unsigned char *pages = map(8 * PAGE, RW, MAP_PRIVATE, -1);
    memset(pages, 0xee, 8 * PAGE);
    MUST(madvise(pages + PAGE, PAGE, MADV_DONTNEED));
    MUST(munmap(pages + 3 * PAGE, PAGE));
    rest();
    say("%#x %#x %#x", pages[0], pages[PAGE], pages[2 * PAGE]);
    void *again = mmap(pages + 3 * PAGE, PAGE, RW, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
    say("%s, %#x", again == pages + 3 * PAGE ? "at the same place" : "elsewhere", pages[3 * PAGE]);
    munmap(pages, 8 * PAGE);
}

static sigjmp_buf back;
static void jump(int signal) { siglongjmp(back, signal); }

TEST(what_a_page_allows) {
    char *pages = map(3 * PAGE, RW, MAP_PRIVATE, -1);
    strcpy(pages, "read only");
    MUST(mprotect(pages, PAGE, PROT_READ));
    MUST(mprotect(pages + PAGE, PAGE, PROT_NONE));
    struct sigaction action = {.sa_handler = jump}, before;
    MUST(sigaction(SIGSEGV, &action, &before));
    rest();
    say("%s", pages);
    for (int page = 0; page < 3; page++) {
        int signal = sigsetjmp(back, 1);
        if (!signal) pages[page * PAGE] = 'x';
        say("%s", signal ? signal_name(signal) : "written");
    }
    MUST(sigaction(SIGSEGV, &before, NULL));
    munmap(pages, 3 * PAGE);
}

static atomic_int arrived;
static pthread_barrier_t barrier;

static void *deep_in_a_thread(void *argument) {
    long number = (long)argument;
    unsigned char mine[3000];
    scatter(mine, sizeof mine, number);
    own = number;
    unsigned before = sum(mine, sizeof mine);
    arrived++;
    // All of them are woken at once.
    pthread_barrier_wait(&barrier);
    return (void *)(long)(sum(mine, sizeof mine) == before && own == number);
}

TEST(many_threads_wake_at_once) {
    enum { THREADS = 12 };
    pthread_t threads[THREADS];
    pthread_barrier_init(&barrier, NULL, THREADS + 1);
    long good = 0;
    for (int round = 0; round < 3; round++) {
        arrived = 0;
        for (int i = 0; i < THREADS; i++) threads[i] = start(deep_in_a_thread, round * 100 + i);
        SOON(arrived == THREADS);
        rest();
        pthread_barrier_wait(&barrier);
        for (int i = 0; i < THREADS; i++) good += join(threads[i]);
    }
    say("%ld good", good);
    pthread_barrier_destroy(&barrier);
}

// --- Its files ------------------------------------------------------------------------------------

// A copy of this program, which nobody has yet. Its code is in the file until it is needed.
static const char *names_to_sort[] = {"pear", "apple", "quince", "fig"};

ROLE(rest_and_work) {
    Gate go = {atoi(argv[0]), atoi(argv[1])};
    say("ready");
    if (!await(go)) return 4;
    // Nothing of this has run before.
    double value = 0;
    for (int i = 1; i < 1000; i++) value += sin(i) * cos(i);
    say("%.9f", value);
    qsort(names_to_sort, COUNT(names_to_sort), sizeof *names_to_sort, compare_texts);
    say("%s %s", names_to_sort[0], names_to_sort[COUNT(names_to_sort) - 1]);
    return 3;
}

static void copy_file(const char *from, const char *to) {
    static char bytes[1 << 16];
    int in = MUST(open(from, O_RDONLY)), out = MUST(open(to, O_WRONLY | O_CREAT | O_TRUNC, 0755));
    for (ssize_t got; (got = read(in, bytes, sizeof bytes)) > 0;) MUST(write(out, bytes, got));
    close(in);
    close(out);
}

static void run_and_change(const char *title, void (*change)(void)) {
    Gate go = gate();
    copy_file(self, "./program");
    char ends[2][16];
    snprintf(ends[0], sizeof ends[0], "%d", go.wait);
    snprintf(ends[1], sizeof ends[1], "%d", go.give);
    pid_t child = FORK(
        fcntl(go.wait, F_SETFD, 0);
        fcntl(go.give, F_SETFD, 0);
        execl("./program", "program", "@rest_and_work", ends[0], ends[1], NULL);
        say("execl: %s", error_name(errno)));
    until_asleep(child);
    rest();
    change();
    rest();
    give(go);
    say("%s: %s", title, outcome(child));
    close_gate(go);
    unlink("./program");
}

static void delete_it(void) { MUST(unlink("./program")); }
static void replace_it(void) {
    write_file("./other", "something else\n");
    MUST(rename("./other", "./program"));
}

TEST(its_program_goes_away) {
    run_and_change("deleted", delete_it);
    run_and_change("replaced", replace_it);
}

// This one comes with the image, so it is not kept on our machine, but read again.
TEST(a_file_of_the_image) {
    const char *path = "/bin/busybox";
    int fd = MUST(open(path, O_RDONLY));
    size_t length = size_of(path);
    char *file = map(length, PROT_READ, MAP_PRIVATE, fd), *other = map(length, RW, MAP_PRIVATE, fd);
    close(fd);
    unsigned before = sum(file, length);
    // A page that could be changed, and then not any more.
    other[PAGE] ^= 0x55;
    other[length - 1] ^= 0x55;
    MUST(mprotect(other, length, PROT_READ));
    unsigned with_changes = sum(other, length);
    rest();
    say("%s, %s", sum(file, length) == before ? "the same" : "different", sum(other, length) == with_changes ? "the same" : "different");
    MUST(rename(path, "/bin/busybox.old"));
    write_file(path, "something else\n");
    rest();
    say("%s, %s", sum(file, length) == before ? "the same" : "different", sum(other, length) == with_changes ? "the same" : "different");
    MUST(rename("/bin/busybox.old", path));
    size_t rest_of_page = -length & (PAGE - 1);
    say("%s behind its end", visible(file + length, rest_of_page < 3 ? rest_of_page : 3)[0] == '.' ? "zeros" : "nothing, or something else");
    munmap(file, length);
    munmap(other, length);
}

// --- Memory that it shares ------------------------------------------------------------------------

TEST(shared_memory_goes_on) {
    int file = MUST(open("shared", O_RDWR | O_CREAT, 0600)), id = MUST(shmget(IPC_PRIVATE, PAGE, IPC_CREAT | 0600));
    MUST(ftruncate(file, PAGE));
    char *anonymous = map(PAGE, RW, MAP_SHARED, -1), *of_file = map(PAGE, RW, MAP_SHARED, file), *segment = shmat(id, NULL, 0);
    Gate go = gate(), done = gate();
    pid_t child = RESTING(go, strcpy(anonymous, "from the child"),
        say("child: %s, %s, %s", anonymous, of_file, segment);
        strcpy(anonymous, "one"); strcpy(of_file, "two"); strcpy(segment, "three");
        give(done);
        await(go);
        say("child: %s", anonymous));
    say("parent: %s", anonymous);
    strcpy(anonymous, "first"); strcpy(segment, "third");
    MUST(pwrite(file, "second", 7, 0));
    give(go);
    // Both rest here, and nobody else has this memory.
    await(done);
    rest();
    say("parent: %s, %s, %s", anonymous, of_file, segment);
    strcpy(anonymous, "last");
    give(go);
    say("%s", outcome(child));
    munmap(anonymous, PAGE); munmap(of_file, PAGE); shmdt(segment);
    shmctl(id, IPC_RMID, NULL);
    close(file); close_gate(go); close_gate(done);
}

TEST(a_semaphore_wakes_it) {
    struct { sem_t first, second; } *shared = map(PAGE, RW, MAP_SHARED, -1);
    sem_init(&shared->first, 1, 0);
    sem_init(&shared->second, 1, 0);
    pid_t child = CHILD(
        int value = 5;
        for (int i = 0; i < 2; i++) {
            sem_wait(&shared->first);
            say("child: %d", value++);
            sem_post(&shared->second);
        });
    for (int i = 0; i < 2; i++) {
        until_asleep(child);
        rest();
        sem_post(&shared->first);
        sem_wait(&shared->second);
    }
    say("%s", outcome(child));
    munmap(shared, PAGE);
}

// --- Locks that it holds --------------------------------------------------------------------------

static void make_robust(pthread_mutex_t *mutex) {
    pthread_mutexattr_t attributes;
    pthread_mutexattr_init(&attributes);
    pthread_mutexattr_setpshared(&attributes, PTHREAD_PROCESS_SHARED);
    pthread_mutexattr_setrobust(&attributes, PTHREAD_MUTEX_ROBUST);
    pthread_mutex_init(mutex, &attributes);
}

TEST(locks_stay_locked) {
    pthread_mutex_t *mutex = map(PAGE, RW, MAP_SHARED, -1);
    make_robust(mutex);
    write_file("whole", "x");
    write_file("part", "0123456789");
    Gate go = gate();
    struct flock part = {.l_type = F_WRLCK, .l_start = 2, .l_len = 3};
    pid_t child = RESTING(go,
        pthread_mutex_lock(mutex);
        MUST(flock(MUST(open("whole", O_RDWR)), LOCK_EX));
        MUST(fcntl(MUST(open("part", O_RDWR)), F_SETLK, &part)),
        say("child: unlock %s", error_name(pthread_mutex_unlock(mutex))));
    int whole = MUST(open("whole", O_RDWR)), fd = MUST(open("part", O_RDWR));
    say("mutex: %s", error_name(pthread_mutex_trylock(mutex)));
    SHOW(flock(whole, LOCK_EX | LOCK_NB));
    struct flock who = part;
    MUST(fcntl(fd, F_GETLK, &who));
    say("%s", who.l_type == F_WRLCK && who.l_pid == child ? "the child has it" : "nobody has it");
    give(go);
    say("%s", outcome(child));
    say("mutex: %s", error_name(pthread_mutex_trylock(mutex)));
    pthread_mutex_unlock(mutex);
    SHOW(flock(whole, LOCK_EX | LOCK_NB));
    SHOW(fcntl(fd, F_SETLK, &part));
    close(whole); close(fd); close_gate(go);
    munmap(mutex, PAGE);
}

TEST(locks_of_one_that_is_killed) {
    pthread_mutex_t *mutex = map(PAGE, RW, MAP_SHARED, -1);
    make_robust(mutex);
    write_file("whole", "x");
    Gate never = gate();
    pid_t child = RESTING(never, pthread_mutex_lock(mutex); MUST(flock(MUST(open("whole", O_RDWR)), LOCK_EX)));
    // This one waits for the mutex, and rests too.
    pid_t waiter = CHILD(_exit(pthread_mutex_lock(mutex) == EOWNERDEAD ? 7 : 8));
    until_asleep(waiter);
    rest();
    MUST(kill(child, SIGKILL));
    say("child: %s", outcome(child));
    say("waiter: %s", outcome(waiter));
    int whole = MUST(open("whole", O_RDWR));
    SHOW(flock(whole, LOCK_EX | LOCK_NB));
    close(whole); close_gate(never);
    munmap(mutex, PAGE);
}

// --- Time and signals -----------------------------------------------------------------------------

static volatile sig_atomic_t heard;
static void hear(int signal) { heard = signal; }

static const char *in_time(int64_t since, int wanted) {
    int64_t took = now_ms() - since;
    // There are 2 ms for clocks that are not the same. PCs that have a lot to do need far longer than planned.
    return took < wanted - 2 ? "too early" : took > wanted + 5000 ? "far too late" : "in time";
}

TEST(timers) {
    struct sigaction action = {.sa_handler = hear}, before;
    MUST(sigaction(SIGALRM, &action, &before));
    sigset_t none;
    sigemptyset(&none);
    alarm(0);
    int64_t since = now_ms();
    struct itimerval once = {.it_value.tv_usec = REST * 1000};
    MUST(setitimer(ITIMER_REAL, &once, NULL));
    SHOW(sigsuspend(&none));
    say("%s, %s", signal_name(heard), in_time(since, REST));

    timer_t timer;
    heard = 0;
    struct sigevent event = {.sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGALRM};
    MUST(timer_create(CLOCK_MONOTONIC, &event, &timer));
    since = now_ms();
    struct itimerspec later = {.it_value.tv_nsec = REST * 1000000L};
    MUST(timer_settime(timer, 0, &later, NULL));
    SHOW(sigsuspend(&none));
    say("%s, %s", signal_name(heard), in_time(since, REST));
    timer_delete(timer);
    MUST(sigaction(SIGALRM, &before, NULL));
    alarm(20);

    int fd = MUST(timerfd_create(CLOCK_MONOTONIC, 0));
    since = now_ms();
    MUST(timerfd_settime(fd, 0, &later, NULL));
    struct pollfd wanted = {fd, POLLIN, 0};
    SHOW(poll(&wanted, 1, -1));
    say("%s", in_time(since, REST));
    close(fd);

    since = now_ms();
    struct timespec end;
    clock_gettime(CLOCK_MONOTONIC, &end);
    end.tv_nsec += REST * 1000000L;
    end.tv_sec += end.tv_nsec / 1000000000;
    end.tv_nsec %= 1000000000;
    SHOW(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &end, NULL));
    say("%s", in_time(since, REST));
}

TEST(signals_reach_it) {
    Gate never = gate();
    pid_t child = RESTING(never, signal(SIGUSR1, hear); signal(SIGUSR2, SIG_IGN), say("nobody gives anything"));
    MUST(kill(child, SIGUSR2));
    rest();
    MUST(kill(child, SIGSTOP));
    int status = 0;
    MUST(waitpid(child, &status, WUNTRACED));
    say("%s", describe(status));
    rest();
    MUST(kill(child, SIGCONT));
    MUST(waitpid(child, &status, WCONTINUED));
    say("%s", describe(status));
    // The handler runs, and then it waits again.
    MUST(kill(child, SIGUSR1));
    until_asleep(child);
    rest();
    MUST(kill(child, SIGTERM));
    say("%s", outcome(child));
    close_gate(never);
}

TEST(data_reaches_it) {
    int ends[2];
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, ends));
    pid_t child = CHILD(
        close(ends[0]);
        int set = MUST(epoll_create1(0));
        struct epoll_event event = {.events = EPOLLIN, .data.u32 = 7};
        MUST(epoll_ctl(set, EPOLL_CTL_ADD, ends[1], &event));
        char text[100];
        for (ssize_t got = 1; got > 0;) {
            event.data.u32 = 0;
            MUST(epoll_wait(set, &event, 1, -1));
            got = MUST(read(ends[1], text, sizeof text));
            say("child: %u, %s", event.data.u32, visible(text, got));
            if (got) MUST(write(ends[1], "thanks", 6));
        });
    close(ends[1]);
    char text[100];
    for (int i = 0; i < 2; i++) {
        until_asleep(child);
        rest();
        MUST(write(ends[0], i ? "again" : "hello", 5));
        // Now this one rests until the answer is there.
        say("%s", visible(text, MUST(read(ends[0], text, sizeof text))));
    }
    rest();
    close(ends[0]);
    say("%s", outcome(child));
}

// --- Its children ---------------------------------------------------------------------------------

TEST(children) {
    int value = 1;
    rest();
    // The child begins with a copy of a memory that was just put back.
    pid_t child = CHILD(value++; rest(); say("child: %d", value));
    say("%s, still %d", outcome(child), value);
    // Meanwhile, the child of a vfork is in the memory of its parent.
    volatile int shared = 1;
    pid_t borrower = vfork();
    if (borrower == 0) {
        struct timespec time = {0, REST * 1000000L};
        nanosleep(&time, NULL);
        shared = 2;
        _exit(6);
    }
    say("%d, %s", shared, outcome(borrower));
    rest();
    say("%d", shared);
}

// --- Others who look at it ------------------------------------------------------------------------

static char watched[] = "what others look at";
__attribute__((noinline)) static int called(int number) { __asm__ volatile("" : "+r"(number)); return number + 1; }

TEST(a_debugger) {
    Gate go = gate();
    pid_t child = RESTING(go, , say("child: %s, %d", watched, called(1)); await(go); say("child: %d", called(2)));
    char text[sizeof watched] = "";
    struct iovec here = {text, sizeof text}, there = {watched, sizeof watched};
    say("%s: %s", result(process_vm_readv(child, &here, 1, &there, 1, 0)), text);
    rest();
    MUST(ptrace(PTRACE_ATTACH, child, NULL, NULL));
    say("%s", news(child));
    // One that is stopped stays where it is, however long that takes.
    rest();
    Registers before = registers(child);
    say("%s", before.SP && before.PC ? "it has registers" : "it has none");
    unsigned long word = peek(child, (unsigned long)watched);
    say("%s", visible(&word, sizeof word));
    memcpy(&word, "WHAT", 4);
    poke(child, (unsigned long)watched, word);
    unsigned long code = set_breakpoint(child, (unsigned long)called);
    say("%s", has_registers(child, before) ? "the same registers" : "other registers");
    go_on(child, 0);
    until_asleep(child);
    rest();
    // The breakpoint is in a page that came from a file.
    give(go);
    say("%s", news(child));
    Registers now = registers(child);
    say("%s", now.PC == (unsigned long)called + PAST_BREAKPOINT ? "at the breakpoint" : "elsewhere");
    now.PC = (unsigned long)called;
    set_registers(child, now);
    remove_breakpoint(child, (unsigned long)called, code);
    MUST(ptrace(PTRACE_DETACH, child, NULL, NULL));
    until_asleep(child);
    rest();
    give(go);
    say("%s", outcome(child));
    close_gate(go);
}

TEST(proc_files) {
    Gate go = gate();
    pid_t child = RESTING(go, strcpy(watched, "of the child"));
    char path[64], text[sizeof watched] = "";
    snprintf(path, sizeof path, "/proc/%d/mem", child);
    int memory = MUST(open(path, O_RDWR));
    say("%s: %s", result(pread(memory, text, sizeof text, (off_t)(unsigned long)watched)), text);
    rest();
    snprintf(path, sizeof path, "/proc/%d/maps", child);
    say("%s", strstr(read_file(path), "[stack]") ? "with a stack" : "without a stack");
    rest();
    snprintf(path, sizeof path, "/proc/%d/cmdline", child);
    say("%s", strstr(read_file(path), "resting") ? "with its name" : "without its name");
    rest();
    snprintf(path, sizeof path, "/proc/%d/status", child);
    say("%s", strstr(read_file(path), "State:\tS (sleeping)") ? "it sleeps" : "it does something else");
    close(memory);
    give(go);
    say("%s", outcome(child));
    close_gate(go);
}
