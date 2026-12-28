/* `ioctl` is Linux's way to the terminal. wosix has a call for each purpose, as
 * POSIX does. */

#include <errno.h>
#include <sys/ioctl.h>
#include <termios.h>
#include "syscall.h"

hidden long __wosix_ioctl(int fd, int request, void *argument)
{
	int result;
	switch (request) {
	case TCGETS: return wosix_tcgetattr(fd, argument);
	case TCSETS: return wosix_tcsetattr(fd, TCSANOW, argument);
	case TCSETSW: return wosix_tcsetattr(fd, TCSADRAIN, argument);
	case TCSETSF: return wosix_tcsetattr(fd, TCSAFLUSH, argument);
	case TIOCGWINSZ: return wosix_tcgetwinsize(fd, argument);
	case TIOCGPGRP:
		result = wosix_tcgetpgrp(fd);
		if (result < 0) return result;
		*(int *)argument = result;
		return 0;
	case TIOCSPGRP: return wosix_tcsetpgrp(fd, *(int *)argument);
	case FIONBIO:
		result = wosix_fcntl(fd, WOSIX_F_GETFL, 0);
		if (result < 0) return result;
		result = *(int *)argument ? result | WOSIX_O_NONBLOCK : result & ~WOSIX_O_NONBLOCK;
		return wosix_fcntl(fd, WOSIX_F_SETFL, result);
	case FIOCLEX: return wosix_fcntl(fd, WOSIX_F_SETFD, WOSIX_FD_CLOEXEC);
	case FIONCLEX: return wosix_fcntl(fd, WOSIX_F_SETFD, 0);
	}
	/* Is it an open file at all? */
	result = wosix_fcntl(fd, WOSIX_F_GETFD, 0);
	return result < 0 ? result : -ENOTTY;
}
