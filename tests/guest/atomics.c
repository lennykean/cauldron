// Atomic operations of all sizes.
#include "test.h"
#include <pthread.h>
#include <stdatomic.h>

#define ALL(type) \
    static __attribute__((noinline)) void all_##type(void) { \
        _Atomic type value = (type)0x1122334455667788; \
        type old = atomic_fetch_add(&value, (type)0x1111); \
        say("%s: add %" PRIx64 " %" PRIx64, #type, (uint64_t)old, (uint64_t)atomic_load(&value)); \
        old = atomic_fetch_sub(&value, (type)0x2223); \
        say("  sub %" PRIx64 " %" PRIx64, (uint64_t)old, (uint64_t)atomic_load(&value)); \
        old = atomic_fetch_and(&value, (type)0xf0f0f0f0f0f0f0f0); \
        say("  and %" PRIx64 " %" PRIx64, (uint64_t)old, (uint64_t)atomic_load(&value)); \
        old = atomic_fetch_or(&value, (type)0x0a0a0a0a0a0a0a0a); \
        say("  or %" PRIx64 " %" PRIx64, (uint64_t)old, (uint64_t)atomic_load(&value)); \
        old = atomic_fetch_xor(&value, (type)0xffffffffffffffff); \
        say("  xor %" PRIx64 " %" PRIx64, (uint64_t)old, (uint64_t)atomic_load(&value)); \
        old = atomic_exchange(&value, 5); \
        say("  exchange %" PRIx64 " %" PRIx64, (uint64_t)old, (uint64_t)atomic_load(&value)); \
        type wanted = 4; \
        bool done = atomic_compare_exchange_strong(&value, &wanted, 9); \
        say("  compare %d %" PRIx64 " %" PRIx64, done, (uint64_t)wanted, (uint64_t)atomic_load(&value)); \
        done = atomic_compare_exchange_strong(&value, &wanted, 9); \
        say("  compare %d %" PRIx64 " %" PRIx64, done, (uint64_t)wanted, (uint64_t)atomic_load(&value)); \
        type now; \
        do now = atomic_load_explicit(&value, memory_order_relaxed); \
        while (!atomic_compare_exchange_weak_explicit(&value, &now, (type)(now * 3), memory_order_acq_rel, memory_order_relaxed)); \
        say("  loop %" PRIx64, (uint64_t)atomic_load_explicit(&value, memory_order_acquire)); \
        atomic_store_explicit(&value, (type)-1, memory_order_release); \
        atomic_fetch_add_explicit(&value, 1, memory_order_seq_cst); \
        say("  wraps to %" PRIx64, (uint64_t)atomic_load(&value)); \
    }

ALL(uint8_t) ALL(uint16_t) ALL(uint32_t) ALL(uint64_t)

TEST(sizes) {
    all_uint8_t();
    all_uint16_t();
    all_uint32_t();
    all_uint64_t();
}

// Two registers at once. The compiler would call a library for this, which differs.
typedef struct { uint64_t low, high; } Pair;

#ifdef __x86_64__
static bool compare_pair(volatile Pair *at, Pair *wanted, Pair next) {
    bool done;
    __asm__ volatile("lock cmpxchg16b %1; sete %0" : "=q"(done), "+m"(*at), "+a"(wanted->low), "+d"(wanted->high)
        : "b"(next.low), "c"(next.high) : "cc", "memory");
    return done;
}
#else
// The way without the instructions of ARMv8.1.
static bool compare_pair(volatile Pair *at, Pair *wanted, Pair next) {
    Pair seen;
    uint32_t failed;
    do {
        __asm__ volatile("ldaxp %0, %1, %2" : "=&r"(seen.low), "=&r"(seen.high) : "Q"(*at));
        bool same = seen.low == wanted->low && seen.high == wanted->high;
        Pair store = same ? next : seen;
        __asm__ volatile("stlxp %w0, %2, %3, %1" : "=&r"(failed), "=Q"(*at) : "r"(store.low), "r"(store.high));
        if (!failed && !same) return *wanted = seen, false;
    } while (failed);
    return true;
}
#endif

TEST(sixteen_bytes) {
    static _Alignas(16) volatile Pair value = {1, 2};
    Pair wanted = {1, 2};
    bool done = compare_pair(&value, &wanted, (Pair){0xaaaa, 0xbbbb});
    say("%d %" PRIx64 " %" PRIx64, done, value.low, value.high);
    wanted.low = 0xaaaa;
    done = compare_pair(&value, &wanted, (Pair){7, 8});
    say("%d %" PRIx64 " %" PRIx64, done, wanted.low, wanted.high);
    done = compare_pair(&value, &wanted, (Pair){7, 8});
    say("%d %" PRIx64 " %" PRIx64, done, value.low, value.high);
}

TEST(flags) {
    atomic_flag flag = ATOMIC_FLAG_INIT;
    bool first = atomic_flag_test_and_set(&flag), second = atomic_flag_test_and_set(&flag);
    atomic_flag_clear(&flag);
    say("%d %d %d", first, second, atomic_flag_test_and_set(&flag));
    atomic_thread_fence(memory_order_seq_cst);
    atomic_signal_fence(memory_order_acq_rel);
}

static _Atomic uint64_t counter;
static _Atomic uint8_t bytes[4];
static uint64_t guarded;
static atomic_flag lock = ATOMIC_FLAG_INIT;

static void *count(void *argument) {
    int own = (int)(intptr_t)argument;
    for (int i = 0; i < 20000; i++) {
        atomic_fetch_add_explicit(&counter, 1, memory_order_relaxed);
        atomic_fetch_add_explicit(&bytes[own], 1, memory_order_relaxed);
        while (atomic_flag_test_and_set_explicit(&lock, memory_order_acquire)) sched_yield();
        guarded++;
        atomic_flag_clear_explicit(&lock, memory_order_release);
    }
    return NULL;
}

TEST(between_threads) {
    pthread_t threads[4];
    counter = guarded = 0;
    for (int i = 0; i < 4; i++) {
        bytes[i] = 0;
        pthread_create(&threads[i], NULL, count, (void *)(intptr_t)i);
    }
    for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
    say("%" PRIu64 " %" PRIu64 " %d %d %d %d", (uint64_t)counter, guarded, bytes[0], bytes[1], bytes[2], bytes[3]);
}
