// A signal handler calls fork while the program is inside a loop. Both copies
// return from the handler and finish the loop.
#include <stdio.h>
#include "wosix.h"

static volatile int pid = -1;

static void handler(int signal) {
  int marker = signal * 3;
  pid = fork();
  if (marker != signal * 3) puts("handler damaged");
}

int main(void) {
  on_signal(SIGUSR1, handler);
  puts("started");
  unsigned long long rounds = 0;
  unsigned x = 2463534242u;
  while (pid < 0) {
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    rounds++;
  }
  printf("%s: %llu rounds, %u\n", pid ? "parent" : "child", rounds, x);
  if (pid) {
    int status;
    wait(&status);
  }
  return 0;
}
