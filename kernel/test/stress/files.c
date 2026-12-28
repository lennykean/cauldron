// Many threads that wait for the same files, in every way that there is. What was
// written and not read yet is counted. Whoever still sleeps then has missed an event.
#include "threads.h"

enum { FILES = 16, SETS = 4, STOPS = 1000 };

/// Threads that wait for the same files.
typedef struct {
    _Alignas(64) i64 files[FILES];
    /// What the files hold that nobody has taken out yet.
    u32 outstanding;
    i64 set, inner[SETS];
} Group;
static Group groups[MOST_THREADS];
static i64 own_sets[MOST_THREADS];
/// This one is ready for good when the test is over.
static i64 stop_file;

/// How many files a group has.
static int file_count(void) { return is_calm ? 2 : FILES; }

#define MUST_DO(call) ({ i64 done = (call); CHECK(done >= 0, done, 0); done; })
#define EACH_GROUP(group) (Group *group = groups; group < groups + group_count(); group++)

static void watch(i64 set, int operation, i64 fd, u32 events, u64 data) {
    EpollEvent event = {events, data};
    MUST_DO(sys(NR_epoll_ctl, set, operation, fd, &event));
}

static void put(Group *group, int which, u32 value) {
    u64 number = value;
    add_to(&group->outstanding, value);
    i64 fd = group->files[which], written;
    while ((written = write(fd, &number, 8)) == -EINTR) {}
    CHECK(written == 8, written, fd);
}

/// Takes out what there is. Several threads can try that at the same time.
static u32 take_out(Thread *me, Group *group, u64 which) {
    u64 number = 0;
    i64 length;
    while ((length = read(group->files[which], &number, 8)) == -EINTR) me->interruptions++;
    if (length == -EAGAIN) return 0;
    CHECK(length == 8 && number > 0, length, number);
    subtract_from(&group->outstanding, (u32)number);
    me->steps++;
    return (u32)number;
}

static bool is_writer(Thread *me) { return me->index % (is_calm ? 2 : 4) == 0; }
/// Writes, but not faster than the others read. In a calm test, the next number comes
/// just when the reader has taken the last one and goes back to sleep.
static void write_all_the_time(Thread *me, Group *group) {
    const Time moment = {0, 1000};
    while (!load(&stop)) {
        bool is_needed = load(&group->outstanding) < (is_calm ? 1 : 40);
        if (is_needed) put(group, (int)(random(me) % (u32)file_count()), 1 + random(me) % 3), me->steps++;
        else if (!is_calm) sys(NR_nanosleep, &moment, 0);
        work(me, 100);
    }
}

/// Notes that this thread may sleep only while nothing is outstanding.
static void begin_wait(Thread *me, Group *group) {
    me->expected = 0, me->numbers = 1, me->word = (u32)PTR(&group->outstanding);
}
static void end_wait(Thread *me) { me->word = 0; }

static i64 wait_for_events(Thread *me, Group *group, i64 set, EpollEvent *events) {
    int most = 1 + (int)(random(me) % 4);
    begin_wait(me, group);
    i64 found = is_calm || random(me) % 8 ? WAIT_FOR(me, epoll_wait(set, events, most, -1))
                                          : WAIT_FOR(me, epoll_wait(set, events, most, random(me) % 3));
    end_wait(me);
    CHECK((found >= 0 && found <= most) || found == -EINTR, found, most);
    return found < 0 ? 0 : found;
}

static void prepare_files(void) {
    for EACH_GROUP(group)
        for (int i = 0; i < file_count(); i++) group->files[i] = MUST_DO(eventfd(0, O_NONBLOCK));
    stop_file = MUST_DO(eventfd(0, 0));
}
/// A new set with the files of a group, and the one for the end.
static i64 set_of(Group *group, u32 flags) {
    i64 set = MUST_DO(epoll_create());
    for (int i = 0; i < file_count(); i++) watch(set, EPOLL_CTL_ADD, group->files[i], EPOLLIN | flags, (u64)i);
    watch(set, EPOLL_CTL_ADD, stop_file, EPOLLIN, STOPS);
    return set;
}
static void prepare_sets(u32 flags) {
    prepare_files();
    for EACH_GROUP(group) group->set = set_of(group, flags);
}
static void finish_files(void) {
    u64 one = 1;
    write(stop_file, &one, 8);
}
/// What is left when the threads have ended was written after they had looked.
static void check_files(void) {
    for EACH_GROUP(group) {
        for (int i = 0; i < file_count(); i++) take_out(&threads[count], group, (u64)i);
        CHECK(group->outstanding == 0, group->outstanding, 0);
    }
}

// --- One set, used by all threads of a group ------------------------------------------

static void run_set(Thread *me) {
    Group *group = &groups[group_of(me)];
    if (is_writer(me)) return write_all_the_time(me, group);
    EpollEvent events[4];
    for (;;) {
        i64 found = wait_for_events(me, group, group->set, events);
        for (i64 i = 0; i < found; i++) {
            if (events[i].data == STOPS) return;
            CHECK(events[i].events == EPOLLIN, events[i].events, 0);
            take_out(me, group, events[i].data);
        }
    }
}
static void prepare_level(void) { prepare_sets(0); }
static void prepare_edge(void) { prepare_sets(EPOLLET); }

/// Everybody has to see the same event before somebody takes it. So each thread that
/// gets it has to wake the next one.
static u32 turn, seen_by;

static void run_shared(Thread *me) {
    Group *group = &groups[0];
    u32 readers = count - 1;
    EpollEvent event;
    if (me->index == 0) {
        while (!load(&stop)) {
            if (load(&group->outstanding) == 0) put(group, 0, 1), me->steps++;
            work(me, 100);
        }
        return;
    }
    for (;;) {
        u32 mine = load(&turn);
        begin_wait(me, group);
        i64 found = WAIT_FOR(me, epoll_wait(group->set, &event, 1, -1));
        end_wait(me);
        if (found == -EINTR) continue;
        CHECK(found == 1, found, 0);
        if (event.data == STOPS) return;
        if (add_to(&seen_by, 1) + 1 == readers) {
            store(&seen_by, 0);
            add_to(&turn, 1);
            take_out(me, group, event.data);
        }
        me->steps++;
        while (load(&turn) == mine && !load(&stop)) work(me, 100);
    }
}
static void prepare_shared(void) {
    is_calm = false;
    prepare_sets(0);
}

// With EPOLLONESHOT, a file belongs to one thread until it asks for the next event.
static u32 is_used[MOST_THREADS][FILES];

static void prepare_once(void) { prepare_sets(EPOLLONESHOT); }
static void run_once(Thread *me) {
    Group *group = &groups[group_of(me)];
    if (is_writer(me)) return write_all_the_time(me, group);
    EpollEvent events[4];
    for (;;) {
        i64 found = wait_for_events(me, group, group->set, events);
        for (i64 i = 0; i < found; i++) {
            u64 which = events[i].data;
            if (which == STOPS) return;
            u32 *used = &is_used[group_of(me)][which];
            CHECK(swap(used, 1) == 0, which, 0);
            work(me, 100);
            CHECK(take_out(me, group, which) > 0, which, 0);
            store(used, 0);
            watch(group->set, EPOLL_CTL_MOD, group->files[which], EPOLLIN | EPOLLONESHOT, which);
        }
    }
}

// --- A set for each thread, with the same files in all -----------------------------------

static void prepare_exclusive(void) {
    prepare_files();
    for (u32 i = 0; i < count; i++) {
        Group *group = &groups[is_calm ? i / 2 : 0];
        own_sets[i] = set_of(group, 0);
        for (int k = 0; k < file_count(); k += 2) {
            watch(own_sets[i], EPOLL_CTL_DEL, group->files[k], 0, 0);
            watch(own_sets[i], EPOLL_CTL_ADD, group->files[k], EPOLLIN | EPOLLEXCLUSIVE, (u64)k);
        }
    }
}
static void run_exclusive(Thread *me) {
    Group *group = &groups[group_of(me)];
    if (is_writer(me)) return write_all_the_time(me, group);
    EpollEvent events[4];
    for (;;) {
        i64 found = wait_for_events(me, group, own_sets[me->index], events);
        for (i64 i = 0; i < found; i++) {
            if (events[i].data == STOPS) return;
            take_out(me, group, events[i].data);
        }
    }
}

// --- Sets in a set -------------------------------------------------------------------------

static void prepare_nested(void) {
    prepare_files();
    for EACH_GROUP(group) {
        group->set = MUST_DO(epoll_create());
        for (int i = 0; i < SETS; i++) {
            group->inner[i] = MUST_DO(epoll_create());
            watch(group->set, EPOLL_CTL_ADD, group->inner[i], EPOLLIN | (i % 2 ? EPOLLET : 0), (u64)i);
        }
        for (int i = 0; i < file_count(); i++) watch(group->inner[i % SETS], EPOLL_CTL_ADD, group->files[i], EPOLLIN, (u64)i);
        watch(group->set, EPOLL_CTL_ADD, stop_file, EPOLLIN, STOPS);
    }
}
static void run_nested(Thread *me) {
    Group *group = &groups[group_of(me)];
    if (is_writer(me)) return write_all_the_time(me, group);
    EpollEvent outer[4], inner[4];
    for (;;) {
        i64 found = wait_for_events(me, group, group->set, outer);
        for (i64 i = 0; i < found; i++) {
            if (outer[i].data == STOPS) return;
            // An edge is only reported once, so everything has to be taken out now.
            i64 ready;
            while ((ready = epoll_wait(group->inner[outer[i].data], inner, 4, 0)) > 0 || ready == -EINTR)
                for (i64 k = 0; k < ready; k++) take_out(me, group, inner[k].data);
        }
    }
}

// --- `ppoll` and `pselect6` -----------------------------------------------------------------

static void run_poll(Thread *me) {
    Group *group = &groups[group_of(me)];
    if (is_writer(me)) return write_all_the_time(me, group);
    int files = file_count();
    for (;;) {
        Pollfd list[FILES + 1];
        for (int i = 0; i < files; i++) list[i] = (Pollfd){(i32)group->files[i], POLLIN, 0};
        list[files] = (Pollfd){(i32)stop_file, POLLIN, 0};
        begin_wait(me, group);
        i64 found = WAIT_FOR(me, sys(NR_ppoll, list, files + 1, 0, 0, 8));
        end_wait(me);
        if (found == -EINTR) continue;
        CHECK(found > 0, found, 0);
        if (list[files].revents) return;
        for (int i = 0; i < files; i++) if (list[i].revents) take_out(me, group, (u64)i);
    }
}
static void run_select(Thread *me) {
    Group *group = &groups[group_of(me)];
    if (is_writer(me)) return write_all_the_time(me, group);
    for (;;) {
        u64 wanted = 1ull << stop_file;
        for (int i = 0; i < file_count(); i++) wanted |= 1ull << group->files[i];
        begin_wait(me, group);
        i64 found = WAIT_FOR(me, sys(NR_pselect6, 64, &wanted, 0, 0, 0, 0));
        end_wait(me);
        if (found == -EINTR) continue;
        CHECK(found == __builtin_popcountll(wanted), found, wanted);
        if (wanted >> stop_file & 1) return;
        for (int i = 0; i < file_count(); i++) if (wanted >> group->files[i] & 1) take_out(me, group, (u64)i);
    }
}

// --- Calls that wait by themselves -------------------------------------------------------------

/// Tokens go around through event files, and through pipes.
static i64 seats[MOST_THREADS][2];
static u32 waiting[MOST_THREADS];

static void give_seat(u32 index) {
    u64 one = 1;
    add_to(&waiting[index], 1);
    i64 written;
    while ((written = write(seats[index][1], &one, 8)) == -EINTR) {}
    CHECK(written == 8, written, index);
}
static void prepare_seats(void) {
    for (u32 i = 0; i < count; i++) {
        i32 ends[2];
        if (i % 2) {
            MUST_DO(pipe2(ends, 0));
            seats[i][0] = ends[0], seats[i][1] = ends[1];
        } else {
            seats[i][0] = seats[i][1] = MUST_DO(eventfd(0, EFD_SEMAPHORE));
        }
    }
}
static void run_seats(Thread *me) {
    if (begins(me)) give_seat((u32)me->index);
    for (;;) {
        u64 token = 0;
        me->expected = 0, me->numbers = 1, me->word = (u32)PTR(&waiting[me->index]);
        i64 length = WAIT_FOR(me, read(seats[me->index][0], &token, 8));
        me->word = 0;
        if (length == -EINTR) continue;
        CHECK(length == 8 && token == 1, length, token);
        subtract_from(&waiting[me->index], 1);
        if (load(&stop)) return;
        me->steps++;
        give_seat(next_after(me));
    }
}
static void finish_seats(void) {
    for (u32 i = 0; i < count; i++) give_seat(i);
}

// --- Timer files ---------------------------------------------------------------------------------

/// All of them are in one set.
static i64 timers[FILES], timer_set;

static void prepare_timers(void) {
    timer_set = MUST_DO(epoll_create());
    for (int i = 0; i < FILES; i++) {
        timers[i] = MUST_DO(sys(NR_timerfd_create, i % 2 ? CLOCK_REALTIME : CLOCK_MONOTONIC, O_NONBLOCK));
        TimerSpec spec = {time_of(100000 * (i + 1)), time_of(1)};
        MUST_DO(sys(NR_timerfd_settime, timers[i], 0, &spec, 0));
        watch(timer_set, EPOLL_CTL_ADD, timers[i], EPOLLIN | (i % 3 ? 0 : EPOLLET), (u64)i);
    }
}
/// The timers go off again and again, so nobody ever has a reason to stand still.
static void run_timers(Thread *me) {
    EpollEvent events[4];
    while (!load(&stop)) {
        i64 found = WAIT_FOR(me, epoll_wait(timer_set, events, 4, -1));
        for (i64 i = 0; i < found; i++) {
            u32 which = (u32)events[i].data;
            u64 times = 0;
            i64 length = read(timers[which], &times, 8);
            CHECK(length == -EAGAIN || length == -EINTR || (length == 8 && times > 0), length, times);
            if (random(me) % 16 == 0) {
                TimerSpec spec = {time_of(1 + random(me) % 2000000), time_of(1 + random(me) % 1000000)};
                MUST_DO(sys(NR_timerfd_settime, timers[which], 0, &spec, 0));
            }
            me->steps++;
        }
    }
}

/// Each thread waits for its own timer, which goes off once. If the kernel sleeps too
/// long, the test takes longer, so `late` shows it.
static void prepare_alarms(void) {
    for (u32 i = 0; i < count; i++) own_sets[i] = MUST_DO(sys(NR_timerfd_create, CLOCK_MONOTONIC, 0));
}
static void run_alarms(Thread *me) {
    while (!load(&stop)) {
        i64 length = 1 + random(me) % 2000000, begin = now(CLOCK_MONOTONIC), got;
        TimerSpec spec = {time_of(0), time_of(length)};
        MUST_DO(sys(NR_timerfd_settime, own_sets[me->index], 0, &spec, 0));
        u64 times = 0;
        while ((got = read(own_sets[me->index], &times, 8)) == -EINTR) me->interruptions++;
        i64 took = now(CLOCK_MONOTONIC) - begin;
        CHECK(got == 8 && times == 1, got, times);
        CHECK(took >= length, took, length);
        add_to(&late, (u64)(took - length) / 1000);
        me->steps++, me->times_out++;
    }
}

// --- Files that come and go -----------------------------------------------------------------------

static void prepare_changes(void) {
    is_calm = false;
    prepare_files();
    for (int i = 0; i < SETS; i++) groups[0].inner[i] = MUST_DO(epoll_create());
    watch(groups[0].inner[0], EPOLL_CTL_ADD, groups[0].inner[1], EPOLLIN, 0);
}
/// Everything at random. The only thing to see is that nothing breaks.
static void run_changes(Thread *me) {
    static u32 slots[FILES];
    i64 *files = groups[0].files;
    while (!load(&stop)) {
        u32 which = random(me) % FILES;
        i64 set = groups[0].inner[random(me) % SETS];
        EpollEvent events[4];
        u32 flags[] = {EPOLLIN, EPOLLIN | EPOLLET, EPOLLIN | EPOLLONESHOT, EPOLLOUT, EPOLLIN | EPOLLEXCLUSIVE, EPOLLIN | EPOLLOUT};
        EpollEvent event = {flags[random(me) % COUNT(flags)], which};
        i64 result = 0;
        switch (random(me) % 10) {
            case 0: case 1: result = sys(NR_epoll_ctl, set, EPOLL_CTL_ADD, load(&files[which]), &event); break;
            case 2: result = sys(NR_epoll_ctl, set, EPOLL_CTL_DEL, load(&files[which]), 0); break;
            case 3: result = sys(NR_epoll_ctl, set, EPOLL_CTL_MOD, load(&files[which]), &event); break;
            case 4: case 5: result = epoll_wait(set, events, 4, (int)(random(me) % 2)); break;
            case 6: {
                Pollfd list[2] = {{(i32)load(&files[which]), POLLIN, 0}, {(i32)set, POLLIN, 0}};
                Time time = {0, random(me) % 100000};
                result = sys(NR_ppoll, list, 2, &time, 0, 8);
                break;
            }
            case 7: case 8: {
                u64 one = 1;
                result = random(me) % 2 ? write(load(&files[which]), &one, 8)
                                        : read(load(&files[which]), &one, 8);
                break;
            }
            default:
                // A new file takes the place of this one, while others may be using it.
                if (swap(&slots[which], 1)) break;
                close(files[which]);
                store(&files[which], MUST_DO(random(me) % 4 ? eventfd(0, O_NONBLOCK) : sys(NR_timerfd_create, 1, O_NONBLOCK)));
                store(&slots[which], 0);
        }
        if (result == -EINTR) me->interruptions++;
        // ENOENT, EINTR, EBADF, EAGAIN, EEXIST, EINVAL
        CHECK(result >= 0 || result == -2 || result == -4 || result == -9 || result == -11 || result == -17 || result == -22, result, which);
        me->steps++;
    }
}

// --- A set gets a file while it gets into another set -------------------------------------------

enum { ROW = 8 };
/// For two threads. There are many ways up from `outer`. So `inner` can get into it, or it can
/// get a file, but not both: no file may have so many ways up.
typedef struct {
    _Alignas(64) u32 turn, arrived;
    i64 outer, inner, file, results[2];
} Pair;
static Pair pairs[MOST_THREADS / 2];

static void prepare_ways(void) {
    for (Pair *pair = pairs; pair < pairs + count / 2; pair++) {
        i64 rows[2][ROW];
        for (int i = 0; i < 2 * ROW; i++) rows[i / ROW][i % ROW] = MUST_DO(epoll_create());
        pair->outer = MUST_DO(epoll_create()), pair->inner = MUST_DO(epoll_create());
        pair->file = MUST_DO(eventfd(0, 0));
        for (int i = 0; i < ROW * ROW; i++) watch(rows[0][i / ROW], EPOLL_CTL_ADD, rows[1][i % ROW], EPOLLIN, 0);
        for (int i = 0; i < ROW; i++) watch(rows[1][i], EPOLL_CTL_ADD, pair->outer, EPOLLIN, 0);
    }
}

/// Waits for the other thread. False at the end of the test.
static bool meet(Thread *me, Pair *pair) {
    u32 mine = load(&pair->turn);
    if (add_to(&pair->arrived, 1) == 1) store(&pair->arrived, 0), add_to(&pair->turn, 1);
    while (load(&pair->turn) == mine) {
        if (load(&stop)) return false;
        work(me, 100);
    }
    return true;
}

static void run_ways(Thread *me) {
    Pair *pair = &pairs[me->index / 2];
    bool is_first = me->index % 2 == 0;
    i64 *results = pair->results;
    EpollEvent event = {EPOLLIN, 0};
    while (meet(me, pair)) {
        if (is_first) results[0] = sys(NR_epoll_ctl, pair->outer, EPOLL_CTL_ADD, pair->inner, &event);
        else results[1] = sys(NR_epoll_ctl, pair->inner, EPOLL_CTL_ADD, pair->file, &event);
        if (!meet(me, pair)) return;
        if (is_first) {
            CHECK((results[0] == 0 && results[1] == -EINVAL) || (results[0] == -EINVAL && results[1] == 0), results[0], results[1]);
            if (results[0] == 0) watch(pair->outer, EPOLL_CTL_DEL, pair->inner, 0, 0);
            else watch(pair->inner, EPOLL_CTL_DEL, pair->file, 0, 0);
        }
        me->steps++;
    }
}

// --- Named pipes opened concurrently by reader and writer ---------------------------------------
// Whoever is interrupted opens again, as with SA_RESTART. Once a pair meets, both sides succeed,
// all bytes arrive, and neither side sees an early EOF or broken pipe.

static void fifo_name(char *name, size_t size, int group) {
    format(name, size, "/fifo-%d", group);
}

static void prepare_fifo(void) {
    char name[32];
    for (int i = 0; i < (int)(count / 2); i++) {
        pairs[i] = (Pair){0};
        fifo_name(name, sizeof name, i);
        i64 created = sys(NR_mknodat, AT_FDCWD, name, S_IFIFO | 0600, 0);
        // EEXIST (17) if a previous round already made this pipe.
        CHECK(created == 0 || created == -17, created, i);
    }
}

/// Keeps a group of threads in lockstep so all stop together after the same iteration.
static bool fifo_barrier(Thread *me, Pair *pair, u32 size) {
    u32 mine = load(&pair->turn);
    if (add_to(&pair->arrived, 1) == size - 1) {
        store(&pair->results[0], load(&stop));
        store(&pair->results[1], 0);
        store(&pair->arrived, 0);
        add_to(&pair->turn, 1);
    }
    while (load(&pair->turn) == mine) work(me, 100);
    return !load(&pair->results[0]);
}

static void run_fifo_pairs(Thread *me, bool polls) {
    Pair *pair = &pairs[me->index / 2];
    bool is_reader = me->index % 2 == 0;
    char name[32];
    fifo_name(name, sizeof name, me->index / 2);
    while (fifo_barrier(me, pair, 2)) {
        i64 fd;
        u32 flags = is_reader ? O_RDONLY : polls ? O_WRONLY | O_NONBLOCK : O_WRONLY;
        // ENXIO (6) while polling for a reader with O_NONBLOCK.
        while ((fd = open(name, flags, 0)) == -EINTR || fd == -6) {
            if (fd == -EINTR) me->interruptions++;
        }
        CHECK(fd >= 0, fd, is_reader);
        i64 done = 0;
        char buffer[16] = "a\nb\nc\n";
        for (;;) {
            i64 got;
            if (is_reader) while ((got = read(fd, buffer, sizeof buffer)) == -EINTR) me->interruptions++;
            else while ((got = write(fd, buffer + done, (size_t)(6 - done))) == -EINTR) me->interruptions++;
            CHECK(got >= 0, got, is_reader);
            done += got;
            if (is_reader ? got == 0 : done == 6) break;
        }
        CHECK(done == 6, done, is_reader);
        close(fd);
        me->steps++;
    }
}

static void run_fifo(Thread *me) { run_fifo_pairs(me, false); }
static void run_fifo_poll(Thread *me) { run_fifo_pairs(me, true); }

/// Three wait on one side; one comes on the other and stays until all three are through.
static void run_fifo_groups(Thread *me, bool readers_wait) {
    Pair *pair = &pairs[me->index / 4];
    bool is_one = me->index % 4 == 0;
    char name[32];
    fifo_name(name, sizeof name, me->index / 4);
    while (fifo_barrier(me, pair, 4)) {
        i64 fd;
        while ((fd = open(name, is_one == readers_wait ? O_WRONLY : O_RDONLY, 0)) == -EINTR) me->interruptions++;
        CHECK(fd >= 0, fd, is_one);
        if (is_one) while (load(&pair->results[1]) < 3) work(me, 50);
        else add_to(&pair->results[1], 1);
        close(fd);
        me->steps++;
    }
}

static void run_fifo_readers(Thread *me) { run_fifo_groups(me, true); }
static void run_fifo_writers(Thread *me) { run_fifo_groups(me, false); }

static void check_fifo(void) {
    char name[32];
    for (int i = 0; i < (int)(count / 2); i++) {
        fifo_name(name, sizeof name, i);
        MUST_DO(sys(NR_unlinkat, AT_FDCWD, name, 0));
    }
}

static const Test tests[] = {
    {"level", run_set, prepare_level, finish_files, check_files},
    {"edge", run_set, prepare_edge, finish_files, check_files},
    {"shared", run_shared, prepare_shared, finish_files, 0},
    {"once", run_once, prepare_once, finish_files, check_files},
    {"exclusive", run_exclusive, prepare_exclusive, finish_files, check_files},
    {"nested", run_nested, prepare_nested, finish_files, check_files},
    {"poll", run_poll, prepare_files, finish_files, check_files},
    {"select", run_select, prepare_files, finish_files, check_files},
    {"seats", run_seats, prepare_seats, finish_seats, 0},
    {"timers", run_timers, prepare_timers, 0, 0},
    {"alarms", run_alarms, prepare_alarms, 0, 0},
    {"changes", run_changes, prepare_changes, 0, 0},
    {"ways", run_ways, prepare_ways, 0, 0},
    {"fifo", run_fifo, prepare_fifo, 0, check_fifo},
    {"fifo_poll", run_fifo_poll, prepare_fifo, 0, check_fifo},
    {"fifo_read", run_fifo_readers, prepare_fifo, 0, check_fifo},
    {"fifo_write", run_fifo_writers, prepare_fifo, 0, check_fifo},
};

EXPORTS(tests)

/// The kernel keeps its named-pipe list and root directory capacity once they have grown.
EXPORT(first) void first(void) {
    char name[32];
    i64 fds[MOST_THREADS / 2];
    for (int i = 0; i < MOST_THREADS / 2; i++) {
        fifo_name(name, sizeof name, i);
        MUST_DO(sys(NR_mknodat, AT_FDCWD, name, S_IFIFO | 0600, 0));
        fds[i] = MUST_DO(open(name, O_RDWR, 0));
    }
    for (int i = 0; i < MOST_THREADS / 2; i++) {
        close(fds[i]);
        fifo_name(name, sizeof name, i);
        MUST_DO(sys(NR_unlinkat, AT_FDCWD, name, 0));
    }
}
