// What the programs about signals share.
#pragma once
#include "test.h"

typedef void Handler(int number, siginfo_t *info, void *context);

UNUSED static void handle(int number, Handler *handler, int flags) {
    struct sigaction action = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO | flags};
    MUST(sigaction(number, &action, NULL));
}

UNUSED static sigset_t only(int number) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, number);
    return set;
}

UNUSED static void block(int number) {
    sigset_t set = only(number);
    MUST(sigprocmask(SIG_BLOCK, &set, NULL));
}

UNUSED static void unblock(int number) {
    sigset_t set = only(number);
    MUST(sigprocmask(SIG_UNBLOCK, &set, NULL));
}

UNUSED static bool is_blocked(int number) {
    sigset_t blocked;
    MUST(sigprocmask(SIG_BLOCK, NULL, &blocked));
    return sigismember(&blocked, number);
}

UNUSED static bool is_pending(int number) {
    sigset_t pending;
    MUST(sigpending(&pending));
    return sigismember(&pending, number);
}

// Where a signal came from, or what happened.
UNUSED static const char *code_name(int number, int code) {
    static const struct { int number, code; const char *name; } names[] = {
#define C(number, name) {number, name, #name}
        C(0, SI_USER), C(0, SI_KERNEL), C(0, SI_QUEUE), C(0, SI_TIMER), C(0, SI_TKILL),
        C(SIGCHLD, CLD_EXITED), C(SIGCHLD, CLD_KILLED), C(SIGCHLD, CLD_DUMPED), C(SIGCHLD, CLD_TRAPPED),
        C(SIGCHLD, CLD_STOPPED), C(SIGCHLD, CLD_CONTINUED), C(SIGILL, ILL_ILLOPC), C(SIGILL, ILL_ILLOPN),
        C(SIGFPE, FPE_INTDIV), C(SIGFPE, FPE_INTOVF), C(SIGSEGV, SEGV_MAPERR), C(SIGSEGV, SEGV_ACCERR),
        C(SIGBUS, BUS_ADRALN), C(SIGBUS, BUS_ADRERR), C(SIGTRAP, TRAP_BRKPT), C(SIGTRAP, TRAP_TRACE),
#undef C
    };
    static char text[24];
    for (int i = 0; i < COUNT(names); i++) {
        if (names[i].code == code && (names[i].number == 0 || names[i].number == number)) return names[i].name;
    }
    snprintf(text, sizeof text, "code %d", code);
    return text;
}
