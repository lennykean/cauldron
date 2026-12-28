// Many small pieces of memory at chosen addresses above 4 GB: right next to each other, as Go has them, and so
// that only the upper bits of their addresses differ. See "Far addresses" in docs/machine.md.
#include "test.h"

#define MB ((size_t)1 << 20)
#define TB ((size_t)1 << 40)
#define RESERVED (MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED_NOREPLACE)
#define RW (PROT_READ | PROT_WRITE)
#define PIECES 12

static uint64_t *at(size_t address) { return (uint64_t *)address; }

// Maps a piece at each of these addresses, writes to its first page and its last one, and reads all again.
// More than once, so that translated code does it too.
static void use(const size_t *addresses, size_t length) {
    int mapped = 0, wrong = 0;
    for (int i = 0; i < PIECES; i++) mapped += mmap(at(addresses[i]), length, RW, RESERVED, -1, 0) == at(addresses[i]);
    say("mapped: %d", mapped);
    for (int round = 1; round < 2000 && mapped == PIECES; round++) {
        for (int i = 0; i < PIECES; i++) at(addresses[i])[round % 512] = addresses[i] + round;
        for (int i = 0; i < PIECES; i++) at(addresses[i] + length)[-1 - round % 512] = addresses[i] - round;
        for (int i = 0; i < PIECES; i++) wrong += at(addresses[i])[round % 512] != addresses[i] + round;
        for (int i = 0; i < PIECES; i++) wrong += at(addresses[i] + length)[-1 - round % 512] != addresses[i] - round;
    }
    say("wrong: %d", wrong);
}

TEST(next_to_each_other) {
    size_t addresses[PIECES];
    for (int i = 0; i < PIECES; i++) addresses[i] = 0xc000000000 + i * 4 * MB;
    use(addresses, 4 * MB);
}

// The middle ones come last, so they connect the others.
TEST(connected) {
    size_t addresses[PIECES];
    for (int i = 0; i < PIECES; i++) addresses[i] = 0x7000000000 + (i * 2 % PIECES + i * 2 / PIECES) * 8 * MB;
    use(addresses, 8 * MB);
}

TEST(only_the_upper_bits_differ) {
    size_t addresses[PIECES];
    for (int i = 0; i < PIECES; i++) addresses[i] = (i + 1) * TB + 0x5000000000;
    use(addresses, MB);
}

TEST(from_the_first_to_the_last) {
    size_t addresses[PIECES];
    for (int i = 0; i < PIECES; i++) addresses[i] = 0x210000000 << i;
    use(addresses, MB);
}

// Writes through one mapping of a file and reads through the other, and uses a chosen address between that.
static void use_file(uint64_t *one, uint64_t *other, uint64_t *far) {
    int wrong = 0;
    for (int round = 0; round < 20000; round++) {
        int i = round % 512;
        one[i] = round;
        far[i] = ~(uint64_t)round;
        wrong += other[i] != (uint64_t)round;
        other[511 - i] = round * 3;
        wrong += far[i] != ~(uint64_t)round || one[511 - i] != (uint64_t)round * 3;
    }
    say("wrong: %d", wrong);
}

// A file that is mapped twice has other addresses too, before the first chosen one and after it.
TEST(a_file_twice) {
    int file = MUST(memfd_create("twice", 0));
    MUST(ftruncate(file, 4096));
    uint64_t *maps[4], *far = at(6 * TB);
    for (int i = 0; i < 2; i++) maps[i] = MUST(mmap(NULL, 4096, RW, MAP_SHARED, file, 0));
    say("the same address: %d", maps[0] == maps[1]);
    memset(maps[0], 7, 4096);
    SHOW(mmap(far, MB, RW, RESERVED, -1, 0) == far);
    use_file(maps[0], maps[1], far);
    for (int i = 2; i < 4; i++) maps[i] = MUST(mmap(NULL, 4096, RW, MAP_SHARED, file, 0));
    use_file(maps[1], maps[2], far);
    use_file(maps[3], maps[0], far);
    int ends[2];
    MUST(pipe(ends));
    SHOW(write(ends[1], maps[3], 100));
    SHOW(read(ends[0], far, MB));
    say("the same: %d", !memcmp(far, maps[1], 100));
    MUST(munmap(maps[1], 4096));
    say("%s", outcome(FORK(say("%d", (int)*maps[1]))));
    use_file(maps[2], maps[3], far);
}

static uint64_t read_at(volatile uint64_t *place) { return *place; }

// Reserves this much anywhere, and uses a few parts of it that are far from each other.
static void use_parts(size_t length) {
    char *start = mmap(NULL, length, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
    say("reserved: %d", start != MAP_FAILED);
    // The last one but one goes across a multiple of 4 GB.
    size_t across = (((size_t)start + length / 2) | 0xffffffff) + 1 - 2 * MB - (size_t)start;
    size_t parts[] = {0, length - 4 * MB, length / 3 / MB * MB, across, 4 * MB};
    int wrong = 0;
    for (int i = 0; i < 5; i++) wrong += mprotect(start + parts[i], 4 * MB, RW) != 0;
    say("not opened: %d", wrong);
    wrong = 0;
    for (int round = 0; round < 3 && start != MAP_FAILED; round++) {
        for (int i = 0; i < 5; i++)
            for (size_t at = 0; at < 4 * MB; at += 512) *(size_t *)(start + parts[i] + at) = parts[i] + at + round;
        for (int i = 0; i < 5; i++)
            for (size_t at = 0; at < 4 * MB; at += 512) wrong += *(size_t *)(start + parts[i] + at) != parts[i] + at + round;
    }
    say("wrong: %d", wrong);
    // A call with a buffer across the multiple of 4 GB.
    int file = MUST(memfd_create("copy", 0));
    SHOW(write(file, start + across, 4 * MB) == 4 * MB);
    memset(start + across, 0, 4 * MB);
    SHOW(pread(file, start + across, 4 * MB, 0) == 4 * MB);
    for (size_t at = 0; at < 4 * MB; at += 512) wrong += *(size_t *)(start + across + at) != across + at + 2;
    say("wrong: %d", wrong);
    close(file);
    // One part is closed and opened again. The others stay.
    MUST(mmap(start + parts[2], 4 * MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED | MAP_NORESERVE, -1, 0));
    say("%s", outcome(FORK(say("%d", start[parts[2]]))));
    MUST(mprotect(start + parts[2], 4 * MB, RW));
    say("%d %d", start[parts[2] + 512], *(size_t *)(start + parts[1]) == parts[1] + 2);
    say("%s", outcome(FORK(say("%d", *(size_t *)(start + parts[3]) == parts[3] + 2))));
    MUST(munmap(start, length));
    say("%s", outcome(FORK(say("%d", start[parts[1]]))));
}

TEST(ten_gigabytes) { use_parts(10240 * MB); }

TEST(thirty_two_gigabytes) { use_parts(32784 * MB); }

TEST(forty_terabytes) { use_parts(40 * TB); }

// What is gone is an error, also in code that has read it many times, and what comes there later is new.
TEST(gone) {
    uint64_t *place = at(5 * TB), sum = 0;
    for (int round = 0; round < 3; round++) {
        SHOW(mmap(place, MB, RW, RESERVED, -1, 0) == place);
        for (int i = 0; i < 20000; i++) sum += read_at(place + i % 512);
        say("sum: %d", (int)sum);
        place[0] = 1;
        MUST(munmap(place, MB));
        say("%s", outcome(FORK(say("%d", (int)read_at(place)))));
    }
    say("%s", outcome(FORK(say("%d", (int)read_at(place + 8 * TB / 8)))));
}

