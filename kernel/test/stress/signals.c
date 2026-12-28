// Signals for the whole process, which several threads take with `sigtimedwait`. If one of
// them is told about two signals and takes only one, a test stands still.
#include "threads.h"
#include "../../programs/calls/signals.h"

/// Goes up with every round. How many threads are there, and how many have taken their
/// signal in this round.
static u32 round, arrived, taken;
/// The next round does not begin any more.
static bool is_over;

static void wait_while(Thread *me, u32 *at, u32 value) {
    while (load(at) == value) WAIT_FOR(me, futex(at, FUTEX_WAIT | FUTEX_PRIVATE, value, 0));
}
static void add_and_wake(u32 *at) {
    add_to(at, 1);
    futex(at, FUTEX_WAKE | FUTEX_PRIVATE, EVERYBODY);
}

/// Sends one signal for each of the others, and waits until they have taken all of them.
static void lead(Thread *me, u32 others) {
    for (u32 seen; (seen = load(&arrived)) < others;) wait_while(me, &arrived, seen);
    while (!load(&stop)) {
        store(&taken, 0);
        add_and_wake(&round);
        for (u32 i = 0; i < others; i++) {
            // One for all of them, or two different ones.
            i64 result = send(SIG_REAL_TIME + (i32)(random(me) % 2));
            CHECK(result == 0, result, 0);
            work(me, 100);
        }
        for (u32 seen; (seen = load(&taken)) < others;) wait_while(me, &taken, seen);
        me->steps++;
    }
    is_over = true;
    add_and_wake(&round);
}

/// Takes one signal in each round, and never a second one.
static void follow(Thread *me) {
    add_and_wake(&arrived);
    for (u32 last = 0;; last++) {
        wait_while(me, &round, last);
        if (is_over) return;
        work(me, 200);
        u64 wanted = BIT(SIG_REAL_TIME) | BIT(SIG_REAL_TIME + 1);
        i64 signal;
        while ((signal = WAIT_FOR(me, sys(NR_rt_sigtimedwait, &wanted, 0, 0, 8))) == -EINTR) {}
        CHECK(signal == SIG_REAL_TIME || signal == SIG_REAL_TIME + 1, signal, last);
        me->steps++;
        add_and_wake(&taken);
    }
}

static void run_rounds(Thread *me) {
    mask(SIG_BLOCK, ALL_SIGNALS);
    if (me->index == 0) lead(me, count - 1);
    else follow(me);
}
/// This runs on another thread of the process, which would take signals too.
static void prepare_rounds(void) { mask(SIG_BLOCK, ALL_SIGNALS); }

static const Test tests[] = {
    {"signals", .run = run_rounds, .prepare = prepare_rounds},
};

EXPORTS(tests)
