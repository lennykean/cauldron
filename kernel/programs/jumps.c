// libc
// Jumps out of signal handlers, again and again. Then all of them run at once, each in the middle
// of a call of the one before. This runs on Linux as well:
//   gcc -std=gnu23 -D_GNU_SOURCE jumps.c -o jumps && ./jumps 100000
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static sigjmp_buf program, handler;
static volatile int handled;

/// To the program, over everything that is in between.
static void jump_out(int) {
    handled++;
    siglongjmp(program, 1);
}

static void jump_back(int) {
    handled++;
    siglongjmp(handler, 1);
}

/// The second signal comes while this handles the first one.
static void raise_another(int) {
    handled++;
    if (!sigsetjmp(handler, 1)) raise(SIGUSR2);
}

/// Returns how often a handler ran in so many rounds.
static int count(int rounds, void (*first)(int), void (*second)(int)) {
    signal(SIGUSR1, first);
    signal(SIGUSR2, second);
    handled = 0;
    for (volatile int round = 0; round < rounds; round++) {
        if (!sigsetjmp(program, 1)) raise(SIGUSR1);
    }
    return handled;
}

/// Which signal comes after this one, or 0. Nobody can handle some of them.
static int next[NSIG];

static void raise_next(int signal) {
    handled++;
    if (next[signal]) raise(next[signal]);
}

/// Returns whether the handlers of all signals can run at once.
static bool run_all(void) {
    int first = 0, last = 0, count = 0;
    for (int number = 1; number < NSIG; number++) {
        if (signal(number, raise_next) == SIG_ERR) continue;
        if (last) next[last] = number;
        else first = number;
        last = number;
        count++;
    }
    handled = 0;
    raise(first);
    return count > 50 && handled == count;
}

int main(int, char **argv) {
    int rounds = atoi(argv[1]);
    printf("out of a handler: %d\n", count(rounds, jump_out, SIG_DFL));
    printf("from one handler to the other: %d\n", count(rounds, raise_another, jump_back));
    printf("out of two handlers: %d\n", count(rounds, raise_another, jump_out));
    printf("all handlers at once: %d\n", run_all());
    printf("still here: %d\n", getpid() == getpgrp());
}
