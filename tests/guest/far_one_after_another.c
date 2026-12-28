// Programs with far addresses, one after another in the same process or worker. Each has more or less memory in front of
// them, so our table for far addresses is somewhere else each time, and no translated code may keep the last place.
// limit: 60
#include "test.h"

#define MB ((size_t)1 << 20)
#define TB ((size_t)1 << 40)
#define RW (PROT_READ | PROT_WRITE)

__attribute__((noinline)) static uint64_t turn(uint64_t *far, uint64_t *near, int round) {
    uint64_t wrong = 0;
    for (int i = 0; i < 512; i++) {
        far[i * 8] = round * 1000 + i;
        near[i * 8] = ~(uint64_t)(round * 1000 + i);
    }
    for (int i = 0; i < 512; i++) wrong += (far[i * 8] != (uint64_t)round * 1000 + i) + (near[i * 8] != ~(uint64_t)(round * 1000 + i));
    return wrong;
}

// Takes `front` MB, then a far address, and uses it long enough that all of this is translated.
static int one(int front) {
    char *first = front ? MUST(mmap(NULL, front * MB, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0)) : NULL;
    if (front) memset(first, 0, 64 * 1024);
    uint64_t *far = mmap((void *)(5 * TB + front * 64 * MB), MB, RW, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    if (far == MAP_FAILED) { say("no far address: %d", errno); return 1; }
    char *all = MUST(mmap(NULL, 4 * MB, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    uint64_t wrong = 0;
    for (int round = 1; round < 6000; round++) wrong += turn(far, (uint64_t *)(all + round % 3 * MB), round);
    size_t strange = 0;
    for (size_t at = 0; at < (front ? 64 * 1024 : 0); at += 8) strange += first[at] != 0;
    say("%d MB: wrong %d, strange %d", front, (int)wrong, (int)strange);
    return wrong || strange;
}

static const int fronts[] = {0, 40, 1200, 100, 0, 1900, 200, 700};

static void start(int number) {
    char text[16];
    sprintf(text, "%d", number);
    execl(self, self, "@stage", text, NULL);
    _exit(9);
}

ROLE(stage) {
    int number = atoi(argv[0]);
    one(fronts[number]);
    if (argc < 2 && number + 1 < COUNT(fronts)) start(number + 1);
    return 0;
}

TEST(one_after_another_in_a_process) {
    pid_t child = MUST(fork());
    if (!child) start(0);
    int status;
    MUST(waitpid(child, &status, 0));
    say("status: %d", status);
}

TEST(one_process_after_another) {
    for (int i = 0; i < 2 * COUNT(fronts); i++) {
        pid_t child = MUST(fork());
        if (!child) {
            char text[16];
            sprintf(text, "%d", i % COUNT(fronts));
            execl(self, self, "@stage", text, "alone", NULL);
            _exit(9);
        }
        int status;
        MUST(waitpid(child, &status, 0));
        if (status) say("status: %d", status);
    }
}
