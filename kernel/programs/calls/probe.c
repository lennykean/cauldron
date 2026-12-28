// Makes every call of Linux with senseless arguments, each in a process of its own,
// and prints what it returns. test/linux-calls.mjs compares that with
// docs/linux-calls.md.
#include "linux.h"

enum { LAST = 470, WAIT_MS = 300 };

/// What must not be tried: these end the process, start another one, or return from a
/// signal handler that nobody has called.
static bool is_skipped(u32 number) {
    return number == 93 || number == 94 || number == 139 || number == 220;
}

/// Waits for a child, but not for long.
static bool ends_soon(i64 pid) {
    i32 status;
    for (int i = 0; i < WAIT_MS; i++) {
#ifdef __wasm__
        __attribute__((import_module("wosix_1"), import_name("wait"))) i32 wosix_wait_now(i32 pid, i32 *status, u32 options);
        if (wosix_wait_now((i32)pid, &status, 1) != 0) return true;
#else
        if (sys(NR_wait4, pid, &status, 1, 0) != 0) return true;
#endif
        sleep_ms(1);
    }
    sys(NR_kill, pid, 9);
    outcome(pid);
    return false;
}

int main(int argc, char **argv) {
    if (argc > 2 && !strcmp(argv[1], "call")) {
        // The number of the call, and then the argument: 0 or anything else for -1.
        const char *text = argv[2];
        u32 number = (u32)parse(text);
        while (*text != ' ') text++;
        i64 a = parse(text + 1) ? -1 : 0;
        i64 value = linux_call(number, a, a, a, a, a, a);
        say("%d %lld %s", number, a, value < 0 && value > -4096 ? error_name(-value) : "ok");
        return 0;
    }
    char text[24];
    for (u32 number = 0; number <= LAST; number++) {
        for (u32 is_minus = 0; is_minus < 2; is_minus++) {
            if (is_skipped(number)) continue;
            format(text, sizeof text, "%d %d", number, is_minus);
            i64 pid = run("call", text);
            if (pid < 0) say("run: %s", error_name(-pid));
            else if (!ends_soon(pid)) say("%d %d waits", number, is_minus ? -1 : 0);
        }
    }
    return 0;
}
