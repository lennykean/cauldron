// Spends minutes in functions that call each other and contain no loop.
// `recursion indirect` does the same through function pointers.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wosix.h"

typedef unsigned (*step)(unsigned);
static volatile step table[2];

__attribute__((noinline)) static unsigned odd(unsigned n);
__attribute__((noinline)) static unsigned even(unsigned n) {
  return n < 2 ? n : odd(n - 1) + odd(n - 2) * 3;
}
static unsigned odd(unsigned n) { return n < 2 ? 1 : even(n - 1) * 5 + even(n - 2); }

static unsigned indirect_even(unsigned n) { return n < 2 ? n : table[1](n - 1) + table[1](n - 2) * 3; }
static unsigned indirect_odd(unsigned n) { return n < 2 ? 1 : table[0](n - 1) * 5 + table[0](n - 2); }

static void handler(int signal) {
  printf("interrupted by signal %d\n", signal);
  exit(0);
}

int main(int argc, char **argv) {
  table[0] = indirect_even;
  table[1] = indirect_odd;
  on_signal(SIGUSR1, handler);
  puts("started");
  printf("%u\n", argc > 1 && !strcmp(argv[1], "indirect") ? table[0](60) : even(60));
  return 1;
}
