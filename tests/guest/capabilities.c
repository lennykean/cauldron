// Capabilities: what the root of a container still may do, and how programs keep or give up a part of it.
// wrong in qemu: blocked_by_docker
#include "users.h"
#include <arpa/inet.h>
#include <linux/securebits.h>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/mount.h>
#include <sys/ptrace.h>
#include <sys/xattr.h>

#define BIT(capability) (1ULL << (capability))

static uint64_t bounding(void) {
    uint64_t set = 0;
    for (int i = 0; i < 64; i++) if (prctl(PR_CAPBSET_READ, i) == 1) set |= BIT(i);
    return set;
}

// The capabilities that Docker gives to a container.
TEST(at_the_start) {
    show_capabilities();
    say("bounding set %" PRIx64, bounding());
    static const struct { int number; const char *name; } known[] = {
        {CAP_CHOWN, "chown"}, {CAP_DAC_OVERRIDE, "dac_override"}, {CAP_KILL, "kill"}, {CAP_SETUID, "setuid"},
        {CAP_NET_BIND_SERVICE, "net_bind_service"}, {CAP_NET_ADMIN, "net_admin"}, {CAP_NET_RAW, "net_raw"},
        {CAP_SYS_CHROOT, "sys_chroot"}, {CAP_SYS_PTRACE, "sys_ptrace"}, {CAP_SYS_ADMIN, "sys_admin"},
        {CAP_SYS_NICE, "sys_nice"}, {CAP_SYS_RESOURCE, "sys_resource"}, {CAP_SYS_TIME, "sys_time"}, {CAP_MKNOD, "mknod"},
    };
    for (int i = 0; i < COUNT(known); i++) {
        say("  %s: %s", known[i].name, capabilities().effective & BIT(known[i].number) ? "yes" : "no");
    }
    SHOW(prctl(PR_CAPBSET_READ, 1000));
    SHOW(prctl(PR_GET_KEEPCAPS));
    SHOW(prctl(PR_GET_SECUREBITS));
}

// How libcap finds out what the kernel knows.
TEST(versions) {
    struct __user_cap_header_struct header = {0, 0};
    struct __user_cap_data_struct data[2];
    SHOW(syscall(SYS_capget, &header, NULL));
    say("version %x", header.version);
    header.version = 0;
    SHOW(syscall(SYS_capget, &header, data));
    header.version = _LINUX_CAPABILITY_VERSION_1;
    SHOW(syscall(SYS_capget, &header, data));
    say("effective %x", data[0].effective);
    header = (struct __user_cap_header_struct){_LINUX_CAPABILITY_VERSION_3, 999999};
    SHOW(syscall(SYS_capget, &header, data));
    header.pid = -1;
    SHOW(syscall(SYS_capget, &header, data));
}

TEST(setuid_drops_them) {
    IN_CHILD(
        MUST(setuid(1000));
        show_capabilities();
        // Only a limit, so it stays.
        say("bounding set %" PRIx64, bounding());
    );
}

TEST(seteuid_puts_them_away) {
    IN_CHILD(
        MUST(seteuid(1000));
        show_capabilities();
        MUST(seteuid(0));
        show_capabilities();
        MUST(setresuid(1000, 1000, 0));
        show_capabilities();
        // The last chance to be root goes, and everything else with it.
        MUST(setresuid(1000, 1000, 1000));
        show_capabilities();
    );
}

// For servers that need one capability, but do not want to run as root.
TEST(keep) {
    IN_CHILD(
        SHOW(prctl(PR_SET_KEEPCAPS, 1));
        SHOW(prctl(PR_GET_KEEPCAPS));
        MUST(setuid(1000));
        show_capabilities();
        Capabilities one = {BIT(CAP_NET_BIND_SERVICE), BIT(CAP_NET_BIND_SERVICE), 0};
        SHOW(set_capabilities(one));
        show_capabilities();
        one.effective = one.permitted = BIT(CAP_CHOWN);
        SHOW(set_capabilities(one));
        IN_CHILD(show_capabilities());
        SHOW(prctl(PR_SET_KEEPCAPS, 2));
    );
}

TEST(root_without_one) {
    write_file("file", "x");
    IN_CHILD(
        Capabilities all = capabilities();
        Capabilities less = all;
        less.effective &= ~BIT(CAP_CHOWN);
        SHOW(chown("file", 1000, 1000));
        SHOW(set_capabilities(less));
        SHOW(chown("file", 1001, 1001));
        SHOW(set_capabilities(all));
        SHOW(chown("file", 1001, 1001));
        less.permitted &= ~BIT(CAP_CHOWN);
        SHOW(set_capabilities(less));
        SHOW(set_capabilities(all));
        SHOW(chown("file", 0, 0));
        // An owner may still choose one of his own groups.
        write_file("own", "x");
        SHOW(chown("own", -1, 1));
        SHOW(chown("own", -1, 1000));
    );
    unlink("file");
    unlink("own");
}

ROLE(show) {
    show_capabilities();
    say("bounding set %" PRIx64, bounding());
    say("ambient net_bind_service: %d", prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_IS_SET, CAP_NET_BIND_SERVICE, 0, 0));
    return 0;
}

// A new program of root gets everything again, except for what is no longer in the bounding set.
TEST(root_after_exec) {
    IN_CHILD(
        SHOW(set_capabilities((Capabilities){BIT(CAP_SETPCAP), BIT(CAP_SETPCAP), 0}));
        SHOW(prctl(PR_CAPBSET_DROP, CAP_NET_RAW));
        SHOW(prctl(PR_CAPBSET_DROP, CAP_MKNOD));
        SHOW(prctl(PR_CAPBSET_DROP, 1000));
        SHOW(prctl(PR_CAPBSET_READ, CAP_NET_RAW));
        show_capabilities();
        execl(self, "show", "@show", NULL);
        say("exec: %s", error_name(errno));
    );
}

// The way to start a program as an ordinary user with one capability.
TEST(ambient) {
    IN_CHILD(
        const Capabilities one = {BIT(CAP_NET_BIND_SERVICE), BIT(CAP_NET_BIND_SERVICE), BIT(CAP_NET_BIND_SERVICE)};
        MUST(prctl(PR_SET_KEEPCAPS, 1));
        MUST(setuid(1000));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CAP_NET_BIND_SERVICE, 0, 0));
        SHOW(set_capabilities(one));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CAP_NET_BIND_SERVICE, 0, 0));
        SHOW(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_IS_SET, CAP_NET_BIND_SERVICE, 0, 0));
        execl(self, "show", "@show", NULL);
        say("exec: %s", error_name(errno));
    );
}

ROLE(who) {
    show_ids();
    show_capabilities();
    say("no new privileges %d, secure %lu", prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0), getauxval(AT_SECURE));
    return 0;
}

TEST(no_new_privileges) {
    copy_program("tool", 0, 0, 04755);
    SHOW(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0));
    IN_CHILD(
        SHOW(prctl(PR_SET_NO_NEW_PRIVS, 0, 0, 0, 0));
        SHOW(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0));
        SHOW(prctl(PR_SET_NO_NEW_PRIVS, 0, 0, 0, 0));
        SHOW(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0));
        become(1000, 1000, 0);
        execl("./tool", "tool", "@who", NULL);
        say("exec: %s", error_name(errno));
    );
    unlink("tool");
}

// `setcap cap_net_bind_service=ep`, as in the image of Caddy.
TEST(program_with_capabilities) {
    struct vfs_cap_data rights = {
        .magic_etc = VFS_CAP_REVISION_2 | VFS_CAP_FLAGS_EFFECTIVE,
        .data = {{.permitted = BIT(CAP_NET_BIND_SERVICE)}},
    };
    copy_program("tool", 0, 0, 0755);
    SHOW(setxattr("tool", "security.capability", &rights, sizeof rights, 0));
    IN_CHILD(
        become(1000, 1000, 0);
        execl("./tool", "tool", "@who", NULL);
        say("exec: %s", error_name(errno));
    );
    IN_CHILD(
        execl("./tool", "tool", "@who", NULL);
        say("exec: %s", error_name(errno));
    );
    unlink("tool");
}

// What needs more than Docker gives. Programs try these, and go on without them.
TEST(what_root_may_not_do) {
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    SHOW(sethostname("other", 5));
    SHOW(mount("none", "/mnt", "tmpfs", 0, NULL));
    SHOW(umount("/dev/shm"));
    SHOW(unshare(CLONE_NEWNS));
    SHOW(unshare(CLONE_NEWUSER));
    SHOW(clock_settime(CLOCK_REALTIME, &now));
    SHOW(setpriority(PRIO_PROCESS, 0, -5));
    int first = 1;
    SHOW(syscall(SYS_sched_setscheduler, 0, SCHED_FIFO, &first));
    SHOW(setrlimit(RLIMIT_NICE, &(struct rlimit){10, 10}));
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    struct ifreq request = {.ifr_name = "lo"};
    SHOW(ioctl(fd, SIOCSIFFLAGS, &request));
    close(fd);
}

// Node, databases and debuggers ask for these, and have another way if they are not allowed.
TEST(blocked_by_docker) {
    SHOW(syscall(SYS_syslog, 3, NULL, 0));
    SHOW(syscall(SYS_bpf, 0, NULL, 0));
    SHOW(syscall(SYS_perf_event_open, NULL, 0, -1, -1, 0));
    SHOW(syscall(SYS_io_uring_setup, 8, NULL));
    SHOW(syscall(SYS_keyctl, 0, -3, 0));
    SHOW(syscall(SYS_userfaultfd, 0));
}
