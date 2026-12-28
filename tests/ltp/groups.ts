// Which kind of call each test is about, for the table in STATUS.md.

/** The order is that of the table. The names are those of LTP's folders, `*` stands for anything. */
const members: Record<string, string> = {
  Processes: `fork vfork clone clone3 exec* exit exit_group wait wait4 waitid waitpid getpid getppid gettid getpgid
    getpgrp getsid setpgid setpgrp setsid prctl arch_prctl personality ptrace pidfd_* kcmp nice getpriority setpriority
    getrlimit setrlimit ulimit getrusage sched sched_* ioprio getcpu process_madvise cma seccomp set_thread_area
    set_tid_address modify_ldt getcontext WIFEXITED`,
  Threads: `nptl futex membarrier set_robust_list get_robust_list pthread_* condvar schedule`,
  Signals: `abort kill killpg raise tkill tgkill signal signalfd signalfd4 sig* rt_sig* rt_tgsig* pause sgetmask ssetmask`,
  Files: `fs access acct chdir chmod chown chroot close close_range copy_file_range creat dup dup2 dup3 faccessat faccessat2
    fadvise fallocate fchdir fchmod fchmodat fchmodat2 fchown fchownat fcntl fdatasync file_attr flock fpathconf fstat
    fstatat fstatfs fsync ftruncate futimesat getcwd getdents ioctl lchown link linkat llseek lseek lstat mkdir mkdirat
    mknod mknodat nftw open openat openat2 pathconf pread preadv preadv2 pwrite pwritev pwritev2 read readahead readdir
    readlink readlinkat readv realpath rename renameat renameat2 rmdir sendfile stat statfs statvfs statx symlink symlinkat
    sync sync_file_range syncfs truncate umask unlink unlinkat ustat utime utimensat utimes write writev *xattr
    cachestat name_to_handle_at open_by_handle_at aio_* lio_listio security`,
  'Pipes and events': `pipe pipe2 pipeio epoll_* eventfd eventfd2 poll ppoll select pselect splice tee vmsplice inotify
    inotify_init fanotify io_*`,
  Terminals: `pty vhangup`,
  Memory: `mm mmap munmap mprotect mremap madvise brk sbrk mlock mlock2 mlockall munlock munlockall mincore msync mseal
    memfd_create remap_file_pages pkeys mbind get_mempolicy set_mempolicy migrate_pages move_pages userfaultfd cacheflush
    mall* mem* getpagesize`,
  'Messages, semaphores, shared memory': `msg* sem* shm* mq_* mqueues`,
  Sockets: `accept accept4 bind connect getpeername getsockname getsockopt listen recv recvfrom recvmmsg recvmsg send sendmmsg
    sendmsg sendto setsockopt shutdown socket socketcall socketpair sockioctl gethostbyname_r`,
  Time: `adjtimex alarm clock clock_* asctime ctime difftime gmtime localtime mktime strftime getitimer setitimer
    gettimeofday settimeofday nanosleep stime time timer_* timerfd timers clocks times`,
  Users: `getuid geteuid getgid getegid getresuid getresgid setuid setgid setegid setfsgid setfsuid setre* getgroups setgroups capget capset`,
  'Mounts and namespaces': `*mount* fsconfig fsopen fspick open_tree pivot_root setns unshare quotactl swapon swapoff`,
  Others: '*',
};

export const groups = Object.keys(members);

const patterns = Object.entries(members).map(([group, names]) => {
  const all = names.trim().split(/\s+/).map((name) => name.replaceAll('*', '.*'));
  return { group, pattern: new RegExp(`^(?:${all.join('|')})$`) };
});

const found = new Map<string, string>();

/** The call that a test is about: `fork` for `fork/fork01`, `mmap` for `posix/mmap/1-1`. */
export const callOf = (name: string): string => name.replace(/^posix\//, '').split('/')[0];

export function groupOf(call: string): string {
  let group = found.get(call);
  if (!group) found.set(call, (group = patterns.find(({ pattern }) => pattern.test(call))!.group));
  return group;
}
