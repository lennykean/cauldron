// Programs that are where our emulator usually is, so that it has to be somewhere else. See "A
// process's memory" in docs/machine.md. Real programs like this are Codex and Claude Code.
// SIZE is how many megabytes of variables the program has. Nearly all of them are never used.
#pragma once
#include "threads.h"

#define ENOUGH ((size_t)SIZE << 20)
#define PAGE 4096

static char far[ENOUGH];

// Places from the beginning to the end, with one that ends in the last byte.
#define PLACES 8
static char *place(int i) {
    return far + (ENOUGH - 64) / (PLACES - 1) * i;
}

static void fill(int number) {
    for (int i = 0; i < PLACES; i++) snprintf(place(i), 64, "%d at %d", number, i);
}

static int count_right(int number) {
    int right = 0;
    for (int i = 0; i < PLACES; i++) {
        char expected[64];
        snprintf(expected, sizeof expected, "%d at %d", number, i);
        right += !strcmp(place(i), expected);
    }
    return right;
}

TEST(everything_is_there) {
    size_t others = 0;
    for (size_t at = 0; at < ENOUGH; at += ENOUGH / 1000) others += far[at] != 0;
    say("%zu bytes are not zero", others);
    fill(1);
    say("%d of %d places are right", count_right(1), PLACES);
}

TEST(other_memory) {
    char *small = malloc(100), *large = malloc(3 << 20);
    char *mapped = MUST(mmap(NULL, 50 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    char local[64];
    char *all[] = {small, large, large + (3 << 20) - 100, mapped, mapped + (50 << 20) - 100, local};
    for (int i = 0; i < COUNT(all); i++) {
        CHECK(all[i] + 64 <= far || all[i] >= far + ENOUGH);
        snprintf(all[i], 64, "%d", i);
    }
    fill(2);
    for (int i = 0; i < COUNT(all); i++) CHECK(atoi(all[i]) == i);
    say("%d of %d places are right", count_right(2), PLACES);
    munmap(mapped, 50 << 20);
    free(large);
    free(small);
}

static atomic_int turns;

static void *use_memory(void *argument) {
    char *own = place((long)argument) + 100;
    long sum = 0;
    for (int i = 0; i < 100000; i++) {
        own[i % 1000] += i;
        sum += own[i % 1000];
        atomic_fetch_add(&turns, 1);
    }
    return (void *)sum;
}

TEST(threads) {
    pthread_t all[PLACES - 1];
    for (int i = 0; i < COUNT(all); i++) {
        memset(place(i) + 100, 0, 1000);
        all[i] = start(use_memory, i);
    }
    long first = join(all[0]);
    for (int i = 1; i < COUNT(all); i++) CHECK(join(all[i]) == first);
    say("%d turns", atomic_exchange(&turns, 0));
}

static sigjmp_buf before;
static char *wrong_address;

static void on_fault(int number, siginfo_t *info, UNUSED void *context) {
    say("%s, the address is right: %d", signal_name(number), (char *)info->si_addr == wrong_address);
    siglongjmp(before, 1);
}

TEST(signals) {
    struct sigaction action = {.sa_sigaction = on_fault, .sa_flags = SA_SIGINFO}, old;
    sigaction(SIGSEGV, &action, &old);
    char *page = (char *)(((uintptr_t)place(PLACES / 2) + PAGE) & -(uintptr_t)PAGE);
    strcpy(page, "still here");
    SHOW(mprotect(page, PAGE, PROT_READ) == 0);
    wrong_address = page + 5;
    if (!sigsetjmp(before, 1)) {
        *(volatile char *)wrong_address = 'x';
        say("no signal");
    }
    SHOW(mprotect(page, PAGE, PROT_READ | PROT_WRITE) == 0);
    say("%s", page);
    sigaction(SIGSEGV, &old, NULL);
}

TEST(fork) {
    fill(3);
    Gate changed = gate();
    pid_t child = FORK(
        say("in the child, %d of %d places are right", count_right(3), PLACES);
        fill(4);
        say("then %d", count_right(4));
        give(changed);
        pid_t grandchild = FORK(say("in its child, %d are right", count_right(4)));
        say("%s", outcome(grandchild));
    );
    await(changed);
    say("%s", outcome(child));
    say("in the parent, %d are right", count_right(3));
    close_gate(changed);
}

ROLE(again) {
    size_t others = 0;
    for (int i = 0; i < PLACES; i++) others += place(i)[0] != 0;
    fill(5);
    say("  <%s> %zu places are not zero, then %d are right", argv[0], others, count_right(5));
    if (argc > 1) execl("/bin/echo", "echo", "  and a small program", NULL);
    return 3;
}

TEST(exec) {
    fill(6);
    say("%s", outcome(FORK(execl(self, self, "@again", "from the large program", NULL))));
    say("%s", outcome(FORK(execl("/bin/sh", "sh", "-c", "exec \"$0\" @again 'from a small one' and", self, NULL))));
    say("%d of %d places are right", count_right(6), PLACES);
}

// Moves where the program's data ends. musl has no `sbrk` for that.
static char *end_of_data(ptrdiff_t change) {
    char *end = (char *)syscall(SYS_brk, 0);
    return change ? (char *)syscall(SYS_brk, end + change) : end;
}

TEST(heap) {
    char *end = end_of_data(0), *more;
    CHECK(end < far || end >= far + ENOUGH);
    SHOW((more = end_of_data(20 << 20)) == end + (20 << 20));
    strcpy(more - 20, "at the end");
    fill(7);
    say("%s, %d of %d places are right", more - 20, count_right(7), PLACES);
    SHOW(end_of_data(-(20 << 20)) == end);
}
