/* How musl's Linux calls become wosix calls.
 *
 * musl names calls by number, and the number is nearly always a constant. The
 * compiler then removes everything but the one matching case, so each function of
 * the library imports exactly the calls it needs, by name.
 *
 * A call that wosix does not have fails with ENOSYS, as it would on an older
 * Linux. */

#include "wosix.h"

#define __SYSCALL_LL_E(x) \
((union { long long ll; long l[2]; }){ .ll = x }).l[0], \
((union { long long ll; long l[2]; }){ .ll = x }).l[1]
#define __SYSCALL_LL_O(x) __SYSCALL_LL_E((x))

#define SYSCALL_NO_CANCEL

/* Calls that need more than one line. */
hidden int __wosix_fork(void);
hidden long __wosix_brk_mmap(void *, unsigned long, int, int, int, long);
hidden long __wosix_munmap(void *, unsigned long);
hidden long __wosix_mremap(void *, unsigned long, unsigned long, int, void *);
hidden long __wosix_msync(void *, unsigned long);
hidden long __wosix_ioctl(int, int, void *);
hidden long __wosix_readv(int, const void *, int, long long, int);
hidden long __wosix_writev(int, const void *, int, long long, int);
hidden long __wosix_getcwd(char *, unsigned long);
hidden long __wosix_truncate(const char *, long long);
hidden long __wosix_uname(void *);
hidden long __wosix_sysinfo(void *);
hidden long __wosix_getrusage(int, void *);
hidden long __wosix_wait4(int, int *, int, void *);
hidden long __wosix_times(void *);
hidden long __wosix_setitimer(int, const long *, long *);
hidden long __wosix_getrandom(void *, unsigned long);
hidden long __wosix_getrlimit(int, const void *, void *);
hidden long __wosix_clock(int, void *, int);
hidden long __wosix_execve(const char *, char *const *, char *const *);
hidden long __wosix_sigaction(int, const void *, void *);
hidden long __wosix_seek(int, long long, long long *, int);
hidden long __wosix_sendto(int, const void *, unsigned long, int, const void *, unsigned);
hidden long __wosix_recvfrom(int, void *, unsigned long, int, void *, unsigned *);

static __inline__ unsigned __wosix_len(long s)
{
	return s ? __builtin_strlen((const char *)s) : 0;
}

static __inline__ long long __wosix_ll(long low, long high)
{
	return (unsigned long)low | (long long)high << 32;
}

static __inline__ __attribute__((__always_inline__))
long __wosix_syscall(long n, long a, long b, long c, long d, long e, long f)
{
#define __PATH(p) (const void *)(p), __wosix_len(p)
#define __EMPTY "", 0
	/* Functions such as syscall and setuid get the number when they run, so they contain
	 * every call. But a program that contains fork is larger and slower. */
	const int known = __builtin_constant_p(n);
	switch (n) {
	/* Processes */
	case SYS_exit:
	case SYS_exit_group: wosix_exit(a);
	case SYS_clone: return known ? __wosix_fork() : -ENOSYS;
	case SYS_execve: return __wosix_execve((void *)a, (void *)b, (void *)c);
	case SYS_wait4: return d ? __wosix_wait4(a, (void *)b, c, (void *)d) : wosix_wait(a, (void *)b, c);
	case SYS_getpid:
	case SYS_gettid:
	case SYS_set_tid_address: return wosix_getpid();
	case SYS_getppid: return wosix_getppid();
	case SYS_getpgid: return wosix_getpgid(a);
	case SYS_setpgid: return wosix_setpgid(a, b);
	case SYS_setsid: return wosix_setsid();
	case SYS_sched_yield: return 0;
	/* A process has one thread, so one processor is all it can use. */
	case SYS_sched_getaffinity: return *(unsigned long *)c = 1, sizeof(long);
	case SYS_getuid: return wosix_getuid();
	case SYS_geteuid: return wosix_geteuid();
	case SYS_getgid: return wosix_getgid();
	case SYS_getegid: return wosix_getegid();
	case SYS_getgroups: return wosix_getgroups(a, (void *)b);
	/* All programs have the same priority. Linux returns 20 for a nice value of 0. */
	case SYS_getpriority: return 20;
	case SYS_setpriority: return 0;
	case SYS_prlimit64: return __wosix_getrlimit(b, (void *)c, (void *)d);
	case SYS_uname: return __wosix_uname((void *)a);
	case SYS_sysinfo: return __wosix_sysinfo((void *)a);
	case SYS_getrusage: return __wosix_getrusage(a, (void *)b);
	case SYS_times: return __wosix_times((void *)a);
	case SYS_getrandom: return __wosix_getrandom((void *)a, b);

	/* Signals */
	case SYS_kill:
	case SYS_tkill: return wosix_kill(a, b);
	case SYS_tgkill: return wosix_kill(b, c);
	case SYS_rt_sigaction: return __wosix_sigaction(a, (void *)b, (void *)c);
	case SYS_rt_sigprocmask: return wosix_sigprocmask(a, (void *)b, (void *)c);
	case SYS_setitimer: return __wosix_setitimer(a, (void *)b, (void *)c);
	case SYS_rt_sigsuspend: return wosix_sigsuspend(*(unsigned long long *)a);

	/* Memory */
	case SYS_mmap2: return __wosix_brk_mmap((void *)a, b, c, d, e, f);
	case SYS_munmap: return __wosix_munmap((void *)a, b);
	case SYS_mremap: return __wosix_mremap((void *)a, b, c, d, (void *)e);
	case SYS_msync: return __wosix_msync((void *)a, b);
	/* wasm has no protection for parts of a memory, and none is needed for
	 * correct programs. */
	case SYS_mprotect:
	case SYS_madvise:
	case SYS_mlock:
	case SYS_munlock: return 0;

	/* Open files */
	case SYS_openat: return wosix_openat(a, __PATH(b), c, d);
	case SYS_close: return wosix_close(a);
	case SYS_read: return wosix_read(a, (void *)b, c);
	case SYS_write: return wosix_write(a, (void *)b, c);
	case SYS_readv: return __wosix_readv(a, (void *)b, c, 0, 0);
	case SYS_writev: return __wosix_writev(a, (void *)b, c, 0, 0);
	case SYS_pread64: return wosix_pread(a, (void *)b, c, __wosix_ll(d, e));
	case SYS_pwrite64: return wosix_pwrite(a, (void *)b, c, __wosix_ll(d, e));
	case SYS_preadv: return __wosix_readv(a, (void *)b, c, __wosix_ll(d, e), 1);
	case SYS_pwritev: return __wosix_writev(a, (void *)b, c, __wosix_ll(d, e), 1);
	case SYS__llseek: return __wosix_seek(a, __wosix_ll(c, b), (void *)d, e);
	case SYS_ftruncate64: return wosix_ftruncate(a, __wosix_ll(b, c));
	case SYS_truncate64: return __wosix_truncate((void *)a, __wosix_ll(b, c));
	case SYS_fsync:
	case SYS_fdatasync: return wosix_fsync(a);
	case SYS_sync: return 0;
	case SYS_fadvise64_64: return 0;
	case SYS_dup: return wosix_dup(a);
	case SYS_dup3: return wosix_dup3(a, b, c);
	case SYS_fcntl64: return wosix_fcntl(a, b, c);
	case SYS_pipe2: return wosix_pipe2((void *)a, b);
	case SYS_ppoll_time64: return wosix_poll((void *)a, b, (void *)c, (void *)d);
	case SYS_ioctl: return __wosix_ioctl(a, b, (void *)c);

	/* File system */
	case SYS_fstat: return wosix_fstat(a, (void *)b);
	case SYS_newfstatat: return wosix_fstatat(a, __PATH(b), (void *)c, d);
	case SYS_faccessat: return wosix_faccessat(a, __PATH(b), c, 0);
	case SYS_faccessat2: return wosix_faccessat(a, __PATH(b), c, d);
	case SYS_getdents64: return wosix_getdents(a, (void *)b, c);
	case SYS_mkdirat: return wosix_mkdirat(a, __PATH(b), c);
	case SYS_unlinkat: return wosix_unlinkat(a, __PATH(b), c);
	case SYS_renameat2: return e ? -EINVAL : wosix_renameat(a, __PATH(b), c, __PATH(d));
	case SYS_linkat: return wosix_linkat(a, __PATH(b), c, __PATH(d), e);
	case SYS_symlinkat: return wosix_symlinkat(__PATH(a), b, __PATH(c));
	case SYS_readlinkat: return wosix_readlinkat(a, __PATH(b), (void *)c, d);
	case SYS_fchmod: return wosix_fchmodat(a, __EMPTY, b, WOSIX_AT_EMPTY_PATH);
	case SYS_fchmodat: return wosix_fchmodat(a, __PATH(b), c, 0);
	case SYS_fchmodat2: return wosix_fchmodat(a, __PATH(b), c, d);
	case SYS_fchown: return wosix_fchownat(a, __EMPTY, b, c, WOSIX_AT_EMPTY_PATH);
	case SYS_fchownat: return wosix_fchownat(a, __PATH(b), c, d, e);
	case SYS_utimensat_time64: return b
		? wosix_utimensat(a, __PATH(b), (void *)c, d)
		: wosix_utimensat(a, __EMPTY, (void *)c, WOSIX_AT_EMPTY_PATH);
	case SYS_chdir: return wosix_chdir(__PATH(a));
	case SYS_fchdir: return wosix_fchdir(a);
	case SYS_getcwd: return __wosix_getcwd((void *)a, b);
	case SYS_mknodat: return wosix_mknodat(a, __PATH(b), c, (unsigned long)d);
	case SYS_statfs64: return wosix_statvfsat(WOSIX_AT_FDCWD, __PATH(a), (void *)c, 0);
	case SYS_fstatfs64: return wosix_statvfsat(a, __EMPTY, (void *)c, WOSIX_AT_EMPTY_PATH);
	case SYS_umask: return wosix_umask(a);

	/* Time */
	case SYS_clock_gettime64: return __wosix_clock(a, (void *)b, 0);
	case SYS_clock_getres_time64: return __wosix_clock(a, (void *)b, 1);
	case SYS_clock_settime64: return -EPERM;
	case SYS_clock_nanosleep_time64: return wosix_clock_nanosleep(a, b, (void *)c, (void *)d);

	/* Sockets */
	case SYS_socket: return wosix_socket(a, b, c);
	case SYS_socketpair: return wosix_socketpair(a, b, c, (void *)d);
	case SYS_bind: return wosix_bind(a, (void *)b, c);
	case SYS_listen: return wosix_listen(a, b);
	case SYS_accept: return wosix_accept4(a, (void *)b, (void *)c, 0);
	case SYS_accept4: return wosix_accept4(a, (void *)b, (void *)c, d);
	case SYS_connect: return wosix_connect(a, (void *)b, c);
	case SYS_sendmsg: return wosix_sendmsg(a, (void *)b, c);
	case SYS_sendto: return __wosix_sendto(a, (void *)b, c, d, (void *)e, f);
	case SYS_recvmsg: return wosix_recvmsg(a, (void *)b, c);
	case SYS_recvfrom: return __wosix_recvfrom(a, (void *)b, c, d, (void *)e, (void *)f);
	case SYS_shutdown: return wosix_shutdown(a, b);
	case SYS_getsockopt: return wosix_getsockopt(a, b, c, (void *)d, (void *)e);
	case SYS_setsockopt: return wosix_setsockopt(a, b, c, (void *)d, e);
	case SYS_getsockname: return wosix_getsockname(a, (void *)b, (void *)c);
	case SYS_getpeername: return wosix_getpeername(a, (void *)b, (void *)c);
	}
	return -ENOSYS;
#undef __PATH
#undef __EMPTY
}

static __inline__ long __syscall0(long n) { return __wosix_syscall(n, 0, 0, 0, 0, 0, 0); }
static __inline__ long __syscall1(long n, long a) { return __wosix_syscall(n, a, 0, 0, 0, 0, 0); }
static __inline__ long __syscall2(long n, long a, long b) { return __wosix_syscall(n, a, b, 0, 0, 0, 0); }
static __inline__ long __syscall3(long n, long a, long b, long c) { return __wosix_syscall(n, a, b, c, 0, 0, 0); }
static __inline__ long __syscall4(long n, long a, long b, long c, long d) { return __wosix_syscall(n, a, b, c, d, 0, 0); }
static __inline__ long __syscall5(long n, long a, long b, long c, long d, long e) { return __wosix_syscall(n, a, b, c, d, e, 0); }
static __inline__ long __syscall6(long n, long a, long b, long c, long d, long e, long f) { return __wosix_syscall(n, a, b, c, d, e, f); }

#define IPC_64 0
