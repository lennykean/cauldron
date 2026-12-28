// What /proc/sysvipc says about shared memory, semaphores and message queues. `ipcs` reads it.
#include "tools.h"
#include <sys/ipc.h>
#include <sys/msg.h>
#include <sys/sem.h>
#include <sys/shm.h>

enum { KEY = 0x1234, COLUMNS = 16 };

// What a column has that is different in each run
typedef enum { SAME, ID, PROCESS, TIME, USE } What;

// Puts a word in place of a number, so that the columns stay where they are.
static void cover(char *start, char *end, const char *word) {
    memset(start, ' ', end - start);
    memcpy(end - strlen(word), word, strlen(word));
}

static void show_line(char *line, int id, const What *columns) {
    char *at = line;
    for (int column = 0; column < COLUMNS; column++) {
        char *start = at + strspn(at, " ");
        long value = strtol(start, &at, 10);
        if (start == at) break;
        What what = columns[column];
        if (what == ID) cover(start, at, value == id ? "id" : "?");
        if (what == PROCESS && value != 0) cover(start, at, value == getpid() ? "me" : "?");
        if (what == TIME && value != 0) cover(start, at, labs(value - time(NULL)) < 30 ? "now" : "then");
        // How much of the memory has really been used
        if (what == USE) cover(start, at, "-");
    }
    say("%s", line);
}

static void show(const char *path, int id, const What *columns) {
    char *line = strtok((char *)read_file(path), "\n");
    for (bool is_first = true; line; line = strtok(NULL, "\n"), is_first = false) {
        if (is_first) say("%s", line);
        else show_line(line, id, columns);
    }
}

static void show_memory(int id) {
    show("/proc/sysvipc/shm", id, (What[COLUMNS]){[1] = ID, [4] = PROCESS, PROCESS, [11] = TIME, TIME, TIME, USE, USE});
}

static void show_semaphores(int id) {
    show("/proc/sysvipc/sem", id, (What[COLUMNS]){[1] = ID, [8] = TIME, TIME});
}

static void show_queues(int id) {
    show("/proc/sysvipc/msg", id, (What[COLUMNS]){[1] = ID, [5] = PROCESS, PROCESS, [11] = TIME, TIME, TIME});
}

TEST(memory) {
    show_memory(0);
    int id = MUST(shmget(KEY, 5000, IPC_CREAT | 0640));
    show_memory(id);
    char *memory = MUST(shmat(id, NULL, 0));
    memory[0] = 1;
    show_memory(id);
    // It has no key any more, and stays until nobody uses it.
    MUST(shmctl(id, IPC_RMID, NULL));
    show_memory(id);
    MUST(shmdt(memory));
    show_memory(id);
}

TEST(semaphores) {
    show_semaphores(0);
    int id = MUST(semget(KEY, 3, IPC_CREAT | 0600));
    show_semaphores(id);
    MUST(semop(id, &(struct sembuf){.sem_num = 1, .sem_op = 1}, 1));
    show_semaphores(id);
    MUST(semctl(id, 0, IPC_RMID));
    show_semaphores(id);
}

TEST(queues) {
    struct { long type; char text[8]; } message = {1, "hello"};
    show_queues(0);
    int id = MUST(msgget(KEY, IPC_CREAT | 0666));
    show_queues(id);
    MUST(msgsnd(id, &message, 5, 0));
    MUST(msgsnd(id, &message, 8, 0));
    show_queues(id);
    MUST(msgrcv(id, &message, sizeof message.text, 0, 0));
    show_queues(id);
    MUST(msgctl(id, IPC_RMID, NULL));
    show_queues(id);
}

// The order is that of the table, and not that of the keys.
TEST(several) {
    int ids[4];
    for (int i = 0; i < 4; i++) ids[i] = MUST(semget(KEY + 10 - i, i + 1, IPC_CREAT | 0600));
    MUST(semctl(ids[1], 0, IPC_RMID));
    show_semaphores(ids[2]);
    for (int i = 0; i < 4; i++) if (i != 1) MUST(semctl(ids[i], 0, IPC_RMID));
}

TEST(for_everybody) {
    int id = MUST(semget(KEY, 1, IPC_CREAT | 0600));
    say("%s", outcome(CHILD(
        MUST(setgid(1000));
        MUST(setuid(1000));
        show_semaphores(id);
        SHOW(semctl(id, 0, IPC_RMID));
    )));
    MUST(semctl(id, 0, IPC_RMID));
}
