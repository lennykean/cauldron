// Stores to pages that may only be read. The handler of the signal makes the page writable, and the
// instruction is made again. Garbage collectors find out like this what has changed.
// arm64 only: wasm programs cannot make a page read-only.
#include "signals.h"

enum { NR_mmap = 222, NR_mprotect = 226, SIGSEGV = 11, PAGE = 4096 };

static u64 page;
static int faults;

static void open_page(UNUSED i32 signal) {
    faults++;
    sys(NR_mprotect, page, PAGE, 3);
}

/// Adds one to both numbers of a pair, as one step for all threads.
static void add_to_pair(u64 address) {
#ifndef __wasm__
    u64 low, high;
    u32 has_failed;
    do {
        __asm__ volatile("ldaxp %0, %1, [%3]\n add %0, %0, #1\n add %1, %1, #1\n stlxp %w2, %0, %1, [%3]"
            : "=&r"(low), "=&r"(high), "=&r"(has_failed) : "r"(address) : "memory");
    } while (has_failed);
#else
    (void)address;
#endif
}

int main(UNUSED int argc, UNUSED char **argv) {
    page = (u64)MUST(sys(NR_mmap, 0, PAGE, 3, 0x22, -1, 0));
    MUST(set_action(SIGSEGV, PTR(open_page), 0));
    // The emulator has one lock for several pairs. None of them may stay taken.
    for (int offset = 0; offset < PAGE; offset += 1024) {
        u64 *pair = (u64 *)(size_t)(page + offset);
        MUST(sys(NR_mprotect, page, PAGE, 1));
        add_to_pair(PTR(pair));
        add_to_pair(PTR(pair));
        say("a pair: %u %u, %d faults", (u32)pair[0], (u32)pair[1], faults);
    }
    MUST(sys(NR_mprotect, page, PAGE, 1));
    *(volatile u32 *)(size_t)(page + 8) = 7;
    say("a word: %u, %d faults", *(u32 *)(size_t)(page + 8), faults);
    return 0;
}
