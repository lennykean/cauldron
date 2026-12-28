/* There is no /proc yet to ask for the name. But the number of a terminal in /dev/pts
 * says which one it is. */

#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>

#define PTS 136

int ttyname_r(int fd, char *name, size_t size)
{
	struct stat st;
	if (!isatty(fd) || fstat(fd, &st)) return errno;
	int length = major(st.st_rdev) == PTS
		? snprintf(name, size, "/dev/pts/%d", (int)minor(st.st_rdev))
		: snprintf(name, size, "/dev/tty");
	return length < size ? 0 : ERANGE;
}
