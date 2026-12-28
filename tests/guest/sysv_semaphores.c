// System V semaphores between processes: waiting, the order in which others go on, signals, and
// what is undone when a process ends. Postgres and Apache use them.
#include "tools.h"
#include <sys/ipc.h>
#include <sys/sem.h>

union semun { int val; struct semid_ds *buf; unsigned short *array; };

static int make(int count) {
    return MUST(semget(IPC_PRIVATE, count, 0600));
}

static int value(int set, int number) {
    return semctl(set, number, GETVAL);
}

static int change(int set, int number, int by, int flags) {
    struct sembuf one = {number, by, flags};
    return semop(set, &one, 1);
}

static void remove_it(int set) {
    MUST(semctl(set, 0, IPC_RMID));
}

// Until so many threads wait for a higher value
static bool wait_for_waiting(int set, int number, int count) {
    return SOON(semctl(set, number, GETNCNT) == count);
}

TEST(state) {
    struct semid_ds state;
    int set = make(3);
    time_t before = time(NULL);
    SHOW(semctl(set, 0, IPC_STAT, (union semun){.buf = &state}));
    say("%d semaphores, mode %o, user %d, made by user %d, used %ld, changed just now: %d", (int)state.sem_nsems,
        state.sem_perm.mode, (int)state.sem_perm.uid, (int)state.sem_perm.cuid, (long)state.sem_otime,
        labs(state.sem_ctime - before) < 30);
    unsigned short values[3] = {1, 2, 3};
    SHOW(semctl(set, 0, SETALL, (union semun){.array = values}));
    SHOW(change(set, 1, -2, 0));
    memset(values, 0, sizeof values);
    SHOW(semctl(set, 0, GETALL, (union semun){.array = values}));
    say("%d %d %d", values[0], values[1], values[2]);
    say("last changed by this process: %d", semctl(set, 1, GETPID) == getpid());
    MUST(semctl(set, 0, IPC_STAT, (union semun){.buf = &state}));
    say("used just now: %d", labs(state.sem_otime - before) < 30);
    state.sem_perm.mode = 0640;
    state.sem_perm.uid = 1000;
    SHOW(semctl(set, 0, IPC_SET, (union semun){.buf = &state}));
    MUST(semctl(set, 0, IPC_STAT, (union semun){.buf = &state}));
    say("mode %o, user %d, made by user %d", state.sem_perm.mode, (int)state.sem_perm.uid, (int)state.sem_perm.cuid);
    remove_it(set);
    SHOW(semctl(set, 0, GETVAL));
}

// All of it or nothing
TEST(several_at_once) {
    int set = make(2);
    struct sembuf both[] = {{0, 1, 0}, {1, -1, IPC_NOWAIT}};
    SHOW(semop(set, both, 2));
    say("%d %d", value(set, 0), value(set, 1));
    pid_t child = CHILD(both[1].sem_flg = 0; say("child: %s", result(semop(set, both, 2))));
    say("waits: %d", wait_for_waiting(set, 1, 1));
    say("%d %d", value(set, 0), value(set, 1));
    MUST(change(set, 1, 1, 0));
    say("%s", outcome(child));
    say("%d %d", value(set, 0), value(set, 1));
    remove_it(set);
}

// Somebody who waits does not keep others from going on, if there is enough for them.
TEST(order) {
    int set = make(1);
    pid_t large = CHILD(MUST(change(set, 0, -3, 0)); say("the one that needs 3"));
    say("waits: %d", wait_for_waiting(set, 0, 1));
    pid_t small = CHILD(MUST(change(set, 0, -1, 0)); say("the one that needs 1"));
    say("waits: %d", wait_for_waiting(set, 0, 2));
    MUST(change(set, 0, 1, 0));
    say("%s", outcome(small));
    MUST(change(set, 0, 2, 0));
    say("%d still waits, value %d", semctl(set, 0, GETNCNT), value(set, 0));
    MUST(change(set, 0, 1, 0));
    say("%s", outcome(large));
    pid_t zero = CHILD(MUST(change(set, 0, 0, 0)); say("the one that waits for 0"));
    outcome(zero);
    MUST(change(set, 0, 2, 0));
    zero = CHILD(MUST(change(set, 0, 0, 0)); say("the one that waits for 0"));
    say("waits: %d", SOON(semctl(set, 0, GETZCNT) == 1));
    MUST(change(set, 0, -1, 0));
    say("%d still waits", semctl(set, 0, GETZCNT));
    MUST(change(set, 0, -1, 0));
    say("%s", outcome(zero));
    remove_it(set);
}

// Several processes add to a number, one at a time.
TEST(as_lock) {
    enum { PROCESSES = 4, ROUNDS = 500 };
    int set = make(1);
    MUST(semctl(set, 0, SETVAL, 1));
    volatile int *number = MUST(mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t children[PROCESSES];
    for (int i = 0; i < PROCESSES; i++) {
        children[i] = CHILD(
            for (int round = 0; round < ROUNDS; round++) {
                MUST(change(set, 0, -1, SEM_UNDO));
                int before = *number;
                if (round % 50 == 0) sched_yield();
                *number = before + 1;
                MUST(change(set, 0, 1, SEM_UNDO));
            });
    }
    for (int i = 0; i < PROCESSES; i++) outcome(children[i]);
    say("%d, value %d", *number, value(set, 0));
    munmap((void *)number, 4096);
    remove_it(set);
}

static volatile sig_atomic_t signals;
static void count_signal(UNUSED int number) { signals++; }

// A handler ends the wait, even if it asks for calls to go on.
TEST(signals) {
    int set = make(1);
    signals = 0;
    struct sigaction action = {.sa_handler = count_signal, .sa_flags = SA_RESTART}, old;
    MUST(sigaction(SIGUSR1, &action, &old));
    pid_t parent = getpid();
    pid_t child = CHILD(say("waits: %d", wait_for_waiting(set, 0, 1)); kill(parent, SIGUSR1));
    SHOW(change(set, 0, -1, 0));
    say("%d signal, %d wait", signals, semctl(set, 0, GETNCNT));
    outcome(child);
    MUST(sigaction(SIGUSR1, &old, NULL));
    // Somebody who is killed does not wait any more.
    child = CHILD(change(set, 0, -1, 0));
    say("waits: %d", wait_for_waiting(set, 0, 1));
    kill(child, SIGKILL);
    say("%s, %d wait", outcome(child), semctl(set, 0, GETNCNT));
    MUST(change(set, 0, 1, 0));
    say("value %d", value(set, 0));
    remove_it(set);
}

TEST(timeouts) {
    int set = make(1);
    struct sembuf take = {0, -1, 0};
    struct timespec time = {0, 60000000}, none = {0, 0};
    int64_t before = now_ms();
    SHOW(semtimedop(set, &take, 1, &time));
    int64_t passed = now_ms() - before;
    say("after 60 ms: %d", passed >= 59 && passed < 3000);
    SHOW(semtimedop(set, &take, 1, &none));
    MUST(change(set, 0, 1, 0));
    SHOW(semtimedop(set, &take, 1, &none));
    time.tv_nsec = 1000000000;
    SHOW(semtimedop(set, &take, 1, &time));
    remove_it(set);
}

TEST(removed_while_waiting) {
    int set = make(2);
    pid_t child = CHILD(say("child: %s", result(change(set, 1, -1, 0))));
    say("waits: %d", wait_for_waiting(set, 1, 1));
    remove_it(set);
    say("%s", outcome(child));
    SHOW(change(set, 0, 1, 0));
}

TEST(undo) {
    int set = make(2);
    MUST(semctl(set, 0, SETVAL, 10));
    say("%s", outcome(CHILD(MUST(change(set, 0, -3, SEM_UNDO)); MUST(change(set, 1, 2, SEM_UNDO)); say("%d %d", value(set, 0), value(set, 1)))));
    say("%d %d", value(set, 0), value(set, 1));
    // The same for one that is killed, and for one that has forked in between
    Gate ready = gate();
    pid_t child = CHILD(MUST(change(set, 0, -3, SEM_UNDO)); give(ready); pause());
    await(ready);
    say("%d", value(set, 0));
    kill(child, SIGKILL);
    say("%s, %d", outcome(child), value(set, 0));
    outcome(CHILD(
        MUST(change(set, 0, -4, SEM_UNDO));
        outcome(CHILD(MUST(change(set, 0, -1, SEM_UNDO))));
        say("the end of its child undoes only that: %d", value(set, 0))));
    say("%d", value(set, 0));
    // It never goes below 0, and setting the value forgets it.
    outcome(CHILD(MUST(change(set, 1, 5, SEM_UNDO)); MUST(change(set, 1, -3, 0))));
    say("%d", value(set, 1));
    outcome(CHILD(MUST(change(set, 1, 5, SEM_UNDO)); MUST(semctl(set, 1, SETVAL, 4))));
    say("%d", value(set, 1));
    // Somebody else can go on because of it.
    MUST(semctl(set, 1, SETVAL, 1));
    Gate has_it = gate(), end = gate();
    pid_t holder = CHILD(MUST(change(set, 1, -1, SEM_UNDO)); give(has_it); await(end));
    await(has_it);
    pid_t waiter = CHILD(MUST(change(set, 1, -1, 0)));
    say("waits: %d", wait_for_waiting(set, 1, 1));
    give(end);
    say("%s, %s, %d", outcome(holder), outcome(waiter), value(set, 1));
    close_gate(ready);
    close_gate(has_it);
    close_gate(end);
    remove_it(set);
}

ROLE(look) {
    say("in the new program: %d", value(atoi(argv[0]), 0));
    return 0;
}

// What has to be undone stays when a process gets another program.
TEST(undo_and_exec) {
    int set = make(1);
    char number[16];
    snprintf(number, sizeof number, "%d", set);
    say("%s", outcome(CHILD(MUST(change(set, 0, 7, SEM_UNDO)); execl(self, "look", "@look", number, NULL))));
    say("%d", value(set, 0));
    remove_it(set);
}

TEST(keys) {
    key_t key = 0x5eaf00d;
    SHOW(semget(key, 1, 0600));
    int set = MUST(semget(key, 2, IPC_CREAT | IPC_EXCL | 0600));
    SHOW(semget(key, 2, IPC_CREAT | IPC_EXCL | 0600));
    say("%s", outcome(CHILD(CHECK(semget(key, 0, 0) == set); CHECK(semget(key, 2, 0600) == set); SHOW(semget(key, 3, 0600)))));
    remove_it(set);
    SHOW(semget(key, 0, 0));
}
