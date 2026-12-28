// Capabilities: what a container's administrator may do, and how to give it up.
#include "test.h"
#include <sys/prctl.h>

#define CALL(name, ...) syscall(SYS_##name __VA_OPT__(,) __VA_ARGS__)
#define IN_CHILD(...) do { pid_t child = fork(); if (child == 0) { __VA_ARGS__; _exit(0); } outcome(child); } while (0)

typedef struct { uint32_t version; int pid; } Header;
typedef struct { uint32_t effective, permitted, inheritable; } Data;

enum { V1 = 0x19980330, V2 = 0x20071026, V3 = 0x20080522 };
enum { CHOWN = 0, DAC_OVERRIDE = 1, SETGID = 6, SETUID = 7, SETPCAP = 8, NET_ADMIN = 12, SYS_ADMIN = 21 };

static uint64_t join(uint32_t low, uint32_t high) { return low | (uint64_t)high << 32; }

static void show(const char *when) {
    Header header = {V3, 0};
    Data data[2] = {0};
    MUST(CALL(capget, &header, data));
    uint64_t bounding = 0, ambient = 0;
    for (int i = 0; i < 64; i++) {
        if (prctl(PR_CAPBSET_READ, i, 0, 0, 0) == 1) bounding |= 1ull << i;
        if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_IS_SET, i, 0, 0) == 1) ambient |= 1ull << i;
    }
    say("%s: effective %010llx, permitted %010llx, inheritable %010llx, bounding %010llx, ambient %010llx, bits %d", when,
        (unsigned long long)join(data[0].effective, data[1].effective),
        (unsigned long long)join(data[0].permitted, data[1].permitted),
        (unsigned long long)join(data[0].inheritable, data[1].inheritable), (unsigned long long)bounding,
        (unsigned long long)ambient, prctl(PR_GET_SECUREBITS, 0, 0, 0, 0));
}

static long set(uint64_t effective, uint64_t permitted, uint64_t inheritable) {
    Header header = {V3, 0};
    Data data[2] = {
        {(uint32_t)effective, (uint32_t)permitted, (uint32_t)inheritable},
        {(uint32_t)(effective >> 32), (uint32_t)(permitted >> 32), (uint32_t)(inheritable >> 32)},
    };
    return CALL(capset, &header, data);
}

static const uint64_t ALL = 0xa80425fb;

TEST(at_the_start) {
    show("start");
}

TEST(versions) {
    Data data[2];
    Header header = {0, 0};
    SHOW(CALL(capget, &header, NULL));
    say("%#x", header.version);
    header = (Header){0, 0};
    SHOW(CALL(capget, &header, data));
    say("%#x", header.version);
    header = (Header){V1, 0};
    memset(data, 0x55, sizeof data);
    SHOW(CALL(capget, &header, data));
    say("%x %x %x %x", data[0].effective, data[0].permitted, data[0].inheritable, data[1].effective);
    header = (Header){V2, 0};
    SHOW(CALL(capget, &header, data));
    say("%x %x", data[0].effective, data[1].effective);
    header = (Header){V3, getpid()};
    SHOW(CALL(capget, &header, data));
    say("%x %x", data[0].effective, data[1].effective);
    header = (Header){V3, 99999999};
    SHOW(CALL(capget, &header, data));
    header = (Header){V3, -1};
    SHOW(CALL(capget, &header, data));
    header = (Header){V3, 0};
    SHOW(CALL(capget, &header, 8));
    SHOW(CALL(capget, 8, data));
    SHOW(CALL(capget, 8, NULL));
    SHOW(CALL(capget, &header, NULL));
    header = (Header){V3, 1};
    SHOW(CALL(capget, &header, data) == 0);
}

TEST(changing) {
    IN_CHILD(
        SHOW(set(ALL, ALL, 0));
        SHOW(set(ALL | 1ull << SYS_ADMIN, ALL, 0));
        SHOW(set(ALL, ALL | 1ull << SYS_ADMIN, 0));
        SHOW(set(0, ALL, 0));
        show("nothing effective");
        SHOW(set(1 << CHOWN, ALL, 1 << CHOWN));
        show("one inheritable");
        SHOW(set(0, ALL, 1 << NET_ADMIN));
        SHOW(set(0, 1 << CHOWN, 0));
        show("one permitted");
        SHOW(set(0, ALL, 0));
        SHOW(set(1 << CHOWN, 1 << CHOWN, 1 << CHOWN | 1 << SETUID));
        SHOW(set(1 << CHOWN, 1 << CHOWN, 1 << CHOWN));
        show("less"));
    Data data[2] = {{0}};
    Header header = {V3, 1};
    if (getpid() != 1) SHOW(CALL(capset, &header, data));
    header = (Header){V3, 0};
    SHOW(CALL(capset, &header, 8));
    header = (Header){1, 0};
    SHOW(CALL(capset, &header, data));
    say("%#x", header.version);
    IN_CHILD(
        Data old[2] = {{0}};
        Header first = (Header){V1, getpid()};
        SHOW(CALL(capset, &first, old));
        show("version 1"));
}

TEST(what_they_allow) {
    IN_CHILD(
        MUST(set(ALL & ~(1ull << SETUID), ALL, 0));
        SHOW(CALL(setuid, 5));
        SHOW(CALL(setgid, 5));
        MUST(set(ALL & ~(1ull << SETGID), ALL, 0));
        SHOW(CALL(setgid, 6));
        SHOW(CALL(setgroups, 0, 0));
        SHOW(CALL(setuid, 5));
        show("another user"));
    write_file("theirs", "text");
    MUST(chmod("theirs", 0600));
    MUST(chown("theirs", 5, 5));
    IN_CHILD(
        SHOW(open("theirs", O_RDONLY));
        MUST(set(ALL & ~(1ull << DAC_OVERRIDE), ALL, 0));
        SHOW(open("theirs", O_RDONLY));
        SHOW(chmod("theirs", 0644));
        SHOW(open("theirs", O_RDONLY));
        SHOW(chown("theirs", 6, 6));
        MUST(set(0, ALL, 0));
        SHOW(chown("theirs", 7, 7));
        SHOW(chmod("theirs", 0600));
        SHOW(kill(getppid(), 0)));
    MUST(unlink("theirs"));
}

TEST(bounding) {
    IN_CHILD(
        SHOW(prctl(PR_CAPBSET_READ, CHOWN, 0, 0, 0));
        SHOW(prctl(PR_CAPBSET_READ, SYS_ADMIN, 0, 0, 0));
        SHOW(prctl(PR_CAPBSET_READ, 40, 0, 0, 0));
        SHOW(prctl(PR_CAPBSET_READ, 41, 0, 0, 0));
        SHOW(prctl(PR_CAPBSET_READ, -1, 0, 0, 0));
        SHOW(prctl(PR_CAPBSET_DROP, CHOWN, 0, 0, 0));
        SHOW(prctl(PR_CAPBSET_DROP, 41, 0, 0, 0));
        show("dropped");
        MUST(set(ALL & ~(1ull << SETPCAP), ALL, 0));
        SHOW(prctl(PR_CAPBSET_DROP, SETUID, 0, 0, 0));
        SHOW(prctl(PR_CAPBSET_DROP, 41, 0, 0, 0)));
}

TEST(ambient) {
    IN_CHILD(
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CHOWN, 0, 0));
        MUST(set(ALL, ALL, 1 << CHOWN | 1 << SETUID));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CHOWN, 0, 0));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, SETUID, 0, 0));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, SYS_ADMIN, 0, 0));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, 41, 0, 0));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CHOWN, 1, 0));
        SHOW(prctl(PR_CAP_AMBIENT, 9, CHOWN, 0, 0));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 1, 0, 0));
        show("raised");
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_LOWER, SETUID, 0, 0));
        show("lowered");
        MUST(set(ALL, ALL, 0));
        show("no longer inheritable"));
    IN_CHILD(
        MUST(set(ALL, ALL, 1 << CHOWN));
        MUST(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CHOWN, 0, 0));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0));
        show("cleared"));
}

TEST(secure_bits) {
    IN_CHILD(
        SHOW(prctl(PR_SET_SECUREBITS, 1, 0, 0, 0));
        SHOW(prctl(PR_SET_SECUREBITS, 1 << 1 | 1, 0, 0, 0));
        SHOW(prctl(PR_SET_SECUREBITS, 0, 0, 0, 0));
        SHOW(prctl(PR_SET_SECUREBITS, 1 << 12, 0, 0, 0));
        SHOW(prctl(PR_SET_SECUREBITS, 1 << 1 | 1 | 1 << 2, 0, 0, 0));
        show("no fixup");
        SHOW(CALL(setresuid, 5, 5, 5));
        show("another user");
        SHOW(prctl(PR_SET_SECUREBITS, 3, 0, 0, 0)));
    IN_CHILD(
        SHOW(prctl(PR_SET_KEEPCAPS, 2, 0, 0, 0));
        SHOW(prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0));
        SHOW(prctl(PR_GET_SECUREBITS, 0, 0, 0, 0));
        SHOW(prctl(PR_SET_SECUREBITS, 1 << 5, 0, 0, 0));
        SHOW(prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0)));
    IN_CHILD(
        MUST(set(ALL & ~(1ull << SETPCAP), ALL, 0));
        SHOW(prctl(PR_SET_SECUREBITS, 1, 0, 0, 0)));
    IN_CHILD(
        SHOW(prctl(PR_SET_SECUREBITS, 1 << 6, 0, 0, 0));
        MUST(set(ALL, ALL, 1));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CHOWN, 0, 0)));
}

ROLE(show) {
    show(argv[0]);
    return 0;
}

#define EXEC(title, ...) do { \
    pid_t child = fork(); \
    if (child == 0) { __VA_ARGS__; execl(self, "capabilities", "@show", title, NULL); _exit(9); } \
    say("%s", outcome(child)); } while (0)

TEST(across_exec) {
    EXEC("root", (void)0);
    EXEC("root with less", set(1, 1, 0));
    EXEC("root with an inheritable one", set(ALL, ALL, 1));
    EXEC("root with a smaller bounding set", prctl(PR_CAPBSET_DROP, CHOWN, 0, 0, 0));
    EXEC("another user", setresuid(5, 5, 5));
    EXEC("another user who kept them", prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0); setresuid(5, 5, 5));
    EXEC("another user with ambient ones",
         prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0); CALL(setresuid, 5, 5, 5); set(ALL, ALL, 3);
         prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CHOWN, 0, 0));
    EXEC("no root", prctl(PR_SET_SECUREBITS, 1, 0, 0, 0));
}

TEST(set_user_id_programs) {
    // A copy of this program, because the original may be on a read-only file system.
    char command[300];
    snprintf(command, sizeof command, "cp %s copy", self);
    MUST(system(command));
    MUST(chown("copy", 7, 8));
    MUST(chmod("copy", 06755));
    pid_t child = fork();
    if (child == 0) {
        MUST(CALL(setresuid, 5, 5, 5));
        execl("./copy", "copy", "@ids", NULL);
        _exit(9);
    }
    say("%s", outcome(child));
    child = fork();
    if (child == 0) {
        MUST(CALL(setresuid, 5, 5, 5));
        MUST(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
        execl("./copy", "copy", "@ids", NULL);
        _exit(9);
    }
    say("%s", outcome(child));
    MUST(chown("copy", 0, 0));
    MUST(chmod("copy", 04755));
    child = fork();
    if (child == 0) {
        MUST(CALL(setresuid, 5, 5, 5));
        execl("./copy", "copy", "@ids", NULL);
        _exit(9);
    }
    say("%s", outcome(child));
    MUST(unlink("copy"));
}

#include <sys/auxv.h>
ROLE(ids) {
    unsigned id[6];
    CALL(getresuid, id, id + 1, id + 2);
    CALL(getresgid, id + 3, id + 4, id + 5);
    say("%u %u %u, %u %u %u, secure %lu", id[0], id[1], id[2], id[3], id[4], id[5], getauxval(AT_SECURE));
    show("now");
    return 0;
}
