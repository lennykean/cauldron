// Waits in several ways, while the machine is saved again and again. A program must not
// notice that: what it has half done goes on, and no wait takes longer.
#include "rt.h"

enum { LARGE = 100000 }; // More than a pipe holds.
enum { MILLISECOND = 1000000, TIME = 400 };

static unsigned char data[LARGE];

static int wait_for_time(bool polls) {
    struct wosix_timespec time = {.nsec = TIME * MILLISECOND};
    long long begin = now();
    int result = polls ? wosix_poll(0, 0, &time, 0) : wosix_clock_nanosleep(WOSIX_CLOCK_MONOTONIC, 0, &time, 0);
    int took = (now() - begin) / MILLISECOND;
    if (result != 0) return 1;
    // The PC can be busy. But if the time began again with each pause, it would take much longer.
    return took < TIME ? 2 : took < 4 * TIME ? 0 : 3;
}

int main(int argc, char **argv) {
    char text[100] = {};
    if (argc > 1 && same(argv[1], "sleep")) return wait_for_time(false);
    if (argc > 1 && same(argv[1], "poll")) return wait_for_time(true);
    if (argc > 1 && same(argv[1], "writer")) {
        // Sleeps halfway, because nobody reads yet.
        for (int i = 0; i < LARGE; i++) data[i] = i % 251;
        return wosix_write(1, data, LARGE) == LARGE ? 0 : 4;
    }
    int ends[2];
    wosix_pipe2(ends, WOSIX_O_CLOEXEC);
    char *writer[] = {"pauses", "writer", 0}, *sleep[] = {"pauses", "sleep", 0}, *poll[] = {"pauses", "poll", 0};
    if (start(writer, 0, ends[1], 0) < 0 || start(sleep, 0, 1, 0) < 0 || start(poll, 0, 1, 0) < 0) return 1;
    wosix_close(ends[1]);
    say(1, "everybody waits\n");
    int count = wosix_read(0, text, sizeof text - 1);
    if (count <= 0) return 1;
    say(1, "typed: ");
    say(1, text);
    int total = 0, wrong = 0;
    while ((count = wosix_read(ends[0], data, sizeof data)) > 0) {
        for (int i = 0; i < count; i++) wrong += data[i] != (total + i) % 251;
        total += count;
    }
    say(1, "from the interrupted write: ");
    say_number(1, total);
    say(1, wrong ? " bytes, but wrong ones\n" : " bytes\n");
    int status, sum = 0;
    while (wosix_wait(-1, &status, 0) > 0) sum += status;
    return sum >> 8;
}
