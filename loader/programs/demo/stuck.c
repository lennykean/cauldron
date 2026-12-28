// An empty endless loop. Its handler for Ctrl-C ends the program.
#include <stdio.h>
#include <stdlib.h>
#include "wosix.h"

static void quit(int signal) {
  printf("interrupted by signal %d\n", signal);
  exit(130);
}

int main(void) {
  on_signal(SIGINT, quit);
  puts("stuck");
  for (;;) {
  }
}
