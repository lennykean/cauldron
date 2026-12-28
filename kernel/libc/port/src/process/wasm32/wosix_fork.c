/* fork.
 *
 * wasm hides the stack of a program, so nobody can copy it from outside. But Asyncify,
 * a part of Binaryen, can change a program so that it takes its stack down by itself:
 * every function writes its variables to a buffer and returns. Later the same functions
 * are called again, read their variables back, and go on where they were. wosix-cc
 * runs Asyncify on every program that links this file.
 *
 * So fork takes the stack down, has the kernel copy the memory, and builds the stack up
 * again: once in the parent, and once in a new instance of the program, which is the
 * child. */

#include <errno.h>
#include <stdint.h>
#include "syscall.h"

#define ASYNCIFY(name) __attribute__((import_module("asyncify"), import_name(#name)))
ASYNCIFY(start_unwind) void __asyncify_start_unwind(void *);
ASYNCIFY(stop_unwind) void __asyncify_stop_unwind(void);
ASYNCIFY(start_rewind) void __asyncify_start_rewind(void *);
ASYNCIFY(stop_rewind) void __asyncify_stop_rewind(void);

/* Functions without calls can use this much below the stack pointer. */
#define RED_ZONE 128

hidden void __wosix_main(void);
hidden extern void *__wosix_handler;
extern char __stack_low[];

static struct {
	/* Asyncify's part: where the buffer goes on, and where it ends. */
	char *at, *end;
	/* Ours. */
	enum { NORMAL, UNWINDING, REWINDING } phase;
	uintptr_t stack_pointer;
	int result;
} state;

/* What the child needs of the memory. The buffer is in the unused part of the stack. */
static struct wosix_range ranges[2];

#define GET_STACK_POINTER(to) \
	__asm__(".globaltype __stack_pointer, i32\nglobal.get __stack_pointer\nlocal.set %0" : "=r"(to))
#define SET_STACK_POINTER(from) \
	__asm__(".globaltype __stack_pointer, i32\nlocal.get %0\nglobal.set __stack_pointer" : : "r"(from))

/* Asyncify knows that this function changes how the program runs, because of the calls
 * in it, and only prepares the ones above it. So nothing may happen here after
 * start_unwind, and the compiler may not put this into another function. */
hidden __attribute__((noinline)) int __wosix_fork(void)
{
	if (state.phase == REWINDING) {
		state.phase = NORMAL;
		__asyncify_stop_rewind();
		return state.result;
	}
	/* Below a signal handler, there are functions of the kernel on the stack. */
	if (__wosix_handler) return -EAGAIN;
	GET_STACK_POINTER(state.stack_pointer);
	state.at = __stack_low + 16;
	state.end = (char *)(state.stack_pointer - RED_ZONE);
	if (state.end < state.at) return -ENOMEM;
	state.phase = UNWINDING;
	__asyncify_start_unwind(&state);
	return 0;
}

/* Makes __wosix_main build the stack up again, down to __wosix_fork. */
static inline __attribute__((always_inline)) void rebuild(void)
{
	state.phase = REWINDING;
	__asyncify_start_rewind(&state);
}

/* Runs the program, and again after every fork. All signals are blocked while the
 * stack is down, so no handler can write over the buffer. This and the next function
 * must not keep anything in memory on the stack: in the child, that place belongs to
 * another function. */
static inline __attribute__((always_inline)) void run(void)
{
	for (;;) {
		__wosix_main();
		if (state.phase != UNWINDING) return;
		__asyncify_stop_unwind();
		uintptr_t end = state.stack_pointer - RED_ZONE;
		ranges[0] = (struct wosix_range){ (uintptr_t)__stack_low, state.at - __stack_low };
		ranges[1] = (struct wosix_range){ end, __builtin_wasm_memory_size(0) * 65536 - end };
		state.result = wosix_fork(&state, ranges, 2);
		rebuild();
	}
}

/* crt1.c has a simpler one for programs that do not use fork. */
hidden void __wosix_run(void)
{
	run();
}

/* The start of the child. */
__attribute__((export_name("wosix_forked")))
void __wosix_forked(void *unused)
{
	SET_STACK_POINTER(state.stack_pointer);
	state.result = 0;
	rebuild();
	run();
}
