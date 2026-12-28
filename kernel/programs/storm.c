// Kills programs at random moments while they use the kernel: storm <seconds>
//
// If a killed program left a lock held or a count wrong, then this hangs, or the
// pipe that the programs share does not end.
#include "rt.h"

enum { TOGETHER = 6 };

static unsigned state;

static unsigned random(unsigned below) {
    state ^= state << 13;
    state ^= state >> 17;
    state ^= state << 5;
    return state % below;
}

static void work_for(long long nanoseconds) {
    long long end = now() + nanoseconds;
    while (now() < end) {}
}

/// Runs another program in this process. After vfork, this returns the number of the
/// child, and else only an error.
static int become_true(void) {
    struct wosix_string name = {"true", 4};
    struct wosix_spawn_options options = {.path = {"/bin/true", 9}, .args = &name, .args_count = 1};
    return wosix_exec(&options, sizeof options);
}

/// Like wosix_exit, for the child of a vfork: this comes back as the parent.
__attribute__((import_module("wosix_1"), import_name("exit"))) void end_child(int status);

/// Without the C library, vfork does not return twice. The child begins after it, and the
/// parent goes on after the call that ends the child, or gives it a program.
static void use_vfork(void) {
    if (wosix_vfork()) return;
    int child = wosix_getpid();
    if (random(3) == 0 || become_true() < 0) end_child(0);
    wosix_wait(child, 0, 0);
}

static void use_fork(void) {
    struct wosix_range everything = {1024, __builtin_wasm_memory_size(0) * 65536 - 1024};
    int child = wosix_fork(0, &everything, 1);
    if (child > 0) wosix_wait(child, 0, 0);
}

/// The child of a fork. It ends by itself, because nobody kills it if its parent is gone.
__attribute__((export_name("wosix_forked"))) void begin_child(void *) {
    if (random(2)) become_true();
    wosix_write(1, "a child", 7);
    wosix_exit(0);
}

/// Uses the kernel as much as possible, until somebody kills it. The shared pipe
/// is 0 and 1.
[[noreturn]] static void be_busy(void) {
    static char data[20000];
    static volatile unsigned calculation;
    for (;;) {
        if (random(50) == 0) {
            // If this program is killed in the middle, then process 1 gets the
            // new one.
            char *args[] = {"true", 0};
            int pid = start(args, 0, 1, 0);
            wosix_wait(pid, 0, 0);
        }
        if (random(30) == 0) use_vfork();
        if (random(30) == 0) use_fork();
        switch (random(6)) {
        case 0:
            wosix_write(1, data, 1 + random(100));
            break;
        case 1:
            wosix_read(0, data, 1 + random(sizeof data));
            break;
        case 2:
            wosix_write(1, data, random(sizeof data));
            break;
        case 3: {
            int ends[2];
            if (wosix_pipe2(ends, 0)) break;
            wosix_write(ends[1], data, 1000);
            wosix_dup3(ends[1], 40, 0);
            wosix_close(ends[1]);
            wosix_close(40);
            wosix_read(ends[0], data, 1000);
            wosix_close(ends[0]);
            break;
        }
        case 4: {
            int fd = wosix_openat(WOSIX_AT_FDCWD, "/tmp/storm", 10, WOSIX_O_CREAT | WOSIX_O_RDWR, 0644);
            wosix_write(fd, data, 5000);
            wosix_close(fd);
            break;
        }
        case 5:
            for (int i = random(30000); i > 0; i--) calculation++;
        }
    }
}

int main(int argc, char **argv) {
    if (same(argv[1], "busy")) {
        state = to_number(argv[2]);
        be_busy();
    }
    long long end = now() + (argc > 1 ? to_number(argv[1]) : 1) * 1000000000;
    state = 12345;
    int killed = 0;
    while (now() < end) {
        int ends[2];
        wosix_pipe2(ends, 0);
        int pids[TOGETHER];
        for (int i = 0; i < TOGETHER; i++) {
            char seed[24], *text = number_text(1 + random(1000000));
            for (int at = 0; (seed[at] = text[at]); at++) {}
            char *args[] = {"storm", "busy", seed, 0};
            pids[i] = start(args, ends[0], ends[1], 0);
            if (pids[i] < 0) {
                say(1, "cannot start: ");
                say_number(1, pids[i]);
                say(1, "\n");
                wosix_kill(0, WOSIX_SIGKILL);
            }
        }
        // Sometimes before they even start, usually in full action.
        work_for(random(4) ? 1000000LL + random(3000000) : random(1000000));
        for (int i = 0; i < TOGETHER; i++) {
            work_for(random(20000));
            wosix_kill(pids[i], random(2) ? WOSIX_SIGKILL : WOSIX_SIGTERM);
        }
        for (int i = 0; i < TOGETHER; i++) {
            int status = 0;
            if (wosix_wait(pids[i], &status, 0) != pids[i]) return 3;
            if (status != WOSIX_SIGKILL && status != WOSIX_SIGTERM) {
                say(1, "wrong status ");
                say_number(1, status);
                say(1, "\n");
                return 4;
            }
            killed++;
        }
        // Programs that a killed one had started. Without this, they stay in the
        // process table until it is full.
        while (wosix_wait(-1, 0, WOSIX_WNOHANG) > 0) {}
        // All other writers are gone, so this must come to an end.
        static char rest[65536];
        wosix_close(ends[1]);
        while (wosix_read(ends[0], rest, sizeof rest) > 0) {}
        wosix_close(ends[0]);
    }
    say_number(1, killed);
    say(1, ": all killed programs left the kernel intact\n");
    return 0;
}
