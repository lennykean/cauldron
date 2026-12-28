// Which forbidden memory accesses does a program notice? On Linux, each of these
// raises SIGSEGV. Go and Java depend on that.
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <sys/mman.h>

static sigjmp_buf back;
static void handler(int sig) { siglongjmp(back, sig); }

#define TRY(name, access)                                            \
  if (!sigsetjmp(back, 1)) {                                         \
    access;                                                          \
    printf("%-28s nothing happens\n", name);                         \
  } else {                                                           \
    printf("%-28s SIGSEGV\n", name);                                 \
  }

int main(void) {
  signal(SIGSEGV, handler);
  volatile int *null = 0, value;
  volatile int *none = mmap(0, 4096, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  volatile int *ro = mmap(0, 4096, PROT_READ, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  volatile int *gone = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  munmap((void *)gone, 4096);
  TRY("read address 0", value = *null);
  TRY("write address 0", *null = 1);
  TRY("read a protected page", value = *none);
  TRY("write a read-only page", *ro = 1);
  TRY("read a freed page", value = *gone);
  return 0;
}
