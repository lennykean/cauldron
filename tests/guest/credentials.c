// Every rule of setuid and its relatives, by trying all of them. See also users.c.
// limit: 60
#include "test.h"
#include <grp.h>
#include <sys/fsuid.h>
#include <sys/prctl.h>

// The calls themselves, because C libraries change all threads and check arguments.
#define CALL(name, ...) syscall(SYS_##name __VA_OPT__(,) __VA_ARGS__)

typedef struct { unsigned real, effective, saved, files; } Ids;

static Ids uids(void) {
    Ids ids = {0};
    MUST(CALL(getresuid, &ids.real, &ids.effective, &ids.saved));
    ids.files = CALL(setfsuid, -1);
    return ids;
}

static Ids gids(void) {
    Ids ids = {0};
    MUST(CALL(getresgid, &ids.real, &ids.effective, &ids.saved));
    ids.files = CALL(setfsgid, -1);
    return ids;
}

// Which of the capabilities that matter here are effective: SETGID, SETUID, CHOWN, KILL.
static const char *powers(void) {
    static char text[8];
    struct { uint32_t version; int pid; } header = {0x20080522, 0};
    struct { uint32_t effective, permitted, inheritable; } data[2] = {0};
    MUST(CALL(capget, &header, data));
    const struct { int bit; char letter; } known[] = {{6, 'g'}, {7, 'u'}, {0, 'c'}, {5, 'k'}};
    int length = 0;
    for (int i = 0; i < COUNT(known); i++) {
        if (data[0].effective >> known[i].bit & 1) text[length++] = known[i].letter;
        else if (data[0].permitted >> known[i].bit & 1) text[length++] = known[i].letter - 'a' + 'A';
        else text[length++] = '-';
    }
    text[length] = 0;
    return text;
}

// Runs something in a process of its own, because there is no way back from most changes.
#define IN_CHILD(...) do { pid_t child = fork(); if (child == 0) { __VA_ARGS__; _exit(0); } outcome(child); } while (0)

static void hash(uint32_t *sum, const char *text) {
    for (; *text; text++) *sum = (*sum ^ (unsigned char)*text) * 16777619;
}

// All results for one start: 81 combinations of who the process is, times all arguments.
// Printing them all would be thousands of lines, so each group becomes a checksum.
// LOUD=1 prints them.
static void report(uint32_t *sum, const char *format, ...) {
    char line[200];
    va_list arguments;
    va_start(arguments, format);
    vsnprintf(line, sizeof line, format, arguments);
    va_end(arguments);
    hash(sum, line);
    if (getenv("LOUD")) say("  %s", line);
}

static const unsigned values[] = {-1, 0, 1, 2, 3};

typedef void Try(uint32_t *sum, const char *from, int a, int b, int c);

static void become(int real, int effective, int saved, int files) {
    MUST(CALL(setresuid, real, effective, saved));
    CALL(setfsuid, files);
}

static void try_all(const char *name, int arguments, Try *attempt) {
    for (int real = 0; real < 3; real++) {
        for (int effective = 0; effective < 3; effective++) {
            uint32_t *sum = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
            *sum = 2166136261;
            int count = 0;
            for (int saved = 0; saved < 3; saved++) {
                for (int a = 0; a < 5; a++)
                    for (int b = 0; b < (arguments > 1 ? 5 : 1); b++)
                        for (int c = 0; c < (arguments > 2 ? 5 : 1); c++) {
                            char from[40];
                            snprintf(from, sizeof from, "%d %d %d", real, effective, saved);
                            IN_CHILD(become(real, effective, saved, effective); attempt(sum, from, values[a], values[b], values[c]));
                            count++;
                        }
            }
            say("%s from %d %d: %d cases, %08x", name, real, effective, count, *sum);
            munmap(sum, 4096);
        }
    }
}

static void show_uids(uint32_t *sum, const char *from, const char *call, long result) {
    int error = errno;
    Ids ids = uids();
    report(sum, "%s: %s = %s, now %u %u %u %u %s", from, call, result == -1 ? error_name(error) : "ok",
           ids.real, ids.effective, ids.saved, ids.files, powers());
}

static void try_setuid(uint32_t *sum, const char *from, int a, UNUSED int b, UNUSED int c) {
    char call[40];
    snprintf(call, sizeof call, "setuid(%d)", a);
    show_uids(sum, from, call, CALL(setuid, a));
}

static void try_setreuid(uint32_t *sum, const char *from, int a, int b, UNUSED int c) {
    char call[40];
    snprintf(call, sizeof call, "setreuid(%d, %d)", a, b);
    show_uids(sum, from, call, CALL(setreuid, a, b));
}

static void try_setresuid(uint32_t *sum, const char *from, int a, int b, int c) {
    char call[60];
    snprintf(call, sizeof call, "setresuid(%d, %d, %d)", a, b, c);
    show_uids(sum, from, call, CALL(setresuid, a, b, c));
}

static void try_setfsuid(uint32_t *sum, const char *from, int a, UNUSED int b, UNUSED int c) {
    char call[40];
    snprintf(call, sizeof call, "setfsuid(%d)", a);
    long before = CALL(setfsuid, a);
    report(sum, "returned %ld", before);
    show_uids(sum, from, call, 0);
}

TEST(setuid) { try_all("setuid", 1, try_setuid); }
TEST(setreuid) { try_all("setreuid", 2, try_setreuid); }
TEST(setresuid) { try_all("setresuid", 3, try_setresuid); }
TEST(setfsuid) { try_all("setfsuid", 1, try_setfsuid); }

// The same for groups. A process with the capability can do everything, so these are
// tried as another user.
static void try_groups(const char *name, int which) {
    for (int real = 0; real < 3; real++) {
        for (int effective = 0; effective < 3; effective++) {
            uint32_t *sum = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
            *sum = 2166136261;
            for (int is_root = 0; is_root < 2; is_root++)
                for (int saved = 0; saved < 3; saved++)
                    for (int a = 0; a < 5; a++)
                        for (int b = 0; b < (which == 1 || which == 2 ? 5 : 1); b++)
                            for (int c = 0; c < (which == 2 ? 5 : 1); c++)
                                IN_CHILD(
                                    MUST(CALL(setresgid, real, effective, saved));
                                    if (!is_root) MUST(CALL(setresuid, 5, 5, 5));
                                    int x = values[a], y = values[b], z = values[c];
                                    long result = which == 0 ? CALL(setgid, x)
                                        : which == 1 ? CALL(setregid, x, y)
                                        : which == 2 ? CALL(setresgid, x, y, z)
                                        : CALL(setfsgid, x);
                                    int error = errno;
                                    Ids ids = gids();
                                    report(sum, "%d: %d %d %d: %s(%d, %d, %d) = %s, now %u %u %u %u %s", is_root, real, effective,
                                           saved, name, x, y, z, result == -1 ? error_name(error) : "ok", ids.real,
                                           ids.effective, ids.saved, ids.files, powers()));
            say("%s from %d %d: %08x", name, real, effective, *sum);
            munmap(sum, 4096);
        }
    }
}

TEST(setgid) { try_groups("setgid", 0); }
TEST(setregid) { try_groups("setregid", 1); }
TEST(setresgid) { try_groups("setresgid", 2); }
TEST(setfsgid) { try_groups("setfsgid", 3); }

TEST(giving_up) {
    IN_CHILD(
        SHOW(CALL(setuid, 1000));
        say("%s", powers());
        SHOW(CALL(setuid, 0));
        SHOW(CALL(setuid, 1000));
        SHOW(CALL(setgid, 0));
        SHOW(CALL(setgid, 1)));
    IN_CHILD(
        SHOW(CALL(setresuid, 1000, 1000, 0));
        say("%s", powers());
        SHOW(CALL(setresuid, -1, 0, -1));
        say("%s", powers()));
    IN_CHILD(
        SHOW(prctl(PR_SET_KEEPCAPS, 1, 0, 0, 0));
        SHOW(CALL(setuid, 1000));
        say("%s", powers());
        SHOW(prctl(PR_GET_KEEPCAPS, 0, 0, 0, 0)));
}

static void show_groups(void) {
    unsigned groups[100];
    int count = CALL(getgroups, 100, groups);
    char text[1000] = "";
    for (int i = 0; i < count && i < 40; i++) sprintf(text + strlen(text), " %u", groups[i]);
    say("%d groups:%s", count, text);
}

TEST(groups) {
    IN_CHILD(
        unsigned list[] = {30, 10, 20, 10, 5};
        SHOW(CALL(setgroups, 5, list));
        show_groups();
        unsigned few[2];
        SHOW(CALL(getgroups, 0, 0));
        SHOW(CALL(getgroups, 2, few));
        SHOW(CALL(getgroups, -1, few));
        SHOW(CALL(getgroups, 5, 8));
        SHOW(CALL(setgroups, 65537, list));
        SHOW(CALL(setgroups, -1, list));
        SHOW(CALL(setgroups, 2, 8));
        list[1] = -1;
        SHOW(CALL(setgroups, 3, list));
        show_groups();
        SHOW(CALL(setgroups, 0, 0));
        show_groups());
    IN_CHILD(
        unsigned list[] = {7, 8};
        SHOW(CALL(setgroups, 2, list));
        SHOW(CALL(setgroups, 65536, 0));
        SHOW(CALL(setresuid, 1, 1, 1));
        SHOW(CALL(setgroups, 2, list));
        SHOW(CALL(setgroups, 0, 0));
        SHOW(CALL(setgroups, 65537, list));
        show_groups());
    IN_CHILD(
        unsigned list[32];
        for (int i = 0; i < 32; i++) list[i] = 1000 - i;
        SHOW(CALL(setgroups, 32, list));
        show_groups());
}

TEST(errors) {
    unsigned id;
    SHOW(CALL(getresuid, 8, &id, &id));
    SHOW(CALL(getresuid, &id, 8, &id));
    SHOW(CALL(getresgid, &id, &id, 8));
    SHOW(CALL(setuid, -1));
    SHOW(CALL(setgid, -1));
    SHOW(CALL(setreuid, -1, -1));
    SHOW(CALL(setregid, -1, -1));
    // Only the lower half of a register counts.
    IN_CHILD(
        SHOW(CALL(setuid, 0x700000005L));
        SHOW(CALL(getuid));
        SHOW(CALL(geteuid));
        SHOW(CALL(getgid));
        SHOW(CALL(getegid)));
}

TEST(across_exec) {
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        MUST(CALL(setresuid, 1, 2, 3));
        MUST(CALL(setfsuid, 1));
        execl(self, "credentials", "@show", "after 1 2 3 1", NULL);
        _exit(9);
    }
    say("%s", outcome(child));
    child = fork();
    if (child == 0) {
        MUST(CALL(setresuid, 0, 1, 1));
        execl(self, "credentials", "@show", "after 0 1 1", NULL);
        _exit(9);
    }
    say("%s", outcome(child));
    child = fork();
    if (child == 0) {
        MUST(CALL(setresuid, 1, 0, 1));
        execl(self, "credentials", "@show", "after 1 0 1", NULL);
        _exit(9);
    }
    say("%s", outcome(child));
    child = fork();
    if (child == 0) {
        MUST(CALL(setresuid, 1, 1, 0));
        execl(self, "credentials", "@show", "after 1 1 0", NULL);
        _exit(9);
    }
    say("%s", outcome(child));
}

ROLE(show) {
    Ids ids = uids();
    say("%s: %u %u %u %u %s", argv[0], ids.real, ids.effective, ids.saved, ids.files, powers());
    return 0;
}
