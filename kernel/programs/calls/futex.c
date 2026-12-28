// `futex` and `futex_waitv` with one thread: errors, results and timeouts. What needs
// more threads is in tests/guest.
#include "events.h"

static _Alignas(8) u32 word[4];

typedef struct { u64 value, address; u32 flags, reserved; } WaitItem;
#define waitv(list, count, flags, timeout, clock) sys(NR_futex_waitv, list, count, flags, timeout, clock)

static void operations(void) {
    say("-- operations");
    word[0] = 5;
    for (int private = 0; private <= FUTEX_PRIVATE; private += FUTEX_PRIVATE) {
        say(private ? "private" : "shared");
        SHOW(futex(word, FUTEX_WAIT | private, 4, 0));
        SHOW(futex(word, FUTEX_WAKE | private, 1));
        SHOW(futex(word, FUTEX_WAKE_BITSET | private, 1, 0, 0, 0));
        SHOW(futex(word, FUTEX_WAIT_BITSET | private, 5, 0, 0, 0));
        SHOW(futex(word, FUTEX_WAIT_BITSET | private, 4, 0, 0, 1));
        SHOW(futex((char *)word + 1, FUTEX_WAIT | private, 5, 0));
        SHOW(futex((char *)word + 2, FUTEX_WAKE | private, 5, 0));
        SHOW(futex(BAD, FUTEX_WAIT | private, 5, 0));
        SHOW(futex(BAD, FUTEX_WAKE | private, 5, 0));
        SHOW(futex(0, FUTEX_WAIT | private, 0, 0));
        SHOW(futex(word, FUTEX_REQUEUE | private, 1, 1, word + 1));
        SHOW(futex(word, FUTEX_REQUEUE | private, -1, 1, word + 1));
        SHOW(futex(word, FUTEX_REQUEUE | private, 1, -1, word + 1));
        SHOW(futex(word, FUTEX_CMP_REQUEUE | private, 1, 1, word + 1, 4));
        SHOW(futex(word, FUTEX_CMP_REQUEUE | private, 1, 1, word + 1, 5));
        SHOW(futex(word, FUTEX_CMP_REQUEUE | private, 1, 1, (char *)word + 1, 5));
    }
    for (int operation = 0; operation < 20; operation++) {
        if (operation == FUTEX_WAIT || operation == FUTEX_WAIT_BITSET) continue;
        if (operation >= FUTEX_LOCK_PI && operation <= FUTEX_TRYLOCK_PI) continue;
        if (operation >= FUTEX_WAIT_REQUEUE_PI && operation <= FUTEX_LOCK_PI2) continue;
        i64 plain = futex(word, operation, 1, 0, word + 1, 5);
        say("operation %d: %s, on the date's clock: %s", operation, result(plain),
            result(futex(word, operation | FUTEX_CLOCK_REALTIME, 1, 0, word + 1, 5)));
    }
    SHOW(futex(word, FUTEX_WAIT | FUTEX_CLOCK_REALTIME, 4, 0));

    say("-- FUTEX_WAKE_OP");
    for (int op = 0; op < 16; op++) {
        word[1] = 12;
        i64 woken = futex(word, FUTEX_WAKE_OP, 1, 1, word + 1, FUTEX_OP(op, 10, 0, 12));
        say("op %d: %s, %u", op, result(woken), word[1]);
    }
    for (int cmp = 0; cmp < 8; cmp++) {
        word[1] = 12;
        i64 woken = futex(word, FUTEX_WAKE_OP, 1, 1, word + 1, FUTEX_OP(1, 1, cmp, 12));
        say("cmp %d: %s, %u", cmp, result(woken), word[1]);
    }
    word[1] = 12;
    SHOW(futex(word, FUTEX_WAKE_OP, 1, 1, word + 1, FUTEX_OP(0, -1, 0, 12)));
    say("%x", word[1]);
    SHOW(futex(word, FUTEX_WAKE_OP, 1, 1, BAD, FUTEX_OP(0, 1, 0, 0)));
}

static void times(void) {
    say("-- timeouts");
    word[0] = 5;
    Time time = {0, 20 * MS}, wrong = {0, SECOND}, negative = {-1, 0}, zero = {0, 0};
    WAITS(20, futex(word, FUTEX_WAIT, 5, &time));
    SHOW(futex(word, FUTEX_WAIT, 5, &zero));
    SHOW(futex(word, FUTEX_WAIT, 4, &time));
    SHOW(futex(word, FUTEX_WAIT, 4, &wrong));
    SHOW(futex(word, FUTEX_WAIT, 5, &negative));
    SHOW(futex(word, FUTEX_WAIT, 5, BAD));
    SHOW(futex(word, FUTEX_FD, 5, &wrong));
    SHOW(futex(word, FUTEX_WAIT_BITSET, 5, &wrong, 0, 1));
    SHOW(futex(word, FUTEX_WAIT_BITSET, 5, &wrong, 0, 0));
    SHOW(futex(word, FUTEX_WAIT_BITSET, 5, &time, 0, 1));
    time = time_of(now(1) + 20 * MS);
    WAITS(10, futex(word, FUTEX_WAIT_BITSET, 5, &time, 0, 1));
    SHOW(futex(word, FUTEX_WAIT_BITSET | FUTEX_CLOCK_REALTIME, 5, &time, 0, 1));
    time = time_of(now(0) + 20 * MS);
    WAITS(10, futex(word, FUTEX_WAIT_BITSET | FUTEX_CLOCK_REALTIME, 5, &time, 0, 1));
}

static void several(void) {
    say("-- futex_waitv");
    word[0] = 5, word[1] = 6;
    WaitItem list[2] = {{5, PTR(word), 2 | FUTEX_PRIVATE, 0}, {6, PTR(word + 1), 2, 0}};
    Time past = {0, 1}, wrong = {0, SECOND};
    SHOW(waitv(list, 2, 0, &past, 1));
    Time soon = time_of(now(1) + 20 * MS);
    WAITS(10, waitv(list, 2, 0, &soon, 1));
    soon = time_of(now(0) + 20 * MS);
    WAITS(10, waitv(list, 2, 0, &soon, 0));
    SHOW(waitv(list, 0, 0, &past, 1));
    SHOW(waitv(list, 129, 0, &past, 1));
    SHOW(waitv(list, 2, 1, &past, 1));
    SHOW(waitv(list, 2, 0, &past, 2));
    SHOW(waitv(list, 2, 0, &wrong, 1));
    SHOW(waitv(list, 2, 0, BAD, 1));
    SHOW(waitv(0, 2, 0, &past, 1));
    SHOW(waitv(BAD, 2, 0, &past, 1));
    list[1].value = 7;
    SHOW(waitv(list, 2, 0, &past, 1));
    list[1].value = 6 | 1ll << 32;
    SHOW(waitv(list, 2, 0, &past, 1));
    list[1].value = 6, list[1].reserved = 1;
    SHOW(waitv(list, 2, 0, &past, 1));
    list[1].reserved = 0;
    for (u32 flags = 0; flags < 9; flags++) {
        list[1].flags = flags;
        say("flags %u: %s", flags, result(waitv(list, 2, 0, &past, 1)));
    }
    list[1].flags = 2, list[1].address = PTR(word) + 1;
    SHOW(waitv(list, 2, 0, &past, 1));
    list[1].address = PTR(BAD);
    SHOW(waitv(list, 2, 0, &past, 1));
}

int main(int argc, char **argv) {
    (void)argc, (void)argv;
    operations();
    times();
    several();
    return 0;
}
