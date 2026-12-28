/* In wasm, a function must be called with exactly the parameters it has. So the
 * compiler gives `main` another name for each way to declare it, and here is the
 * way from one to the other. A program with `int main(void)` has its own
 * __main_void, and does not link this. */

#include "libc.h"

extern hidden int __wosix_argc;
extern hidden char **__wosix_argv;

int __main_argc_argv(int, char **);

int __main_void(void)
{
	return __main_argc_argv(__wosix_argc, __wosix_argv);
}
