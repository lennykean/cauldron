// Starts many programs that do nothing: churn <programs> <at the same time>
#include "rt.h"

int main(int argc, char **argv) {
    int left = argc > 1 ? to_number(argv[1]) : 100;
    int together = argc > 2 ? to_number(argv[2]) : 1;
    int total = left;
    char *args[] = {"true", 0};
    long long begin = now();
    for (int active = 0; left || active;) {
        while (left && active < together) {
            int pid = start(args, 0, 1, 0);
            if (pid < 0) {
                say(1, "spawn failed: ");
                say_number(1, pid);
                say(1, "\n");
                return 1;
            }
            left--;
            active++;
        }
        int status;
        int pid = wosix_wait(-1, &status, 0);
        if (pid < 0 || status != 0) {
            say(1, "a program failed: ");
            say_number(1, status);
            say(1, "\n");
            return 1;
        }
        active--;
    }
    say_number(1, (now() - begin) / 1000 / total);
    say(1, " us each\n");
    return 0;
}
