// Calls fork deep inside a call stack: main, six levels of recursion, qsort from
// the C library, and a comparison function that qsort calls through a pointer.
// Every level checks afterwards that its variables survived in both copies.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wosix.h"

static int counter = 100;
static int child = -1;
static int damaged;

static int compare(const void *a, const void *b) {
  if (child < 0) child = fork();
  return *(const int *)a - *(const int *)b;
}

__attribute__((noinline)) static int level(int n, int *values, int count) {
  char text[24];                           // in memory
  long long big = (1LL << 40) + n * 7;     // in wasm locals
  double fraction = n + 0.25;
  float small = n * 0.5f;
  snprintf(text, sizeof text, "level %d", n);

  int below = 0;
  if (n > 0)
    below = level(n - 1, values, count);
  else
    qsort(values, count, sizeof *values, compare);

  char expected[24];
  snprintf(expected, sizeof expected, "level %d", n);
  if (strcmp(text, expected) || big != (1LL << 40) + n * 7 || fraction != n + 0.25 ||
      small != n * 0.5f)
    damaged++;
  return below + n;
}

int main(void) {
  int values[] = {5, 3, 9, 1, 7, 2};
  int sum = level(6, values, 6);
  counter += child == 0 ? 1000 : 1;
  printf("%s: sorted %d%d%d%d%d%d, sum %d, damaged %d, counter %d\n",
         child == 0 ? "child" : "parent", values[0], values[1], values[2], values[3], values[4],
         values[5], sum, damaged, counter);
  if (child == 0) return 7;
  int status = 0;
  int pid = wait(&status);
  printf("parent: %s exited with %d\n", pid == child ? "child" : "someone else", status);
  return 0;
}
