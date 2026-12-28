// Runs the programs of programs.c and numbers.c on this PC, to compare.
//   native NAME SIZE ROUNDS
// Prints the result, and for each round how long it took, in microseconds of this thread. So it
// does not matter much what else the PC does.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define PROGRAMS(X) X(sieve) X(matrix) X(copy) X(sha256) X(fib) X(sort) X(tree) X(hash) X(bytecode) X(json) \
    X(planets) X(mandelbrot) X(convert) X(singles) X(text) X(pixels)
#define DECLARE(name) uint64_t name(uint64_t n);
PROGRAMS(DECLARE)

static double now(void) {
    struct timespec time;
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &time);
    return time.tv_sec * 1e6 + time.tv_nsec / 1e3;
}

int main(int count, char **arguments) {
    if (count != 4) return 2;
    uint64_t (*program)(uint64_t) = 0;
#define CHOOSE(name) if (!strcmp(arguments[1], #name)) program = name;
    PROGRAMS(CHOOSE)
    if (!program) return 2;
    uint64_t size = strtoull(arguments[2], 0, 10), result = 0;
    int rounds = atoi(arguments[3]);
    double *times = malloc(rounds * sizeof *times);
    for (int i = 0; i < rounds; i++) {
        double start = now();
        result = program(size);
        times[i] = now() - start;
    }
    printf("%llu", (unsigned long long)result);
    for (int i = 0; i < rounds; i++) printf(" %.1f", times[i]);
    printf("\n");
}
