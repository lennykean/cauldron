// Compute loops that time themselves, so that start-up is not counted.
// Built once as an ordinary static x86-64 Linux program. The same file runs
// natively and in the browser.
//
// usage: compute NAME SCALE
// prints: NAME NANOSECONDS CHECKSUM
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static uint64_t now(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000000000ull + ts.tv_nsec;
}

// Arithmetic in registers. No memory access, one branch per round.
static uint64_t alu(long n) {
  uint64_t x = 88172645463325252ull, sum = 0;
  for (long i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    sum += x;
  }
  return sum;
}

// Many small loads and stores: count the primes below n.
static uint64_t sieve(long n) {
  uint8_t *composite = calloc(n, 1);
  uint64_t count = 0;
  for (long i = 2; i < n; i++) {
    if (composite[i]) continue;
    count++;
    for (long j = i * 2; j < n; j += i) composite[j] = 1;
  }
  free(composite);
  return count;
}

// Calls, returns and stack traffic.
__attribute__((noinline)) static uint64_t fib(long n) {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

// Double-precision floating point (SSE2).
static uint64_t mandel(long n) {
  uint64_t total = 0;
  for (long py = 0; py < n; py++) {
    for (long px = 0; px < n; px++) {
      double x0 = 3.0 * px / n - 2.0, y0 = 2.0 * py / n - 1.0, x = 0, y = 0;
      int i = 0;
      while (i < 100 && x * x + y * y < 4) {
        double t = x * x - y * y + x0;
        y = 2 * x * y + y0;
        x = t;
        i++;
      }
      total += i;
    }
  }
  return total;
}

// Branchy pointer code with indirect calls: sort, then look things up.
static int cmp(const void *a, const void *b) {
  uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
  return (x > y) - (x < y);
}
static uint64_t sort(long n) {
  uint32_t *v = malloc(n * sizeof *v), x = 2463534242u;
  uint64_t sum = 0;
  for (long i = 0; i < n; i++) {
    x ^= x << 13, x ^= x >> 17, x ^= x << 5;
    v[i] = x;
  }
  qsort(v, n, sizeof *v, cmp);
  for (long i = 0; i < n; i++) {
    uint32_t key = v[(i * 7919) % n];
    sum += (uint32_t *)bsearch(&key, v, n, sizeof *v, cmp) - v;
  }
  free(v);
  return sum;
}

int main(int argc, char **argv) {
  if (argc != 3) return 2;
  long n = atol(argv[2]);
  uint64_t sum, t = now();
  if (!strcmp(argv[1], "alu")) sum = alu(n);
  else if (!strcmp(argv[1], "sieve")) sum = sieve(n);
  else if (!strcmp(argv[1], "fib")) sum = fib(n);
  else if (!strcmp(argv[1], "mandel")) sum = mandel(n);
  else if (!strcmp(argv[1], "sort")) sum = sort(n);
  else return 2;
  t = now() - t;
  printf("%s %llu %llu\n", argv[1], (unsigned long long)t, (unsigned long long)sum);
  return 0;
}
