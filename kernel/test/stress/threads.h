// What the stress tests share. Many workers run the same function at the same time, as
// threads of one process, and JavaScript interrupts them at random. See run.mjs.
#pragma once
#include "../../programs/calls/events.h"

enum { MOST_THREADS = 32, EINTR = 4, EAGAIN = 11, EINVAL = 22, ETIMEDOUT = 110, EVERYBODY = 0x7fffffff };

/// Ends the whole test. The numbers can be anything that helps to understand it.
__attribute__((import_module("test"), import_name("fail"), noreturn)) void fail(int line, i64 one, i64 other);
/// What happens in the kernel before a signal handler runs. Returns how much the interrupted
/// call has done, if it can stop halfway.
__attribute__((import_module("test"), import_name("forget_call"))) u32 forget_call(void);

#define CHECK(condition, one, other) \
    do { if (!(condition)) fail(__LINE__, (i64)(one), (i64)(other)); } while (0)

/// One thread. JavaScript reads the first fields when a test hangs, see run.mjs.
typedef struct {
    _Alignas(64) u64 steps;
    /// The numbers that it waits for with a futex, or 0. All have to be as expected.
    u32 word, expected, numbers;
    u32 interruptions, times_out;
    u64 random;
    int index;
} Thread;

static Thread threads[MOST_THREADS];
/// How many threads run, and whether they should stop.
static u32 count, stop;

/// In a lively test, all threads work together, and there is always something to do. In a
/// calm one they work in pairs, and each pair has one thing at a time. Then no later
/// event can make up for one that got lost, and the pair stands still.
static bool is_calm;
/// The group of a thread: everybody, or a pair.
UNUSED static u32 group_of(Thread *me) { return is_calm ? (u32)me->index / 2 : 0; }
UNUSED static u32 group_count(void) { return is_calm ? count / 2 : 1; }

static u32 random(Thread *me) {
    me->random ^= me->random << 13;
    me->random ^= me->random >> 7;
    me->random ^= me->random << 17;
    return (u32)(me->random >> 32);
}

#define load(from) __atomic_load_n(from, __ATOMIC_SEQ_CST)
#define store(to, value) __atomic_store_n(to, value, __ATOMIC_SEQ_CST)
#define swap(at, value) __atomic_exchange_n(at, value, __ATOMIC_SEQ_CST)
#define add_to(at, value) __atomic_fetch_add(at, value, __ATOMIC_SEQ_CST)
#define subtract_from(at, value) __atomic_fetch_sub(at, value, __ATOMIC_SEQ_CST)
#define is_changed(at, old, new) ({ \
    __typeof__(*(at)) was = old; \
    __atomic_compare_exchange_n(at, &was, new, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); })

/// Who gets something from this thread: the other one of its pair, or any.
UNUSED static u32 next_after(Thread *me) {
    return is_calm ? (u32)me->index ^ 1 : ((u32)me->index + 1 + random(me) % 3) % count;
}
/// Does this thread begin with something? In a lively test, two of them do.
UNUSED static bool begins(Thread *me) { return is_calm ? me->index % 2 == 0 : me->index < 2; }

/// Uses the processor for a moment.
UNUSED static void work(Thread *me, u32 most) {
    for (volatile u32 i = random(me) % (most + 1); i > 0; i--) {}
}

/// Makes a call that waits. If it is interrupted, then sometimes a handler has run, and
/// the program sees that, or how much was done before. Otherwise the emulator makes the call
/// again.
#define WAIT_FOR(me, call) ({ \
    i64 waited; \
    while ((waited = (call)) == -EINTR) { \
        (me)->interruptions++; \
        if (random(me) % 4) continue; \
        u32 progress = forget_call(); \
        if (progress) waited = progress; \
        break; \
    } \
    waited; })

int main(int argc, char **argv) { return (void)argc, (void)argv, 0; }

/// One test. All threads run it until `stop` is set and nobody waits any more. The other
/// functions run as the thread behind the last one.
typedef struct {
    const char *name;
    void (*run)(Thread *me);
    /// Before the threads start.
    void (*prepare)(void);
    /// Ends all waiting after `stop` was set.
    void (*finish)(void);
    /// After all threads have ended.
    void (*check)(void);
} Test;

/// The time by which timeouts came too late, all together, in microseconds.
static u64 late;

// --- For JavaScript --------------------------------------------------------------------

#define EXPORT(name) __attribute__((export_name(#name)))
EXPORT(threads) Thread *get_threads(void) { return threads; }
EXPORT(late) u64 get_late(void) { return late; }

/// Goes at the end of a file with tests. The file can also export `first`: it runs before the
/// memory is counted, for what the kernel allocates once and keeps.
#define EXPORTS(tests) \
    EXPORT(name) const char *get_name(u32 test) { return test < COUNT(tests) ? tests[test].name : 0; } \
    EXPORT(prepare) void prepare(u32 test, u32 how_many, bool calm) { \
        count = how_many, is_calm = calm, threads[count].random = 1; \
        threads[count].index = (i32)how_many; \
        if (tests[test].prepare) tests[test].prepare(); \
    } \
    EXPORT(run) void run_test(u32 test, int index, u32 seed) { \
        Thread *me = &threads[index]; \
        me->index = index, me->random = 0x9E3779B97F4A7C15ull * (seed * 64 + (u32)index + 1); \
        for (int i = 0; i < 8; i++) random(me); \
        tests[test].run(me); \
    } \
    EXPORT(finish) void finish(u32 test) { \
        store(&stop, 1); \
        if (tests[test].finish) tests[test].finish(); \
    } \
    EXPORT(check) void check(u32 test) { \
        if (tests[test].check) tests[test].check(); \
    }
