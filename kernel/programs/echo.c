// Prints its arguments.
#include "rt.h"

int main(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        say(1, argv[i]);
        say(1, i + 1 < argc ? " " : "");
    }
    say(1, "\n");
    return 0;
}
