// Forks like a hostile program: the list of what the child needs names the same 64 MB
// again and again, and copying that would take minutes.
//
//   copies         kills such a program, which may still be in `fork`
//   copies fork    is such a program
#include "rt.h"

enum { PARTS = 100'000, SIZE = 64 << 20 };

static void fork_slowly(void) {
    struct wosix_range *parts = take(PARTS * sizeof *parts);
    char *block = take(SIZE);
    for (int i = 0; i < PARTS; i++) parts[i] = (struct wosix_range){(uint32_t)block, SIZE};
    say(1, "forking\n");
    int result = wosix_fork(0, parts, PARTS);
    // It may also fail, or fork at once. Only waiting forever is wrong.
    say(1, "fork said ");
    say_number(1, result);
    say(1, "\n");
}

int main(int count, char **) {
    if (count > 1) return fork_slowly(), 0;
    struct wosix_string path = {"/bin/copies", 11}, args[] = {{"copies", 6}, {"fork", 4}};
    struct wosix_spawn_options options = {.path = path, .args = args, .args_count = 2};
    int child = wosix_spawn(&options, sizeof options), status = 0;
    if (child < 0) return 1;
    wosix_clock_nanosleep(WOSIX_CLOCK_MONOTONIC, 0, &(struct wosix_timespec){.nsec = 500'000'000}, 0);
    long long start = now();
    wosix_kill(child, WOSIX_SIGKILL);
    if (wosix_wait(child, &status, 0) != child) return 2;
    say(1, "ended after ");
    say_number(1, (now() - start) / 1'000'000);
    say(1, " ms\n");
    return 0;
}
