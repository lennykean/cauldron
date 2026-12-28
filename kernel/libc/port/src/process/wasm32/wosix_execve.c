#include <sys/types.h>
#include "program.h"
#include "libc.h"

/* A program that uses vfork has the real one, see vfork.c. */
static void dummy(pid_t child) {}
weak_alias(dummy, __vfork_end);

hidden long __wosix_execve(const char *path, char *const *argv, char *const *envp)
{
	WOSIX_OPTIONS(options, path, argv, envp);
	int result = wosix_exec(&options, sizeof options);
	/* In a child of vfork, the program runs elsewhere. */
	if (result > 0) __vfork_end(result);
	return result;
}
