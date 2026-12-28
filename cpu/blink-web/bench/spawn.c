// Native reference for start-up times. Starts a program RUNS times and prints
// how long each run took, from just before the start until it has exited.
//
// usage: spawn RUNS PROGRAM [ARGS...]
// prints: one line of nanoseconds per run
#include <fcntl.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static uint64_t now(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1000000000ull + ts.tv_nsec;
}

int main(int argc, char **argv) {
  if (argc < 3) return 2;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
  for (int i = atoi(argv[1]); i > 0; i--) {
    pid_t pid;
    int status;
    uint64_t t = now();
    if (posix_spawnp(&pid, argv[2], &fa, 0, argv + 2, environ)) return 3;
    if (waitpid(pid, &status, 0) != pid || status) return 4;
    printf("%llu\n", (unsigned long long)(now() - t));
  }
  return 0;
}
