// Programs with capabilities of their own. `setcap` gives them, for example so that a server may use port 80
// without being root. Every kind of program is started by every kind of user.
#include "users.h"
#include <linux/securebits.h>
#include <sys/xattr.h>

#define BIT(capability) (1ULL << (capability))
#define SOME (BIT(CAP_KILL) | BIT(CAP_CHOWN))

static const struct {
    const char *name;
    bool has_any, is_effective;
    uint64_t permitted, inheritable;
    mode_t mode;
} programs[] = {
    {"nothing", .mode = 0755},
    {"permitted", true, false, SOME, 0, 0755},
    {"permitted and effective", true, true, SOME, 0, 0755},
    {"inheritable", true, false, 0, SOME, 0755},
    {"inheritable and effective", true, true, 0, SOME, 0755},
    {"none, but effective", true, true, 0, 0, 0755},
    {"more than the container has", true, false, SOME | BIT(CAP_SYS_ADMIN), 0, 0755},
    {"more than the container has, and effective", true, true, SOME | BIT(CAP_SYS_ADMIN), 0, 0755},
    {"set-user-ID", .mode = 04755},
    {"set-user-ID and permitted", true, false, SOME, 0, 04755},
    {"set-user-ID, permitted and effective", true, true, SOME, 0, 04755},
    {"set-group-ID, permitted and effective", true, true, SOME, 0, 02755},
};

static void set_file_capabilities(const char *path, bool is_effective, uint64_t permitted, uint64_t inheritable) {
    struct vfs_cap_data rights = {
        .magic_etc = VFS_CAP_REVISION_2 | (is_effective ? VFS_CAP_FLAGS_EFFECTIVE : 0),
        .data = {{permitted, inheritable}, {permitted >> 32, inheritable >> 32}},
    };
    MUST(setxattr(path, "security.capability", &rights, sizeof rights, 0));
}

// --- Who starts them -----------------------------------------------------------------------

static void set_inheritable(uint64_t set) {
    Capabilities now = capabilities();
    now.inheritable = set;
    MUST(set_capabilities(now));
}

static void be_root(void) {}
static void be_user(void) { become(1000, 1000, 0); }
static void inherit(void) { set_inheritable(SOME); }

static void inherit_as_user(void) {
    inherit();
    be_user();
}

// The capabilities that every program gets, as Docker's `--user` with `--cap-add` would like it.
static void be_ambient(void) {
    inherit();
    MUST(prctl(PR_SET_KEEPCAPS, 1));
    be_user();
    MUST(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CAP_KILL, 0, 0));
}

static void lose_one(void) { MUST(prctl(PR_CAPBSET_DROP, CAP_KILL)); }

static void lose_one_as_user(void) {
    lose_one();
    be_user();
}

static void want_nothing_new(void) {
    be_user();
    MUST(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
}

static void be_plain_root(void) { MUST(prctl(PR_SET_SECUREBITS, SECBIT_NOROOT)); }
static void be_effective_user(void) { MUST(seteuid(1000)); }

static const struct { const char *name; void (*become)(void); } users[] = {
    {"root", be_root},
    {"user", be_user},
    {"root with inheritable ones", inherit},
    {"user with inheritable ones", inherit_as_user},
    {"user with an ambient one", be_ambient},
    {"root without one of them", lose_one},
    {"user without one of them", lose_one_as_user},
    {"user without new privileges", want_nothing_new},
    {"root without a special role", be_plain_root},
    {"root as somebody else", be_effective_user},
};

ROLE(who) {
    Capabilities now = capabilities();
    uint64_t ambient = 0;
    for (int i = 0; i <= CAP_LAST_CAP; i++) {
        if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_IS_SET, i, 0, 0) == 1) ambient |= BIT(i);
    }
    say("  %s: user %d %d, group %d %d, effective %" PRIx64 ", permitted %" PRIx64 ", inheritable %" PRIx64 ", ambient %" PRIx64 ", secure %lu",
        argv[0], getuid(), geteuid(), getgid(), getegid(), now.effective, now.permitted, now.inheritable, ambient, getauxval(AT_SECURE));
    return 0;
}

TEST(all_combinations) {
    for (int i = 0; i < COUNT(programs); i++) {
        copy_program("tool", 0, 7, programs[i].mode);
        if (programs[i].has_any) set_file_capabilities("tool", programs[i].is_effective, programs[i].permitted, programs[i].inheritable);
        say("%s", programs[i].name);
        for (int j = 0; j < COUNT(users); j++) {
            IN_CHILD(
                users[j].become();
                execl("./tool", "tool", "@who", users[j].name, NULL);
                say("  %s: %s", users[j].name, error_name(errno));
            );
        }
        unlink("tool");
    }
}

// A script runs with the rights of its interpreter, not with its own.
TEST(scripts) {
    write_file("script", "#!./tool @who\n");
    MUST(chmod("script", 0755));
    copy_program("tool", 0, 0, 0755);
    set_file_capabilities("script", true, SOME, 0);
    IN_CHILD(be_user(); execl("./script", "script", NULL););
    set_file_capabilities("tool", true, SOME, 0);
    IN_CHILD(be_user(); execl("./script", "script", NULL););
    unlink("script");
    unlink("tool");
}

// Whoever changes the program takes them away.
TEST(changes) {
    char value[64];
    copy_program("tool", 0, 0, 0755);
    set_file_capabilities("tool", true, SOME, 0);
    SHOW(chmod("tool", 0700));
    SHOW(rename("tool", "other"));
    SHOW(getxattr("other", "security.capability", value, sizeof value));
    SHOW(chown("other", 1000, -1));
    SHOW(getxattr("other", "security.capability", value, sizeof value));
    set_file_capabilities("other", true, SOME, 0);
    int fd = MUST(open("other", O_WRONLY));
    SHOW(getxattr("other", "security.capability", value, sizeof value));
    MUST(write(fd, "", 0));
    SHOW(getxattr("other", "security.capability", value, sizeof value));
    MUST(write(fd, "x", 1));
    SHOW(getxattr("other", "security.capability", value, sizeof value));
    set_file_capabilities("other", true, SOME, 0);
    SHOW(ftruncate(fd, size_of("other")));
    SHOW(getxattr("other", "security.capability", value, sizeof value));
    set_file_capabilities("other", true, SOME, 0);
    SHOW(truncate("other", size_of("other")));
    SHOW(getxattr("other", "security.capability", value, sizeof value));
    close(fd);
    unlink("other");
}
