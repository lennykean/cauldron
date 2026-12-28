/* vfork, together with the macro in unistd.h.
 *
 * vfork returns twice: first in the child, which uses the memory and the stack of its
 * parent, and later in the parent. A wasm function can only return once. But the
 * function that calls vfork is still there when the child ends or starts a program,
 * and so this comes back to it with longjmp.
 *
 * A child can call vfork itself, so there can be several places to come back to. */

#define _GNU_SOURCE
#include <errno.h>
#include <setjmp.h>
#include <unistd.h>
#include "syscall.h"

#define MAX_DEPTH 8

static jmp_buf places[MAX_DEPTH + 1];
static int depth;
static pid_t result;

/* What the compiler makes of longjmp in a program. See setjmp/wasm32/setjmp.c. */
_Noreturn void __wasm_longjmp(void *, int);

/* Like wosix_exit, for a child: then the call comes back. */
__attribute__((import_module("wosix_1"), import_name("exit")))
void __wosix_exit_child(int);

struct __jmp_buf_tag *__vfork_place(void)
{
	return places[depth];
}

/* The first return. The caller goes on as the child, or there was an error. */
pid_t __vfork_start(void)
{
	int error = depth == MAX_DEPTH ? -EAGAIN : wosix_vfork();
	if (error) return __syscall_ret(error);
	depth++;
	return 0;
}

/* The second return. */
pid_t __vfork_result(void)
{
	return result;
}

/* After the kernel has made this thread the parent's again. */
hidden _Noreturn void __vfork_end(pid_t child)
{
	result = child;
	__wasm_longjmp(places[--depth], 1);
}

/* For _exit. Does nothing if this is not a child. */
hidden void __vfork_exit(int status)
{
	if (!depth) return;
	pid_t child = wosix_getpid();
	__wosix_exit_child(status);
	__vfork_end(child);
}

/* A pointer to vfork leads here. There is nowhere to come back to. */
#undef vfork
pid_t vfork(void)
{
	return __syscall_ret(-ENOSYS);
}
