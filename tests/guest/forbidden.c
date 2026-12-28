// Calls that a container with Docker's default settings refuses, and with which error. C libraries
// and language runtimes look at the error to decide what they use instead.
// wrong in qemu: modern_calls the_machine keys_and_memory_policy debugging
#include "tools.h"
#include <linux/sched.h>
#include <sys/mount.h>
#include <sys/personality.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/timex.h>

// ENOSYS makes glibc use `clone`. With EPERM, no program could start a thread.
TEST(clone3) {
    struct clone_args how = {.exit_signal = SIGCHLD};
    SHOW(syscall(SYS_clone3, &how, sizeof how));
}

TEST(unknown_calls) {
    SHOW(syscall(5000));
    SHOW(syscall(-1));
}

// Node and others ask for io_uring, and go on without it.
TEST(modern_calls) {
    static char parameters[512];
    SHOW(syscall(SYS_io_uring_setup, 8, parameters));
    SHOW(syscall(SYS_userfaultfd, 0));
    SHOW(syscall(SYS_bpf, 0, parameters, 64));
    SHOW(syscall(SYS_perf_event_open, parameters, 0, -1, -1, 0));
    SHOW(syscall(SYS_fanotify_init, 0, 0));
}

TEST(mounts) {
    SHOW(mount("none", "/mnt", "tmpfs", 0, NULL));
    SHOW(mount("/tmp", "/mnt", NULL, MS_BIND, NULL));
    SHOW(umount("/dev/shm"));
    SHOW(syscall(SYS_pivot_root, "/", "/mnt"));
    SHOW(syscall(SYS_open_tree, AT_FDCWD, "/", 0));
}

TEST(namespaces) {
    SHOW(unshare(CLONE_NEWNS));
    SHOW(unshare(CLONE_NEWUSER));
    SHOW(unshare(CLONE_FS));
    int fd = MUST(open("/proc/self/ns/mnt", O_RDONLY));
    SHOW(setns(fd, 0));
    close(fd);
}

TEST(the_machine) {
    struct timespec now;
    struct timex state = {0};
    char text[16];
    MUST(clock_gettime(CLOCK_REALTIME, &now));
    SHOW(sethostname("other", 5));
    SHOW(clock_settime(CLOCK_REALTIME, &now));
    // Asking is allowed.
    say("adjtimex: %s", adjtimex(&state) == -1 ? error_name(errno) : "works");
    state.modes = ADJ_FREQUENCY;
    say("adjtimex with a change: %s", adjtimex(&state) == -1 ? error_name(errno) : "works");
    SHOW(syscall(SYS_syslog, 3, text, sizeof text));
    SHOW(syscall(SYS_reboot, 0, 0, 0, NULL));
    SHOW(syscall(SYS_swapon, "/none", 0));
    SHOW(syscall(SYS_init_module, NULL, 0, ""));
    SHOW(syscall(SYS_acct, NULL));
}

TEST(keys_and_memory_policy) {
    SHOW(syscall(SYS_keyctl, 0, -3, 0));
    SHOW(syscall(SYS_add_key, "user", "name", "x", 1, -3));
    SHOW(syscall(SYS_get_mempolicy, NULL, NULL, 0, NULL, 0));
    SHOW(syscall(SYS_mbind, NULL, 0, 0, NULL, 0, 0));
}

TEST(priorities) {
    struct sched_param first = {.sched_priority = 1}, none = {0};
    SHOW(setpriority(PRIO_PROCESS, 0, -5));
    // The raw call, because musl does not have it.
    SHOW(syscall(SYS_sched_setscheduler, 0, SCHED_FIFO, &first));
    SHOW(syscall(SYS_sched_setscheduler, 0, SCHED_BATCH, &none));
    SHOW(syscall(SYS_sched_setscheduler, 0, SCHED_OTHER, &none));
}

TEST(debugging) {
    // This is allowed, for debuggers and `strace`.
    say("%s", outcome(CHILD(SHOW(ptrace(PTRACE_TRACEME, 0, NULL, NULL)))));
    SHOW(ptrace(PTRACE_ATTACH, 999999, NULL, NULL));
    SHOW(personality(0xffffffff));
    // Docker refuses ADDR_NO_RANDOMIZE, and gdb and Delve complain about that. Our addresses are the
    // same each time, so the kernel says yes.
    SHOW(prctl(PR_GET_SECCOMP));
}
