// Threads that nobody has seen running yet when their process begins with another program, or ends.
// And one that gets memory which the emulator has used for something else before.
// arm64 only: wasm programs have no threads.
#include "linux.h"

enum {
    CLONE_VM = 0x100, CLONE_FS = 0x200, CLONE_FILES = 0x400, CLONE_SIGHAND = 0x800, CLONE_THREAD = 0x10000,
    CLONE_SYSVSEM = 0x40000, CLONE_PARENT_SETTID = 0x100000, CLONE_CHILD_CLEARTID = 0x200000, SIGCHLD = 17,
};
enum { NR_exit = 93, NR_futex = 98, NR_mmap = 222, NR_mprotect = 226 };
enum { PROGRAMS = 50, CHILDREN = 130, MAPPINGS = 12000, PAGE = 4096 };

/// Starts a thread that waits forever, or ends after a while and then writes 0 to `tid`. It needs
/// no stack for that. Returns its number.
static i64 start_thread(UNUSED i32 *tid) {
#ifdef __wasm__
    return -38;
#else
    register i64 x8 __asm__("x8") = NR_clone;
    register i64 x0 __asm__("x0") = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM
        | (tid ? CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID : 0);
    register i64 x1 __asm__("x1") = 0;
    register i64 x2 __asm__("x2") = (i64)tid;
    register i64 x3 __asm__("x3") = 0;
    register i64 x4 __asm__("x4") = (i64)tid;
    __asm__ volatile(
        "svc #0\n"
        "cbnz x0, 2f\n"
        "cbz x2, 1f\n"
        "mov x1, #0x20000\n"
        "0: subs x1, x1, #1\n"
        "b.ne 0b\n"
        "mov x8, %[exit]\n"
        "svc #0\n"
        "1: mov x0, #0\n"
        "mov x1, #0\n"
        "mov x2, #0\n"
        "mov x3, #0\n"
        "mov x8, %[ppoll]\n"
        "svc #0\n"
        "b 1b\n"
        "2:"
        : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), [ppoll] "i"(NR_ppoll), [exit] "i"(NR_exit) : "memory", "cc");
    return x0;
#endif
}

/// Becomes this program once more, with one more argument.
static void become(const char *role, u64 number) {
    char text[24];
    format(text, sizeof text, "%lu", number);
    u64 args[] = {PTR(program_args[0]), PTR(role), PTR(text), 0}, env[] = {0};
    i64 error = sys(NR_execve, "/proc/self/exe", args, env);
    say("execve: %s", error_name(-error));
    sys(NR_exit_group, 127);
}

/// Every program starts a thread, and is gone before that has done anything.
static int restless(u64 left) {
    if (left == 0) return 9;
    MUST(start_thread(0));
    become("restless", left - 1);
    return 127;
}

/// The same without another program. If something stays behind, there is no room for so many.
static void children(void) {
    int ended = 0;
    for (int i = 0; i < CHILDREN; i++) {
        i64 pid = MUST(sys(NR_clone, SIGCHLD, 0, 0, 0, 0));
        if (pid == 0) {
            MUST(start_thread(0));
            sys(NR_exit_group, 3);
        }
        ended += !strcmp(outcome(pid), "exit 3");
    }
    say("%d of %d have ended", ended, CHILDREN);
}

/// The emulator writes /proc/self/maps itself, here with more than half a megabyte. A new thread can
/// get the same memory for what the emulator has to know about it.
static int thread_after_long_text(void) {
    i64 area = MUST(sys(NR_mmap, 0, MAPPINGS * PAGE, 1, 0x22, -1, 0));
    for (int i = 0; i < MAPPINGS; i += 2) MUST(sys(NR_mprotect, area + i * PAGE, PAGE, 0));
    for (int i = 0; i < 4; i++) {
        i64 fd = MUST(sys(NR_openat, AT_FDCWD, "/proc/self/maps", 0));
        char start[16];
        MUST(sys(NR_read, fd, start, sizeof start));
        sys(NR_close, fd);
        static i32 tid;
        MUST(start_thread(&tid));
        for (i32 now; (now = __atomic_load_n(&tid, __ATOMIC_SEQ_CST));) sys(NR_futex, &tid, 0, now, 0, 0, 0);
    }
    return 5;
}

int main(int argc, char **argv) {
    program_args = argv;
    if (argc > 2) return restless(parse(argv[2]));
    i64 pid = MUST(sys(NR_clone, SIGCHLD, 0, 0, 0, 0));
    if (pid == 0) become("restless", PROGRAMS);
    say("%d programs: %s", PROGRAMS, outcome(pid));
    children();
    pid = MUST(sys(NR_clone, SIGCHLD, 0, 0, 0, 0));
    if (pid == 0) sys(NR_exit_group, thread_after_long_text());
    say("a thread after a long text: %s", outcome(pid));
    return 0;
}
