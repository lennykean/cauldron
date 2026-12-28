// Signal handlers on a stack of their own, as Go, Rust and Java use them.
#include "test.h"

enum { SIZE = 64 * 1024 };
static char *own;

static void on_own_stack(int number, void (*handler)(int), int flags) {
    struct sigaction action = {.sa_handler = handler, .sa_flags = flags};
    MUST(sigaction(number, &action, NULL));
}

static bool is_here(void) {
    char here;
    char *volatile address = &here;
    return address > own && address < own + SIZE;
}

// The C library checks some things itself, so this asks the kernel.
static long change(const stack_t *new, stack_t *old) {
    return syscall(SYS_sigaltstack, new, old);
}

static void show(const char *when) {
    stack_t now;
    MUST(change(NULL, &now));
    say("%s: flags %x, size %zu, at the right place: %d", when, now.ss_flags, now.ss_size, now.ss_sp == (now.ss_size ? own : NULL));
}

static void use(int flags) {
    own = MUST(mmap(NULL, SIZE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    MUST(change(&(stack_t){.ss_sp = own, .ss_size = SIZE, .ss_flags = flags}, NULL));
}

static void done(void) {
    MUST(change(&(stack_t){.ss_flags = SS_DISABLE}, NULL));
    munmap(own, SIZE);
    signal(SIGUSR1, SIG_DFL);
    signal(SIGUSR2, SIG_DFL);
}

TEST(errors) {
    show("at the start");
    static char small[1000];
    SHOW(change(&(stack_t){.ss_sp = small, .ss_size = sizeof small}, NULL));
    SHOW(change(&(stack_t){.ss_sp = small, .ss_size = 1 << 20, .ss_flags = 4}, NULL));
    SHOW(change((void *)8, NULL));
    SHOW(change(NULL, (void *)8));
    // Linux accepts this flag, although it means nothing here.
    static char enough[SIZE];
    SHOW(change(&(stack_t){.ss_sp = enough, .ss_size = SIZE, .ss_flags = SS_ONSTACK}, NULL));
    SHOW(change(&(stack_t){.ss_sp = enough, .ss_size = SIZE, .ss_flags = SS_DISABLE}, NULL));
    show("at the end");
}

static void report(int number) {
    say("%s is on the other stack: %d", signal_name(number), is_here());
    show("inside");
}

TEST(use_it) {
    use(0);
    show("before");
    on_own_stack(SIGUSR1, report, SA_ONSTACK);
    raise(SIGUSR1);
    on_own_stack(SIGUSR1, report, 0);
    raise(SIGUSR1);
    show("after");
    done();
}

static void try_to_change(int number UNUSED) {
    SHOW(change(&(stack_t){.ss_flags = SS_DISABLE}, NULL));
    SHOW(change(&(stack_t){.ss_sp = own, .ss_size = SIZE}, NULL));
}

TEST(change_inside) {
    use(0);
    on_own_stack(SIGUSR1, try_to_change, SA_ONSTACK);
    raise(SIGUSR1);
    show("after");
    done();
}

static char *volatile first_frame;

static void inner(int number UNUSED) {
    char here;
    say("inner: on the other stack %d, below the outer one %d", is_here(), &here < first_frame);
}

static void outer(int number UNUSED) {
    char here;
    first_frame = &here;
    raise(SIGUSR2);
    say("outer: on the other stack %d", is_here());
}

TEST(nested) {
    use(0);
    on_own_stack(SIGUSR1, outer, SA_ONSTACK);
    on_own_stack(SIGUSR2, inner, SA_ONSTACK);
    raise(SIGUSR1);
    on_own_stack(SIGUSR2, inner, 0);
    raise(SIGUSR1);
    done();
}

// The stack is given up while a handler runs, so that the handler may switch to another
// one and take more signals there.
#ifndef SS_AUTODISARM
#define SS_AUTODISARM (1U << 31)
#endif

TEST(give_up_inside) {
    use((int)SS_AUTODISARM);
    show("before");
    on_own_stack(SIGUSR1, report, SA_ONSTACK);
    raise(SIGUSR1);
    show("after");
    done();
}

static sigjmp_buf out;

static void leave(int number UNUSED) {
    siglongjmp(out, 1);
}

TEST(jump_out) {
    use(0);
    on_own_stack(SIGUSR1, leave, SA_ONSTACK);
    for (int i = 0; i < 3; i++) {
        if (!sigsetjmp(out, 1)) raise(SIGUSR1);
        else show("after jumping out");
    }
    done();
}

TEST(processes_and_programs) {
    use(0);
    // A new process has it, too.
    pid_t child = FORK(show("child"));
    say("child: %s", outcome(child));
    done();
}

static void too_large(int number UNUSED) {
    say("this must not run");
}

TEST(no_room) {
    // The stack is too small for the frame, so the program ends with SIGSEGV.
    pid_t child = FORK(
        use(0);
        on_own_stack(SIGUSR1, too_large, SA_ONSTACK);
        munmap(own, SIZE);
        raise(SIGUSR1););
    say("child: %s", outcome(child));
}
