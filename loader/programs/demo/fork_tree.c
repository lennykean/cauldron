// Three forks in a loop make eight processes. Each one prints the path of
// return values that led to it.
#include <stdio.h>
#include "wosix.h"

int main(void) {
  char path[4] = "";
  int children = 0;
  for (int i = 0; i < 3; i++) {
    int pid = fork();
    path[i] = pid == 0 ? 'c' : 'p';
    children = pid == 0 ? 0 : children + 1;
  }
  int code = 0;
  for (int i = 0; i < children; i++) {
    int status;
    wait(&status);
    code += status;
  }
  printf("path %s\n", path);
  return code + 1;  // so the first process returns the number of processes
}
