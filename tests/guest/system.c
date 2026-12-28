// Facts about the machine, and calls that a container is not allowed to make.
// wrong in qemu: names not_allowed
#include "test.h"
#include <sys/random.h>
#include <sys/sysinfo.h>
#include <sys/utsname.h>

#define CALL(name, ...) syscall(SYS_##name __VA_OPT__(,) __VA_ARGS__)
#define IN_CHILD(...) do { pid_t child = fork(); if (child == 0) { __VA_ARGS__; _exit(0); } say("%s", outcome(child)); } while (0)

TEST(names) {
    struct utsname names;
    memset(&names, 'x', sizeof names);
    SHOW(CALL(uname, &names));
    say("%s, domain %s", names.sysname, names.domainname);
    CHECK(strlen(names.nodename) > 0);
    CHECK(names.release[0] >= '5');
    CHECK(names.version[0] == '#');
#ifdef __aarch64__
    CHECK(!strcmp(names.machine, "aarch64"));
#else
    CHECK(!strcmp(names.machine, "x86_64"));
#endif
    // The rest of each field is empty, and nothing is written after the last one.
    CHECK(names.sysname[64] == 0);
    SHOW(CALL(uname, 8));
    char name[65];
    SHOW(gethostname(name, sizeof name));
    CHECK(!strcmp(name, names.nodename));
    SHOW(sethostname("other", 5));
    SHOW(CALL(sethostname, 8, 65));
    SHOW(CALL(setdomainname, "other", 5));
}

TEST(memory_and_uptime) {
    struct sysinfo info;
    memset(&info, 0x55, sizeof info);
    SHOW(sysinfo(&info));
    CHECK(info.uptime > 0);
    CHECK(info.totalram * info.mem_unit >= 1ul << 30);
    CHECK(info.freeram <= info.totalram);
    CHECK(info.procs > 0);
    say("high %lu %lu, unit %u", info.totalhigh, info.freehigh, info.mem_unit);
    SHOW(CALL(sysinfo, 8));
    CHECK(sysconf(_SC_PHYS_PAGES) > 0);
    CHECK(sysconf(_SC_NPROCESSORS_ONLN) > 0);
}

TEST(random) {
    unsigned char bytes[600] = {0};
    SHOW(CALL(getrandom, bytes, 600, 0));
    int zeros = 0;
    for (int i = 0; i < 600; i++) zeros += bytes[i] == 0;
    CHECK(zeros < 30);
    SHOW(CALL(getrandom, bytes, 0, 0));
    SHOW(CALL(getrandom, bytes, 10, GRND_NONBLOCK));
    SHOW(CALL(getrandom, bytes, 10, GRND_RANDOM));
    SHOW(CALL(getrandom, bytes, 10, 4));
    SHOW(CALL(getrandom, bytes, 10, 6));
    SHOW(CALL(getrandom, bytes, 10, 8));
    SHOW(CALL(getrandom, 8, 10, 0));
    char *large = malloc(1 << 20);
    SHOW(CALL(getrandom, large, 1 << 20, 0));
    CHECK(memcmp(large, large + 500000, 1000));
    free(large);
}

// Without the capability, or because of Docker's filter. Nothing here may look at its arguments.
TEST(not_allowed) {
    static const struct { int number; const char *name; } calls[] = {
#define C(name) {SYS_##name, #name}
        C(mount), C(umount2), C(pivot_root), C(vhangup), C(quotactl), C(acct), C(unshare), C(kexec_load), C(init_module),
        C(delete_module), C(clock_settime), C(syslog), C(reboot), C(settimeofday), C(sethostname), C(setdomainname),
        C(add_key), C(request_key), C(keyctl), C(swapon), C(swapoff), C(mbind), C(get_mempolicy), C(set_mempolicy),
        C(migrate_pages), C(move_pages), C(perf_event_open), C(fanotify_init), C(open_by_handle_at), C(setns), C(kcmp),
        C(finit_module), C(bpf),
#undef C
        {282, "userfaultfd"}, {425, "io_uring_setup"}, {426, "io_uring_enter"}, {427, "io_uring_register"},
        {428, "open_tree"}, {429, "move_mount"}, {430, "fsopen"}, {431, "fsconfig"}, {432, "fsmount"}, {433, "fspick"},
        {438, "pidfd_getfd"}, {440, "process_madvise"}, {442, "mount_setattr"}, {443, "quotactl_fd"},
        {450, "set_mempolicy_home_node"},
    };
    for (int i = 0; i < COUNT(calls); i++) {
        int number = calls[i].number;
#ifndef __aarch64__
        if (number == 282) number = 323;
#endif
        const char *zeros = result(syscall(number, 0, 0, 0, 0, 0, 0));
        const char *ones = result(syscall(number, -1, -1, -1, -1, -1, -1));
        say("%s: %s %s", calls[i].name, zeros, ones);
    }
}

TEST(unknown) {
    static const int numbers[] = {244, 259, 300, 423, 457, 461, 500, 1000, 100000, -1};
    for (int i = 0; i < COUNT(numbers); i++) {
#ifndef __aarch64__
        if (numbers[i] < 424) continue; // These numbers have other meanings.
#endif
        say("%d: %s", numbers[i], result(syscall(numbers[i], 0, 0, 0, 0, 0, 0)));
    }
}

TEST(barriers) {
    long commands = CALL(membarrier, 0, 0, 0);
    CHECK(commands > 0 && commands & 1);
    SHOW(CALL(membarrier, 1, 0, 0)); // For all processes
    SHOW(CALL(membarrier, 1 << 3, 0, 0)); // For this one, without saying so before
    SHOW(CALL(membarrier, 1 << 4, 0, 0));
    SHOW(CALL(membarrier, 1 << 3, 0, 0));
    SHOW(CALL(membarrier, 3, 0, 0));
    SHOW(CALL(membarrier, 0, 1, 0));
}
