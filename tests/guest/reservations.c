// Reservations, and addresses that a program wishes for. The memory of a process here has no holes, so it should not
// reach further up than it has to. No program may notice that. See `reservations.rs`.
#include "test.h"
#include <errno.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>

#define MB ((size_t)1 << 20)
#define RW (PROT_READ | PROT_WRITE)
#define OWN (MAP_PRIVATE | MAP_ANONYMOUS)

// How many bytes at the beginning and at the end of a range are right after they were written.
static int both_ends(char *memory, size_t length, char value) {
    memory[0] = value, memory[length - 1] = value;
    return (memory[0] == value) + (memory[length - 1] == value);
}

// Go does this: it reserves much and opens the beginning of each.
TEST(opened_from_the_bottom) {
    char *pieces[2];
    for (int i = 0; i < 2; i++) pieces[i] = MUST(mmap(NULL, 512 * MB, PROT_NONE, OWN, -1, 0));
    char *later = MUST(mmap(NULL, 4 * MB, RW, OWN, -1, 0));
    for (int i = 0; i < 2; i++) {
        MUST(mprotect(pieces[i], MB, RW));
        SHOW(both_ends(pieces[i], MB, 'b'));
    }
    SHOW(both_ends(later, 4 * MB, 'l'));
    say("still there: %c %c", pieces[0][0], pieces[1][MB - 1]);
    for (int i = 0; i < 2; i++) munmap(pieces[i], 512 * MB);
    munmap(later, 4 * MB);
}

// The opposite: tcmalloc, and stacks.
TEST(opened_from_the_top) {
    const size_t size = 600 * MB;
    char *memory = MUST(mmap(NULL, size, PROT_NONE, OWN | MAP_NORESERVE, -1, 0));
    char *later = MUST(mmap(NULL, 200 * MB, RW, OWN, -1, 0));
    SHOW(both_ends(later, 200 * MB, 'l'));
    for (size_t at = size; at > size - 40 * MB; at -= 10 * MB) {
        char *part = memory + at - 10 * MB;
        MUST(mprotect(part, 10 * MB, RW));
        if (both_ends(part, 10 * MB, 't') != 2) say("wrong at %zu", at);
    }
    MUST(mprotect(memory, size, RW));
    SHOW(memory[size - 1]);
    SHOW(memory[size - 40 * MB]);
    SHOW(memory[size - 40 * MB - 1]);
    SHOW(both_ends(memory, size, 'a'));
    SHOW(both_ends(later, 200 * MB, 'm'));
    munmap(memory, size), munmap(later, 200 * MB);
}

// The memory can be anywhere, also further up than anything else. All of it has to work.
TEST(wishes) {
    const uintptr_t wishes[] = {0x30000000, 0x81f40000, 0xb6900000, 0x3a36a00000};
    for (int i = 0; i < 4; i++) {
        char *memory = MUST(mmap((void *)wishes[i], 520192, RW, OWN, -1, 0));
        SHOW(both_ends(memory, 520192, 'w'));
        munmap(memory, 520192);
    }
}

// Whoever wishes for the same address again and again gets it in the end.
TEST(the_same_wish_again) {
    void *wish = (void *)0x90000000;
    char *memory = NULL;
    for (int i = 0; i < 3 && memory != wish; i++) {
        if (memory) munmap(memory, 8 * MB);
        memory = MUST(mmap(wish, 8 * MB, RW, OWN, -1, 0));
    }
    SHOW(memory == wish);
    SHOW(both_ends(memory, 8 * MB, 'g'));
    munmap(memory, 8 * MB);
}

// With this flag, a program may have no other way. A small one is there at once.
TEST(only_there) {
    void *wish = (void *)0xa0000000;
    char *memory = mmap(wish, MB, RW, OWN | MAP_FIXED_NOREPLACE, -1, 0);
    SHOW(memory == wish);
    SHOW(both_ends(memory, MB, 'o'));
    SHOW(mmap(wish, MB, RW, OWN | MAP_FIXED_NOREPLACE, -1, 0) == MAP_FAILED);
    say("%s", strerror(errno));
    munmap(memory, MB);
}

TEST(a_large_one_only_there) {
    void *wish = (void *)0x70000000;
    char *memory = MAP_FAILED;
    for (int i = 0; i < 20 && memory == MAP_FAILED; i++)
        memory = mmap(wish, 512 * MB, PROT_NONE, OWN | MAP_NORESERVE | MAP_FIXED_NOREPLACE, -1, 0);
    SHOW(memory == wish);
    MUST(mprotect(memory, 512 * MB, RW));
    SHOW(both_ends(memory, 512 * MB, 'h'));
    munmap(memory, 512 * MB);
}

// Whoever wants to replace something says so, and gets it at once, however far up it is.
TEST(replaced) {
    char *memory = mmap((void *)0x80000000, 300 * MB, PROT_NONE, OWN | MAP_FIXED, -1, 0);
    SHOW(memory == (void *)0x80000000);
    SHOW(mmap(memory + 299 * MB, MB, RW, OWN | MAP_FIXED, -1, 0) == memory + 299 * MB);
    SHOW(both_ends(memory + 299 * MB, MB, 'r'));
    munmap(memory, 300 * MB);
}
