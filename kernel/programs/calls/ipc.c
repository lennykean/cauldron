// System V shared memory, semaphores and message queues: random calls by several users,
// and processes that wait for each other. Both start in a new container, so even the IDs
// have to be the same.
//   ipc [SEED [ROUNDS]]
#include "linux.h"

enum {
    NR_setresuid = 147, NR_setresgid = 149, NR_msgget = 186, NR_msgctl, NR_msgrcv, NR_msgsnd, NR_semget, NR_semctl,
    NR_semtimedop, NR_semop, NR_shmget, NR_shmctl, NR_shmat, NR_shmdt,
};
enum { IPC_CREAT = 01000, IPC_EXCL = 02000, IPC_NOWAIT = 04000 };
enum { IPC_RMID, IPC_SET, IPC_STAT, IPC_INFO, STAT_MSG = 11, INFO_MSG, ANY_MSG, STAT_SHM = 13, INFO_SHM, ANY_SHM };
enum { GETPID = 11, GETVAL, GETALL, GETNCNT, GETZCNT, SETVAL, SETALL, STAT_SEM, INFO_SEM, ANY_SEM };
enum { SEM_UNDO = 010000, MSG_NOERROR = 010000, MSG_EXCEPT = 020000, MSG_COPY = 040000 };
enum { SHM_RDONLY = 010000, SHM_RND = 020000, SHM_REMAP = 040000, SHM_EXEC = 0100000 };

typedef struct {
    i32 key;
    u32 uid, gid, cuid, cgid, mode;
    u16 sequence, padding[3];
    u64 unused[2];
} Rights;
_Static_assert(sizeof(Rights) == 48, "ipc64_perm");
typedef struct { Rights rights; i64 used, changed; u64 count, unused[2]; } Set;
_Static_assert(sizeof(Set) == 88, "semid64_ds");
typedef struct {
    Rights rights;
    i64 sent, received, changed;
    u64 bytes, count, most_bytes;
    i32 last_sender, last_receiver;
    u64 unused[2];
} Queue;
_Static_assert(sizeof(Queue) == 120, "msqid64_ds");
typedef struct {
    Rights rights;
    u64 size;
    i64 attached, detached, changed;
    i32 creator, last;
    u64 uses, unused[2];
} Segment;
_Static_assert(sizeof(Segment) == 112, "shmid64_ds");
typedef struct { u16 number; i16 change, flags; } Operation;
typedef struct { i64 type; char data[9000]; } Message;

/// An address where no program here has any memory.
#define BAD ((void *)0x7ffff000)

static u32 seed;
static u32 next_random(u32 limit) {
    seed = seed * 1103515245 + 12345;
    return (seed >> 16) % limit;
}
#define ONE_OF(...) ({ static const i64 values[] = {__VA_ARGS__}; values[next_random(COUNT(values))]; })

/// Times and process numbers are different in each run.
static const char *when(i64 time) {
    Time now;
    sys(NR_clock_gettime, 0, &now);
    return time == 0 ? "never" : time <= now.sec + 1 && time > now.sec - 60 ? "now" : "at another time";
}

static const char *whose(i64 pid) { return pid == 0 ? "0" : pid == sys(NR_getpid) ? "own" : "other"; }

static const char *rights_text(const Rights *r) {
    static char text[160];
    format(text, sizeof text, "key %x, %u:%u, creator %u:%u, mode %o, sequence %u", r->key, r->uid, r->gid, r->cuid,
        r->cgid, r->mode, r->sequence);
    return text;
}

// --- The pipe to look into shared memory with ------------------------------------------------

static i32 ends[2];

/// Programs in wasm cannot use addresses in shared memory themselves, but calls can.
static void put(i64 address, const char *text) {
    write(ends[1], text, strlen(text) + 1);
    i64 length = read(ends[0], (void *)(size_t)address, strlen(text) + 1);
    if (length < 0) {
        char rest[64];
        say("put: %s", error_name(-length));
        read(ends[0], rest, sizeof rest);
    }
}

static const char *look(i64 address) {
    static char text[4][16];
    static unsigned next;
    char *to = text[next++ % 4];
    i64 length = write(ends[1], (void *)(size_t)address, 15);
    if (length < 0) return error_name(-length);
    read(ends[0], to, 15);
    to[length] = 0;
    return to;
}

// --- Who is calling ------------------------------------------------------------------------------

static u32 user;

/// Changes the user, but keeps the way back.
static void become(u32 other) {
    if (other == user) return;
    if (user != 0) MUST(sys(NR_setresuid, -1, 0, -1));
    MUST(sys(NR_setresgid, -1, other, -1));
    if (other != 0) MUST(sys(NR_setresuid, -1, other, -1));
    user = other;
}

// --- Random calls -----------------------------------------------------------------------------------

/// IDs that were given out, some of which are gone by now.
static i64 ids[3][8];

static i64 some_id(int kind) {
    if (next_random(12) == 0) return ONE_OF(-1, 0, 5, 77, 32768, 0x7fffffff, 0x100000000);
    return ids[kind][next_random(8)];
}

static i64 note(int kind, i64 id) {
    if (id >= 0) ids[kind][next_random(8)] = id;
    return id;
}

static i64 some_flags(void) {
    static const i64 modes[] = {0600, 0600, 0666, 0666, 0644, 0660, 0640, 0400, 0200, 0, 0777, 0606};
    static const i64 more[] = {IPC_CREAT, IPC_CREAT, IPC_CREAT, IPC_CREAT | IPC_EXCL, IPC_EXCL, 0, IPC_NOWAIT};
    return modes[next_random(COUNT(modes))] | more[next_random(COUNT(more))];
}

static void some_rights(Rights *to) {
    to->uid = ONE_OF(0, 1000, 1001, 1000, 0xffffffff);
    to->gid = ONE_OF(0, 1000, 1001, 1000, 0xffffffff);
    to->mode = ONE_OF(0600, 0666, 0644, 0777, 0, 01777, 0xffff0660);
}

static void show_set(const char *call, i64 id, i64 value, const Set *set) {
    say("%s(%lld) = %s: %s; used %s, changed %s, count %llu", call, id, result(value), rights_text(&set->rights),
        when(set->used), when(set->changed), set->count);
}

static void semaphore_call(void) {
    i64 id = some_id(0), number = ONE_OF(0, 0, 1, 1, 2, 3, 4, 9, -1);
    Set set = {0};
    switch (next_random(16)) {
    case 0: case 1: {
        i64 key = ONE_OF(0, 1, 2, 3, 4, 5, -1), count = ONE_OF(1, 1, 2, 3, 5, 0, -1, 32000, 32001), flags = some_flags();
        // Our kernel allows a million in all sets together.
        if (count == 32000 && next_random(30)) count = 100;
        say("semget(%lld, %lld, %llo) = %s", key, count, flags, result(note(0, sys(NR_semget, key, count, flags))));
        break;
    }
    case 2: case 3: case 4: case 5: case 6: {
        Operation list[4];
        i64 count = ONE_OF(1, 1, 1, 2, 2, 3, 4);
        for (int i = 0; i < count; i++) {
            i16 flags = (i16)ONE_OF(IPC_NOWAIT, IPC_NOWAIT, IPC_NOWAIT | SEM_UNDO);
            list[i] = (Operation){(u16)ONE_OF(0, 0, 0, 1, 1, 2, 4, 9), (i16)ONE_OF(1, 1, 2, 5, -1, -1, -2, 0, 0, 32767, -32768), flags};
            say("  %u: %d%s", list[i].number, list[i].change, flags & SEM_UNDO ? ", undo" : "");
        }
        say("semop(%lld) = %s", id, result(sys(NR_semop, id, list, count)));
        break;
    }
    case 7: say("semctl(%lld, %lld, GETVAL) = %s", id, number, result(sys(NR_semctl, id, number, GETVAL))); break;
    case 8: {
        i64 pid = sys(NR_semctl, id, number, GETPID);
        say("semctl(%lld, %lld, GETPID) = %s", id, number, pid < 0 ? result(pid) : whose(pid));
        break;
    }
    case 9: {
        i64 value = ONE_OF(0, 1, 3, 32767, 32768, -1, 0x100000002);
        say("semctl(%lld, %lld, SETVAL, %lld) = %s", id, number, value, result(sys(NR_semctl, id, number, SETVAL, value)));
        break;
    }
    case 10: {
        static u16 values[32000];
        values[0] = values[1] = values[2] = values[3] = values[4] = 7777;
        i64 error = sys(NR_semctl, id, 0, GETALL, next_random(9) ? values : BAD);
        say("semctl(%lld, GETALL) = %s: %u %u %u %u %u", id, result(error), values[0], values[1], values[2], values[3], values[4]);
        break;
    }
    case 11: {
        static u16 values[32000];
        for (int i = 0; i < 5; i++) values[i] = ONE_OF(0, 1, 2, 3, 100, 32767, 32767, 32768);
        i64 error = sys(NR_semctl, id, 0, SETALL, next_random(9) ? values : BAD);
        say("semctl(%lld, SETALL, %u %u %u %u %u) = %s", id, values[0], values[1], values[2], values[3], values[4], result(error));
        break;
    }
    case 12: {
        i64 command = ONE_OF(IPC_STAT, IPC_STAT, STAT_SEM, ANY_SEM), index = command == IPC_STAT ? id : ONE_OF(0, 1, 2, 3, 40000);
        i64 error = sys(NR_semctl, index, number, command, next_random(9) ? &set : BAD);
        show_set(command == IPC_STAT ? "IPC_STAT" : command == STAT_SEM ? "SEM_STAT" : "SEM_STAT_ANY", index, error, &set);
        break;
    }
    case 13:
        some_rights(&set.rights);
        say("IPC_SET(%lld, %d:%d, %o) = %s", id, set.rights.uid, set.rights.gid, set.rights.mode,
            result(sys(NR_semctl, id, number, IPC_SET, next_random(9) ? &set : BAD)));
        break;
    case 14: {
        i64 command = ONE_OF(GETNCNT, GETZCNT, 10, 21, -1, 256, 100);
        say("semctl(%lld, %lld, %lld) = %s", id, number, command, result(sys(NR_semctl, id, number, command, &set)));
        break;
    }
    default:
        if (next_random(2)) say("semctl(%lld, IPC_RMID) = %s", id, result(sys(NR_semctl, id, number, IPC_RMID)));
    }
}

static void show_queue(const char *call, i64 id, i64 value, const Queue *queue) {
    say("%s(%lld) = %s: %s; sent %s by %s, received %s by %s, changed %s; %llu bytes in %llu, most %llu", call, id,
        result(value), rights_text(&queue->rights), when(queue->sent), whose(queue->last_sender), when(queue->received),
        whose(queue->last_receiver), when(queue->changed), queue->bytes, queue->count, queue->most_bytes);
}

static void message_call(void) {
    static Message message;
    i64 id = some_id(1);
    Queue queue = {0};
    switch (next_random(12)) {
    case 0: case 1: {
        i64 key = ONE_OF(0, 1, 2, 3, 4, -5), flags = some_flags();
        say("msgget(%lld, %llo) = %s", key, flags, result(note(1, sys(NR_msgget, key, flags))));
        break;
    }
    case 2: case 3: case 4: case 5: {
        i64 size = ONE_OF(0, 1, 5, 5, 100, 100, 3000, 8192, 8193, -1);
        message.type = ONE_OF(1, 1, 2, 3, 7, 0x7fffffffffffffff, 0, -1);
        message.data[0] = 'a' + (char)next_random(26);
        i64 error = sys(NR_msgsnd, id, next_random(20) ? &message : BAD, size, IPC_NOWAIT);
        say("msgsnd(%lld, %lld %c, %lld) = %s", id, message.type, message.data[0], size, result(error));
        break;
    }
    case 6: case 7: case 8: {
        i64 size = ONE_OF(9000, 9000, 9000, 5, 1, 0, -1), type = ONE_OF(0, 0, 0, 1, 2, -2, -3, -7, 7, 0x7fffffffffffffff, -0x7fffffffffffffff - 1);
        i64 flags = IPC_NOWAIT | ONE_OF(0, 0, 0, MSG_NOERROR, MSG_EXCEPT, MSG_COPY, MSG_COPY | MSG_EXCEPT);
        message.type = 0;
        message.data[0] = '-';
        i64 length = sys(NR_msgrcv, id, next_random(20) ? &message : BAD, size, type, flags);
        say("msgrcv(%lld, %lld, type %lld, %llo) = %s: %lld %c", id, size, type, flags, result(length), message.type, message.data[0]);
        break;
    }
    case 9: {
        i64 command = ONE_OF(IPC_STAT, IPC_STAT, STAT_MSG, ANY_MSG), index = command == IPC_STAT ? id : ONE_OF(0, 1, 2, 3, 40000);
        i64 error = sys(NR_msgctl, index, command, next_random(9) ? &queue : BAD);
        show_queue(command == IPC_STAT ? "IPC_STAT" : command == STAT_MSG ? "MSG_STAT" : "MSG_STAT_ANY", index, error, &queue);
        break;
    }
    case 10:
        some_rights(&queue.rights);
        queue.most_bytes = ONE_OF(16384, 16384, 200, 0, 20000, 0x100000001);
        say("IPC_SET(%lld, %d:%d, %o, %llu) = %s", id, queue.rights.uid, queue.rights.gid, queue.rights.mode, queue.most_bytes,
            result(sys(NR_msgctl, id, IPC_SET, next_random(9) ? &queue : BAD)));
        break;
    default: {
        i64 command = ONE_OF(IPC_RMID, IPC_RMID, 10, 14, -1, 256);
        say("msgctl(%lld, %lld) = %s", id, command, result(sys(NR_msgctl, id, command, &queue)));
    }
    }
}

static void show_segment(const char *call, i64 id, i64 value, const Segment *segment) {
    say("%s(%lld) = %s: %s; size %llu, attached %s, detached %s, changed %s, by %s, last %s, uses %llu", call, id,
        result(value), rights_text(&segment->rights), segment->size, when(segment->attached), when(segment->detached),
        when(segment->changed), whose(segment->creator), whose(segment->last), segment->uses);
}

/// Where segments are attached, or 0.
static i64 places[8];

static void segment_call(void) {
    i64 id = some_id(2);
    u32 place = next_random(8);
    Segment segment = {0};
    switch (next_random(14)) {
    case 0: case 1: {
        i64 key = ONE_OF(0, 1, 2, 3, 4), size = ONE_OF(1, 100, 4096, 4097, 100000, 0, -1), flags = some_flags();
        say("shmget(%lld, %lld, %llo) = %s", key, size, flags, result(note(2, sys(NR_shmget, key, size, flags))));
        break;
    }
    case 2: case 3: case 4: {
        if (places[place]) break;
        i64 address = ONE_OF(0, 0, 0, 0, 0, 1, 4095), flags = ONE_OF(0, 0, 0, 0, SHM_RDONLY, SHM_EXEC, SHM_REMAP, SHM_RND);
        // This would replace the first page of the program on Linux, or fail, depending on its rights.
        if (address && flags == SHM_RND) break;
        i64 result_here = sys(NR_shmat, id, address, flags);
        bool failed = result_here < 0 && result_here > -4096;
        say("shmat(%lld, %lld, %llo) = %s", id, address, flags, failed ? result(result_here) : "an address");
        if (failed) break;
        say("  it has %s", look(result_here));
        places[place] = result_here;
        if (flags == SHM_RDONLY) break;
        char text[8] = {'t', 'e', 'x', 't', ' ', 'a' + (char)next_random(26), 0};
        put(result_here, text);
        break;
    }
    case 5: case 6: case 7:
        if (places[place]) {
            say("still %s, shmdt = %s", look(places[place]), result(sys(NR_shmdt, places[place])));
            places[place] = 0;
        } else if (next_random(6) == 0) {
            say("shmdt = %s", result(sys(NR_shmdt, ONE_OF(0, 4096, 12345, 0xfffff000))));
        }
        break;
    case 8: case 9: {
        i64 command = ONE_OF(IPC_STAT, IPC_STAT, STAT_SHM, ANY_SHM), index = command == IPC_STAT ? id : ONE_OF(0, 1, 2, 3, 40000);
        i64 error = sys(NR_shmctl, index, command, next_random(9) ? &segment : BAD);
        show_segment(command == IPC_STAT ? "IPC_STAT" : command == STAT_SHM ? "SHM_STAT" : "SHM_STAT_ANY", index, error, &segment);
        break;
    }
    case 10:
        some_rights(&segment.rights);
        say("IPC_SET(%lld, %d:%d, %o) = %s", id, segment.rights.uid, segment.rights.gid, segment.rights.mode,
            result(sys(NR_shmctl, id, IPC_SET, next_random(9) ? &segment : BAD)));
        break;
    case 11: {
        i64 command = ONE_OF(11, 12);
        say("%s(%lld) = %s", command == 11 ? "SHM_LOCK" : "SHM_UNLOCK", id, result(sys(NR_shmctl, id, command, 0)));
        break;
    }
    default: {
        i64 command = ONE_OF(IPC_RMID, IPC_RMID, 10, 16, -1, 256);
        say("shmctl(%lld, %lld) = %s", id, command, result(sys(NR_shmctl, id, command, &segment)));
    }
    }
}

/// How many there are of everything, and the limits.
static void show_totals(void) {
    i32 numbers[10] = {0};
    static const char *names[] = {"semctl", "msgctl", "shmctl"};
    for (int kind = 0; kind < 3; kind++) {
        for (int limits = 0; limits < 2; limits++) {
            u64 long_numbers[9] = {0};
            void *to = kind == 2 ? (void *)long_numbers : (void *)numbers;
            memset(numbers, 0, sizeof numbers);
            i64 command = limits ? IPC_INFO : kind == 0 ? INFO_SEM : kind == 1 ? INFO_MSG : INFO_SHM;
            i64 last = kind == 0 ? sys(NR_semctl, 0, 0, command, to) : sys(kind == 1 ? NR_msgctl : NR_shmctl, 0, command, to);
            if (kind < 2) {
                i32 *n = numbers;
                say("%s(%s) = %s: %d %d %d %d %d %d %d %d %d %d", names[kind], limits ? "IPC_INFO" : "INFO", result(last), n[0],
                    n[1], n[2], n[3], n[4], n[5], n[6], kind == 1 ? n[7] & 0xffff : n[7], n[8], n[9]);
            } else {
                // How many pages are in memory depends on what was touched.
                if (!limits) long_numbers[2] = 0;
                u64 *n = long_numbers;
                say("%s(%s) = %s: %llu %llu %llu %llu %llu", names[kind], limits ? "IPC_INFO" : "INFO", result(last),
                    limits ? n[0] : n[0] & 0xffffffff, n[1], n[2], n[3], n[4]);
            }
        }
    }
}

static void random_calls(u32 rounds) {
    for (u32 round = 0; round < rounds; round++) {
        if (next_random(15) == 0) {
            become((u32)ONE_OF(0, 1000, 1001));
            say("-- user %u", user);
        }
        switch (next_random(3)) {
        case 0: semaphore_call(); break;
        case 1: message_call(); break;
        default: segment_call();
        }
        if (round % 1000 == 999) show_totals();
    }
    become(0);
    for (int i = 0; i < 8; i++) if (places[i]) sys(NR_shmdt, places[i]);
    for (int index = 0; index < 100; index++) {
        Set set;
        Queue queue;
        Segment segment;
        i64 id = sys(NR_semctl, index, 0, STAT_SEM, &set);
        if (id >= 0) sys(NR_semctl, id, 0, IPC_RMID);
        id = sys(NR_msgctl, index, STAT_MSG, &queue);
        if (id >= 0) sys(NR_msgctl, id, IPC_RMID);
        id = sys(NR_shmctl, index, STAT_SHM, &segment);
        if (id >= 0) sys(NR_shmctl, id, IPC_RMID);
    }
    show_totals();
}

// --- Order of the checks -------------------------------------------------------------------------

static void errors(void) {
    static Message message = {.type = 1};
    static Operation list[501];
    for (u32 i = 0; i < COUNT(list); i++) list[i] = (Operation){0, 1, 0};
    Time none = {0, 0}, bad = {0, 1000000000}, negative = {-1, 0};
    say("-- errors");
    i64 id = MUST(sys(NR_semget, 0, 1, 0600));
    SHOW(sys(NR_semop, id, list, 0));
    SHOW(sys(NR_semop, id, list, 500));
    SHOW(sys(NR_semop, id, list, 501));
    SHOW(sys(NR_semop, id, BAD, 501));
    SHOW(sys(NR_semop, id, BAD, 1));
    SHOW(sys(NR_semop, -1, BAD, 1));
    SHOW(sys(NR_semop, -1, list, 1));
    SHOW(sys(NR_semop, id, list, 0x100000001));
    SHOW(sys(NR_semtimedop, id, list, 0, BAD));
    SHOW(sys(NR_semtimedop, id, list, 501, BAD));
    SHOW(sys(NR_semtimedop, id, list, 1, &bad));
    SHOW(sys(NR_semtimedop, id, BAD, 1, &bad));
    SHOW(sys(NR_semtimedop, id, list, 1, &negative));
    SHOW(sys(NR_semtimedop, -1, list, 1, &bad));
    list[0] = (Operation){0, 0, 0};
    SHOW(sys(NR_semtimedop, id, list, 1, &none));
    list[0] = (Operation){1, 0, 0};
    SHOW(sys(NR_semtimedop, id, list, 1, &none));
    list[0] = (Operation){0, 32767, 0};
    list[1] = (Operation){0, 1, 0};
    SHOW(sys(NR_semctl, id, 0, SETVAL, 0));
    SHOW(sys(NR_semop, id, list, 2));
    SHOW(sys(NR_semctl, id, 0, GETVAL));
    // What must be undone has limits too.
    list[0] = (Operation){0, -20000, SEM_UNDO};
    list[1] = (Operation){0, 20000, 0};
    SHOW(sys(NR_semctl, id, 0, SETVAL, 20000));
    SHOW(sys(NR_semop, id, list, 2));
    SHOW(sys(NR_semop, id, list, 2));
    SHOW(sys(NR_semctl, id, 0, GETVAL));
    SHOW(sys(NR_semctl, id, 5, SETVAL, 40000));
    SHOW(sys(NR_semctl, id, 5, SETVAL, 1));
    SHOW(sys(NR_semctl, 777, 0, SETVAL, 40000));
    SHOW(sys(NR_semctl, id, 0, IPC_RMID));
    SHOW(sys(NR_semctl, id, 0, IPC_RMID));
    SHOW(sys(NR_semctl, id, 0, IPC_STAT, BAD));
    SHOW(sys(NR_semctl, id, 0, IPC_SET, BAD));
    SHOW(sys(NR_semctl, id, 0, IPC_INFO, BAD));

    id = MUST(sys(NR_msgget, 0, 0600));
    SHOW(sys(NR_msgsnd, id, BAD, 9000, 0));
    SHOW(sys(NR_msgsnd, -1, &message, 1, 0));
    SHOW(sys(NR_msgsnd, 777, BAD, 1, 0));
    SHOW(sys(NR_msgrcv, id, &message, -1, 0, IPC_NOWAIT));
    SHOW(sys(NR_msgrcv, -1, &message, 1, 0, IPC_NOWAIT));
    SHOW(sys(NR_msgrcv, id, &message, 1, 0, MSG_COPY));
    SHOW(sys(NR_msgrcv, id, BAD, 1, 0, MSG_COPY | IPC_NOWAIT));
    // The message is gone, although nobody has it.
    SHOW(sys(NR_msgsnd, id, &message, 5, 0));
    SHOW(sys(NR_msgrcv, id, BAD, 100, 0, IPC_NOWAIT));
    SHOW(sys(NR_msgrcv, id, &message, 100, 0, IPC_NOWAIT));
    SHOW(sys(NR_msgctl, id, IPC_RMID));

    SHOW(sys(NR_shmget, 0, 1ull << 50, 0600));
    SHOW(sys(NR_shmget, 0, -1ull, 0600));
    SHOW(sys(NR_shmget, 0, 0, 0600));
    SHOW(sys(NR_shmget, 99, 0, 0600));
    SHOW(sys(NR_shmat, 777, 0, 0));
    SHOW(sys(NR_shmat, -1, 0, 0));
    SHOW(sys(NR_shmat, 777, 1, 0));
    SHOW(sys(NR_shmctl, -1, IPC_STAT, BAD));
    SHOW(sys(NR_shmctl, 777, IPC_SET, BAD));
    SHOW(sys(NR_shmctl, 777, IPC_RMID));
}

// --- Several processes ------------------------------------------------------------------------------

static const char *number(i64 value) {
    static char text[4][24];
    static unsigned next;
    char *to = text[next++ % 4];
    format(to, 24, "%lld", value);
    return to;
}

/// Changes a semaphore in the set that the parent has passed.
static i64 change(i64 id, u16 which, i16 by, i16 flags) {
    Operation one = {which, by, flags};
    return sys(NR_semop, id, &one, 1);
}

static void wait_until(i64 id, int number, i64 command, i64 count) {
    for (int i = 0; i < 2000 && sys(NR_semctl, id, number, command) != count; i++) sleep_ms(1);
}

/// Waits until a process does nothing for a while, as far as /proc says. It has a call to wait in.
static void wait_until_asleep(i64 pid) {
    char path[32];
    format(path, sizeof path, "/proc/%lld/stat", pid);
    for (int i = 0, asleep = 0; i < 400 && asleep < 4; i++) {
        const char *stat = read_file(path);
        while (*stat && *stat != ')') stat++;
        asleep = starts_with(stat, ") S") ? asleep + 1 : 0;
        sleep_ms(5);
    }
}

/// Makes a call that another process waits for, and says how that one ended. It prints
/// nothing before that, because the other one may be faster.
#define LET_GO(call, pid) ({ i64 changed = (i64)(call); const char *end = outcome(pid); \
    say("%s = %s, and the other one: %s", #call, result(changed), end); })

/// What the other processes do. Those that wait say so when they go on.
static int child(const char *role, i64 id) {
    static Message message;
    if (!strcmp(role, "take-two")) {
        say("%s = %s", role, result(change(id, 0, -2, 0)));
    } else if (!strcmp(role, "take-one")) {
        say("%s = %s", role, result(change(id, 0, -1, 0)));
    } else if (!strcmp(role, "zero")) {
        say("%s = %s", role, result(change(id, 0, 0, 0)));
    } else if (!strcmp(role, "late")) {
        Operation one = {0, -1, 0};
        Time timeout = {0, 50000000};
        i64 before = now_ms(), error = sys(NR_semtimedop, id, &one, 1, &timeout), passed = now_ms() - before;
        say("%s = %s after %s", role, result(error), passed >= 49 && passed < 2000 ? "50 ms" : number(passed));
    } else if (!strcmp(role, "undo")) {
        say("%s = %s", role, result(change(id, 0, 5, SEM_UNDO)));
        say("%s = %s", role, result(change(id, 0, -2, SEM_UNDO)));
        say("%s = %s", role, result(change(id, 1, 7, 0)));
        say("the values are %s and %s", result(sys(NR_semctl, id, 0, GETVAL)), result(sys(NR_semctl, id, 1, GETVAL)));
    } else if (!strcmp(role, "receive")) {
        i64 length = sys(NR_msgrcv, id, &message, 100, 2, 0);
        say("%s = %s: %lld %s", role, result(length), message.type, message.data);
    } else if (!strcmp(role, "send")) {
        message.type = 3;
        say("%s = %s", role, result(sys(NR_msgsnd, id, &message, 200, 0)));
    } else if (!strcmp(role, "attach")) {
        i64 address = MUST(sys(NR_shmat, id, 0, 0));
        Segment segment;
        say("the child sees %s", look(address));
        put(address, "by the child");
        MUST(sys(NR_shmctl, id, IPC_STAT, &segment));
        say("uses %llu, creator %s, last %s", segment.uses, whose(segment.creator), whose(segment.last));
    } else {
        say("unknown role %s", role);
    }
    return 0;
}

static void waiting(void) {
    static Message message = {.type = 1};
    say("-- waiting for semaphores");
    i64 id = MUST(sys(NR_semget, 0, 2, 0600));
    // The one that needs more came first, but the other one can go on earlier.
    i64 two = MUST(run("take-two", number(id)));
    wait_until(id, 0, GETNCNT, 1);
    i64 one = MUST(run("take-one", number(id)));
    wait_until(id, 0, GETNCNT, 2);
    SHOW(sys(NR_semctl, id, 0, GETNCNT));
    SHOW(sys(NR_semctl, id, 0, GETZCNT));
    LET_GO(change(id, 0, 1, 0), one);
    SHOW(sys(NR_semctl, id, 0, GETNCNT));
    LET_GO(change(id, 0, 3, 0), two);
    SHOW(sys(NR_semctl, id, 0, GETVAL));
    i64 zero = MUST(run("zero", number(id)));
    wait_until(id, 0, GETZCNT, 1);
    SHOW(sys(NR_semctl, id, 0, GETZCNT));
    LET_GO(change(id, 0, -1, 0), zero);
    // Setting a value also lets others go on.
    one = MUST(run("take-one", number(id)));
    wait_until(id, 0, GETNCNT, 1);
    LET_GO(sys(NR_semctl, id, 0, SETVAL, 1), one);
    say("%s", outcome(MUST(run("late", number(id)))));
    SHOW(sys(NR_semctl, id, 0, GETNCNT));
    one = MUST(run("take-one", number(id)));
    wait_until(id, 0, GETNCNT, 1);
    LET_GO(sys(NR_semctl, id, 0, IPC_RMID), one);

    say("-- waiting for messages");
    id = MUST(sys(NR_msgget, 0, 0600));
    i64 receiver = MUST(run("receive", number(id)));
    wait_until_asleep(receiver);
    SHOW(sys(NR_msgsnd, id, &message, 10, 0));
    message.type = 2;
    memcpy(message.data, "for it", 7);
    LET_GO(sys(NR_msgsnd, id, &message, 7, 0), receiver);
    Queue queue;
    MUST(sys(NR_msgctl, id, IPC_STAT, &queue));
    say("%llu left, sent by %s, received by %s", queue.count, whose(queue.last_sender), whose(queue.last_receiver));
    queue.most_bytes = 210;
    SHOW(sys(NR_msgctl, id, IPC_SET, &queue));
    message.type = 9;
    SHOW(sys(NR_msgsnd, id, &message, 200, IPC_NOWAIT));
    i64 sender = MUST(run("send", number(id)));
    wait_until_asleep(sender);
    SHOW(sys(NR_msgrcv, id, &message, 8192, 0, 0));
    LET_GO(sys(NR_msgrcv, id, &message, 8192, 0, 0), sender);
    SHOW(sys(NR_msgrcv, id, &message, 8192, 0, 0));
    receiver = MUST(run("receive", number(id)));
    wait_until_asleep(receiver);
    LET_GO(sys(NR_msgctl, id, IPC_RMID), receiver);
}

static void ends_of_processes(void) {
    say("-- what is left of a process");
    i64 id = MUST(sys(NR_semget, 0, 2, 0600));
    say("%s", outcome(MUST(run("undo", number(id)))));
    SHOW(sys(NR_semctl, id, 0, GETVAL));
    SHOW(sys(NR_semctl, id, 1, GETVAL));
    SHOW(change(id, 0, 1, 0));
    say("%s", outcome(MUST(run("undo", number(id)))));
    SHOW(sys(NR_semctl, id, 0, GETVAL));
    SHOW(sys(NR_semctl, id, 0, IPC_RMID));

    Segment segment;
    id = MUST(sys(NR_shmget, 0, 10000, 0600));
    i64 address = MUST(sys(NR_shmat, id, 0, 0));
    put(address, "by the parent");
    say("%s", outcome(MUST(run("attach", number(id)))));
    say("the parent sees %s", look(address));
    MUST(sys(NR_shmctl, id, IPC_STAT, &segment));
    show_segment("IPC_STAT", 0, 0, &segment);
    // It stays until the last one has detached it.
    SHOW(sys(NR_shmctl, id, IPC_RMID));
    MUST(sys(NR_shmctl, id, IPC_STAT, &segment));
    show_segment("IPC_STAT", 0, 0, &segment);
    say("%s", outcome(MUST(run("attach", number(id)))));
    say("the parent sees %s", look(address));
    SHOW(sys(NR_shmdt, address));
    SHOW(sys(NR_shmctl, id, IPC_STAT, &segment));
    SHOW(sys(NR_shmdt, address));
}

int main(int argc, char **argv) {
    MUST(pipe2(ends, 0));
    if (argc > 2 && !(argv[1][0] >= '0' && argv[1][0] <= '9')) return child(argv[1], (i64)parse(argv[2]));
    seed = argc > 1 ? (u32)parse(argv[1]) : 1;
    u32 rounds = argc > 2 ? (u32)parse(argv[2]) : 6000;
    random_calls(rounds);
    errors();
    waiting();
    ends_of_processes();
    show_totals();
    return 0;
}
