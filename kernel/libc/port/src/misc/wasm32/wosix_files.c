/* Calls on files that wosix does in another way than Linux. */

#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <string.h>
#include <sys/uio.h>
#include <time.h>
#include "syscall.h"

/* wosix does not add a zero byte. Linux counts it in the result. */
hidden long __wosix_getcwd(char *to, unsigned long size)
{
	if (!size) return -ERANGE;
	long len = wosix_getcwd(to, size - 1);
	if (len < 0) return len;
	to[len] = 0;
	return len + 1;
}

hidden long __wosix_seek(int fd, long long offset, long long *result, int whence)
{
	*result = wosix_lseek(fd, offset, whence);
	return *result < 0 ? *result : 0;
}

hidden long __wosix_truncate(const char *path, long long size)
{
	int fd = wosix_openat(WOSIX_AT_FDCWD, path, strlen(path), WOSIX_O_WRONLY | WOSIX_O_CLOEXEC, 0);
	if (fd < 0) return fd;
	int result = wosix_ftruncate(fd, size);
	wosix_close(fd);
	return result;
}

/* wosix has one buffer per call. Reading less than asked for is always allowed,
 * so this only fills the first buffer that is not empty. */
hidden long __wosix_readv(int fd, const void *list, int count, long long offset, int has_offset)
{
	const struct iovec *iov = list;
	if ((unsigned)count > IOV_MAX) return -EINVAL;
	while (count > 1 && !iov->iov_len) iov++, count--;
	if (!count) return 0;
	return has_offset
		? wosix_pread(fd, iov->iov_base, iov->iov_len, offset)
		: wosix_read(fd, iov->iov_base, iov->iov_len);
}

/* Small writes go out in one piece, so that lines from different programs do not
 * mix. For large ones, writing less than asked for is allowed as well. */
hidden long __wosix_writev(int fd, const void *list, int count, long long offset, int has_offset)
{
	const struct iovec *iov = list;
	char together[1024];
	size_t total = 0;
	if ((unsigned)count > IOV_MAX) return -EINVAL;
	while (count > 1 && !iov->iov_len) iov++, count--;
	if (!count) return 0;
	const char *data = iov->iov_base;
	size_t len = iov->iov_len;
	if (count > 1) {
		for (int i = 0; i < count && total <= sizeof together; i++) total += iov[i].iov_len;
		if (total <= sizeof together) {
			char *at = together;
			for (int i = 0; i < count; i++) at = mempcpy(at, iov[i].iov_base, iov[i].iov_len);
			data = together;
			len = total;
		}
	}
	return has_offset ? wosix_pwrite(fd, data, len, offset) : wosix_write(fd, data, len);
}

/* wosix has two clocks. Linux has variants of them. */
hidden long __wosix_clock(int clock, void *to, int resolution)
{
	switch (clock) {
	case CLOCK_REALTIME_COARSE: clock = CLOCK_REALTIME; break;
	case CLOCK_MONOTONIC_RAW:
	case CLOCK_MONOTONIC_COARSE:
	case CLOCK_BOOTTIME: clock = CLOCK_MONOTONIC; break;
	}
	if (!resolution) return wosix_clock_gettime(clock, to);
	if (clock != CLOCK_REALTIME && clock != CLOCK_MONOTONIC) return -EINVAL;
	/* What a browser offers. */
	if (to) *(struct timespec *)to = (struct timespec){ .tv_nsec = 5000 };
	return 0;
}
