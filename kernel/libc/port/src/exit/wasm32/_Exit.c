#include <stdlib.h>
#include "libc.h"
#include "syscall.h"

/* A program that uses vfork has the real one, see vfork.c. */
static void dummy(int status) {}
weak_alias(dummy, __vfork_exit);

_Noreturn void _Exit(int status)
{
	__vfork_exit(status);
	wosix_exit(status);
}
