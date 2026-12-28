/* setjmp and longjmp.
 *
 * The compiler turns longjmp into a wasm exception, and catches it in every
 * function that calls setjmp. It also calls the functions below: one to note a
 * setjmp, one to find out whether an exception belongs to a setjmp of this
 * function call, and one to throw.
 *
 * jmp_buf holds which function call it belongs to, and which of its setjmps. */

#include <stdint.h>
#include <stddef.h>
#include "libc.h"

struct jump {
	void *call;
	uint32_t label;
	/* What the exception carries. The compiler reads this. */
	struct { void *env; int value; } arg;
};

_Static_assert(sizeof(struct jump) == 16, "bits/setjmp.h");

__asm__(
	".tagtype __c_longjmp i32\n"
	".globl __c_longjmp\n"
	"__c_longjmp:\n"
);

void __wasm_setjmp(void *env, uint32_t label, void *call)
{
	struct jump *jump = env;
	if (!label || !call) __builtin_trap();
	jump->call = call;
	jump->label = label;
}

uint32_t __wasm_setjmp_test(void *env, void *call)
{
	struct jump *jump = env;
	if (!jump->label || !call) __builtin_trap();
	return jump->call == call ? jump->label : 0;
}

/* The signal handler that runs, see wosix_signal.c. */
struct handler_call { struct handler_call *outer; };
hidden extern struct handler_call *__wosix_handler;

_Noreturn void __wasm_longjmp(void *env, int value)
{
	struct jump *jump = env;
	/* `call` is an address on the stack. This leaves the handlers below it. */
	while (__wosix_handler && jump->call > (void *)__wosix_handler)
		__wosix_handler = __wosix_handler->outer;
	/* setjmp must not seem to return 0 a second time. */
	jump->arg.env = env;
	jump->arg.value = value ? value : 1;
	__builtin_wasm_throw(1, &jump->arg);
}
