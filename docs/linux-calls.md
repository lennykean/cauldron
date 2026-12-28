# System calls

What becomes of each system call of Linux 6.8. The numbers are the generic ones, which arm64 has. The emulator turns the calls of x86-64 programs into these (`cpu/`).

The standard for this list is a container with Docker's default settings, on Linux 6.8 for arm64. What Docker refuses is refused here with the same error, because programs know how to deal with that.

| Status | Meaning |
|---|---|
| works | Does what it does in Docker. The next column names the file in `kernel/babayaga/src/linux/` |
| emulator | The emulator does it itself, because it is about the memory or the registers of the program |
| refused | Fails with this error, as in Docker |
| differs | Works in Docker, but fails with this error here |
| later | Fails with ENOSYS until somebody writes it |

`node test/linux-calls.mjs` in `kernel/` makes all of these calls and compares the results with this list. Run it with `--update` after adding a call. Whether a call does the right thing is up to other tests: `test/calls.mjs` compares programs that make many calls with real Linux.

| Number | Call | Status | How | Notes |
|---|---|---|---|---|
| 0 | io_setup | works | `aio` | The emulator finds the place for the results |
| 1 | io_destroy | works | `aio` |  |
| 2 | io_submit | works | `aio` | Does all the work before it returns. IOCB_CMD_POLL fails with EINVAL, as in older versions of Linux |
| 3 | io_cancel | works | `aio` | Fails with EINVAL, because everything is done already. Linux can only cancel IOCB_CMD_POLL |
| 4 | io_getevents | works | `aio` |  |
| 5 | setxattr | works | `files` |  |
| 6 | lsetxattr | works | `files` |  |
| 7 | fsetxattr | works | `files` |  |
| 8 | getxattr | works | `files` |  |
| 9 | lgetxattr | works | `files` |  |
| 10 | fgetxattr | works | `files` |  |
| 11 | listxattr | works | `files` |  |
| 12 | llistxattr | works | `files` |  |
| 13 | flistxattr | works | `files` |  |
| 14 | removexattr | works | `files` |  |
| 15 | lremovexattr | works | `files` |  |
| 16 | fremovexattr | works | `files` |  |
| 17 | getcwd | works | `files` |  |
| 18 | lookup_dcookie | refused | EPERM | Linux 6.8 does not have it any more, but Docker's filter comes first |
| 19 | eventfd2 | works | `events` |  |
| 20 | epoll_create1 | works | `events` |  |
| 21 | epoll_ctl | works | `events` |  |
| 22 | epoll_pwait | works | `events` |  |
| 23 | dup | works | `files` |  |
| 24 | dup3 | works | `files` |  |
| 25 | fcntl | works | `files` |  |
| 26 | inotify_init1 | works | `events` |  |
| 27 | inotify_add_watch | works | `events` |  |
| 28 | inotify_rm_watch | works | `events` |  |
| 29 | ioctl | works | `terminals` |  |
| 30 | ioprio_set | works | `scheduling` |  |
| 31 | ioprio_get | works | `scheduling` |  |
| 32 | flock | works | `files` |  |
| 33 | mknodat | works | `files` |  |
| 34 | mkdirat | works | `files` |  |
| 35 | unlinkat | works | `files` |  |
| 36 | symlinkat | works | `files` |  |
| 37 | linkat | works | `files` |  |
| 38 | renameat | works | `files` |  |
| 39 | umount2 | refused | EPERM |  |
| 40 | mount | refused | EPERM |  |
| 41 | pivot_root | refused | EPERM |  |
| 42 | nfsservctl | refused | EPERM | Linux does not have it any more, but Docker's filter comes first |
| 43 | statfs | works | `files` |  |
| 44 | fstatfs | works | `files` |  |
| 45 | truncate | works | `files` |  |
| 46 | ftruncate | works | `files` |  |
| 47 | fallocate | works | `files` |  |
| 48 | faccessat | works | `files` |  |
| 49 | chdir | works | `files` |  |
| 50 | fchdir | works | `files` |  |
| 51 | chroot | works | `files` |  |
| 52 | fchmod | works | `files` |  |
| 53 | fchmodat | works | `files` |  |
| 54 | fchownat | works | `files` |  |
| 55 | fchown | works | `files` |  |
| 56 | openat | works | `files` |  |
| 57 | close | works | `files` |  |
| 58 | vhangup | refused | EPERM |  |
| 59 | pipe2 | works | `files` |  |
| 60 | quotactl | refused | EPERM |  |
| 61 | getdents64 | works | `files` |  |
| 62 | lseek | works | `files` |  |
| 63 | read | works | `files` |  |
| 64 | write | works | `files` |  |
| 65 | readv | works | `files` |  |
| 66 | writev | works | `files` |  |
| 67 | pread64 | works | `files` |  |
| 68 | pwrite64 | works | `files` |  |
| 69 | preadv | works | `files` |  |
| 70 | pwritev | works | `files` |  |
| 71 | sendfile | works | `files` |  |
| 72 | pselect6 | works | `events` |  |
| 73 | ppoll | works | `events` |  |
| 74 | signalfd4 | works | `events` |  |
| 75 | vmsplice | works | `files` |  |
| 76 | splice | works | `files` |  |
| 77 | tee | works | `files` |  |
| 78 | readlinkat | works | `files` |  |
| 79 | newfstatat | works | `files` |  |
| 80 | fstat | works | `files` |  |
| 81 | sync | works | `files` |  |
| 82 | fsync | works | `files` |  |
| 83 | fdatasync | works | `files` |  |
| 84 | sync_file_range | works | `files` |  |
| 85 | timerfd_create | works | `events` |  |
| 86 | timerfd_settime | works | `events` |  |
| 87 | timerfd_gettime | works | `events` |  |
| 88 | utimensat | works | `files` |  |
| 89 | acct | refused | EPERM |  |
| 90 | capget | works | `users` |  |
| 91 | capset | works | `users` |  |
| 92 | personality | works | `prctl` |  |
| 93 | exit | emulator | `processes` |  |
| 94 | exit_group | works | `processes` |  |
| 95 | waitid | works | `processes` |  |
| 96 | set_tid_address | emulator |  | The kernel gets the address when the thread ends |
| 97 | unshare | refused | EPERM | Containers inside containers and sandboxes of browsers need it. They are refused by Docker too |
| 98 | futex | works | `futex` |  |
| 99 | set_robust_list | works | `futex` | The kernel marks the locks when the thread ends, however that happens |
| 100 | get_robust_list | works | `futex` |  |
| 101 | nanosleep | works | `time` |  |
| 102 | getitimer | works | `time` |  |
| 103 | setitimer | works | `time` |  |
| 104 | kexec_load | refused | EPERM |  |
| 105 | init_module | refused | EPERM |  |
| 106 | delete_module | refused | EPERM |  |
| 107 | timer_create | works | `time` |  |
| 108 | timer_gettime | works | `time` |  |
| 109 | timer_getoverrun | works | `time` |  |
| 110 | timer_settime | works | `time` |  |
| 111 | timer_delete | works | `time` |  |
| 112 | clock_settime | refused | EPERM |  |
| 113 | clock_gettime | works | `time` |  |
| 114 | clock_getres | works | `time` |  |
| 115 | clock_nanosleep | works | `time` |  |
| 116 | syslog | refused | EPERM | `dmesg` prints the same error in Docker |
| 117 | ptrace | works | `ptrace` | For gdb, lldb, Delve and `strace`. No breakpoints in hardware |
| 118 | sched_setparam | works | `scheduling` |  |
| 119 | sched_setscheduler | works | `scheduling` |  |
| 120 | sched_getscheduler | works | `scheduling` |  |
| 121 | sched_getparam | works | `scheduling` |  |
| 122 | sched_setaffinity | works | `scheduling` |  |
| 123 | sched_getaffinity | works | `scheduling` |  |
| 124 | sched_yield | works | `scheduling` |  |
| 125 | sched_get_priority_max | works | `scheduling` |  |
| 126 | sched_get_priority_min | works | `scheduling` |  |
| 127 | sched_rr_get_interval | works | `scheduling` |  |
| 128 | restart_syscall | works | `processes` | Always EINTR, as on Linux for a program that calls it |
| 129 | kill | works | `processes` |  |
| 130 | tkill | works | `processes` |  |
| 131 | tgkill | works | `processes` |  |
| 132 | sigaltstack | emulator |  |  |
| 133 | rt_sigsuspend | works | `processes` |  |
| 134 | rt_sigaction | works | `processes` |  |
| 135 | rt_sigprocmask | works | `processes` |  |
| 136 | rt_sigpending | works | `processes` |  |
| 137 | rt_sigtimedwait | works | `processes` |  |
| 138 | rt_sigqueueinfo | works | `processes` |  |
| 139 | rt_sigreturn | emulator | `processes` |  |
| 140 | setpriority | works | `scheduling` |  |
| 141 | getpriority | works | `scheduling` |  |
| 142 | reboot | refused | EPERM |  |
| 143 | setregid | works | `users` |  |
| 144 | setgid | works | `users` |  |
| 145 | setreuid | works | `users` |  |
| 146 | setuid | works | `users` |  |
| 147 | setresuid | works | `users` |  |
| 148 | getresuid | works | `users` |  |
| 149 | setresgid | works | `users` |  |
| 150 | getresgid | works | `users` |  |
| 151 | setfsuid | works | `users` |  |
| 152 | setfsgid | works | `users` |  |
| 153 | times | works | `limits` |  |
| 154 | setpgid | works | `processes` |  |
| 155 | getpgid | works | `processes` |  |
| 156 | getsid | works | `processes` |  |
| 157 | setsid | works | `processes` |  |
| 158 | getgroups | works | `users` |  |
| 159 | setgroups | works | `users` |  |
| 160 | uname | works | `system` |  |
| 161 | sethostname | refused | EPERM |  |
| 162 | setdomainname | refused | EPERM |  |
| 163 | getrlimit | works | `limits` |  |
| 164 | setrlimit | works | `limits` |  |
| 165 | getrusage | works | `limits` |  |
| 166 | umask | works | `files` |  |
| 167 | prctl | works | `prctl` |  |
| 168 | getcpu | works | `scheduling` |  |
| 169 | gettimeofday | works | `time` |  |
| 170 | settimeofday | refused | EPERM |  |
| 171 | adjtimex | works | `time` |  |
| 172 | getpid | works | `processes` |  |
| 173 | getppid | works | `processes` |  |
| 174 | getuid | works | `users` |  |
| 175 | geteuid | works | `users` |  |
| 176 | getgid | works | `users` |  |
| 177 | getegid | works | `users` |  |
| 178 | gettid | works | `processes` |  |
| 179 | sysinfo | works | `system` |  |
| 180 | mq_open | works | `queues` | Changes in /proc/sys/fs/mqueue have no effect |
| 181 | mq_unlink | works | `queues` |  |
| 182 | mq_timedsend | works | `queues` |  |
| 183 | mq_timedreceive | works | `queues` |  |
| 184 | mq_notify | works | `queues` | Also with SIGEV_THREAD, for which the C library passes a netlink socket |
| 185 | mq_getsetattr | works | `queues` |  |
| 186 | msgget | works | `ipc` |  |
| 187 | msgctl | works | `ipc` |  |
| 188 | msgrcv | works | `ipc` |  |
| 189 | msgsnd | works | `ipc` |  |
| 190 | semget | works | `ipc` |  |
| 191 | semctl | works | `ipc` |  |
| 192 | semtimedop | works | `ipc` |  |
| 193 | semop | works | `ipc` |  |
| 194 | shmget | works | `ipc` |  |
| 195 | shmctl | works | `ipc` |  |
| 196 | shmat | works | `ipc` |  |
| 197 | shmdt | works | `ipc` |  |
| 198 | socket | works | `sockets` |  |
| 199 | socketpair | works | `sockets` |  |
| 200 | bind | works | `sockets` |  |
| 201 | listen | works | `sockets` |  |
| 202 | accept | works | `sockets` |  |
| 203 | connect | works | `sockets` |  |
| 204 | getsockname | works | `sockets` |  |
| 205 | getpeername | works | `sockets` |  |
| 206 | sendto | works | `sockets` |  |
| 207 | recvfrom | works | `sockets` |  |
| 208 | setsockopt | works | `sockets` |  |
| 209 | getsockopt | works | `sockets` |  |
| 210 | shutdown | works | `sockets` |  |
| 211 | sendmsg | works | `sockets` |  |
| 212 | recvmsg | works | `sockets` |  |
| 213 | readahead | works | `files` |  |
| 214 | brk | emulator |  |  |
| 215 | munmap | emulator |  |  |
| 216 | mremap | emulator |  | Goes on to `mapping` for shared memory that gets longer. Does not work above 4 GB |
| 217 | add_key | refused | EPERM |  |
| 218 | request_key | refused | EPERM |  |
| 219 | keyctl | refused | EPERM |  |
| 220 | clone | emulator | `processes` | With `fork`, `vfork` or `start_thread` of the kernel |
| 221 | execve | works | `processes` |  |
| 222 | mmap | emulator |  | Above 4 GB, only [some addresses](machine.md#far-addresses) work. Without `MAP_FIXED`, new memory is below 4 GB |
| 223 | fadvise64 | works | `files` |  |
| 224 | swapon | refused | EPERM |  |
| 225 | swapoff | refused | EPERM |  |
| 226 | mprotect | emulator |  | Opening more of a reservation above 4 GB can fail with ENOMEM, when its place is full |
| 227 | msync | emulator |  | Goes on to `mapping` for shared memory |
| 228 | mlock | emulator |  |  |
| 229 | munlock | emulator |  |  |
| 230 | mlockall | emulator |  |  |
| 231 | munlockall | emulator |  |  |
| 232 | mincore | emulator |  |  |
| 233 | madvise | emulator |  |  |
| 234 | remap_file_pages | emulator |  |  |
| 235 | mbind | refused | EPERM |  |
| 236 | get_mempolicy | refused | EPERM |  |
| 237 | set_mempolicy | refused | EPERM |  |
| 238 | migrate_pages | refused | EPERM |  |
| 239 | move_pages | refused | EPERM |  |
| 240 | rt_tgsigqueueinfo | works | `processes` |  |
| 241 | perf_event_open | refused | EPERM |  |
| 242 | accept4 | works | `sockets` |  |
| 243 | recvmmsg | works | `sockets` |  |
| 260 | wait4 | works | `processes` |  |
| 261 | prlimit64 | works | `limits` |  |
| 262 | fanotify_init | refused | EPERM |  |
| 263 | fanotify_mark | differs | ENOSYS | Nobody can have a file from `fanotify_init` |
| 264 | name_to_handle_at | differs | EOPNOTSUPP | As on file systems without permanent numbers for files |
| 265 | open_by_handle_at | refused | EPERM |  |
| 266 | clock_adjtime | works | `time` |  |
| 267 | syncfs | works | `files` |  |
| 268 | setns | refused | EPERM |  |
| 269 | sendmmsg | works | `sockets` |  |
| 270 | process_vm_readv | works | `tracing` |  |
| 271 | process_vm_writev | works | `tracing` |  |
| 272 | kcmp | refused | EPERM |  |
| 273 | finit_module | refused | EPERM |  |
| 274 | sched_setattr | works | `scheduling` |  |
| 275 | sched_getattr | works | `scheduling` |  |
| 276 | renameat2 | works | `files` |  |
| 277 | seccomp | works | `seccomp` |  |
| 278 | getrandom | works | `system` |  |
| 279 | memfd_create | works | `files` |  |
| 280 | bpf | refused | EPERM |  |
| 281 | execveat | works | `processes` |  |
| 282 | userfaultfd | refused | EPERM |  |
| 283 | membarrier | emulator |  | All other threads of the process run a fence at their next check-in |
| 284 | mlock2 | emulator |  |  |
| 285 | copy_file_range | works | `files` |  |
| 286 | preadv2 | works | `files` |  |
| 287 | pwritev2 | works | `files` |  |
| 288 | pkey_mprotect | refused | ENOSYS | Protection keys, which few arm64 processors have |
| 289 | pkey_alloc | refused | ENOSYS | Protection keys, which few arm64 processors have |
| 290 | pkey_free | refused | ENOSYS | Protection keys, which few arm64 processors have |
| 291 | statx | works | `files` |  |
| 292 | io_pgetevents | works | `aio` |  |
| 293 | rseq | emulator |  |  |
| 294 | kexec_file_load | refused | EPERM |  |
| 424 | pidfd_send_signal | works | `signals` |  |
| 425 | io_uring_setup | refused | EPERM |  |
| 426 | io_uring_enter | refused | EPERM |  |
| 427 | io_uring_register | refused | EPERM |  |
| 428 | open_tree | refused | EPERM |  |
| 429 | move_mount | refused | EPERM |  |
| 430 | fsopen | refused | EPERM |  |
| 431 | fsconfig | refused | EPERM |  |
| 432 | fsmount | refused | EPERM |  |
| 433 | fspick | refused | EPERM |  |
| 434 | pidfd_open | works | `events` |  |
| 435 | clone3 | refused | ENOSYS | Docker refuses it like this so that C libraries use `clone` |
| 436 | close_range | works | `files` |  |
| 437 | openat2 | works | `files` |  |
| 438 | pidfd_getfd | refused | EPERM |  |
| 439 | faccessat2 | works | `files` |  |
| 440 | process_madvise | refused | EPERM |  |
| 441 | epoll_pwait2 | works | `events` |  |
| 442 | mount_setattr | refused | EPERM |  |
| 443 | quotactl_fd | refused | EPERM |  |
| 444 | landlock_create_ruleset | differs | EOPNOTSUPP | As in a kernel where Landlock is switched off |
| 445 | landlock_add_rule | differs | EOPNOTSUPP | As in a kernel where Landlock is switched off |
| 446 | landlock_restrict_self | refused | EPERM | As in Docker, without `no_new_privs` |
| 447 | memfd_secret | differs | ENOSYS | As in a kernel that was built without it |
| 448 | process_mrelease | differs | ENOSYS |  |
| 449 | futex_waitv | works | `futex` |  |
| 450 | set_mempolicy_home_node | refused | EPERM |  |
| 451 | cachestat | differs | ENOSYS |  |
| 452 | fchmodat2 | works | `files` |  |
| 453 | map_shadow_stack | refused | ENOSYS |  |
| 454 | futex_wake | differs | ENOSYS | C libraries use `futex` |
| 455 | futex_wait | differs | ENOSYS | C libraries use `futex` |
| 456 | futex_requeue | differs | ENOSYS | C libraries use `futex` |
| 457 | statmount | refused | ENOSYS |  |
| 458 | listmount | refused | ENOSYS |  |
| 459 | lsm_get_self_attr | refused | ENOSYS |  |
| 460 | lsm_set_self_attr | refused | ENOSYS |  |
| 461 | lsm_list_modules | refused | ENOSYS |  |

Numbers that no call has: 244 to 259 and 295 to 423 fail with EPERM, because Docker's filter knows higher ones. All after 461 fail with ENOSYS.

## Where a call is not the same as in Docker

- **Users belong to processes.** On Linux, each thread has a user of its own, and C libraries change all of them at once. Here all threads share one.
- **A user can be in at most 32 groups** besides the main one. On Linux, the limit is 65,536.
- **All processor time counts as the program's own.** `getrusage` and `times` never report time in the kernel. A thread uses time whenever it does not sleep, also while the browser runs something else.
- **Priorities, processors and scheduling policies are only remembered.** The browser decides what runs. Every program sees 4 processors.
- **Filters of `seccomp` do not see the calls that the emulator answers itself**, such as `mmap` and `mprotect` ([Linux system calls](machine.md#linux-system-calls)). They also miss a few old calls of x86-64 that the emulator turns into others, such as `poll` and `select`. All other calls are filtered as on Linux. Nobody can listen to a filter: SECCOMP_FILTER_FLAG_NEW_LISTENER fails with EINVAL, as before Linux 5.0.
- **Files cannot have capabilities**, so `setcap` has no effect.
- **Some files in `/proc` and `/sys` always say the same**, because there is nothing behind them. They only exist for programs that look for them, and have the text of an idle computer: `/proc/diskstats`, `interrupts`, `locks`, `modules`, `partitions`, `pressure`, `slabinfo`, `softirqs` and `swaps`, and most of `memory.stat` in `/sys/fs/cgroup`.
- **Settings in `/proc/sys` are only remembered**, except for the name of the host and its domain. As in Docker, a program can only change them with `--privileged`.
- **RLIMIT_AS is 3 GB at the start, and not unlimited.** Our machine has no more addresses for a process. MariaDB, Node and .NET ask for this limit and then reserve less. Without it, MariaDB does not start, because it reserves 128 GB, and WebAssembly in Node 24 fails, because it reserves 8 GB for each memory. Node 22 and older do not ask, so [their reservations](machine.md) are a special case. A program can raise the limit, but not get more.
- **RLIMIT_CPU and most other limits are only remembered.** RLIMIT_AS counts for new mappings, and RLIMIT_NOFILE, RLIMIT_FSIZE and RLIMIT_CORE where the calls about files use them.
