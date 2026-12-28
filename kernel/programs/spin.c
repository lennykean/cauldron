// Counts forever, without ever calling the kernel.
//
// Its memory is shared so that a test can watch the counter from outside, and
// see when the program has really stopped.
// build: -matomics -Wl,--shared-memory -Wl,--max-memory=1048576
#include "rt.h"

int main(int, char **) {
    static volatile unsigned counter;
    say(1, "counting at ");
    say_number(1, (size_t)&counter);
    say(1, "\n");
    for (;;) counter++;
}
