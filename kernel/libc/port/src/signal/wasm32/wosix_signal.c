/* Signal handlers. The kernel calls __wosix_run_handler, which every program has
 * that sets a handler. The library knows what siginfo_t looks like, and the
 * kernel does not have to. */

#include <signal.h>
#include <string.h>
#include <ucontext.h>
#include "syscall.h"

hidden long __wosix_sigaction(int signal, const void *new, void *old)
{
	return wosix_sigaction(signal, new, old);
}

/* The handler that runs, and the one that it interrupted. fork has to know whether
 * there is one, and longjmp can leave them. This is on the stack, so its address says
 * which functions are below the handler. */
struct handler_call { struct handler_call *outer; };
hidden extern struct handler_call *__wosix_handler;

__attribute__((export_name("wosix_signal"), noinline))
void __wosix_run_handler(void *handler, int signal, unsigned flags,
	int code, int pid, unsigned uid, int status)
{
	/* Small functions keep data below the stack pointer, up to 128 bytes. The
	 * handler can interrupt one of them, so it must stay clear of that. */
	volatile char red_zone[128];
	red_zone[0] = 0;
	struct handler_call call = { __wosix_handler };
	__wosix_handler = &call;

	if (!(flags & SA_SIGINFO)) {
		((void (*)(int))handler)(signal);
		__wosix_handler = call.outer;
		return;
	}
	siginfo_t info = { .si_signo = signal, .si_code = code };
	info.si_pid = pid;
	info.si_uid = uid;
	if (signal == SIGCHLD) info.si_status = status;
	ucontext_t context = { 0 };
	((void (*)(int, siginfo_t *, void *))handler)(signal, &info, &context);
	__wosix_handler = call.outer;
}
