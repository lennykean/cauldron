/* `send`, `recv` and what is like them: messages with one piece of data. */

#include <sys/socket.h>
#include "syscall.h"

hidden long __wosix_sendto(int fd, const void *data, unsigned long len, int flags, const void *address, unsigned address_len)
{
	struct wosix_iovec piece = { (void *)data, len };
	struct wosix_msghdr message = { .name = (void *)address, .name_len = address_len, .iov = &piece, .iov_count = 1 };
	return wosix_sendmsg(fd, &message, flags);
}

hidden long __wosix_recvfrom(int fd, void *buffer, unsigned long len, int flags, void *address, unsigned *address_len)
{
	struct wosix_iovec piece = { buffer, len };
	struct wosix_msghdr message = { .iov = &piece, .iov_count = 1 };
	if (address) {
		message.name = address;
		message.name_len = *address_len;
	}
	long result = wosix_recvmsg(fd, &message, flags);
	if (result >= 0 && address) *address_len = message.name_len;
	return result;
}
