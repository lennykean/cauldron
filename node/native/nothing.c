// OpenSSL brings some functions along that would like to have a system: files, users and signals. There is none, so all
// of them fail. openssl.c has the time.
#include <stdint.h>
#include <errno.h>

#define FAILS(result, name, ...) result name(__VA_ARGS__) { return -ENOSYS; }

FAILS(int, wosix_openat, int folder, const void *path, unsigned size, unsigned flags, unsigned mode)
FAILS(int, wosix_close, int fd)
FAILS(int, wosix_read, int fd, void *to, unsigned size)
FAILS(int, wosix_write, int fd, const void *data, unsigned size)
FAILS(int, wosix_pread, int fd, void *to, unsigned size, int64_t at)
FAILS(int, wosix_pwrite, int fd, const void *data, unsigned size, int64_t at)
FAILS(int64_t, wosix_lseek, int fd, int64_t at, int from)
FAILS(int, wosix_fcntl, int fd, int command, int argument)
FAILS(int, wosix_fstatat, int folder, const void *path, unsigned size, void *stat, unsigned flags)
FAILS(int, wosix_fstat, int fd, void *stat)
FAILS(int, wosix_getdents, int fd, void *to, unsigned size)
FAILS(int, wosix_tcgetwinsize, int fd, void *size)
FAILS(int, wosix_tcgetattr, int fd, void *settings)
FAILS(int, wosix_tcsetattr, int fd, int when, const void *settings)
FAILS(int, wosix_tcgetpgrp, int fd)
FAILS(int, wosix_tcsetpgrp, int fd, int group)
FAILS(int, wosix_kill, int pid, int signal)
FAILS(int, wosix_sigaction, int signal, const void *action, void *old)
FAILS(int, wosix_sigprocmask, int how, const void *set, void *old)
// These cannot fail. All four users are the same, so nobody seems to run with the rights of another one.
int wosix_getpid(void) { return 1; }
int wosix_getuid(void) { return 0; }
int wosix_geteuid(void) { return 0; }
int wosix_getgid(void) { return 0; }
int wosix_getegid(void) { return 0; }
