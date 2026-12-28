// The calls below pthreads: clone with its flags, the number that a thread leaves when it
// ends, and locks whose owner is gone.
#include "test.h"
#include <linux/futex.h>
#include <linux/sched.h>
#include <pthread.h>
#include <stdatomic.h>

enum { STACK = 65536 };
#define THREAD (CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM)

static _Atomic int results[8];
static _Atomic pid_t child_tid, parent_tid;

static void wait_until_gone(_Atomic pid_t *tid) {
    for (pid_t value; (value = atomic_load(tid));) syscall(SYS_futex, tid, FUTEX_WAIT, value, NULL, NULL, 0);
}

// Runs in the new thread. It uses the thread-local variables of the first one, which waits.
static int body(void *argument) {
    atomic_store(&results[0], (int)(long)argument);
    atomic_store(&results[1], syscall(SYS_gettid) == atomic_load(&child_tid));
    atomic_store(&results[2], syscall(SYS_getpid) != syscall(SYS_gettid));
    return 0;
}

// Makes the call itself, because musl's `clone` refuses to start threads. The new thread runs
// `body(argument)` and ends with what that returns.
__attribute__((noinline)) static long start_thread(int (*body)(void *), void *argument, char *stack, long flags,
                                                   _Atomic pid_t *parent, _Atomic pid_t *child) {
    void **top = (void **)(stack + STACK) - 2;
    top[0] = (void *)body;
    top[1] = argument;
    void *own_variables = __builtin_thread_pointer();
#ifdef __aarch64__
    register long x0 asm("x0") = flags;
    register void *x1 asm("x1") = top, *x2 asm("x2") = parent, *x3 asm("x3") = own_variables, *x4 asm("x4") = child;
    register long x8 asm("x8") = SYS_clone;
    asm volatile("svc #0\n cbnz x0, 1f\n"
                 "mov x29, xzr\n ldp x1, x0, [sp], #16\n blr x1\n mov x8, %6\n svc #0\n"
                 "1:" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x8), "i"(SYS_exit) : "memory", "cc");
    return x0;
#else
    register void *r8 asm("r8") = own_variables, *r10 asm("r10") = child;
    long result;
    asm volatile("syscall\n test %%rax, %%rax\n jnz 1f\n"
                 "xor %%ebp, %%ebp\n pop %%rax\n pop %%rdi\n call *%%rax\n mov %%eax, %%edi\n mov %6, %%eax\n syscall\n"
                 "1:" : "=a"(result) : "a"(SYS_clone), "D"(flags), "S"(top), "d"(parent), "r"(r10), "i"(SYS_exit), "r"(r8)
                 : "rcx", "r11", "memory", "cc");
    return result;
#endif
}

TEST(clone_a_thread) {
    char *stack = MUST(mmap(NULL, STACK, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    // The new thread writes its number here. Until then, this must not look as if it has ended.
    atomic_store(&child_tid, -1);
    pid_t tid = start_thread(body, (void *)42, stack, THREAD | CLONE_PARENT_SETTID | CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID, &parent_tid, &child_tid);
    CHECK(tid > 0);
    wait_until_gone(&child_tid);
    say("argument %d, knows its number %d, not the first thread %d", results[0], results[1], results[2]);
    say("the number was also written here: %d", parent_tid == tid);
    munmap(stack, STACK);
}

TEST(errors) {
    // Some thread libraries try which flags there are.
    SHOW(syscall(SYS_clone, CLONE_THREAD, 0, 0, 0, 0));
    SHOW(syscall(SYS_clone, CLONE_SIGHAND, 0, 0, 0, 0));
    // Docker does not allow this call, because it cannot look at its flags. The C libraries
    // use the older one then.
    SHOW(syscall(SYS_clone3, &(struct clone_args){.exit_signal = SIGCHLD}, sizeof(struct clone_args)));
}

TEST(clone_a_process) {
    pid_t in_parent = 0;
    pid_t child = syscall(SYS_clone, CLONE_PARENT_SETTID | SIGCHLD, 0, &in_parent, 0, 0);
    if (child == 0) _exit(12);
    say("%s, the number was written: %d", outcome(child), in_parent == child);
}

TEST(set_tid_address) {
    static int cleared;
    pid_t child = FORK(
        say("returns the own number: %d", syscall(SYS_set_tid_address, &cleared) == getpid()););
    say("%s", outcome(child));
}

// What the C libraries tell the kernel about locks that a thread has.
typedef struct Head { void *next; long offset; void *pending; } Head;
typedef struct { void *next; _Atomic uint32_t lock; } Lock;
static Lock locks[3];
static Head head;
static _Atomic uint32_t is_waiting;

static int leave_locks(void *unused UNUSED) {
    pid_t tid = syscall(SYS_gettid);
    head = (Head){&locks[0], offsetof(Lock, lock), NULL};
    locks[0].next = &locks[1];
    locks[1].next = &head;
    atomic_store(&locks[0].lock, tid);
    atomic_store(&locks[1].lock, tid | FUTEX_WAITERS);
    // This one it was about to take or to leave.
    atomic_store(&locks[2].lock, tid);
    head.pending = &locks[2];
    say("set_robust_list: %ld", syscall(SYS_set_robust_list, &head, sizeof head));
    Head *got = NULL;
    size_t size = 0;
    say("get_robust_list: %ld, the same: %d, size %zu", syscall(SYS_get_robust_list, 0, &got, &size), got == &head, size);
    while (!atomic_load(&is_waiting)) sleep_ms(1);
    sleep_ms(20);
    return 0;
}

static void *wait_for_lock(void *unused UNUSED) {
    uint32_t value = atomic_load(&locks[1].lock);
    atomic_store(&is_waiting, 1);
    return (void *)syscall(SYS_futex, &locks[1].lock, FUTEX_WAIT, value, NULL, NULL, 0);
}

TEST(locks_of_a_dead_thread) {
    char *stack = MUST(mmap(NULL, STACK, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    atomic_store(&is_waiting, 0);
    atomic_store(&child_tid, -1);
    CHECK(start_thread(leave_locks, NULL, stack, THREAD | CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID | CLONE_SETTLS, NULL, &child_tid) > 0);
    while (!(atomic_load(&locks[1].lock) & FUTEX_WAITERS)) sleep_ms(1);
    pthread_t thread;
    void *woken;
    pthread_create(&thread, NULL, wait_for_lock, NULL);
    pthread_join(thread, &woken);
    wait_until_gone(&child_tid);
    say("the one who waited returned %ld", (long)woken);
    for (int i = 0; i < 3; i++) {
        uint32_t value = atomic_load(&locks[i].lock);
        say("lock %d: owner died %d, waiters %d, owner %d", i, !!(value & FUTEX_OWNER_DIED), !!(value & FUTEX_WAITERS), value & FUTEX_TID_MASK);
    }
    munmap(stack, STACK);
}

static pthread_mutex_t robust;

static void *die_with_mutex(void *unused UNUSED) {
    pthread_mutex_lock(&robust);
    return NULL;
}

TEST(robust_mutex) {
    pthread_mutexattr_t attributes;
    pthread_mutexattr_init(&attributes);
    pthread_mutexattr_setrobust(&attributes, PTHREAD_MUTEX_ROBUST);
    pthread_mutex_init(&robust, &attributes);
    pthread_t thread;
    pthread_create(&thread, NULL, die_with_mutex, NULL);
    pthread_join(thread, NULL);
    say("lock: %s", error_name(pthread_mutex_lock(&robust)));
    say("make it good again: %s", error_name(pthread_mutex_consistent(&robust)));
    say("unlock: %s", error_name(pthread_mutex_unlock(&robust)));
    say("lock: %s", error_name(pthread_mutex_lock(&robust)));
    say("unlock: %s", error_name(pthread_mutex_unlock(&robust)));
    pthread_mutex_destroy(&robust);
}

TEST(vfork) {
    // The child runs in this process's memory, and this process waits.
    volatile int changed = 0;
    pid_t child = vfork();
    if (child == 0) {
        changed = 1;
        _exit(9);
    }
    say("the child changed it: %d, %s", changed, outcome(child));
}

ROLE(vforked) {
    say("a new program from vfork, with %s", argv[0]);
    return 5;
}

TEST(vfork_and_exec) {
    pid_t child = vfork();
    if (child == 0) {
        execl(self, self, "@vforked", "an argument", NULL);
        _exit(127);
    }
    say("%s", outcome(child));
    child = vfork();
    if (child == 0) {
        execl("/none", "none", NULL);
        _exit(errno == ENOENT ? 1 : 2);
    }
    say("not there: %s", outcome(child));
}

static void *run_vforks(void *unused UNUSED) {
    long right = 0;
    for (int i = 0; i < 20; i++) {
        pid_t child = vfork();
        if (child == 0) _exit(i);
        int status;
        while (waitpid(child, &status, 0) == -1 && errno == EINTR) {}
        right += WIFEXITED(status) && WEXITSTATUS(status) == i;
    }
    return (void *)right;
}

TEST(vfork_in_threads) {
    pthread_t threads[3];
    long right = 0;
    for (int i = 0; i < 3; i++) pthread_create(&threads[i], NULL, run_vforks, NULL);
    for (int i = 0; i < 3; i++) {
        void *value;
        pthread_join(threads[i], &value);
        right += (long)value;
    }
    say("%ld of 60 were right", right);
}
