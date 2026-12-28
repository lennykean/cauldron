// System V message queues between processes: types, waiting, signals and limits.
#include "tools.h"
#include <sys/ipc.h>
#include <sys/msg.h>

typedef struct { long type; char text[8200]; } Message;

static int make(void) {
    return MUST(msgget(IPC_PRIVATE, 0600));
}

static void remove_it(int queue) {
    MUST(msgctl(queue, IPC_RMID, NULL));
}

static int put(int queue, long type, const char *text, int flags) {
    static Message message;
    message.type = type;
    strcpy(message.text, text);
    return msgsnd(queue, &message, strlen(text) + 1, flags);
}

// The type and the text of the message, or the error
static const char *take(int queue, long type, int flags) {
    static Message message;
    static char text[8300];
    ssize_t length = msgrcv(queue, &message, sizeof message.text, type, flags);
    if (length == -1) return error_name(errno);
    snprintf(text, sizeof text, "%ld %s", message.type, message.text);
    return text;
}

static int count(int queue) {
    struct msqid_ds state;
    return msgctl(queue, IPC_STAT, &state) == -1 ? -1 : (int)state.msg_qnum;
}

TEST(state) {
    struct msqid_ds state;
    int queue = make();
    time_t before = time(NULL);
    SHOW(msgctl(queue, IPC_STAT, &state));
    say("%d messages, at most %d bytes, mode %o, sent %ld, received %ld, changed just now: %d", (int)state.msg_qnum,
        (int)state.msg_qbytes, state.msg_perm.mode, (long)state.msg_stime, (long)state.msg_rtime, labs(state.msg_ctime - before) < 30);
    SHOW(put(queue, 1, "hello", 0));
    MUST(msgctl(queue, IPC_STAT, &state));
    say("%d message, sent by this process: %d, just now: %d", (int)state.msg_qnum, state.msg_lspid == getpid(), labs(state.msg_stime - before) < 30);
    say("%s", take(queue, 0, 0));
    MUST(msgctl(queue, IPC_STAT, &state));
    say("%d messages, received by this process: %d", (int)state.msg_qnum, state.msg_lrpid == getpid());
    state.msg_qbytes = 100;
    state.msg_perm.mode = 0640;
    SHOW(msgctl(queue, IPC_SET, &state));
    MUST(msgctl(queue, IPC_STAT, &state));
    say("at most %d bytes, mode %o", (int)state.msg_qbytes, state.msg_perm.mode);
    remove_it(queue);
    SHOW(msgctl(queue, IPC_STAT, &state));
}

TEST(types) {
    int queue = make();
    for (int i = 0; i < 6; i++) MUST(put(queue, (const long[]){3, 1, 2, 3, 5, 1}[i], (const char *[]){"a", "b", "c", "d", "e", "f"}[i], 0));
    say("the first: %s", take(queue, 0, 0));
    say("type 3: %s", take(queue, 3, 0));
    say("the lowest up to 2: %s", take(queue, -2, 0));
    say("the lowest up to 9: %s", take(queue, -9, 0));
    say("any but type 2: %s", take(queue, 2, MSG_EXCEPT));
    say("type 7: %s", take(queue, 7, IPC_NOWAIT));
    say("%d left: %s", count(queue), take(queue, 0, 0));
    say("%s", take(queue, 0, IPC_NOWAIT));
    SHOW(put(queue, 0, "zero", 0));
    SHOW(put(queue, -1, "less", 0));
    remove_it(queue);
}

TEST(too_long) {
    static Message message = {.type = 1};
    int queue = make();
    MUST(put(queue, 1, "hello", 0));
    SHOW(msgrcv(queue, &message, 3, 0, 0));
    SHOW(msgrcv(queue, &message, 3, 0, MSG_NOERROR));
    say("%.3s, %d left", message.text, count(queue));
    SHOW(msgsnd(queue, &message, 8193, 0));
    SHOW(msgsnd(queue, &message, 8192, 0));
    SHOW(msgsnd(queue, &message, 8192, 0));
    SHOW(msgsnd(queue, &message, 1, IPC_NOWAIT));
    SHOW(msgsnd(queue, &message, 0, IPC_NOWAIT));
    remove_it(queue);
}

TEST(waiting) {
    int queue = make();
    pid_t child = CHILD(say("child: %s", take(queue, 2, 0)));
    sleep_ms(50);
    // This one is not for the child.
    MUST(put(queue, 1, "other", 0));
    sleep_ms(50);
    MUST(put(queue, 2, "yours", 0));
    say("%s, %d left", outcome(child), count(queue));
    take(queue, 0, 0);
    // A queue without room
    static Message message = {.type = 4};
    MUST(msgsnd(queue, &message, 8192, 0));
    MUST(msgsnd(queue, &message, 8000, 0));
    child = CHILD(say("child: %s", result(put(queue, 5, "after there was room................................................................................................................................................................................................", 0))));
    sleep_ms(50);
    say("%d in it", count(queue));
    SHOW(msgrcv(queue, &message, 8192, 0, 0));
    say("%s, %d in it", outcome(child), count(queue));
    child = CHILD(say("child: %s", take(queue, 9, 0)));
    sleep_ms(50);
    remove_it(queue);
    say("%s", outcome(child));
}

static volatile sig_atomic_t signals;
static void count_signal(UNUSED int number) { signals++; }

TEST(signals) {
    int queue = make();
    signals = 0;
    struct sigaction action = {.sa_handler = count_signal, .sa_flags = SA_RESTART}, old;
    MUST(sigaction(SIGUSR1, &action, &old));
    pid_t parent = getpid();
    pid_t child = CHILD(sleep_ms(50); kill(parent, SIGUSR1));
    say("%s", take(queue, 0, 0));
    say("%d signal", signals);
    outcome(child);
    MUST(sigaction(SIGUSR1, &old, NULL));
    remove_it(queue);
}

// Messages arrive in the order in which they were sent, and every one of them once.
TEST(many) {
    enum { SENDERS = 3, EACH = 300 };
    int queue = make(), next[SENDERS] = {0}, wrong = 0;
    pid_t children[SENDERS];
    for (int i = 0; i < SENDERS; i++) {
        children[i] = CHILD(
            for (int j = 0; j < EACH; j++) {
                char text[200];
                snprintf(text, sizeof text, "%d %0*d", j, j % 180 + 1, 0);
                MUST(put(queue, i + 1, text, 0));
            });
    }
    for (int i = 0; i < SENDERS * EACH; i++) {
        long type;
        int number;
        if (sscanf(take(queue, 0, 0), "%ld %d", &type, &number) != 2 || number != next[type - 1]++) wrong++;
    }
    for (int i = 0; i < SENDERS; i++) outcome(children[i]);
    say("wrong: %d, left: %d", wrong, count(queue));
    remove_it(queue);
}

TEST(keys) {
    key_t key = 0x3e55a6e;
    SHOW(msgget(key, 0600));
    int queue = MUST(msgget(key, IPC_CREAT | IPC_EXCL | 0600));
    SHOW(msgget(key, IPC_CREAT | IPC_EXCL | 0600));
    outcome(CHILD(CHECK(msgget(key, 0600) == queue); MUST(put(queue, 1, "from the child", 0))));
    say("%s", take(queue, 0, 0));
    remove_it(queue);
    SHOW(msgget(key, 0));
}
