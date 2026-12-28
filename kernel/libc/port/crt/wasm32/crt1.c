/* The start of every program.
 *
 * Linux puts the arguments, the environment and some facts about the system on
 * the stack of a new program. wosix has `getargs` for the first two. This builds
 * the same list of pointers from it, so that the rest of musl does not notice. */

#include <elf.h>
#include <stddef.h>
#include "libc.h"
#include "wosix.h"

int __main_void(void);
int __libc_start_main(int (*)(), int, char **, void (*)(), void (*)(), void (*)());
void __wasm_call_ctors(void);
hidden void *__wosix_take_pages(size_t);
hidden extern int __wosix_argc;
hidden extern char **__wosix_argv;

/* Global constructors. The linker collects them in one function. */
hidden void __libc_start_init(void)
{
	__wasm_call_ctors();
}

/* Global destructors. The compiler registers them with atexit instead. */
hidden void __libc_exit_fini(void)
{
}

static int call_main(int argc, char **argv, char **envp)
{
	return __main_void();
}

/* The program, from its first function on. */
hidden __attribute__((noinline)) void __wosix_main(void)
{
	size_t size = wosix_getargs(0, 0);
	char *text = __wosix_take_pages(size);
	wosix_getargs(text, size);
	struct wosix_args_header *header = (void *)text;
	size_t argc = header->args_count, envc = header->env_count;

	const size_t facts[] = {
		AT_PAGESZ, 4096,
		AT_UID, wosix_getuid(), AT_EUID, wosix_geteuid(),
		AT_GID, wosix_getgid(), AT_EGID, wosix_getegid(),
		AT_NULL, 0,
	};
	char **list = __wosix_take_pages((argc + envc + 2) * sizeof *list + sizeof facts);
	char **at = list;
	text += sizeof *header;
	for (size_t i = 0; i < argc + envc; i++) {
		if (i == argc) *at++ = 0;
		*at++ = text;
		while (*text++);
	}
	if (!envc) *at++ = 0;
	*at++ = 0;
	for (size_t i = 0; i < sizeof facts / sizeof *facts; i++) *at++ = (char *)facts[i];

	__wosix_argc = argc;
	__wosix_argv = list;
	__libc_start_main(call_main, argc, list, 0, 0, 0);
}

/* A program that uses fork has another one, see wosix_fork.c. */
static void run(void)
{
	__wosix_main();
}
weak_alias(run, __wosix_run);

__attribute__((export_name("_start")))
void _start(void)
{
	__wosix_run();
}
