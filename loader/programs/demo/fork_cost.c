// Forks ten times with a given amount of memory in use, in MiB.
#include <stdlib.h>
#include <string.h>
#include "wosix.h"

int main(int argc, char **argv) {
  size_t size = (size_t)atoi(argv[1]) << 20;
  char *memory = malloc(size + 1);
  memset(memory, 1, size + 1);
  for (int i = 0; i < 10; i++) {
    if (fork() == 0) return memory[size] == 1 ? 0 : 1;
    int status;
    wait(&status);
    if (status) return 2;
  }
  return 0;
}
