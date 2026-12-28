/* select and pselect, on top of poll. */

#define _GNU_SOURCE
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <sys/select.h>
#include <time.h>
#include "syscall.h"

int pselect(int n, fd_set *restrict rfds, fd_set *restrict wfds, fd_set *restrict efds,
	const struct timespec *restrict ts, const sigset_t *restrict mask)
{
	if (n < 0 || n > FD_SETSIZE) return __syscall_ret(-EINVAL);
	struct pollfd list[n + 1];
	nfds_t count = 0;
	for (int fd = 0; fd < n; fd++) {
		int events = (rfds && FD_ISSET(fd, rfds) ? POLLIN : 0)
			| (wfds && FD_ISSET(fd, wfds) ? POLLOUT : 0)
			| (efds && FD_ISSET(fd, efds) ? POLLPRI : 0);
		if (events) list[count++] = (struct pollfd){ .fd = fd, .events = events };
	}
	if (ppoll(list, count, ts, mask) < 0) return -1;
	for (nfds_t i = 0; i < count; i++) {
		if (list[i].revents & POLLNVAL) return __syscall_ret(-EBADF);
	}
	if (rfds) FD_ZERO(rfds);
	if (wfds) FD_ZERO(wfds);
	if (efds) FD_ZERO(efds);
	int ready = 0;
	for (nfds_t i = 0; i < count; i++) {
		int fd = list[i].fd, events = list[i].events, found = list[i].revents;
		/* The end of a file counts as something to read, and an error as room to
		 * write, so that the program finds out. */
		if (events & POLLIN && found & (POLLIN | POLLHUP | POLLERR)) FD_SET(fd, rfds), ready++;
		if (events & POLLOUT && found & (POLLOUT | POLLERR)) FD_SET(fd, wfds), ready++;
		if (events & POLLPRI && found & POLLPRI) FD_SET(fd, efds), ready++;
	}
	return ready;
}
