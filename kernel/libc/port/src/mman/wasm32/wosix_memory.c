/* Memory mappings, inside the program's one wasm memory.
 *
 * This hands out ranges of 4096-byte pages, behind the program's own data. The
 * wasm memory can grow but not shrink, so ranges that are given back are kept in
 * a list and used again. Each free range describes itself in its first bytes. */

#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include "syscall.h"

#define PAGE 4096UL
#define WASM_PAGE 65536UL
/* Grow by at least this much, and by an eighth of the current size. */
#define GROW_BY (4 * WASM_PAGE)

struct range {
	size_t size;
	struct range *next;
	/* Whether anything but this structure may be other than zero. */
	int is_used;
};

/* Free ranges in the order of their addresses, never next to each other. */
static struct range *first;
static int is_ready;

extern unsigned char __heap_base;

static size_t round_up(size_t size)
{
	return (size + PAGE - 1) & -PAGE;
}

/* Adds a range to the list, and joins it with its neighbors. */
static void give_back(char *start, size_t size, int is_used)
{
	struct range **at = &first, *before = 0;
	while (*at && (char *)*at < start) {
		before = *at;
		at = &before->next;
	}
	struct range *range = (void *)start;
	*range = (struct range){ size, *at, is_used };
	*at = range;
	struct range *next = range->next;
	if (next && start + size == (char *)next) {
		range->size += next->size;
		range->is_used |= next->is_used;
		range->next = next->next;
		*next = (struct range){ 0 };
	}
	if (before && (char *)before + before->size == start) {
		before->size += range->size;
		before->is_used |= range->is_used;
		before->next = range->next;
		*range = (struct range){ 0 };
	}
}

static int grow(size_t size)
{
	size_t now = __builtin_wasm_memory_size(0);
	size_t wanted = GROW_BY > now * WASM_PAGE / 8 ? GROW_BY : now * WASM_PAGE / 8;
	if (wanted < size) wanted = size;
	size_t pages = (wanted + WASM_PAGE - 1) / WASM_PAGE;
	size_t start = __builtin_wasm_memory_grow(0, pages);
	if (start == (size_t)-1) {
		/* Perhaps there is still room for what is really needed. */
		pages = (size + WASM_PAGE - 1) / WASM_PAGE;
		start = __builtin_wasm_memory_grow(0, pages);
		if (start == (size_t)-1) return -1;
	}
	give_back((char *)(start * WASM_PAGE), pages * WASM_PAGE, 0);
	return 0;
}

/* Returns pages that are all zero. */
hidden void *__wosix_take_pages(size_t size)
{
	size = round_up(size);
	if (!is_ready) {
		is_ready = 1;
		size_t start = round_up((size_t)&__heap_base);
		size_t end = __builtin_wasm_memory_size(0) * WASM_PAGE;
		if (start < end) give_back((char *)start, end - start, 0);
	}
	for (;;) {
		for (struct range **at = &first; *at; at = &(*at)->next) {
			struct range *range = *at, old = *range;
			if (old.size < size) continue;
			if (old.size > size) {
				struct range *rest = (void *)((char *)range + size);
				*rest = (struct range){ old.size - size, old.next, old.is_used };
				*at = rest;
			} else {
				*at = old.next;
			}
			memset(range, 0, old.is_used ? size : sizeof *range);
			return range;
		}
		if (grow(size)) return 0;
	}
}

hidden long __wosix_munmap(void *start, unsigned long len)
{
	if ((uintptr_t)start % PAGE || !len) return -EINVAL;
	give_back(start, round_up(len), 1);
	return 0;
}

/* Reads a part of a file into new pages. */
static long fill(char *to, size_t len, int fd, long long offset)
{
	while (len) {
		long count = __syscall(SYS_pread, fd, to, len, __SYSCALL_LL_PRW(offset));
		if (count == -EINTR) continue;
		if (count <= 0) return count;
		to += count;
		len -= count;
		offset += count;
	}
	return 0;
}

hidden long __wosix_brk_mmap(void *start, unsigned long len, int prot, int flags, int fd, long unit)
{
	if (!len) return -EINVAL;
	/* Pages that two processes share need the loader's help. */
	if ((flags & MAP_TYPE) != MAP_PRIVATE && (prot & PROT_WRITE)) return -ENODEV;
	if (flags & MAP_FIXED) {
		/* Only replacing something by zeros, which is what allocators do. */
		if (!(flags & MAP_ANONYMOUS) || (uintptr_t)start % PAGE) return -EINVAL;
		memset(start, 0, round_up(len));
		return (long)start;
	}
	char *pages = __wosix_take_pages(len);
	if (!pages) return -ENOMEM;
	if (!(flags & MAP_ANONYMOUS)) {
		long error = fill(pages, len, fd, unit * (long long)SYSCALL_MMAP2_UNIT);
		if (error) {
			__wosix_munmap(pages, len);
			return error;
		}
	}
	return (long)pages;
}

hidden long __wosix_mremap(void *start, unsigned long old, unsigned long new, int flags, void *to)
{
	char *from = start;
	old = round_up(old);
	new = round_up(new);
	if ((uintptr_t)start % PAGE || !new || flags & ~MREMAP_MAYMOVE) return -EINVAL;
	if (new < old) give_back(from + new, old - new, 1);
	if (new <= old) return (long)start;
	/* Is there room right behind it? */
	for (struct range **at = &first; *at && (char *)*at <= from + old; at = &(*at)->next) {
		struct range *range = *at, next = *range;
		if ((char *)range != from + old || next.size < new - old) continue;
		size_t more = new - old;
		if (next.size > more) {
			struct range *rest = (void *)((char *)range + more);
			*rest = (struct range){ next.size - more, next.next, next.is_used };
			*at = rest;
		} else {
			*at = next.next;
		}
		memset(range, 0, next.is_used ? more : sizeof *range);
		return (long)start;
	}
	if (!(flags & MREMAP_MAYMOVE)) return -ENOMEM;
	char *pages = __wosix_take_pages(new);
	if (!pages) return -ENOMEM;
	memcpy(pages, start, old);
	give_back(start, old, 1);
	return (long)pages;
}

/* Nothing that a program can map is ever written back. */
hidden long __wosix_msync(void *start, unsigned long len)
{
	return 0;
}
