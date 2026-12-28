// libc
// Checks fork and vfork. This runs on Linux as well:
//   gcc -std=gnu23 -D_GNU_SOURCE forks.c -o forks && ./forks
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int failures;

#define CHECK(condition) \
    ((condition) ? (void)0 : (void)(failures++, printf("line %d failed: %s (errno %d)\n", __LINE__, #condition, errno)))

/// The exit code of a child, or 1000 and its signal.
static int end_of(pid_t child) {
    int status;
    if (waitpid(child, &status, 0) != child) return -1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1000 + WTERMSIG(status);
}

static int global = 1;

static void copies(void) {
    int local = 2;
    int *allocated = malloc(sizeof *allocated);
    *allocated = 3;
    pid_t parent = getpid();
    pid_t child = fork();
    if (child == 0) {
        int sum = global + local + *allocated + (getppid() == parent) + (getpid() != parent);
        global = local = *allocated = 50;
        _exit(sum);
    }
    CHECK(child > 0);
    CHECK(end_of(child) == 8);
    CHECK(global == 1 && local == 2 && *allocated == 3);
    free(allocated);
}

/// Forks at the bottom of a few calls. Both processes go back through all of them.
static int below(int depth) {
    volatile int here = depth;
    int result = depth ? below(depth - 1) : fork();
    return here == depth ? result : -1;
}

static void deep(void) {
    pid_t child = below(20);
    if (child == 0) _exit(7);
    CHECK(end_of(child) == 7);
}

/// Every process has a child, and adds one to what that says.
static int family(int generations) {
    if (!generations) return 0;
    pid_t child = fork();
    if (child == 0) _exit(family(generations - 1));
    return 1 + end_of(child);
}

static void many(void) {
    int sum = 0;
    for (int round = 0; round < 30; round++) {
        pid_t child = fork();
        if (child == 0) _exit(round);
        sum += end_of(child) == round;
    }
    CHECK(sum == 30);
    pid_t children[8];
    for (int i = 0; i < 8; i++) {
        children[i] = fork();
        if (children[i] == 0) _exit(i);
    }
    int codes = 0, status;
    while (wait(&status) > 0) codes |= 1 << WEXITSTATUS(status);
    CHECK(codes == 0xff);
    CHECK(errno == ECHILD);
}

static void files(void) {
    int ends[2];
    CHECK(pipe(ends) == 0);
    pid_t child = fork();
    if (child == 0) {
        close(ends[0]);
        for (int i = 0; i < 1000; i++) {
            if (write(ends[1], &i, sizeof i) != sizeof i) _exit(1);
        }
        _exit(0);
    }
    close(ends[1]);
    int value, count = 0;
    while (read(ends[0], &value, sizeof value) == sizeof value) CHECK(value == count++);
    CHECK(count == 1000);
    CHECK(end_of(child) == 0);
    close(ends[0]);
}

static volatile int handled;
static void handle(int) { handled++; }

static void signals(void) {
    signal(SIGUSR1, handle);
    pid_t child = fork();
    if (child == 0) {
        // The handler is there, and the child can also be ended by a signal.
        kill(getpid(), SIGUSR1);
        if (handled != 1) _exit(1);
        kill(getpid(), SIGTERM);
        _exit(2);
    }
    CHECK(end_of(child) == 1000 + SIGTERM);
    CHECK(handled == 0);
    signal(SIGUSR1, SIG_DFL);
}

static void killed(void) {
    pid_t child = fork();
    if (child == 0) {
        for (;;) {}
    }
    kill(child, SIGKILL);
    CHECK(end_of(child) == 1000 + SIGKILL);
}

static void vfork_exits(void) {
    // Without a copy, the parent sees what the child did.
    volatile pid_t inside = 0;
    pid_t parent = getpid();
    pid_t child = vfork();
    if (child == 0) {
        inside = getpid();
        _exit(getppid() == parent ? 9 : 1);
    }
    CHECK(child > 0 && inside == child);
    CHECK(getpid() == parent);
    CHECK(end_of(child) == 9);
}

static void vfork_starts(char *self) {
    int ends[2];
    CHECK(pipe(ends) == 0);
    pid_t child = vfork();
    if (child == 0) {
        dup2(ends[1], 1);
        close(ends[0]);
        close(ends[1]);
        execl(self, "forks", "hello", NULL);
        _exit(127);
    }
    // The child had files of its own.
    close(ends[1]);
    // The end of the line comes in a write of its own.
    char text[20] = "";
    ssize_t length = 0, more;
    while ((more = read(ends[0], text + length, sizeof text - 1 - length)) > 0) length += more;
    CHECK(more == 0 && !strcmp(text, "hello\n"));
    CHECK(end_of(child) == 5);
    close(ends[0]);

    child = vfork();
    if (child == 0) {
        execl("/nothing", "nothing", NULL);
        _exit(errno == ENOENT ? 11 : 12);
    }
    CHECK(end_of(child) == 11);
}

/// A child can call vfork as well.
static void vfork_again(char *self) {
    volatile int below = 0;
    pid_t child = vfork();
    if (child == 0) {
        pid_t grandchild = vfork();
        if (grandchild == 0) {
            execl(self, "forks", "quiet", NULL);
            _exit(1);
        }
        below = end_of(grandchild);
        _exit(3);
    }
    CHECK(end_of(child) == 3);
    CHECK(below == 5);
}

static void vfork_signals(void) {
    // A signal for the parent waits until the parent goes on.
    signal(SIGUSR1, handle);
    pid_t parent = getpid();
    volatile int seen = -1;
    pid_t child = vfork();
    if (child == 0) {
        kill(parent, SIGUSR1);
        seen = handled;
        _exit(0);
    }
    CHECK(end_of(child) == 0);
    CHECK(seen == 0 && handled == 1);
    signal(SIGUSR1, SIG_DFL);
}

/// For a test that kills this process: its thread is the child, which never lets it go.
static void hang(void) {
    if (vfork() == 0) {
        puts("hanging");
        for (;;) pause();
    }
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IONBF, 0);
    if (argc > 1) {
        if (!strcmp(argv[1], "hello")) puts("hello");
        if (!strcmp(argv[1], "hang")) hang();
        return 5;
    }
    copies();
    deep();
    CHECK(family(5) == 5);
    many();
    files();
    signals();
    killed();
    vfork_exits();
    vfork_starts(argv[0]);
    vfork_again(argv[0]);
    vfork_signals();
    if (failures) return 1;
    puts("all checks passed");
    return 0;
}
