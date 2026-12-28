// System V shared memory. Postgres uses it to find out whether another server still works
// with the same data: it asks how many processes have attached a segment.
#include "tools.h"
#include <sys/ipc.h>
#include <sys/shm.h>

enum { SIZE = 5000 };

// The address is different in each run.
#define SHOW_AT(call) ({ \
    char *attached = (call); \
    say("%s: %s", #call, attached == (char *)-1 ? error_name(errno) : "attached"); \
    attached; })

static int make(void) {
    return MUST(shmget(IPC_PRIVATE, SIZE, IPC_CREAT | 0600));
}

static void remove_it(int id) {
    MUST(shmctl(id, IPC_RMID, NULL));
}

// How often it is attached
static int count(int id) {
    struct shmid_ds state;
    return shmctl(id, IPC_STAT, &state) == -1 ? -1 : (int)state.shm_nattch;
}

TEST(attach) {
    int id = make();
    char *memory = SHOW_AT(shmat(id, NULL, 0));
    say("at the start of a page: %d", (uintptr_t)memory % 4096 == 0);
    int zero = 0;
    for (int i = 0; i < SIZE; i++) zero += memory[i] == 0;
    say("%d zero", zero);
    strcpy(memory + 4990, "end");
    SHOW(shmdt(memory));
    // The contents stay without any process.
    memory = MUST(shmat(id, NULL, 0));
    say("%s", memory + 4990);
    SHOW(shmdt(memory));
    SHOW(shmctl(id, IPC_RMID, NULL));
    SHOW(shmctl(id, IPC_RMID, NULL));
    SHOW_AT(shmat(id, NULL, 0));
}

TEST(state) {
    struct shmid_ds state;
    int id = make();
    time_t before = time(NULL);
    SHOW(shmctl(id, IPC_STAT, &state));
    say("size %zu, mode %o, user %d, group %d, made by this process: %d", (size_t)state.shm_segsz,
        state.shm_perm.mode, (int)state.shm_perm.uid, (int)state.shm_perm.gid, state.shm_cpid == getpid());
    say("attached %d, last used by %d, at %ld, taken off at %ld", (int)state.shm_nattch, (int)state.shm_lpid,
        (long)state.shm_atime, (long)state.shm_dtime);
    char *memory = MUST(shmat(id, NULL, 0));
    MUST(shmctl(id, IPC_STAT, &state));
    say("attached %d, by this process: %d, just now: %d", (int)state.shm_nattch, state.shm_lpid == getpid(),
        labs(state.shm_atime - before) < 30);
    MUST(shmdt(memory));
    MUST(shmctl(id, IPC_STAT, &state));
    say("attached %d, taken off just now: %d", (int)state.shm_nattch, labs(state.shm_dtime - before) < 30);
    state.shm_perm.mode = 0640;
    state.shm_perm.uid = 1000;
    SHOW(shmctl(id, IPC_SET, &state));
    MUST(shmctl(id, IPC_STAT, &state));
    say("mode %o, user %d, made by user %d", state.shm_perm.mode, (int)state.shm_perm.uid, (int)state.shm_perm.cuid);
    remove_it(id);
}

TEST(attach_twice) {
    int id = make();
    char *first = MUST(shmat(id, NULL, 0)), *second = SHOW_AT(shmat(id, NULL, SHM_RDONLY));
    say("different addresses: %d, attached %d", first != second, count(id));
    strcpy(first, "hello");
    say("%s", second);
    SHOW(shmdt(first));
    say("%s, attached %d", second, count(id));
    SHOW(shmdt(first));
    SHOW(shmdt(second));
    remove_it(id);
}

TEST(errors) {
    int id = make();
    char *memory = MUST(shmat(id, NULL, 0));
    SHOW(shmget(IPC_PRIVATE, 0, IPC_CREAT | 0600));
    SHOW_AT(shmat(12345678, NULL, 0));
    SHOW_AT(shmat(id, memory + 1, 0));
    // The addresses are taken already.
    SHOW_AT(shmat(id, memory, 0));
    SHOW(shmdt(memory + 4096));
    SHOW(shmdt(&id));
    SHOW(shmctl(id, 12345, NULL));
    shmdt(memory);
    remove_it(id);
}

TEST(keys) {
    write_file("file", "");
    key_t key = MUST(ftok("file", 'a'));
    say("the same key again: %d, another letter: %d", ftok("file", 'a') == key, ftok("file", 'b') == key);
    SHOW(ftok("none", 'a'));
    SHOW(shmget(key, SIZE, 0));
    int id = MUST(shmget(key, SIZE, IPC_CREAT | 0600));
    say("found: %d", shmget(key, SIZE, 0) == id);
    say("not made again: %d", shmget(key, SIZE, IPC_CREAT | 0600) == id);
    SHOW(shmget(key, SIZE, IPC_CREAT | IPC_EXCL | 0600));
    say("smaller is fine: %d", shmget(key, 100, 0) == id);
    SHOW(shmget(key, SIZE + 1, 0));
    remove_it(id);
    SHOW(shmget(key, SIZE, 0));
    // Each private one is new.
    int first = make(), second = make();
    say("different: %d", first != second);
    remove_it(first);
    remove_it(second);
    unlink("file");
}

TEST(removed_while_attached) {
    struct shmid_ds state;
    key_t key = 0x1234;
    int id = MUST(shmget(key, SIZE, IPC_CREAT | 0600));
    char *memory = MUST(shmat(id, NULL, 0));
    SHOW(shmctl(id, IPC_RMID, NULL));
    strcpy(memory, "still works");
    say("%s", memory);
    MUST(shmctl(id, IPC_STAT, &state));
    say("attached %d, mode %o", (int)state.shm_nattch, state.shm_perm.mode);
    // The key is free, but the number still works.
    SHOW(shmget(key, SIZE, 0));
    char *again = SHOW_AT(shmat(id, NULL, 0));
    say("%s", again);
    shmdt(again);
    SHOW(shmdt(memory));
    SHOW(shmctl(id, IPC_STAT, &state));
}

TEST(with_a_child) {
    int id = make();
    char *memory = MUST(shmat(id, NULL, 0));
    Gate to_child = gate(), to_parent = gate();
    pid_t child = CHILD(
        strcpy(memory, "from the child");
        give(to_parent);
        await(to_child);
        MUST(shmdt(memory));
        give(to_parent);
        await(to_child));
    await(to_parent);
    say("%s, attached %d", memory, count(id));
    give(to_child);
    await(to_parent);
    say("attached %d", count(id));
    give(to_child);
    say("%s", outcome(child));
    // The end of a process takes it off too.
    child = CHILD(give(to_parent); pause());
    await(to_parent);
    say("attached %d", count(id));
    kill(child, SIGKILL);
    say("%s", outcome(child));
    say("attached %d", count(id));
    close_gate(to_child);
    close_gate(to_parent);
    shmdt(memory);
    remove_it(id);
}

ROLE(attach) {
    int id = MUST(shmget(atoi(argv[0]), 0, 0));
    say("after exec: attached %d", count(id));
    char *memory = MUST(shmat(id, NULL, 0));
    say("%s", memory);
    strcpy(memory, "goodbye");
    return 0;
}

TEST(after_exec) {
    int id = MUST(shmget(4711, SIZE, IPC_CREAT | 0600));
    char *memory = MUST(shmat(id, NULL, 0));
    strcpy(memory, "hello");
    say("%s", outcome(CHILD(execl(self, self, "@attach", "4711", NULL))));
    say("%s, attached %d", memory, count(id));
    shmdt(memory);
    remove_it(id);
}

TEST(permissions) {
    int closed = make(), open = MUST(shmget(IPC_PRIVATE, SIZE, IPC_CREAT | 0644));
    say("%s", outcome(CHILD(
        MUST(setgid(1000));
        MUST(setuid(1000));
        SHOW_AT(shmat(closed, NULL, SHM_RDONLY));
        SHOW(count(closed));
        SHOW_AT(shmat(open, NULL, 0));
        SHOW_AT(shmat(open, NULL, SHM_RDONLY));
        SHOW(count(open));
        SHOW(shmctl(open, IPC_RMID, NULL)))));
    remove_it(closed);
    remove_it(open);
}
