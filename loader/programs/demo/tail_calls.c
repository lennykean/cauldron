// An interpreter without any loop or recursion: every instruction ends with a tail
// call to the next one, as in the fastest interpreters for C. The stack never
// grows, and there is no loop where a check-in could go.
#include <stdio.h>
#include <stdlib.h>
#include "wosix.h"

typedef unsigned (*op)(const unsigned char *pc, unsigned a, unsigned b, unsigned n);
#define NEXT(a, b, n) __attribute__((musttail)) return table[*pc](pc + 1, a, b, n)
#define OP(name) static unsigned name(const unsigned char *pc, unsigned a, unsigned b, unsigned n)

OP(op_add);
OP(op_mix);
OP(op_swap);
OP(op_again);
OP(op_end);
static const op table[] = {op_add, op_mix, op_swap, op_again, op_end};
static const unsigned char program[] = {0, 1, 2, 0, 1, 3, 4};

OP(op_add) { NEXT(a + b, b, n); }
OP(op_mix) { NEXT(a ^ (a << 13) ^ (b >> 3), b + 1, n); }
OP(op_swap) { NEXT(b, a, n); }
OP(op_again) {
  if (n > 1) pc = program;
  NEXT(a, b, n - 1);
}
OP(op_end) { return a ^ b; }

static volatile int received;
static void handler(int signal) { received = signal; }

int main(int argc, char **argv) {
  on_signal(SIGUSR1, handler);
  puts("started");
  unsigned rounds = argc > 1 ? (unsigned)atoi(argv[1]) : 200000;
  // A value on the stack below the interpreter
  unsigned result = 7 * table[program[0]](program + 1, 1, 2, rounds);
  printf("tail calls %u, signal %d\n", result, received);
  return 0;
}
