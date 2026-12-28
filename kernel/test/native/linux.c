// The measurements of programs/bench.c with real Linux calls, for reference.
// Run with: npm run bench:linux
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int ends[2];

static double now(void) {
    struct timespec time;
    clock_gettime(CLOCK_MONOTONIC, &time);
    return time.tv_sec * 1e9 + time.tv_nsec;
}

static int compare(const void *a, const void *b) {
    double difference = *(const double *)a - *(const double *)b;
    return (difference > 0) - (difference < 0);
}

#define MEASURE(name, count, before, code)                                  \
    do {                                                                    \
        double rounds[33];                                                  \
        for (int round = 0; round < 33; round++) {                          \
            double begin = now();                                           \
            for (int i = 0; i < (count); i++) { code; }                     \
            rounds[round] = (now() - begin) / (count);                      \
            before;                                                         \
        }                                                                   \
        qsort(rounds, 33, sizeof(double), compare);                         \
        printf("%-36s %.0f ns\n", name, rounds[16]);                        \
    } while (0)

int main(void) {
    static char block[65536];
    char byte = 0;
    int null = open("/dev/null", O_WRONLY);
    pipe(ends);
    MEASURE("getpid", 1000000, , syscall(SYS_getpid));
    MEASURE("close(-1)", 1000000, , syscall(SYS_close, -1));
    MEASURE("write 1 byte to /dev/null", 1000000, , syscall(SYS_write, null, &byte, 1));
    // The buffer of a pipe can be full long before it holds 65536 single bytes.
    MEASURE("write 1 byte to a pipe", 4096, read(ends[0], block, sizeof block), syscall(SYS_write, ends[1], &byte, 1));
    int there[2], back[2];
    pipe(there);
    pipe(back);
    if (fork() == 0) {
        close(there[1]);
        while (read(there[0], &byte, 1) == 1) write(back[1], &byte, 1);
        _exit(0);
    }
    MEASURE("1 byte to another process and back", 20000, , { write(there[1], &byte, 1); read(back[0], &byte, 1); });
    MEASURE("start a program and wait for it", 200, , {
        if (vfork() == 0) { execl("/bin/true", "true", (char *)0); _exit(127); }
        wait(NULL);
    });
    return 0;
}
