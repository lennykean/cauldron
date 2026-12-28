// A tight arithmetic loop: one long chain of integer operations.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

int main(int argc, char **argv) {
  uint32_t rounds = argc > 1 ? (uint32_t)atoi(argv[1]) : 25000000;
  uint32_t x = 2463534242u, sum = 0;
  for (uint32_t i = 0; i < rounds; i++) {
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    sum += x;
  }
  printf("arith %u\n", sum);
  return 0;
}
