// Starting processes, and waiting for them to end.
// wrong in qemu: no_zombies
#include "test.h"
#include <pthread.h>

TEST(exit_codes) {
    int codes[] = {0, 1, 42, 255, 256, -1};
    for (int i = 0; i < COUNT(codes); i++) {
        pid_t child = FORK(_exit(codes[i]));
        say("_exit(%d): %s", codes[i], outcome(child));
    }
    pid_t child = FORK(exit(7));
    say("exit(7): %s", outcome(child));
}

TEST(process_numbers) {
    int ends[2];
    MUST(pipe(ends));
    pid_t parent = getpid();
    pid_t child = FORK(
        pid_t own = getpid();
        say("in the child, getpid() is new: %d, getppid() is the parent: %d, gettid() is getpid(): %d",
            own != parent, getppid() == parent, gettid() == own);
        MUST(write(ends[1], &own, sizeof own));
    );
    pid_t told = 0;
    MUST(read(ends[0], &told, sizeof told));
    say("fork returned the child's number: %d", told == child);
    say("%s", outcome(child));
    close(ends[0]);
    close(ends[1]);
}

static int initialized = 1;
static int zeroed;

TEST(private_memory) {
    volatile int on_stack = 1;
    int *on_heap = malloc(sizeof *on_heap);
    *on_heap = zeroed = initialized = 1;
    Gate changed = gate(), go = gate();
    pid_t child = FORK(
        say("child starts with %d %d %d %d", initialized, zeroed, on_stack, *on_heap);
        initialized = zeroed = on_stack = *on_heap = 2;
        give(changed);
        await(go);
        say("child still has %d %d %d %d", initialized, zeroed, on_stack, *on_heap);
    );
    await(changed);
    say("parent still has %d %d %d %d", initialized, zeroed, on_stack, *on_heap);
    initialized = zeroed = on_stack = *on_heap = 3;
    give(go);
    say("%s", outcome(child));
    say("parent ends with %d %d %d %d", initialized, zeroed, on_stack, *on_heap);
    free(on_heap);
    close_gate(changed);
    close_gate(go);
}

static const char *read_three(int fd) {
    static char text[4];
    ssize_t got = read(fd, text, 3);
    if (got == -1) return error_name(errno);
    text[got] = 0;
    return text;
}

TEST(file_offsets) {
    write_file("file", "abcdefghijklmnopqrstuvwxyz");
    int fd = MUST(open("file", O_RDONLY));
    say("parent reads %s", read_three(fd));
    pid_t child = FORK(
        say("child reads %s", read_three(fd));
        int own = MUST(open("file", O_RDONLY));
        say("child opens it again, and reads %s", read_three(own));
        close(fd);
    );
    say("%s", outcome(child));
    say("parent reads %s", read_three(fd));
    child = FORK(MUST(lseek(fd, 20, SEEK_SET)));
    say("%s", outcome(child));
    say("after a seek in a child, the parent reads %s", read_three(fd));
    close(fd);
    unlink("file");
}

TEST(file_flags) {
    int fd = MUST(open("file", O_RDWR | O_CREAT, 0644));
    pid_t child = FORK(
        MUST(fcntl(fd, F_SETFD, FD_CLOEXEC));
        MUST(fcntl(fd, F_SETFL, O_APPEND | O_NONBLOCK));
    );
    say("%s", outcome(child));
    say("close-on-exec belongs to the process: %d", fcntl(fd, F_GETFD));
    int flags = fcntl(fd, F_GETFL);
    say("O_APPEND and O_NONBLOCK belong to the open file: %d %d", !!(flags & O_APPEND), !!(flags & O_NONBLOCK));
    close(fd);
    unlink("file");
}

TEST(no_child) {
    int status = 77;
    SHOW(wait(&status));
    SHOW(waitpid(-1, &status, WNOHANG));
    SHOW(waitpid(getpid(), &status, 0));
    SHOW(waitpid(99999999, &status, 0));
    SHOW(waitpid(0, &status, 0));
    SHOW(waitpid(-99999999, &status, 0));
    SHOW(wait4(-1, &status, 0, NULL));
    siginfo_t info;
    SHOW(waitid(P_ALL, 0, &info, WEXITED));
    say("status is still %d", status);
    pid_t child = FORK();
    say("%s", outcome(child));
    say("waiting for it again: %s", outcome(child));
}

TEST(first_to_end) {
    Gate go[3];
    pid_t children[3];
    for (int i = 0; i < 3; i++) go[i] = gate();
    for (int i = 0; i < 3; i++) children[i] = FORK(await(go[i]); _exit(i));
    int order[] = {1, 2, 0};
    for (int i = 0; i < 3; i++) {
        give(go[order[i]]);
        int status;
        pid_t ended = wait(&status);
        say("child %d ended: %d, %s", order[i], ended == children[order[i]], describe(status));
    }
    for (int i = 0; i < 3; i++) close_gate(go[i]);
}

TEST(grandchild) {
    int ends[2];
    MUST(pipe(ends));
    Gate go = gate();
    pid_t child = FORK(
        pid_t grandchild = FORK(await(go); _exit(4));
        MUST(write(ends[1], &grandchild, sizeof grandchild));
        say("the child waits for the grandchild: %s", outcome(grandchild));
    );
    pid_t grandchild = 0;
    MUST(read(ends[0], &grandchild, sizeof grandchild));
    SHOW(waitpid(grandchild, NULL, 0));
    give(go);
    say("%s", outcome(child));
    close(ends[0]);
    close(ends[1]);
    close_gate(go);
}

TEST(no_hang) {
    Gate go = gate();
    pid_t child = FORK(await(go); _exit(3));
    int status = 77;
    SHOW(waitpid(child, &status, WNOHANG));
    say("status is still %d", status);
    give(go);
    pid_t ended = 0;
    SOON((ended = waitpid(child, &status, WNOHANG)) != 0);
    say("later: it is the child %d, %s", ended == child, describe(status));
    say("again: %s", outcome(child));
    close_gate(go);
}

static void show_info(const char *when, const siginfo_t *info, pid_t child) {
    const char *codes[] = {"?", "CLD_EXITED", "CLD_KILLED", "CLD_DUMPED", "CLD_TRAPPED", "CLD_STOPPED", "CLD_CONTINUED"};
    say("%s: %s %s, status %d, the child %d, user %d", when, signal_name(info->si_signo),
        codes[info->si_code > 0 && info->si_code < COUNT(codes) ? info->si_code : 0], info->si_status,
        info->si_pid == child, info->si_uid);
}

TEST(waitid) {
    siginfo_t info;
    memset(&info, 0, sizeof info);
    Gate go = gate();
    pid_t child = FORK(await(go); _exit(5));
    SHOW(waitid(P_PID, child, &info, WEXITED | WNOHANG));
    say("still running: signal %d, process %d", info.si_signo, info.si_pid);
    give(go);
    MUST(waitid(P_PID, child, &info, WEXITED | WNOWAIT));
    show_info("WNOWAIT", &info, child);
    memset(&info, 0, sizeof info);
    MUST(waitid(P_ALL, 0, &info, WEXITED | WNOWAIT));
    show_info("still there", &info, child);
    memset(&info, 0, sizeof info);
    MUST(waitid(P_PID, child, &info, WEXITED));
    show_info("taken", &info, child);
    int again = waitid(P_PID, child, &info, WEXITED);
    say("again: %s", result(again));
    child = FORK(raise(SIGKILL));
    MUST(waitid(P_PID, child, &info, WEXITED));
    show_info("killed", &info, child);
    again = waitid(P_ALL, 0, &info, 0);
    say("without saying what to wait for: %s", result(again));
    close_gate(go);
}

TEST(killed) {
    int signals[] = {SIGTERM, SIGKILL, SIGABRT, SIGSEGV, SIGPIPE, SIGRTMIN + 3};
    for (int i = 0; i < COUNT(signals); i++) {
        pid_t child = FORK(raise(signals[i]));
        say("%s", outcome(child));
    }
    Gate never = gate();
    pid_t child = FORK(await(never));
    MUST(kill(child, SIGKILL));
    say("while it waits: %s", outcome(child));
    child = FORK(for (volatile int i = 0;; i++));
    MUST(kill(child, SIGKILL));
    say("while it computes: %s", outcome(child));
    close_gate(never);
}

TEST(zombie) {
    pid_t child = FORK();
    siginfo_t info;
    MUST(waitid(P_PID, child, &info, WEXITED | WNOWAIT));
    int answer = kill(child, 0);
    say("it has ended, but it can still get signals: %s", result(answer));
    answer = kill(child, SIGKILL);
    say("which change nothing: %s", result(answer));
    say("%s", outcome(child));
    answer = kill(child, 0);
    say("after waiting for it: %s", result(answer));
}

TEST(zombie_in_proc) {
    pid_t child = FORK();
    siginfo_t info;
    MUST(waitid(P_PID, child, &info, WEXITED | WNOWAIT));
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/stat", child);
    const char *text = strrchr(read_file(path), ')');
    say("state %c", text ? text[2] : '?');
    snprintf(path, sizeof path, "/proc/%d/cmdline", child);
    say("command line <%s>", read_file(path));
    say("%s", outcome(child));
    snprintf(path, sizeof path, "/proc/%d", child);
    int found = access(path, F_OK);
    say("after waiting for it: %s", result(found));
}

TEST(many_children) {
    enum { MANY = 60 };
    pid_t children[MANY];
    Gate ready = gate(), go = gate();
    for (int i = 0; i < MANY; i++) {
        children[i] = FORK(
            close(go.give);
            give(ready);
            await(go);
            _exit(i);
        );
    }
    for (int i = 0; i < MANY; i++) await(ready);
    say("%d children run at the same time", MANY);
    // Nobody can give any more, so all of them go on.
    close(go.give);
    int right = 0, unknown = 0;
    for (int i = 0; i < MANY; i++) {
        int status;
        pid_t ended = MUST(wait(&status));
        int which = 0;
        while (which < MANY && children[which] != ended) which++;
        if (which == MANY) unknown++;
        else if (WIFEXITED(status) && WEXITSTATUS(status) == which) right++;
    }
    say("%d ended with their own code, %d are unknown", right, unknown);
    SHOW(wait(NULL));
    close(go.wait);
    close_gate(ready);
}

// Returns how many processes there are below this one.
static int grow(int levels) {
    if (levels == 0) return 0;
    pid_t children[2];
    for (int i = 0; i < 2; i++) children[i] = FORK(_exit(1 + grow(levels - 1)));
    int count = 0;
    for (int i = 0; i < 2; i++) {
        int status = 0;
        MUST(waitpid(children[i], &status, 0));
        count += WEXITSTATUS(status);
    }
    return count;
}

TEST(tree) {
    say("a tree with 5 levels has %d processes below this one", grow(5));
}

// Children that nobody has to wait for. Servers use this.
TEST(ignored_children) {
    signal(SIGCHLD, SIG_IGN);
    Gate go = gate();
    for (int i = 0; i < 3; i++) FORK(await(go));
    int ended = waitpid(-1, NULL, WNOHANG);
    say("while they run: %s", result(ended));
    for (int i = 0; i < 3; i++) give(go);
    // Waits until all of them have ended, and then finds none.
    ended = wait(NULL);
    say("wait: %s", result(ended));
    signal(SIGCHLD, SIG_DFL);
    close_gate(go);
}

static volatile sig_atomic_t child_signals;
static void count_child_signal(UNUSED int number) { child_signals++; }

TEST(no_zombies) {
    struct sigaction action = {.sa_handler = count_child_signal, .sa_flags = SA_NOCLDWAIT | SA_RESTART};
    sigaction(SIGCHLD, &action, NULL);
    child_signals = 0;
    Gate go = gate();
    FORK(await(go));
    give(go);
    int ended = wait(NULL);
    say("wait: %s", result(ended));
    say("the handler has run: %d", SOON(child_signals == 1));
    signal(SIGCHLD, SIG_DFL);
    close_gate(go);
}

static void *start_child(void *number) {
    *(pid_t *)number = FORK(_exit(6));
    return NULL;
}

static void *wait_for_child(void *number) {
    say("another thread: %s", outcome(*(pid_t *)number));
    return NULL;
}

// Java and Go start programs in one thread, and wait for them in another one.
TEST(wait_in_another_thread) {
    pid_t child = 0;
    pthread_t thread;
    pthread_create(&thread, NULL, start_child, &child);
    pthread_join(thread, NULL);
    say("the thread that started it has ended: %s", outcome(child));
    child = FORK(_exit(8));
    pthread_create(&thread, NULL, wait_for_child, &child);
    pthread_join(thread, NULL);
}

static Gate never;
static void *wait_forever(UNUSED void *nothing) { await(never); return NULL; }
static void *compute_forever(UNUSED void *nothing) { for (volatile int i = 0;; i++); return NULL; }
static void *end_process(UNUSED void *nothing) { _exit(9); }

TEST(exit_with_threads) {
    never = gate();
    pid_t child = FORK(
        pthread_t thread;
        for (int i = 0; i < 2; i++) pthread_create(&thread, NULL, wait_forever, NULL);
        for (int i = 0; i < 2; i++) pthread_create(&thread, NULL, compute_forever, NULL);
        exit(4);
    );
    say("exit in the main thread ends all of them: %s", outcome(child));
    child = FORK(
        pthread_t thread;
        pthread_create(&thread, NULL, compute_forever, NULL);
        pthread_create(&thread, NULL, end_process, NULL);
        await(never);
    );
    say("_exit in another thread: %s", outcome(child));
    child = FORK(
        pthread_t thread;
        pthread_create(&thread, NULL, wait_forever, NULL);
        pthread_create(&thread, NULL, compute_forever, NULL);
        raise(SIGTERM);
        await(never);
    );
    say("a signal ends all of them: %s", outcome(child));
    close_gate(never);
}

static void last_words(void) { say("  first one"); }
static void registers_another(void) { say("  second one, adds another"); atexit(last_words); }

TEST(atexit) {
    say("exit:");
    pid_t child = FORK(
        atexit(last_words);
        atexit(registers_another);
        exit(1);
    );
    say("%s", outcome(child));
    say("_exit:");
    child = FORK(
        atexit(last_words);
        _exit(2);
    );
    say("%s", outcome(child));
}

// What is still in the buffer at the time of the fork gets written twice.
TEST(buffered_output) {
    FILE *file = fopen("file", "w");
    fprintf(file, "before ");
    pid_t child = FORK(
        fprintf(file, "child ");
        exit(0);
    );
    say("%s", outcome(child));
    fprintf(file, "parent ");
    fclose(file);
    say("%s", read_file("file"));
    unlink("file");
}

TEST(system) {
    say("there is a shell: %d", system(NULL) != 0);
    say("%s", describe(system("echo hello from the shell; exit 3")));
    say("%s", describe(system("kill -KILL $$")));
    say("%s", describe(system("there-is-no-such-program 2>/dev/null")));
    say("%s", describe(system("exec sh -c 'exec sh -c \"exit 6\"'")));
    setenv("VARIABLE", "its value", 1);
    say("%s", describe(system("echo $VARIABLE; pwd | sed 's/[0-9]*$//'")));
    unsetenv("VARIABLE");
    SHOW(wait(NULL));
}

TEST(popen) {
    char line[100];
    FILE *from = popen("echo one; echo two; exit 5", "r");
    while (fgets(line, sizeof line, from)) say("read %.*s", (int)strcspn(line, "\n"), line);
    say("%s", describe(pclose(from)));
    FILE *to = popen("sort; exit 6", "w");
    fputs("pear\napple\nfig\n", to);
    say("%s", describe(pclose(to)));
    // The second one must not keep the pipe of the first one open.
    FILE *first = popen("cat", "w");
    FILE *second = popen("cat", "w");
    fputs("to the first\n", first);
    say("%s", describe(pclose(first)));
    fputs("to the second\n", second);
    say("%s", describe(pclose(second)));
}
