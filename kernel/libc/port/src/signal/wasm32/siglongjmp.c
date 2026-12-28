#include <setjmp.h>
#include <signal.h>

/* What the compiler makes of longjmp in a program. See setjmp/wasm32/setjmp.c. */
_Noreturn void __wasm_longjmp(void *, int);

_Noreturn void siglongjmp(sigjmp_buf buf, int value)
{
	if (buf->__fl) sigprocmask(SIG_SETMASK, (void *)buf->__ss, 0);
	__wasm_longjmp(buf, value);
}
