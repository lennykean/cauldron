#include <stdint.h>
#include "libc.h"

extern hidden uintptr_t __wosix_thread;

/* Returns 1: it worked, but there can be no second thread. pthread_create then
 * fails with ENOSYS. */
hidden int __set_thread_area(void *p)
{
	__wosix_thread = (uintptr_t)p;
	return 1;
}
