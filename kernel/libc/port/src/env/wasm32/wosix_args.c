#include <stdint.h>

/* Set by _start. */
int __wosix_argc;
char **__wosix_argv;

/* The thread pointer. See pthread_arch.h. */
uintptr_t __wosix_thread;

/* The signal handler that runs, or 0. See wosix_signal.c. */
struct handler_call *__wosix_handler;
