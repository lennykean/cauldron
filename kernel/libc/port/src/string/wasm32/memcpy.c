#include <string.h>
#include <stdint.h>

/* wasm has an instruction for this, but starting it costs about as much as
 * copying 32 bytes. */
#define SMALL 32

void *memcpy(void *restrict to, const void *restrict from, size_t count)
{
	unsigned char *d = to;
	const unsigned char *s = from;
	if (count > SMALL) {
		__asm__ volatile (
			"local.get %0\n\tlocal.get %1\n\tlocal.get %2\n\tmemory.copy 0, 0"
			: : "r"(d), "r"(s), "r"(count) : "memory");
		return to;
	}
	/* wasm allows any alignment. */
	typedef uint64_t __attribute__((__may_alias__, __aligned__(1))) word;
	for (; count >= 8; count -= 8, d += 8, s += 8) *(word *)d = *(const word *)s;
	while (count--) *d++ = *s++;
	return to;
}
