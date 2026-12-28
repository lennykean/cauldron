#include <string.h>

void *memset(void *to, int byte, size_t count)
{
	unsigned char *d = to;
	if (count > 32) {
		__asm__ volatile (
			"local.get %0\n\tlocal.get %1\n\tlocal.get %2\n\tmemory.fill 0"
			: : "r"(d), "r"(byte), "r"(count) : "memory");
		return to;
	}
	while (count--) *d++ = byte;
	return to;
}
