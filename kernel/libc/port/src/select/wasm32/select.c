#include <errno.h>
#include <sys/select.h>
#include <time.h>
#include "syscall.h"

int select(int n, fd_set *restrict rfds, fd_set *restrict wfds, fd_set *restrict efds,
	struct timeval *restrict tv)
{
	struct timespec ts;
	if (tv) {
		if (tv->tv_sec < 0 || tv->tv_usec < 0) return __syscall_ret(-EINVAL);
		ts.tv_sec = tv->tv_sec + tv->tv_usec / 1000000;
		ts.tv_nsec = tv->tv_usec % 1000000 * 1000;
	}
	return pselect(n, rfds, wfds, efds, tv ? &ts : 0, 0);
}
