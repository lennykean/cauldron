// Users, groups and capabilities: many random calls in a row, and what programs get
// that somebody else starts.
#include "linux.h"

enum {
    NR_capget = 90, NR_capset = 91, NR_setregid = 143, NR_setreuid = 145, NR_setresuid = 147,
    NR_getresuid = 148, NR_setresgid = 149, NR_getresgid = 150, NR_setfsuid = 151, NR_setfsgid = 152,
    NR_getgroups = 158,
};
enum {
    PR_GET_DUMPABLE = 3, PR_SET_DUMPABLE = 4, PR_GET_KEEPCAPS = 7, PR_SET_KEEPCAPS = 8, PR_CAPBSET_READ = 23,
    PR_CAPBSET_DROP = 24, PR_GET_SECUREBITS = 27, PR_SET_SECUREBITS = 28, PR_SET_NO_NEW_PRIVS = 38,
    PR_GET_NO_NEW_PRIVS = 39, PR_CAP_AMBIENT = 47,
};

typedef struct { u32 version; i32 pid; } CapHeader;
typedef struct { u32 effective, permitted, inheritable; } CapHalf;
static CapHeader current_version = {0x20080522, 0};

static u32 seed;
static u32 next_random(u32 limit) {
    seed = seed * 1103515245 + 12345;
    return (seed >> 16) % limit;
}

/// Everything about the user, in one line.
static void state(char *to, size_t size) {
    u32 user[3], group[3], groups[40];
    sys(NR_getresuid, &user[0], &user[1], &user[2]);
    sys(NR_getresgid, &group[0], &group[1], &group[2]);
    i64 fsuid = sys(NR_setfsuid, -1), fsgid = sys(NR_setfsgid, -1);
    CapHalf half[2];
    sys(NR_capget, &current_version, half);
    u64 ambient = 0, bounding = 0;
    for (int i = 0; i < 41; i++) {
        if (sys(NR_prctl, PR_CAP_AMBIENT, 1, i, 0, 0) == 1) ambient |= 1ull << i;
        if (sys(NR_prctl, PR_CAPBSET_READ, i) == 1) bounding |= 1ull << i;
    }
    i64 count = sys(NR_getgroups, 40, groups);
    size_t at = format(to, size, "u %d %d %d %ld g %d %d %d %ld e %x p %x i %x b %lx a %lx s %ld nnp %ld d %ld [",
        user[0], user[1], user[2], fsuid, group[0], group[1], group[2], fsgid, half[0].effective, half[0].permitted,
        half[0].inheritable, bounding, ambient, sys(NR_prctl, PR_GET_SECUREBITS), sys(NR_prctl, PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0),
        sys(NR_prctl, PR_GET_DUMPABLE));
    for (i64 i = 0; i < count; i++) at += format(to + at, size - at, " %d", groups[i]);
    format(to + at, size - at, " ]");
}

static void show_state(const char *what) {
    static char text[1024];
    state(text, sizeof text);
    say("%s: %s", what, text);
}

static u32 some_id(void) {
    static const u32 ids[] = {0, 0, 1000, 1000, 2000, 3000, -1u};
    return ids[next_random(COUNT(ids))];
}

static u32 some_capabilities(void) {
    static const u32 sets[] = {0, 0xa80425fb, 0xffffffff, 0xc0, 0x1c0, 0x3, 0x80, 0x100, 0xa80425fb & ~0x20};
    return sets[next_random(COUNT(sets))];
}

/// One random call. Returns its result, and what it was.
static i64 random_call(char *name, size_t size) {
    u32 a = some_id(), b = some_id(), c = some_id();
#define CALL1(number, a) (format(name, size, "%s(%d)", &#number[3], a), sys(number, (i64)(i32)(a)))
#define CALL2(number, a, b) (format(name, size, "%s(%d, %d)", &#number[3], a, b), sys(number, (i64)(i32)(a), (i64)(i32)(b)))
#define CALL3(number, a, b, c) \
    (format(name, size, "%s(%d, %d, %d)", &#number[3], a, b, c), sys(number, (i64)(i32)(a), (i64)(i32)(b), (i64)(i32)(c)))
    switch (next_random(20)) {
    case 0: return CALL1(NR_setuid, a);
    case 1: return CALL1(NR_setgid, a);
    case 2: return CALL2(NR_setreuid, a, b);
    case 3: return CALL2(NR_setregid, a, b);
    case 4: case 5: return CALL3(NR_setresuid, a, b, c);
    case 6: return CALL3(NR_setresgid, a, b, c);
    case 7: case 8: return CALL1(NR_setfsuid, a);
    case 9: return CALL1(NR_setfsgid, a);
    case 10: {
        u32 groups[3] = {a, b, c}, count = next_random(4);
        for (u32 i = 0; i < 3; i++) if (groups[i] == -1u && next_random(4)) groups[i] = 5;
        format(name, size, "setgroups(%d: %d %d %d)", count, groups[0], groups[1], groups[2]);
        return sys(NR_setgroups, count, groups);
    }
    case 11: case 12: case 13: {
        CapHalf half[2] = {{some_capabilities(), some_capabilities(), some_capabilities()}, {0, 0, 0}};
        // Mostly something that makes sense.
        if (next_random(3)) half[0].permitted &= 0xa80425fb, half[0].effective &= half[0].permitted;
        format(name, size, "capset(%x %x %x)", half[0].effective, half[0].permitted, half[0].inheritable);
        return sys(NR_capset, &current_version, half);
    }
    case 14: return CALL2(NR_prctl, PR_SET_KEEPCAPS, next_random(2));
    case 15: {
        // Without the locks most of the time, because nothing can be undone after them.
        u32 bits = next_random(256) & (next_random(4) ? 0x55 : 0xff);
        return CALL2(NR_prctl, PR_SET_SECUREBITS, bits);
    }
    case 16: return next_random(3) ? CALL2(NR_prctl, PR_SET_DUMPABLE, 1) : CALL2(NR_prctl, PR_CAPBSET_DROP, next_random(42));
    case 17: case 18: return next_random(4)
        ? CALL3(NR_prctl, PR_CAP_AMBIENT, 2, next_random(10)) : CALL3(NR_prctl, PR_CAP_AMBIENT, 3, next_random(10));
    default: return next_random(3) ? CALL2(NR_prctl, PR_GET_KEEPCAPS, 0) : CALL3(NR_prctl, PR_CAP_AMBIENT, 4, 0);
    }
}

/// Random calls, and then a program that shows what it got.
static void random_calls(u32 with, bool has_program) {
    static char before[1024], after[1024], name[128];
    seed = with;
    state(before, sizeof before);
    for (int i = 0; i < 25; i++) {
        i64 value = random_call(name, sizeof name);
        state(after, sizeof after);
        bool is_same = !strcmp(before, after);
        say("%s = %s%s%s", name, result(value), is_same ? "" : ": ", is_same ? "" : after);
        memcpy(before, after, sizeof before);
    }
    if (has_program && next_random(4) == 0) {
        say("prctl(PR_SET_NO_NEW_PRIVS) = %s", result(sys(NR_prctl, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)));
    }
    if (has_program) {
        i64 pid = run("show", "");
        if (pid < 0) say("execve: %s", error_name(-pid));
        say("%s", pid < 0 ? "exit 127" : outcome(pid));
    }
}

int main(int argc, char **argv) {
    if (argc > 2 && !strcmp(argv[1], "show")) {
        show_state("program");
        return 0;
    }
    if (argc > 2 && !strcmp(argv[1], "random")) {
        random_calls(parse(argv[2]), false);
        return 0;
    }
    if (argc > 2 && !strcmp(argv[1], "program")) {
        random_calls(parse(argv[2]), true);
        return 0;
    }
    // Where the random numbers begin, and how often: `node test/calls.mjs users,100,500`.
    u32 first = argc > 1 ? (u32)parse(argv[1]) : 1, count = argc > 2 ? (u32)parse(argv[2]) : 60;
    // An image can put its administrator into groups.
    MUST(sys(NR_setgroups, 0, 0));
    show_state("first");
    char number[16];
    for (u32 i = 0; i < count; i++) {
        format(number, sizeof number, "%d", first + i);
        say("-- %s", number);
        outcome(MUST(run("random", number)));
    }
    static const u32 modes[] = {0755, 04755, 02755, 06755, 02745, 0711, 04711};
    static const u32 owners[] = {0, 1000, 2000};
    for (u32 i = 0; i < count * 3 / 2; i++) {
        u32 mode = modes[i % COUNT(modes)], owner = owners[i / COUNT(modes) % COUNT(owners)];
        MUST(sys(NR_fchownat, AT_FDCWD, "/bin/users", owner, owner, 0));
        MUST(chmod("/bin/users", mode));
        format(number, sizeof number, "%d", first + i + 1000000);
        say("-- %s with mode %o, owner %d", number, mode, owner);
        outcome(MUST(run("program", number)));
    }
    return 0;
}
