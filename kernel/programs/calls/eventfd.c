// Event files: `eventfd2`.
#include "events.h"

int main(int argc, char **argv) {
    if (argc > 2) {
        i64 fd = (i64)parse(argv[2]);
        sleep_ms(30), add(fd, 1);
        sleep_ms(30), say("child took %s", take(fd));
        return 0;
    }
    char bytes[16] = {0};
    say("-- creating");
    SHOW(eventfd(0, 4));
    SHOW(eventfd(0, 0x80000001));
    i64 fd = SHOW(eventfd(3, O_NONBLOCK | O_CLOEXEC));
    SHOW(fcntl(fd, 1, 0));
    SHOW(fcntl(fd, 3, 0));
    Stat st;
    SHOW(fstat(fd, &st));
    say("mode %o size %lld", st.mode, st.size);

    say("-- counting");
    SHOW(read(fd, bytes, 7));
    SHOW(read(fd, bytes, 16));
    say("%d", bytes[0]);
    say("%s", take(fd));
    SHOW(add(fd, 0));
    say("%s", take(fd));
    SHOW(add(fd, 5));
    SHOW(add(fd, 7));
    say("%s", take(fd));
    SHOW(write(fd, bytes, 7));
    SHOW(write(fd, bytes, 16));
    SHOW(write(fd, BAD, 8));
    SHOW(add(fd, ~0ull));
    SHOW(add(fd, ~0ull - 1));
    SHOW(add(fd, 1));
    say("%s", poll_now(fd, POLLIN | POLLOUT));
    SHOW(read(fd, BAD, 8));
    say("%s", poll_now(fd, POLLIN | POLLOUT));
    SHOW(lseek(fd, 0, 0));
    SHOW(sys(NR_pread64, fd, bytes, 8, 0));

    say("-- as a semaphore");
    i64 semaphore = MUST(eventfd(2, EFD_SEMAPHORE | O_NONBLOCK));
    for (int i = 0; i < 3; i++) say("%s", take(semaphore));

    say("-- two processes");
    i64 shared = MUST(eventfd(0, 0));
    static char number[8];
    format(number, sizeof number, "%d", (int)shared);
    i64 child = MUST(run("count", number));
    say("took %s", take(shared));
    SHOW(add(shared, ~0ull - 1));
    // This waits for the child. Then both go on at the same moment, so the child speaks first.
    i64 added = add(shared, 9);
    say("%s", outcome(child));
    say("then %s", result(added));
    say("took %s", take(shared));
    return 0;
}
