// docker: --cpuset-cpus=0-3
// Limits, priorities, scheduling, `prctl` and other things that processes set about
// themselves: random calls, for the administrator and for others.
#include "linux.h"

enum {
    NR_ioprio_set = 30, NR_ioprio_get = 31, NR_personality = 92, NR_sched_setparam = 118,
    NR_sched_setscheduler = 119, NR_sched_getscheduler = 120, NR_sched_getparam = 121,
    NR_sched_setaffinity = 122, NR_sched_getaffinity = 123, NR_sched_yield = 124,
    NR_sched_get_priority_max = 125, NR_sched_get_priority_min = 126, NR_sched_rr_get_interval = 127,
    NR_setpriority = 140, NR_getpriority = 141, NR_setresuid = 147, NR_times = 153, NR_setpgid = 154, NR_uname = 160,
    NR_getrlimit = 163, NR_setrlimit = 164, NR_getrusage = 165, NR_getcpu = 168, NR_getppid = 173,
    NR_sysinfo = 179, NR_prlimit64 = 261, NR_sched_setattr = 274, NR_sched_getattr = 275, NR_seccomp = 277,
    NR_getrandom = 278,
};

static u32 seed;
static u32 next_random(u32 limit) {
    seed = seed * 1103515245 + 12345;
    return (seed >> 16) % limit;
}
#define ONE_OF(...) ({ static const i64 values[] = {__VA_ARGS__}; values[next_random(COUNT(values))]; })

typedef struct { u64 soft, hard; } Limit;

/// Without a limit for addresses, V8 would reserve more than there are. So ours is what fits, and
/// here it counts as none.
static u64 soft_of(const Limit *limit) {
    const u64 ALL_ADDRESSES = 0xC0000000;
    return limit->soft == ALL_ADDRESSES ? -1 : limit->soft;
}
typedef struct {
    u32 size, policy;
    u64 flags;
    i32 nice;
    u32 priority;
    u64 runtime, deadline, period;
    u32 least, most;
    u64 more[4];
} Attributes;

/// A process that others look at and change. It is one of three: the caller, the
/// parent, which belongs to the administrator, or one that does not exist.
static i64 some_process(void) {
    switch (next_random(6)) {
    case 0: return sys(NR_getppid);
    case 1: return sys(NR_getpid);
    case 2: return ONE_OF(-1, 77777);
    default: return 0;
    }
}

/// Process numbers depend on what ran before.
static const char *process_name(i64 pid) {
    return pid == 0 ? "0" : pid == -1 ? "-1" : pid == 77777 ? "nobody" : pid == sys(NR_getpid) ? "own" : "parent";
}

static void show_scheduling(i64 pid) {
    Attributes a = {0};
    i32 priority = -1;
    u64 processors = 0;
    i64 error = sys(NR_sched_getattr, pid, &a, 48, 0);
    i64 size = sys(NR_sched_getaffinity, pid, 8, &processors);
    say("  %s: attr %s size %d policy %d flags %llx nice %d priority %d; scheduler %s, param %s %d, nice %s, affinity %s %llx, io %s",
        process_name(pid), result(error), a.size, a.policy, a.flags, a.nice, a.priority,
        result(sys(NR_sched_getscheduler, pid)), result(sys(NR_sched_getparam, pid, &priority)), priority,
        result(sys(NR_getpriority, 0, pid)), result(size), processors, result(sys(NR_ioprio_get, 1, pid)));
}

static void scheduling_call(void) {
    i64 pid = some_process();
    const char *name = process_name(pid);
    switch (next_random(7)) {
    case 0: {
        i32 priority = ONE_OF(0, 0, 1, 50, 99, 100, -1);
        i64 policy = ONE_OF(0, 0, 1, 2, 3, 4, 5, 6, 7, 0x40000000, 0x40000003, -1);
        say("sched_setscheduler(%s, %lld, %d) = %s", name, policy, priority, result(sys(NR_sched_setscheduler, pid, policy, &priority)));
        break;
    }
    case 1: {
        i32 priority = ONE_OF(0, 1, 100);
        say("sched_setparam(%s, %d) = %s", name, priority, result(sys(NR_sched_setparam, pid, &priority)));
        break;
    }
    case 2: case 3: {
        Attributes a = {
            .size = ONE_OF(0, 48, 48, 56, 56, 64, 20, 5000), .policy = ONE_OF(0, 0, 0, 3, 3, 5, 1, 2, 4, 6, 7, -1),
            .flags = ONE_OF(0, 0, 0, 1, 8, 16, 24, 0x20, 0x80), .nice = ONE_OF(0, 5, 10, 19, -5, 30, -30),
            .priority = ONE_OF(0, 0, 0, 1), .most = 1024,
        };
        if (a.policy == 6) a.runtime = 1000000, a.deadline = a.period = 10000000;
        if (next_random(10) == 0) a.more[0] = 1;
        i64 value = sys(NR_sched_setattr, pid, &a, ONE_OF(0, 0, 0, 0, 0, 1));
        say("sched_setattr(%s, size %d policy %d flags %llx nice %d priority %d) = %s", name, a.size, a.policy, a.flags, a.nice,
            a.priority, result(value));
        break;
    }
    case 4: {
        u64 set[2] = {ONE_OF(1, 2, 3, 6, 8, 15, 0, 16, 255), 0};
        i64 size = ONE_OF(8, 8, 4, 1, 16, 0);
        say("sched_setaffinity(%s, %lld, %llx) = %s", name, size, set[0], result(sys(NR_sched_setaffinity, pid, size, set)));
        break;
    }
    case 5: {
        i64 which = ONE_OF(0, 0, 0, 1, 2, 3, -1), nice = ONE_OF(-30, -5, 0, 0, 3, 5, 10, 19, 40);
        if (which == 2) pid = ONE_OF(1000, 5555), name = "user";
        say("setpriority(%lld, %s, %lld) = %s", which, name, nice, result(sys(NR_setpriority, which, pid, nice)));
        break;
    }
    default: {
        i64 which = ONE_OF(1, 1, 1, 2, 3, 0, 4), priority = ONE_OF(0, 3, 0x2000, 0x2004, 0x4000, 0x4007, 0x6000, 0x6007, 0x8000, 0x4008);
        if (which == 3) pid = ONE_OF(1000, 5555), name = "user";
        say("ioprio_set(%lld, %s, %llx) = %s", which, name, priority, result(sys(NR_ioprio_set, which, pid, priority)));
    }
    }
    show_scheduling(0);
}

static void limit_call(void) {
    // Not the limit for signals, because it depends on the machine.
    static const u64 values[] = {0, 1, 1024, 4096, 1 << 20, (1 << 20) + 1, 8 << 20, 1ull << 40, -1ull, 524288};
    u32 which = ONE_OF(0, 1, 2, 3, 4, 5, 6, 7, 7, 7, 8, 9, 10, 12, 13, 13, 14, 15, 16, -1);
    Limit new = {values[next_random(COUNT(values))], values[next_random(COUNT(values))]}, old = {7, 7};
    if (next_random(2) && new.soft > new.hard) new = (Limit){new.hard, new.soft};
    if (next_random(3) == 0) new.hard = -1ull;
    if (which == 0 && new.soft < 1024) new.soft = 1024; // Seconds of processor time.
    i64 pid = some_process(), value;
    switch (next_random(4)) {
    case 0:
        value = sys(NR_getrlimit, which, &old);
        say("getrlimit(%d) = %s, %lld %lld", which, result(value), soft_of(&old), old.hard);
        break;
    case 1:
        value = sys(NR_setrlimit, which, &new);
        say("setrlimit(%d, %lld %lld) = %s", which, new.soft, new.hard, result(value));
        break;
    default: {
        bool changes = next_random(3);
        value = sys(NR_prlimit64, pid, which, changes ? &new : 0, &old);
        say("prlimit(%s, %d, %lld %lld%s) = %s, %lld %lld", process_name(pid), which, new.soft, new.hard, changes ? "" : " unused",
            result(value), soft_of(&old), old.hard);
    }
    }
}

static void prctl_call(void) {
    i64 what = ONE_OF(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 19, 20, 21, 22, 23, 25, 26, 27, 29, 30, 31, 32,
        33, 34, 35, 36, 37, 39, 40, 41, 42, 43, 44, 45, 46, 48, 49, 57, 58, 59, 60, 61, 64, 65, 66, 67, 68, 69, 99, -1);
    i64 a = ONE_OF(0, 1, 2, 3, 15, 64, 65, -1, 1000), b = ONE_OF(0, 0, 0, 0, 1);
    static char text[32];
    memset(text, 0, sizeof text);
    // The emulator keeps the address that this returns.
    if (what == 40) return;
    // Keys for signed pointers, which only some processors have.
    if (what == 54 || what == 60 || what == 61) return;
    // A size that only programs need which save and restore others.
    if (what == 35 && a == 15) return;
    i32 number = 77;
    // These are about the processor's own features or about memory, and depend on the machine.
    if (what == 5 || what == 6 || (what >= 50 && what <= 56) || what == 0x47) return;
    if (what == 15) memcpy(text, "a name that is too long", 24), a = PTR(text);
    if (what == 16) a = PTR(text);
    if (what == 2 || what == 37 || what == 19 || what == 9 || what == 11 || what == 25 || what == 40) a = PTR(&number);
    if (what == 22 || what == 43 || what == 44) a = ONE_OF(0, 1, 2, 3), b = 0;
    if (what == 22 && a == 1) a = 0; // It would have no way back.
    i64 value = sys(NR_prctl, what, a, b, 0, 0);
    if (!strcmp(text, "exe")) memcpy(text, "settings", 9);
    say("prctl(%lld, %s, %lld) = %s, %d '%s'", what, a > 100000 ? "address" : result(a), b, result(value), number, text);
}

static void other_call(void) {
    static u8 bytes[300];
    switch (next_random(4)) {
    case 0: {
        i64 wanted = ONE_OF(0, 8, 0x20000, 0x20008, 0xffffffff, 0x40000, 1, -1, 0x100000000);
        say("personality(%llx) = %s", wanted, result(sys(NR_personality, wanted)));
        break;
    }
    case 1: {
        memset(bytes, 0, sizeof bytes);
        i64 flags = ONE_OF(0, 0, 1, 2, 3, 4, 5, 6, 7, 8), size = ONE_OF(0, 1, 200, 256, 300);
        i64 value = sys(NR_getrandom, bytes, size, flags);
        u32 used = 0;
        for (u32 i = 0; i < sizeof bytes; i++) if (bytes[i]) used = i + 1;
        say("getrandom(%lld, %llx) = %s, %s", size, flags, result(value), used > 180 ? "many" : used > 1 ? "some" : "few");
        break;
    }
    case 2: {
        i64 who = ONE_OF(0, 1, -1, 2, -2);
        u64 usage[18];
        say("getrusage(%lld) = %s", who, result(sys(NR_getrusage, who, usage)));
        break;
    }
    default: {
        i64 policy = ONE_OF(-1, 0, 1, 2, 3, 4, 5, 6, 7);
        say("priorities of %lld: %s to %s", policy, result(sys(NR_sched_get_priority_min, policy)),
            result(sys(NR_sched_get_priority_max, policy)));
    }
    }
}

static void random_calls(u32 with) {
    seed = with;
    if (with % 3 == 1) MUST(sys(NR_setresuid, 1000, 1000, 1000));
    if (with % 3 == 2) MUST(sys(NR_setresuid, 0, 1000, 0));
    say("-- %d as user %s", with, with % 3 == 1 ? "1000" : with % 3 == 2 ? "0 and 1000" : "0");
    for (int i = 0; i < 25; i++) {
        switch (next_random(6)) {
        case 0: case 1: case 2: scheduling_call(); break;
        case 3: limit_call(); break;
        case 4: prctl_call(); break;
        default: other_call();
        }
    }
}

static void show_name(void) {
    char name[16];
    sys(NR_prctl, 16, name);
    i64 slack = sys(NR_prctl, 30), dumpable = sys(NR_prctl, 3), reaper = 0, signal = 0;
    i32 number = 0;
    sys(NR_prctl, 37, &number), reaper = number;
    sys(NR_prctl, 2, &number), signal = number;
    Limit files;
    sys(NR_getrlimit, 7, &files);
    // On Linux, the program is started as /proc/self/exe.
    if (!strcmp(name, "exe")) memcpy(name, "settings", 9);
    say("name '%s' slack %lld dumpable %lld reaper %lld signal %lld files %lld %lld personality %s", name, slack, dumpable,
        reaper, signal, files.soft, files.hard, result(sys(NR_personality, 0xffffffff)));
    show_scheduling(0);
}

int main(int argc, char **argv) {
    if (argc > 2 && !strcmp(argv[1], "random")) {
        random_calls(parse(argv[2]));
        return 0;
    }
    if (argc > 2 && !strcmp(argv[1], "family")) {
        // The parent of the one above, which can change it.
        MUST(sys(NR_setpgid, 0, 0));
        outcome(MUST(run("random", argv[2])));
        show_scheduling(0);
        return 0;
    }
    if (argc > 2 && !strcmp(argv[1], "show")) {
        show_name();
        return 0;
    }
    if (argc > 2 && !strcmp(argv[1], "inherit")) {
        // What a child and its program get.
        Limit files = {100, 200};
        sys(NR_prctl, 15, "renamed"), sys(NR_prctl, 29, 1234), sys(NR_prctl, 4, 0), sys(NR_prctl, 36, 1), sys(NR_prctl, 1, 9);
        sys(NR_setrlimit, 7, &files), sys(NR_personality, 0x20000);
        i32 zero = 0;
        u64 processors = 6;
        sys(NR_sched_setscheduler, 0, parse(argv[2]) ? 0x40000003 : 3, &zero), sys(NR_setpriority, 0, 0, 7);
        sys(NR_sched_setaffinity, 0, 8, &processors), sys(NR_ioprio_set, 1, 0, 0x4005);
        show_name();
        say("%s", outcome(MUST(run("show", ""))));
        return 0;
    }
    char names[6][65];
    MUST(sys(NR_uname, names));
    say("%s %s %s", names[0], starts_with(names[2], "6.8.0") ? "6.8.0" : names[2], names[5]);
    show_name();
    say("%s", outcome(MUST(run("inherit", "0"))));
    say("%s", outcome(MUST(run("inherit", "1"))));
    u32 first = argc > 1 ? (u32)parse(argv[1]) : 1, count = argc > 2 ? (u32)parse(argv[2]) : 100;
    char number[16];
    for (u32 i = 0; i < count; i++) {
        format(number, sizeof number, "%d", first + i);
        outcome(MUST(run("family", number)));
    }
    return 0;
}
