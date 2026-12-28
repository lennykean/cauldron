// Calculates in a loop that only a signal handler can end. The loop makes no
// calls, so without check-ins the handler could never run.
#include <stdio.h>
#include "wosix.h"

static volatile int received;

static void handler(int signal) {
  received++;
  printf("handler: signal %d, number %d\n", signal, received);
}

int main(void) {
  on_signal(SIGUSR1, handler);
  puts("started");
  unsigned long long rounds = 0;
  unsigned x = 2463534242u;
  while (received < 3) {
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    rounds++;
  }
  printf("loop ended after %llu rounds with %u\n", rounds, x);
  return 0;
}
