// What C libraries and language runtimes build from futexes, used by many threads. If
// one wakeup gets lost, a test stands still.
#include "threads.h"

#define futex_wait(me, at, operation, value, time, bits) ({ \
    Thread *waiting = me; \
    waiting->expected = value, waiting->numbers = 1, waiting->word = (u32)PTR(at); \
    i64 got = WAIT_FOR(waiting, futex(at, (operation) | FUTEX_PRIVATE, value, time, 0, bits)); \
    waiting->word = 0; \
    got; })
#define futex_wake(at, most) futex(at, FUTEX_WAKE | FUTEX_PRIVATE, most)

// --- A mutex ------------------------------------------------------------------------

// 0 is free, 1 is locked, and 2 is locked with others waiting.
static void lock_slowly(Thread *me, u32 *mutex) {
    while (swap(mutex, 2) != 0) futex_wait(me, mutex, FUTEX_WAIT, 2, 0, 0);
}
static void lock(Thread *me, u32 *mutex) {
    if (!is_changed(mutex, 0, 1)) lock_slowly(me, mutex);
}
static void unlock(u32 *mutex) {
    if (swap(mutex, 0) == 2) futex_wake(mutex, 1);
}
/// Gives up after a short time. Returns whether it has the lock.
static bool lock_in_time(Thread *me, u32 *mutex) {
    if (is_changed(mutex, 0, 1)) return true;
    Time time = {0, 1 + random(me) % 300000};
    bool uses_date = random(me) % 2;
    Time moment = time_of(now(uses_date ? CLOCK_REALTIME : CLOCK_MONOTONIC) + time.nsec);
    while (swap(mutex, 2) != 0) {
        i64 result = random(me) % 2
            ? futex_wait(me, mutex, FUTEX_WAIT, 2, &time, 0)
            : futex_wait(me, mutex, FUTEX_WAIT_BITSET | (uses_date ? FUTEX_CLOCK_REALTIME : 0), 2, &moment, ~0u);
        CHECK(result == 0 || result == -EAGAIN || result == -EINTR || result == -ETIMEDOUT, result, 0);
        if (result == -ETIMEDOUT) {
            me->times_out++;
            return false;
        }
    }
    return true;
}

static u32 mutexes[MOST_THREADS];
static u64 counts[MOST_THREADS];

static void run_mutex(Thread *me) {
    while (!load(&stop)) {
        u32 which = is_calm ? group_of(me) : random(me) % 3;
        if (random(me) % 4) lock(me, &mutexes[which]);
        else if (!lock_in_time(me, &mutexes[which])) continue;
        u64 seen = counts[which];
        work(me, 200);
        counts[which] = seen + 1;
        unlock(&mutexes[which]);
        me->steps++;
        work(me, 100);
    }
}
static void check_mutex(void) {
    u64 steps = 0, counted = 0;
    for (u32 i = 0; i < count; i++) steps += threads[i].steps;
    for (u32 i = 0; i < COUNT(counts); i++) counted += counts[i];
    CHECK(steps == counted, steps, counted);
}

// --- Condition variables --------------------------------------------------------------

/// Goes up with every signal.
typedef struct { u32 signals; } Condition;

static void wait(Thread *me, Condition *condition, u32 *mutex) {
    u32 seen = load(&condition->signals);
    unlock(mutex);
    futex_wait(me, &condition->signals, FUTEX_WAIT, seen, 0, 0);
    // Others may have been moved to the queue of the mutex, so it has to say so.
    lock_slowly(me, mutex);
}
static void signal(Condition *condition) {
    add_to(&condition->signals, 1);
    futex_wake(&condition->signals, 1);
}
/// With the mutex locked. Only one thread wakes up, the others wait for the mutex.
static void broadcast(Condition *condition, u32 *mutex) {
    add_to(&condition->signals, 1);
    store(mutex, 2);
    i64 moved;
    // Signals without the mutex can come in between.
    do moved = futex(&condition->signals, FUTEX_CMP_REQUEUE | FUTEX_PRIVATE, 1, EVERYBODY, mutex, load(&condition->signals));
    while (moved == -EAGAIN);
    CHECK(moved >= 0, moved, 0);
}
/// Signals and unlocks in one call, as glibc once did.
static void signal_and_unlock(Condition *condition, u32 *mutex) {
    add_to(&condition->signals, 1);
    // *mutex = 0, and wake somebody who waits for it if it was more than 1.
    i64 woken = futex(&condition->signals, FUTEX_WAKE_OP | FUTEX_PRIVATE, 1, 1, mutex, FUTEX_OP(0, 0, 4, 1));
    CHECK(woken >= 0, woken, 0);
}

/// Some threads put numbers in, and others take them out.
typedef struct {
    _Alignas(64) u32 mutex;
    Condition has_item, has_room;
    u32 used, first, done;
    u64 items[3];
} Queue;
static Queue queues[MOST_THREADS];
static u64 put_in, taken_out;

static void run_queue(Thread *me) {
    Queue *queue = &queues[group_of(me)];
    u32 room = is_calm ? 1 : COUNT(queue->items);
    bool puts = me->index % 2;
    u64 sum = 0;
    while (!load(&stop)) {
        lock(me, &queue->mutex);
        while (puts ? queue->used == room : queue->used == 0) {
            if (queue->done) { unlock(&queue->mutex); goto end; }
            wait(me, puts ? &queue->has_room : &queue->has_item, &queue->mutex);
        }
        if (puts) {
            u64 item = random(me);
            queue->items[(queue->first + queue->used++) % room] = item;
            sum += item;
        } else {
            sum += queue->items[queue->first];
            queue->first = (queue->first + 1) % room, queue->used--;
        }
        Condition *other = puts ? &queue->has_item : &queue->has_room;
        switch (random(me) % 4) {
            case 0: broadcast(other, &queue->mutex), unlock(&queue->mutex); break;
            case 1: signal_and_unlock(other, &queue->mutex); break;
            case 2: signal(other), unlock(&queue->mutex); break;
            case 3: unlock(&queue->mutex), signal(other); break;
        }
        me->steps++;
        work(me, 50);
    }
end:
    add_to(puts ? &put_in : &taken_out, sum);
}
static void finish_queue(void) {
    for (u32 i = 0; i < group_count(); i++) {
        Queue *queue = &queues[i];
        lock(&threads[count], &queue->mutex);
        queue->done = 1;
        broadcast(&queue->has_room, &queue->mutex);
        broadcast(&queue->has_item, &queue->mutex);
        unlock(&queue->mutex);
    }
}
static void check_queue(void) {
    u32 room = is_calm ? 1 : COUNT(queues[0].items);
    for (u32 i = 0; i < group_count(); i++)
        for (Queue *queue = &queues[i]; queue->used; queue->used--, queue->first++)
            taken_out += queue->items[queue->first % room];
    CHECK(put_in == taken_out, put_in, taken_out);
}

// --- Semaphores -----------------------------------------------------------------------

typedef struct { _Alignas(16) u32 value, waiting; } Semaphore;

static void up(Semaphore *semaphore) {
    add_to(&semaphore->value, 1);
    if (load(&semaphore->waiting)) futex_wake(&semaphore->value, 1);
}
static void down(Thread *me, Semaphore *semaphore) {
    for (;;) {
        u32 value = load(&semaphore->value);
        if (value > 0) {
            if (is_changed(&semaphore->value, value, value - 1)) return;
            continue;
        }
        add_to(&semaphore->waiting, 1);
        futex_wait(me, &semaphore->value, FUTEX_WAIT_BITSET, 0, 0, ~0u);
        subtract_from(&semaphore->waiting, 1);
    }
}

/// A few tokens go around. Who has one passes it on, so everything depends on each
/// single wakeup.
static Semaphore seats[MOST_THREADS];

static void run_ring(Thread *me) {
    if (begins(me)) up(&seats[me->index]);
    for (;;) {
        down(me, &seats[me->index]);
        if (load(&stop)) return;
        me->steps++;
        up(&seats[next_after(me)]);
    }
}
static void finish_ring(void) {
    for (u32 i = 0; i < count; i++) up(&seats[i]);
}

// --- Many threads that wait for one number, each for a bit ------------------------------

static u32 changes[MOST_THREADS], has_token[MOST_THREADS];

static void pass_to(u32 index) {
    u32 *word = &changes[is_calm ? index / 2 : 0];
    store(&has_token[index], 1);
    add_to(word, 1);
    futex(word, FUTEX_WAKE_BITSET | FUTEX_PRIVATE, EVERYBODY, 0, 0, 1u << index);
}
static void run_bits(Thread *me) {
    u32 *word = &changes[group_of(me)];
    if (begins(me)) pass_to((u32)me->index);
    for (;;) {
        for (;;) {
            u32 seen = load(word);
            if (swap(&has_token[me->index], 0)) break;
            futex_wait(me, word, FUTEX_WAIT_BITSET, seen, 0, 1u << me->index);
        }
        if (load(&stop)) return;
        me->steps++;
        pass_to(next_after(me));
    }
}
static void finish_bits(void) {
    for (u32 i = 0; i < count; i++) pass_to(i);
}

// --- A barrier --------------------------------------------------------------------------

static u32 round_number, arrived, finished_rounds;

static void run_barrier(Thread *me) {
    while (!load(&finished_rounds)) {
        u32 round = load(&round_number);
        if (add_to(&arrived, 1) + 1 == count) {
            if (load(&stop)) store(&finished_rounds, 1);
            store(&arrived, 0);
            store(&round_number, round + 1);
            i64 woken = futex_wake(&round_number, EVERYBODY);
            CHECK(woken < count, woken, count);
        } else {
            while (load(&round_number) == round) futex_wait(me, &round_number, FUTEX_WAIT, round, 0, 0);
        }
        me->steps++;
        work(me, 300);
    }
}
static void check_barrier(void) {
    for (u32 i = 1; i < count; i++) CHECK(threads[i].steps == threads[0].steps, threads[i].steps, threads[0].steps);
}

// --- Waiting for several numbers ----------------------------------------------------------

enum { BOXES = 4 };
typedef struct { u64 value, address; u32 flags, reserved; } WaitItem;
/// A token is in one of the boxes of a thread.
static _Alignas(64) u32 boxes[MOST_THREADS][16];

static void drop_token(Thread *me, u32 index) {
    u32 *box = &boxes[index][random(me) % BOXES];
    add_to(box, 1);
    futex_wake(box, 1);
}
static void run_several(Thread *me) {
    u32 *mine = boxes[me->index];
    if (begins(me)) drop_token(me, (u32)me->index);
    for (;;) {
        i32 found = -1;
        for (;;) {
            for (int i = 0; i < BOXES; i++) {
                u32 tokens = load(&mine[i]);
                if (tokens && is_changed(&mine[i], tokens, tokens - 1)) { found = i; break; }
            }
            if (found >= 0) break;
            WaitItem list[BOXES];
            for (int i = 0; i < BOXES; i++) list[i] = (WaitItem){0, PTR(&mine[i]), 2 | FUTEX_PRIVATE, 0};
            me->expected = 0, me->numbers = BOXES, me->word = (u32)PTR(mine);
            Time soon = time_of(now(CLOCK_MONOTONIC) + 100 * SECOND);
            i64 result = WAIT_FOR(me, sys(NR_futex_waitv, list, BOXES, 0, random(me) % 2 ? &soon : 0, CLOCK_MONOTONIC));
            me->word = 0;
            CHECK((result >= 0 && result < BOXES) || result == -EAGAIN || result == -EINTR, result, 0);
        }
        if (load(&stop)) return;
        me->steps++;
        drop_token(me, next_after(me));
    }
}
static void finish_several(void) {
    for (u32 i = 0; i < count; i++) drop_token(&threads[count], i);
}

// --- Each wakeup counts ----------------------------------------------------------------------

/// These numbers never change, so only the results of the calls say who was woken.
static u32 bells[2];
static u32 rung, heard, left;

/// Whoever wakes a thread is told so, and exactly that thread returns 0: also if its time
/// is up or a signal comes at the same moment, and also if it was moved to another queue.
static void run_count(Thread *me) {
    bool rings = me->index % 2;
    while (!load(&stop)) {
        u32 *bell = &bells[random(me) % 2];
        if (!rings) {
            Time time = {0, 1 + random(me) % 100000};
            i64 result = futex(bell, FUTEX_WAIT | FUTEX_PRIVATE, 0, random(me) % 2 ? &time : 0);
            if (result == 0) add_to(&heard, 1);
            else if (result == -EINTR) me->interruptions++;
            else if (result == -ETIMEDOUT) me->times_out++;
            else CHECK(false, result, 0);
            if (result == -EINTR && random(me) % 2) forget_call();
        } else if (random(me) % 4) {
            i64 woken = futex_wake(bell, 1 + random(me) % 2);
            CHECK(woken >= 0, woken, 0);
            add_to(&rung, (u32)woken);
        } else {
            // This wakes nobody.
            i64 moved = futex(bell, FUTEX_REQUEUE | FUTEX_PRIVATE, 0, 1 + random(me) % 2, &bells[random(me) % 2]);
            CHECK(moved >= 0, moved, 0);
        }
        me->steps++;
        work(me, 100);
    }
    add_to(&left, 1);
}
static void finish_count(void) {
    while (load(&left) < count)
        for (int i = 0; i < 2; i++) add_to(&rung, (u32)futex_wake(&bells[i], EVERYBODY));
}
static void check_count(void) { CHECK(rung == heard, rung, heard); }

// --- Timeouts -------------------------------------------------------------------------------

static u32 nothing;
/// However often a wait is interrupted, it ends when it should, and never earlier.
static void run_timeouts(Thread *me) {
    while (!load(&stop)) {
        i64 length = 1000 + random(me) % 3000000, begin = now(CLOCK_MONOTONIC), result;
        Time time = time_of(length), moment;
        switch (random(me) % 4) {
            case 0:
                while ((result = futex(&nothing, FUTEX_WAIT | FUTEX_PRIVATE, 0, &time)) == -EINTR) me->interruptions++;
                break;
            case 1:
                moment = time_of(begin + length);
                while ((result = futex(&nothing, FUTEX_WAIT_BITSET | FUTEX_PRIVATE, 0, &moment, 0, 1)) == -EINTR) {}
                break;
            case 2:
                while ((result = sys(NR_nanosleep, &time, 0)) == -EINTR) me->interruptions++;
                result = result ? result : -ETIMEDOUT;
                break;
            default:
                while ((result = sys(NR_ppoll, 0, 0, &time, 0, 0)) == -EINTR) me->interruptions++;
                result = result ? result : -ETIMEDOUT;
        }
        i64 took = now(CLOCK_MONOTONIC) - begin;
        CHECK(result == -ETIMEDOUT, result, 0);
        CHECK(took >= length, took, length);
        add_to(&late, (u64)(took - length) / 1000);
        me->steps++, me->times_out++;
    }
}

static const Test tests[] = {
    {"mutex", .run = run_mutex, .check = check_mutex},
    {"queue", .run = run_queue, .finish = finish_queue, .check = check_queue},
    {"ring", .run = run_ring, .finish = finish_ring},
    {"bits", .run = run_bits, .finish = finish_bits},
    {"barrier", .run = run_barrier, .check = check_barrier},
    {"several", .run = run_several, .finish = finish_several},
    {"count", .run = run_count, .finish = finish_count, .check = check_count},
    {"timeouts", .run = run_timeouts},
};

EXPORTS(tests)
