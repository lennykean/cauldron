// Helpers for the programs about users, groups and capabilities.
#pragma once
#include "tools.h"
#include <grp.h>
#include <linux/capability.h>
#include <pwd.h>
#include <sys/auxv.h>
#include <sys/prctl.h>

// Does something in a child process, because nobody can become root again.
#define IN_CHILD(...) do { \
    const char *how = outcome(CHILD(__VA_ARGS__)); \
    if (strcmp(how, "exit 0")) say("%s", how); \
} while (0)

// Real, effective and saved.
UNUSED static void show_ids(void) {
    uid_t user[3];
    gid_t group[3];
    MUST(getresuid(&user[0], &user[1], &user[2]));
    MUST(getresgid(&group[0], &group[1], &group[2]));
    say("user %d %d %d, group %d %d %d", user[0], user[1], user[2], group[0], group[1], group[2]);
}

UNUSED static const char *groups(void) {
    static char text[1024];
    gid_t list[100];
    int count = MUST(getgroups(COUNT(list), list)), length = 0;
    for (int i = 0; i < count; i++) length += sprintf(text + length, "%s%d", i ? " " : "", list[i]);
    return count > 0 ? text : "none";
}

// Becomes somebody else for good, in the order that su, gosu and su-exec use.
UNUSED static void become(uid_t user, gid_t group, gid_t another) {
    MUST(setgroups(another != 0, &another));
    MUST(setgid(group));
    MUST(setuid(user));
}

// The program itself, as another file with other rights.
UNUSED static void copy_program(const char *to, uid_t user, gid_t group, mode_t mode) {
    static char piece[65536];
    int from = MUST(open(self, O_RDONLY | O_CLOEXEC));
    int into = MUST(open(to, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0755));
    for (ssize_t got; (got = read(from, piece, sizeof piece)) > 0;) MUST(write(into, piece, got));
    close(from);
    close(into);
    MUST(chown(to, user, group));
    MUST(chmod(to, mode));
}

typedef struct { uint64_t effective, permitted, inheritable; } Capabilities;

UNUSED static Capabilities capabilities(void) {
    struct __user_cap_header_struct header = {_LINUX_CAPABILITY_VERSION_3, 0};
    struct __user_cap_data_struct data[2] = {0};
    MUST(syscall(SYS_capget, &header, data));
    return (Capabilities){
        data[0].effective | (uint64_t)data[1].effective << 32,
        data[0].permitted | (uint64_t)data[1].permitted << 32,
        data[0].inheritable | (uint64_t)data[1].inheritable << 32,
    };
}

UNUSED static int set_capabilities(Capabilities to) {
    struct __user_cap_header_struct header = {_LINUX_CAPABILITY_VERSION_3, 0};
    struct __user_cap_data_struct data[2] = {
        {to.effective, to.permitted, to.inheritable},
        {to.effective >> 32, to.permitted >> 32, to.inheritable >> 32},
    };
    return syscall(SYS_capset, &header, data);
}

UNUSED static void show_capabilities(void) {
    Capabilities now = capabilities();
    say("effective %" PRIx64 ", permitted %" PRIx64 ", inheritable %" PRIx64, now.effective, now.permitted, now.inheritable);
}
