// ptrace for programs with several threads, and for those that start others, as Delve, gdb and strace use it.
// QEMU does not have it.
// wrong in qemu: new_thread new_thread_of_a_seized_one breakpoint_in_every_thread threads_that_are_there stop_all_of_them end_of_a_thread end_with_threads detach_with_threads fork_as_an_event children_of_their_own vfork_as_an_event vfork_without_events spawn exec_in_a_thread process_1
#include "ptrace.h"
#include "threads.h"
#include <spawn.h>
#include <sys/prctl.h>

extern char **environ;

static long message(pid_t pid) {
    unsigned long number = 0;
    MUST(ptrace(PTRACE_GETEVENTMSG, pid, NULL, &number));
    return number;
}

static void set_options(pid_t pid, long options) {
    MUST(ptrace(PTRACE_SETOPTIONS, pid, NULL, (void *)options));
}

// The threads of a process, in the order of their numbers, which is that of their beginnings.
static int threads_of(pid_t pid, pid_t *all, int most) {
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/task", pid);
    DIR *folder = opendir(path);
    int count = 0;
    for (struct dirent *entry; folder && (entry = readdir(folder));)
        if (entry->d_name[0] != '.' && count < most) all[count++] = atoi(entry->d_name);
    if (folder) closedir(folder);
    for (int i = 1; i < count; i++)
        for (int j = i; j > 0 && all[j] < all[j - 1]; j--) { pid_t other = all[j]; all[j] = all[j - 1]; all[j - 1] = other; }
    return count;
}

__attribute__((noinline)) static long visit(long number) {
    __asm__ volatile("" : "+r"(number));
    return number * 2;
}

static void *visitor(void *number) {
    return (void *)visit((long)number);
}

static void *sleeper(UNUSED void *none) {
    for (;;) pause();
}

static long result_of(void *(*run)(void *), long value) {
    pthread_t thread;
    void *found;
    if (pthread_create(&thread, NULL, run, (void *)value)) return -1;
    pthread_join(thread, &found);
    return (long)found;
}

// pthread_join does not wait for the last call of a thread. So the whole process can end first, and then
// the thread has the status of the process.
static void see_end(pid_t tid) {
    say("the new one has ended: %d", strncmp(news(tid), "exit ", 5) == 0);
}

// A thread that has just begun, before it does anything.
static void meet(pid_t tid) {
    say("the new one: %s", whole_news(tid));
}

TEST(new_thread) {
    pid_t child = TRACED(_exit(result_of(visitor, 21)));
    set_options(child, PTRACE_O_TRACECLONE);
    go_on(child, 0);
    say("%s", whole_news(child));
    pid_t new = message(child);
    say("it is another thread: %d", new != child && new > 0);
    meet(new);
    // The first one can hold a lock that the new one needs.
    go_on(child, 0);
    go_on(new, 0);
    see_end(new);
    say("%s", news(child));
}

TEST(new_thread_of_a_seized_one) {
    Gate next = gate();
    pid_t child = CHILD(await(next); _exit(result_of(visitor, 21)));
    MUST(ptrace(PTRACE_SEIZE, child, NULL, (void *)PTRACE_O_TRACECLONE));
    give(next);
    say("%s", whole_news(child));
    pid_t new = message(child);
    meet(new);
    go_on(child, 0);
    go_on(new, 0);
    see_end(new);
    say("%s", news(child));
    close_gate(next);
}

// Every Go program is like this: whichever thread gets to the breakpoint, the debugger hears of it.
TEST(breakpoint_in_every_thread) {
    enum { COUNT_OF_THREADS = 4 };
    pid_t child = TRACED(
        long sum = 0;
        for (int i = 1; i <= COUNT_OF_THREADS; i++) sum += result_of(visitor, i);
        _exit(sum)
    );
    set_options(child, PTRACE_O_TRACECLONE);
    unsigned long place = (unsigned long)visit, before = set_breakpoint(child, place);
    go_on(child, 0);
    for (int i = 0; i < COUNT_OF_THREADS; i++) {
        say("%s", news(child));
        pid_t new = message(child);
        news(new);
        go_on(child, 0);
        go_on(new, 0);
        say("the new one: %s", whole_news(new));
        Registers now = registers(new);
        say("at the place: %d, with %ld", now.PC == place + PAST_BREAKPOINT, (long)now.FIRST);
        // The first thread waits for this one, so it cannot run through meanwhile.
        now.PC = place;
        set_registers(new, now);
        remove_breakpoint(new, place, before);
        step(new, 0);
        say("%s", whole_news(new));
        set_breakpoint(new, place);
        go_on(new, 0);
        see_end(new);
    }
    say("%s", news(child));
}

static volatile unsigned long *counts;

static void *counter(void *index) {
    for (;;) counts[(long)index]++;
}

enum { BUSY = 3 };

// A program with three threads that compute, and one that waits.
#define BUSY_PROGRAM() ({ \
    counts = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0)); \
    pid_t busy = CHILD( \
        pthread_t threads[BUSY]; \
        for (long i = 0; i < BUSY; i++) pthread_create(&threads[i], NULL, counter, (void *)i); \
        for (;;) pause() \
    ); \
    CHECK(SOON(counts[0] > 1000 && counts[1] > 1000 && counts[2] > 1000)); \
    busy; })

static int running(void) {
    unsigned long before[BUSY];
    for (int i = 0; i < BUSY; i++) before[i] = counts[i];
    sleep_ms(60);
    int count = 0;
    for (int i = 0; i < BUSY; i++) count += counts[i] != before[i];
    return count;
}

// As Delve attaches: every thread by itself.
TEST(threads_that_are_there) {
    pid_t child = BUSY_PROGRAM(), all[8];
    int count = threads_of(child, all, 8);
    say("%d threads", count);
    for (int i = 0; i < count; i++) {
        SHOW(ptrace(PTRACE_ATTACH, all[i], NULL, NULL));
        say("%s", whole_news(all[i]));
        say("%d run", running());
    }
    // Each goes on by itself.
    go_on(all[2], 0);
    say("%d run", running());
    // Delve stops the others like this.
    MUST(syscall(SYS_tgkill, child, all[2], SIGSTOP));
    say("%s", whole_news(all[2]));
    say("%d run", running());
    for (int i = 0; i < count; i++) MUST(ptrace(PTRACE_DETACH, all[i], NULL, NULL));
    CHECK(SOON(running() == BUSY));
    kill(child, SIGTERM);
    say("%s", outcome(child));
    munmap((void *)counts, 4096);
}

TEST(stop_all_of_them) {
    pid_t child = BUSY_PROGRAM(), all[8];
    int count = threads_of(child, all, 8);
    for (int i = 0; i < count; i++) MUST(ptrace(PTRACE_SEIZE, all[i], NULL, NULL));
    say("%d run", running());
    for (int i = 0; i < count; i++) MUST(ptrace(PTRACE_INTERRUPT, all[i], NULL, NULL));
    for (int i = 0; i < count; i++) say("%s", news(all[i]));
    say("%d run", running());
    // One step of one thread. The others stay where they are.
    step(all[1], 0);
    say("%s", whole_news(all[1]));
    say("%d run", running());
    for (int i = 0; i < count; i++) go_on(all[i], 0);
    CHECK(SOON(running() == BUSY));
    // The whole process stops, and every thread says so.
    kill(child, SIGSTOP);
    int status;
    pid_t first = MUST(waitpid(-1, &status, __WALL));
    say("%s", describe(status & 0xffff));
    go_on(first, SIGSTOP);
    for (int i = 0; i < count; i++) say("%s", news(all[i]));
    kill(child, SIGKILL);
    for (int i = count - 1; i >= 0; i--) say("%s", news(all[i]));
    munmap((void *)counts, 4096);
}

static void *leaver(void *status) {
    syscall(SYS_exit, (long)status);
    return NULL;
}

TEST(end_of_a_thread) {
    // The first thread leaves, and the other one goes on.
    pid_t child = TRACED(
        pthread_t thread;
        pthread_create(&thread, NULL, sleeper, NULL);
        syscall(SYS_exit, 5)
    );
    set_options(child, PTRACE_O_TRACECLONE);
    go_on(child, 0);
    news(child);
    pid_t new = message(child);
    news(new);
    go_on(new, 0);
    go_on(child, 0);
    sleep_ms(50);
    // It only counts as ended when all others have, too.
    SHOW(waitpid(child, NULL, WNOHANG | __WALL));
    kill(new, SIGTERM);
    say("%s", news(new));
    go_on(new, SIGTERM);
    say("%s", news(new));
    say("%s", news(child));

    child = TRACED(start(leaver, 6); pause(); _exit(9));
    set_options(child, PTRACE_O_TRACECLONE);
    go_on(child, 0);
    news(child);
    new = message(child);
    news(new);
    go_on(new, 0);
    go_on(child, 0);
    say("%s", news(new));
    SHOW(waitpid(child, NULL, WNOHANG | __WALL));
    kill(child, SIGTERM);
    say("%s", news(child));
    go_on(child, SIGTERM);
    say("%s", news(child));
}

TEST(end_with_threads) {
    pid_t child = TRACED(
        pthread_t thread;
        pthread_create(&thread, NULL, sleeper, NULL);
        raise(SIGUSR1);
        _exit(9)
    );
    set_options(child, PTRACE_O_TRACECLONE);
    go_on(child, 0);
    news(child);
    pid_t new = message(child);
    news(new);
    // This one stays stopped, but its process can end all the same.
    go_on(child, 0);
    say("%s", news(child));
    go_on(child, 0);
    say("%s", news(new));
    say("%s", news(child));
}

TEST(detach_with_threads) {
    pid_t child = TRACED(_exit(result_of(visitor, 4)));
    set_options(child, PTRACE_O_TRACECLONE);
    go_on(child, 0);
    news(child);
    pid_t new = message(child);
    news(new);
    SHOW(ptrace(PTRACE_DETACH, new, NULL, NULL));
    SHOW(ptrace(PTRACE_DETACH, child, NULL, NULL));
    say("%s", outcome(child));
}

// --- Processes that start others -------------------------------------------------------------------------------

#define ALL_CHILDREN (PTRACE_O_TRACEFORK | PTRACE_O_TRACEVFORK | PTRACE_O_TRACEVFORKDONE | PTRACE_O_TRACEEXEC | PTRACE_O_TRACECLONE)

TEST(fork_as_an_event) {
    pid_t child = TRACED(
        pid_t own = fork();
        if (own == 0) _exit(visit(4));
        say("its child: %s", outcome(own))
    );
    set_options(child, ALL_CHILDREN);
    go_on(child, 0);
    say("%s", whole_news(child));
    pid_t new = message(child);
    meet(new);
    say("it has the same registers, but for the result: %ld", (long)registers(new).RESULT);
    unsigned long before = set_breakpoint(new, (unsigned long)visit);
    say("only there: %d", peek(child, (unsigned long)visit & -8UL) == before);
    go_on(new, 0);
    say("the new one: %s", whole_news(new));
    Registers now = registers(new);
    now.PC = (unsigned long)visit;
    set_registers(new, now);
    remove_breakpoint(new, (unsigned long)visit, before);
    go_on(new, 0);
    say("the new one: %s", news(new));
    go_on(child, 0);
    say("%s", news(child));
    go_on(child, SIGCHLD);
    say("%s", news(child));
}

// Without the option, a child belongs to nobody but its parent.
TEST(children_of_their_own) {
    pid_t child = TRACED(
        pid_t own = fork();
        if (own == 0) { raise(SIGCHLD); _exit(8); }
        say("its child: %s", outcome(own))
    );
    go_on(child, 0);
    say("%s", news(child));
    go_on(child, SIGCHLD);
    say("%s", news(child));
}

TEST(vfork_as_an_event) {
    pid_t child = TRACED(
        pid_t own = vfork();
        if (own == 0) { run_greet("the child"); }
        say("its child: %s", outcome(own))
    );
    set_options(child, ALL_CHILDREN);
    go_on(child, 0);
    say("%s", whole_news(child));
    pid_t new = message(child);
    meet(new);
    // The parent does not go on before the child has a program of its own.
    go_on(child, 0);
    sleep_ms(50);
    SHOW(waitpid(child, NULL, WNOHANG | __WALL));
    go_on(new, 0);
    say("the new one: %s", whole_news(new));
    say("%s", whole_news(child));
    say("about the same child: %d", message(child) == new);
    go_on(new, 0);
    say("the new one: %s", news(new));
    go_on(child, 0);
    say("%s", news(child));
    go_on(child, SIGCHLD);
    say("%s", news(child));
}

// Delve only asks for threads. Then a program that starts others does that as always.
TEST(vfork_without_events) {
    pid_t child = TRACED(
        pid_t own = vfork();
        if (own == 0) { run_greet("the child"); }
        say("its child: %s", outcome(own))
    );
    set_options(child, PTRACE_O_TRACECLONE);
    go_on(child, 0);
    say("%s", news(child));
    go_on(child, SIGCHLD);
    say("%s", news(child));
}

TEST(spawn) {
    pid_t child = TRACED(
        pid_t own;
        char *args[] = {(char *)self, "@greet", "a spawned one", NULL};
        CHECK(posix_spawn(&own, self, NULL, NULL, args, environ) == 0);
        _exit(strcmp(outcome(own), "exit 3") == 0 ? 5 : 1)
    );
    set_options(child, ALL_CHILDREN);
    // Whoever follows everything, like strace, only has to let each go on.
    go_on(child, 0);
    int events = 0;
    for (bool is_over = false; !is_over;) {
        int status;
        pid_t who = waitpid(-1, &status, __WALL);
        if (!WIFSTOPPED(status)) {
            say("%s: %s", who == child ? "the first one" : "the other one", describe(status & 0xffff));
            is_over = who == child;
            continue;
        }
        int event = status >> 16;
        events |= event ? 1 << event : 0;
        int signal = WSTOPSIG(status);
        go_on(who, event || signal == SIGSTOP || signal == SIGTRAP ? 0 : signal);
    }
    say("vfork: %d, exec: %d, vfork done: %d", !!(events & 1 << 2), !!(events & 1 << 4), !!(events & 1 << 5));
}

static void *changer(UNUSED void *none) {
    run_greet("another thread");
    return NULL;
}

TEST(exec_in_a_thread) {
    pid_t child = TRACED(result_of(changer, 0));
    set_options(child, ALL_CHILDREN);
    go_on(child, 0);
    say("%s", whole_news(child));
    pid_t new = message(child);
    news(new);
    go_on(new, 0);
    go_on(child, 0);
    say("%s", whole_news(child));
    say("it had the number of the new one: %d", message(child) == new);
    go_on(child, 0);
    say("%s", news(child));
    SHOW(ptrace(PTRACE_CONT, new, NULL, NULL));
}

// A service in a container is process 1. Linux protects it from signals, but not from debuggers.
TEST(process_1) {
    say("%d", getpid());
    // Where Yama only allows it for parents, it needs this. See docs/machine.md for why we never do.
    MUST(prctl(PR_SET_PTRACER, PR_SET_PTRACER_ANY, 0, 0, 0));
    pid_t debugger = CHILD(
        pid_t service = getppid();
        SHOW(ptrace(PTRACE_ATTACH, service, NULL, NULL));
        say("%s", whole_news(service));
        go_on(service, 0);
        kill(service, SIGTERM);
        say("%s", whole_news(service));
        SHOW(ptrace(PTRACE_DETACH, service, NULL, NULL))
    );
    say("the debugger: %s", outcome(debugger));
}
