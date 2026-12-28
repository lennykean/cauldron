// What a program sees when it uses an address that does not exist. Go, Java and others turn
// this into an error that the program can handle, and for that they look at the address.
#include "test.h"
#include <pthread.h>

static __thread sigjmp_buf back;
static __thread volatile struct { int signal, code; uintptr_t address; } last;

static void note(int signal, siginfo_t *info, void *) {
    last.signal = signal;
    last.code = info->si_code;
    last.address = (uintptr_t)info->si_addr;
    siglongjmp(back, 1);
}

static void catch_faults(int flags) {
    struct sigaction action = {.sa_sigaction = note, .sa_flags = SA_SIGINFO | flags};
    MUST(sigaction(SIGSEGV, &action, NULL));
    MUST(sigaction(SIGBUS, &action, NULL));
}

static void stop_catching(void) {
    signal(SIGSEGV, SIG_DFL);
    signal(SIGBUS, SIG_DFL);
}

static const char *code_name(void) {
    if (last.signal == SIGSEGV && last.code == SEGV_MAPERR) return "SEGV_MAPERR";
    if (last.signal == SIGSEGV && last.code == SEGV_ACCERR) return "SEGV_ACCERR";
    if (last.signal == SIGBUS && last.code == BUS_ADRALN) return "BUS_ADRALN";
    return result(last.code);
}

// Does something that must fail, and prints how.
#define TRY(...) do { \
    if (sigsetjmp(back, 1) == 0) { \
        __VA_ARGS__; \
        say("%s: nothing happened", #__VA_ARGS__); \
    } else { \
        say("%s: %s, %s, address %#lx", #__VA_ARGS__, signal_name(last.signal), code_name(), (unsigned long)last.address); \
    } } while (0)

// The compiler must not know that they are wrong.
static char *volatile null = NULL;
static char *volatile far = (char *)0x123456789000;
static void (*volatile no_function)(void) = NULL;

TEST(null_pointer) {
    catch_faults(0);
    TRY(*(volatile char *)null);
    TRY(*(volatile short *)(null + 2));
    TRY(*(volatile int *)(null + 24));
    TRY(*(volatile long *)(null + 4088));
    TRY(*(volatile char *)(null + 0xffff));
    TRY(*(volatile char *)null = 1);
    TRY(*(volatile long *)(null + 16) = 1);
    TRY(__atomic_fetch_add((int *)(null + 8), 1, __ATOMIC_SEQ_CST));
    TRY(__atomic_exchange_n((long *)(null + 32), 1, __ATOMIC_SEQ_CST));
    TRY(*(volatile double *)(null + 40));
    TRY(no_function());
    stop_catching();
}

TEST(no_such_address) {
    catch_faults(0);
    TRY(*(volatile char *)far);
    TRY(*(volatile long *)(far + 8) = 1);
    TRY(__atomic_fetch_add((int *)(far + 4), 1, __ATOMIC_SEQ_CST));
    TRY(*(volatile double *)(far + 16));
    TRY(((void (*)(void))(uintptr_t)far)());
    stop_catching();
}

TEST(nothing_is_written) {
    // If the write had gone anywhere, reading would give it back.
    catch_faults(0);
    TRY(*(volatile int *)(null + 64) = 1234);
    TRY(say("read %d", *(volatile int *)(null + 64)));
    stop_catching();
}

TEST(many_times) {
    catch_faults(0);
    int count = 0;
    for (volatile int i = 0; i < 1000; i++) {
        if (sigsetjmp(back, 1) == 0) *(volatile int *)(null + i * 4);
        else count += last.address == (uintptr_t)i * 4;
    }
    say("%d of 1000", count);
    stop_catching();
}

// A list whose end is missing. The loop has run very often when that shows.
enum { LENGTH = 100000 };
// Volatile, so that no compiler counts a node before it has read it.
struct node { volatile long value; struct node *next; };
static struct node list[LENGTH];
static volatile long added;

__attribute__((noinline)) static long add_all(struct node *node, long rounds) {
    long total = 0;
    for (added = 0; rounds > 0; rounds--) {
        total += node->value;
        added++;
        node = node->next;
    }
    return total;
}

TEST(after_many_rounds) {
    for (int i = 0; i < LENGTH; i++) list[i] = (struct node){i, &list[(i + 1) % LENGTH]};
    say("complete: %ld", add_all(list, LENGTH + 10));
    list[LENGTH - 1].next = NULL;
    catch_faults(0);
    for (volatile int i = 0; i < 3; i++) {
        TRY(add_all(list, LENGTH + 10));
        say("added: %ld", added);
    }
    stop_catching();
    list[LENGTH - 1].next = list;
    say("complete again: %ld", add_all(list, LENGTH + 10));
}

TEST(own_stack) {
    static char stack[65536];
    stack_t new = {.ss_sp = stack, .ss_size = sizeof stack}, old;
    MUST(sigaltstack(&new, &old));
    catch_faults(SA_ONSTACK);
    TRY(*(volatile int *)null);
    TRY(*(volatile int *)null);
    stop_catching();
    MUST(sigaltstack(&(stack_t){.ss_flags = SS_DISABLE}, NULL));
}

static void *fail_in_thread(void *) {
    TRY(*(volatile int *)(null + 12));
    return "the thread went on";
}

TEST(thread) {
    catch_faults(0);
    pthread_t thread;
    void *result = NULL;
    pthread_create(&thread, NULL, fail_in_thread, NULL);
    pthread_join(thread, &result);
    say("%s", (char *)result);
    stop_catching();
}

TEST(without_a_handler) {
    say("reading: %s", outcome(FORK(*(volatile int *)null)));
    say("writing: %s", outcome(FORK(*(volatile int *)null = 1)));
    say("calling: %s", outcome(FORK(no_function())));
    say("far away: %s", outcome(FORK(*(volatile int *)far)));
}

TEST(blocked) {
    // A signal for a fault cannot wait, so Linux ends the program.
    pid_t child = FORK(
        catch_faults(0);
        sigset_t set;
        sigemptyset(&set);
        sigaddset(&set, SIGSEGV);
        sigprocmask(SIG_BLOCK, &set, NULL);
        TRY(*(volatile int *)null););
    say("blocked: %s", outcome(child));
    child = FORK(
        signal(SIGSEGV, SIG_IGN);
        *(volatile int *)null;);
    say("ignored: %s", outcome(child));
}
