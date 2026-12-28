/* sigsetjmp is a macro, because the compiler only knows setjmp. See setjmp.h. */

#include <setjmp.h>
#include <signal.h>

void __sigsetjmp_save(sigjmp_buf buf, int save)
{
	buf->__fl = save;
	if (save) sigprocmask(SIG_SETMASK, 0, (void *)buf->__ss);
}
