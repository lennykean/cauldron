// Runs out of stack in the middle of a call.
//
// A program and the kernel share one native stack. So if a program recurses
// forever and calls the kernel every time, then the stack usually ends inside
// the kernel. That must not leave a lock held or a list half changed.
//
// `deep` tries several calls, each from different positions on the stack.
//
// C programs have a second stack in their own memory. It has to be large here, so
// that the native stack ends first.
// build: -Wl,-z,stack-size=8388608
#include "rt.h"

enum { KINDS = 6, OFFSETS = 8 };

static int kind, fd, ends[2];

static void call(void) {
    static const char path[] = "/tmp/../tmp/./deep";
    int numbers[2];
    char byte;
    switch (kind) {
    case 0:
        wosix_write(fd, "x", 1);
        break;
    case 1:
        wosix_close(wosix_openat(WOSIX_AT_FDCWD, path, sizeof path - 1, WOSIX_O_RDWR | WOSIX_O_CREAT, 0644));
        break;
    case 2:
        if (wosix_pipe2(numbers, 0) == 0) {
            wosix_close(numbers[0]);
            wosix_close(numbers[1]);
        }
        break;
    case 3:
        wosix_write(ends[1], "x", 1);
        wosix_read(ends[0], &byte, 1);
        break;
    case 4:
        wosix_kill(0, 0);
        break;
    case 5: {
        char *args[] = {"not-there", 0};
        start(args, 0, 1, 0);
        break;
    }
    }
}

[[gnu::noinline]] static int recurse(int depth) {
    if (depth == 1 << 30) return 0; // It breaks long before that.
    volatile char space[16];
    space[depth % 16] = depth;
    call();
    return recurse(depth + 1) + space[depth % 16];
}

/// Puts a little more on the stack before the real recursion begins.
[[gnu::noinline]] static int shift(int count) {
    volatile int here = count;
    return count > 0 ? shift(count - 1) + here : recurse(0) + here;
}

int main(int argc, char **argv) {
    if (argc > 2) {
        kind = to_number(argv[1]);
        fd = wosix_openat(WOSIX_AT_FDCWD, "/tmp/deep", 9, WOSIX_O_WRONLY | WOSIX_O_CREAT, 0644);
        wosix_pipe2(ends, 0);
        return shift(to_number(argv[2]));
    }
    int ended = 0;
    for (int i = 0; i < KINDS; i++) {
        for (int offset = 0; offset < OFFSETS; offset++) {
            char first[2] = {'0' + i}, second[2] = {'0' + offset};
            char *args[] = {"deep", first, second, 0};
            int status = 0;
            wosix_wait(start(args, 0, 1, 0), &status, 0);
            if (status != WOSIX_SIGSEGV) {
                say(1, "wrong status ");
                say_number(1, status);
                say(1, "\n");
                return 1;
            }
            ended++;
        }
    }
    say_number(1, ended);
    say(1, " programs ran out of stack\n");
    return 0;
}
