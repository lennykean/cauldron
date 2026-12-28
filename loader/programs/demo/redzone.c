// The array in `leaf` is small and `leaf` calls nothing. LLVM then leaves the
// stack pointer alone and keeps the array below it. A handler that starts at
// the stack pointer would overwrite the array.
#include <stdio.h>
#include <string.h>
#include "wosix.h"

static volatile int received;

static void handler(int signal) {
  volatile char scratch[512];
  for (unsigned i = 0; i < sizeof scratch; i++) scratch[i] = (char)0xaa;
  received++;
}

__attribute__((noinline)) static unsigned leaf(void) {
  volatile unsigned a[24];
  for (unsigned i = 0; i < 24; i++) a[i] = i * 1000;
  while (received < 1) a[23] = 23000;
  unsigned sum = 0;
  for (unsigned i = 0; i < 24; i++) sum += a[i];
  return sum;
}

int main(void) {
  on_signal(SIGUSR1, handler);
  puts("started");
  unsigned sum = leaf();
  printf("array is %s: %u\n", sum == 276000 ? "intact" : "DAMAGED", sum);
  return 0;
}
