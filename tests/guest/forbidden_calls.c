// What a program in an ordinary container may not do, and which error it gets. Many programs
// try something new first, and use an older way only after the right error.
//
// The arguments are always wrong, so nothing happens if a call is allowed. The error then is
// one about the arguments.
//
// Docker also allows io_setup, ptrace, process_vm_readv, name_to_handle_at, memfd_secret and
// landlock_create_ruleset. Our machine refuses them on purpose, see docs/linux-calls.md, so
// they are not here.
//
// QEMU says ENOSYS for most of these.
// wrong in qemu: events processes files_and_mounts the_whole_system
#include "events.h"

static void try(const char *name, long number, long a, long b, long c) {
    errno = 0;
    long value = syscall(number, a, b, c, 0L, 0L, 0L);
    say("%s: %s", name, value == -1 ? error_name(errno) : "done");
}

// Most calls fail for a negative first argument, and an address where nothing is.
#define TRY(name) try(#name, SYS_##name, -1, 8, 8)

TEST(events) {
    // libuv asks for io_uring, and uses epoll and threads if it gets an error.
    TRY(io_uring_setup);
    TRY(io_uring_enter);
    TRY(io_uring_register);
    TRY(fanotify_init);
    TRY(userfaultfd);
    TRY(perf_event_open);
    TRY(bpf);
    // Wine finds out like this whether the call exists.
    try("futex_waitv", SYS_futex_waitv, 0, 0, 0);
    TRY(epoll_pwait2);
}

TEST(processes) {
    // glibc only falls back to clone if clone3 does not exist.
    TRY(clone3);
    TRY(pidfd_open);
    TRY(pidfd_getfd);
    TRY(pidfd_send_signal);
    TRY(process_madvise);
    TRY(kcmp);
    TRY(setns);
    TRY(membarrier);
    TRY(rseq);
    TRY(seccomp);
    try("unshare(CLONE_NEWUSER)", SYS_unshare, 0x10000000, 0, 0);
    try("unshare(CLONE_NEWNET)", SYS_unshare, 0x40000000, 0, 0);
    try("unshare(CLONE_FILES)", SYS_unshare, 0x400, 0, 0);
}

TEST(files_and_mounts) {
    TRY(mount);
    TRY(umount2);
    TRY(pivot_root);
    TRY(fsopen);
    TRY(open_tree);
    TRY(mount_setattr);
    TRY(open_by_handle_at);
    TRY(quotactl);
    TRY(swapon);
    TRY(openat2);
    TRY(close_range);
    TRY(faccessat2);
}

TEST(the_whole_system) {
    try("reboot", SYS_reboot, 0, 0, 0);
    TRY(kexec_load);
    TRY(init_module);
    TRY(delete_module);
    TRY(syslog);
    TRY(acct);
    TRY(sethostname);
    TRY(setdomainname);
    TRY(settimeofday);
    try("clock_settime", SYS_clock_settime, CLOCK_REALTIME, 8, 0);
    TRY(add_key);
    TRY(request_key);
    TRY(keyctl);
    TRY(lookup_dcookie);
}
