// A program with a lot of shared memory runs out of addresses, and gets more. What it shares stays
// where it is. .NET does this: it maps its code twice, and `dotnet watch` has many threads.

#include "test.h"
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/wait.h>

static const size_t MB = 1 << 20;

static char *map(size_t length, int flags, int file) {
    return MUST(mmap(NULL, length, PROT_READ | PROT_WRITE, flags, file, 0));
}

// Often enough that it is worth translating.
static unsigned mix(unsigned *words, size_t count) {
    unsigned sum = 0;
    for (int round = 0; round < 40; round++) {
        for (size_t i = 0; i < count; i++) {
            words[i] += i ^ round;
            sum = sum * 31 + words[i];
        }
    }
    return sum;
}

TEST(both) {
    char *shared = map(300 * MB, MAP_SHARED | MAP_ANONYMOUS, -1);
    shared[0] = 'a';
    shared[300 * MB - 1] = 'z';
    int file = MUST(open("/dev/shm/many_addresses_shared", O_RDWR | O_CREAT | O_TRUNC, 0600));
    MUST(unlink("/dev/shm/many_addresses_shared"));
    MUST(ftruncate(file, 2 * MB));
    char *first = map(MB, MAP_SHARED, file), *second = map(MB, MAP_SHARED, file);
    say("two addresses: %d", first != second);

    MUST(mmap(NULL, 2100 * MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
    enum { PARTS = 26 };
    char *parts[PARTS];
    for (int i = 0; i < PARTS; i++) {
        parts[i] = map(40 * MB, MAP_PRIVATE | MAP_ANONYMOUS, -1);
        parts[i][0] = (char)(i + 1);
        parts[i][40 * MB - 1] = (char)(i + 101);
    }
    int wrong = 0;
    for (int i = 0; i < PARTS; i++) wrong += parts[i][0] != i + 1 || parts[i][40 * MB - 1] != (char)(i + 101);
    say("wrong: %d, shared: %c %c", wrong, shared[0], shared[300 * MB - 1]);

    first[5] = 'x';
    second[6] = 'y';
    say("the file: %c %c", second[5], first[6]);
    // More of the file, and more shared memory.
    char *all = map(2 * MB, MAP_SHARED, file), *more = map(5 * MB, MAP_SHARED | MAP_ANONYMOUS, -1);
    all[2 * MB - 1] = 'e';
    say("all of it: %c %c %d", all[5], all[2 * MB - 1], more[5 * MB - 1]);

    unsigned expected = mix((unsigned *)parts[0] + 1024, 5000);
    say("the last part: %d", mix((unsigned *)parts[PARTS - 1] + 1024, 5000) == expected);
    say("shared: %d", mix((unsigned *)(shared + 299 * MB), 5000) == expected);
    say("the file: %d", mix((unsigned *)second + 1024, 5000) == expected);
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        shared[300 * MB - 1] += parts[PARTS - 1][0] - 1;
        first[7] = more[3] = 's';
        parts[PARTS - 1][0] = 0;
        _exit(0);
    }
    int status;
    MUST(waitpid(child, &status, 0));
    say("after the child: %d %c %c %d", status, second[7], more[3], parts[PARTS - 1][0]);
    say("%d", shared[300 * MB - 1] - 'z');
    MUST(munmap(shared, 300 * MB));
    MUST(munmap(parts[PARTS - 1], 40 * MB));
    MUST(munmap(second, MB));
    say("%c %d", first[6], parts[PARTS - 2][0]);
}
