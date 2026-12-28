// Calls fork through a direct tail call and through an indirect tail call.
#include <stdio.h>
#include "wosix.h"

typedef int (*fn_t)(void);

__attribute__((noinline)) static int do_direct_tail_fork(void) {
  __attribute__((musttail)) return fork();
}

static int call_fork(void) {
  __attribute__((musttail)) return fork();
}

static fn_t volatile target = call_fork;

__attribute__((noinline)) static int do_indirect_tail_fork(void) {
  __attribute__((musttail)) return target();
}

int main(void) {
  int marker = 42;
  int p1 = do_direct_tail_fork();
  if (p1 == 0) {
    printf("child1 %d\n", marker);
    return 11;
  }
  int s1 = 0;
  int w1 = wait(&s1);

  int p2 = do_indirect_tail_fork();
  if (p2 == 0) {
    printf("child2 %d\n", marker + 1);
    return 12;
  }
  int s2 = 0;
  int w2 = wait(&s2);
  printf("parent %d %d %d %d\n", w1 == p1, s1, w2 == p2, s2);
  return 0;
}
