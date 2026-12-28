// Checks that its input is what `produce` writes: verify <bytes per read>
#include "rt.h"

int main(int argc, char **argv) {
    size_t step = argc > 1 ? to_number(argv[1]) : 1000;
    unsigned char *buffer = take(step);
    unsigned state = 1;
    long long total = 0;
    int count;
    while ((count = wosix_read(0, buffer, step)) > 0) {
        for (int i = 0; i < count; i++) {
            state = state * 1103515245 + 12345;
            if (buffer[i] != (unsigned char)(state >> 16)) {
                say(1, "wrong byte at ");
                say_number(1, total + i);
                say(1, "\n");
                return 1;
            }
        }
        total += count;
    }
    say(1, "verified ");
    say_number(1, total);
    say(1, " bytes from another process\n");
    return count < 0;
}
