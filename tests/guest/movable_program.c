// A program that can be anywhere, and needs 70 MB for its own variables. It has to have room for
// its heap as well.
#include "test.h"

enum { MB = 1 << 20, SIZE = 70 * MB, BLOCKS = 1000000 };

static unsigned char large[SIZE];

TEST(variables) {
    int before = 0, after = 0;
    for (size_t at = 0; at < SIZE; at += 4096) before += large[at], large[at] = 1;
    for (size_t at = 0; at < SIZE; at += 4096) after += large[at], large[at] = 0;
    say("%d, then %d", before, after);
}

// For allocators of their own that know nothing else. The one of musl never uses `sbrk`, so it cannot be asked.
TEST(heap_grows) {
    char *end = (char *)syscall(SYS_brk, 0);
    int count = 0;
    while (count < 16 && (char *)syscall(SYS_brk, end + MB) == end + MB) {
        memset(end, 1, MB);
        end += MB, count++;
    }
    say("%d MB more", count);
    syscall(SYS_brk, end - count * MB);
}

TEST(many_small_blocks) {
    static int *blocks[BLOCKS];
    int wrong = 0;
    for (int i = 0; i < BLOCKS; i++) {
        blocks[i] = malloc(16 + i % 100);
        if (blocks[i]) *blocks[i] = i;
    }
    for (int i = 0; i < BLOCKS; i++) {
        wrong += !blocks[i] || *blocks[i] != i;
        free(blocks[i]);
    }
    say("%d are wrong", wrong);
}
