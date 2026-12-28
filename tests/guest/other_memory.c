// The memory of other processes, as debuggers, profilers and Python's `sys.remote_exec` read and
// write it: process_vm_readv, process_vm_writev, and maps, auxv and mem in /proc.
// QEMU does not have these calls, and shows its own memory in /proc.
// wrong in qemu: read write several_pieces large what_is_missing wrong_arguments own_memory another_program same_files change_code change_running_code own_code while_it_is_stopped while_it_waits each_other threads shared_memory who_may
#include "proc.h"
#include <pthread.h>
#include <sys/prctl.h>

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE, RX = PROT_READ | PROT_EXEC, MEMORY = MAP_PRIVATE | MAP_ANONYMOUS };

// A child that waits at its end of a gate, with some things in its memory that a test looks at.
static char words[64] = "written at first";
static const char constant[64] = "cannot be written";
static char pages[3 * PAGE] __attribute__((aligned(PAGE)));

static const char *path_of(pid_t pid, const char *name) {
    static char text[4][64];
    static unsigned next;
    char *to = text[next++ % 4];
    snprintf(to, sizeof text[0], "/proc/%d/%s", pid, name);
    return to;
}

static ssize_t get(pid_t pid, const void *from, void *to, size_t length) {
    struct iovec here = {to, length}, there = {(void *)from, length};
    return process_vm_readv(pid, &here, 1, &there, 1, 0);
}

static ssize_t put(pid_t pid, void *to, const void *from, size_t length) {
    struct iovec here = {(void *)from, length}, there = {to, length};
    return process_vm_writev(pid, &here, 1, &there, 1, 0);
}

TEST(read) {
    Gate ready = gate(), end = gate();
    pid_t child = CHILD(strcpy(words, "from the child"); give(ready); await(end));
    await(ready);
    char text[64] = "";
    SHOW(get(child, words, text, sizeof text));
    say("%s, here it is %s", text, words);
    SHOW(get(child, constant, text, sizeof text));
    say("%s", text);
    give(end);
    say("%s", outcome(child));
    close_gate(ready);
    close_gate(end);
}

TEST(write) {
    Gate ready = gate(), end = gate();
    pid_t child = CHILD(give(ready); await(end); say("in the child: %s", words));
    await(ready);
    SHOW(put(child, words, "from the parent", 16));
    SHOW(put(child, (void *)constant, "changed", 8));
    say("here: %s", words);
    give(end);
    say("%s", outcome(child));
    close_gate(ready);
    close_gate(end);
}

TEST(several_pieces) {
    Gate end = gate();
    for (int i = 0; i < 26; i++) words[i] = 'a' + i;
    pid_t child = CHILD(await(end); say("in the child: %.26s", words));
    char one[6] = "", two[11] = "";
    struct iovec here[] = {{one, 5}, {NULL, 0}, {two, 10}};
    struct iovec there[] = {{words + 20, 3}, {words + 5, 0}, {words, 4}, {words + 10, 5}};
    SHOW(process_vm_readv(child, here, 3, there, 4, 0));
    say("%s, %s", one, two);
    // More room on one side than on the other.
    SHOW(process_vm_readv(child, here, 3, there, 1, 0));
    SHOW(process_vm_readv(child, here, 1, there, 4, 0));
    struct iovec from[] = {{"ONE", 3}, {"two", 3}}, to[] = {{words + 24, 2}, {words, 1}, {words + 5, 3}};
    SHOW(process_vm_writev(child, from, 2, to, 3, 0));
    give(end);
    say("%s", outcome(child));
    strcpy(words, "written at first");
    close_gate(end);
}

TEST(large) {
    enum { SIZE = 1 << 20 };
    Gate ready = gate(), end = gate();
    uint32_t *there = MUST(mmap(NULL, SIZE, RW, MEMORY, -1, 0)), *here = malloc(SIZE);
    pid_t child = CHILD(
        for (int i = 0; i < SIZE / 4; i++) there[i] = i * 7;
        give(ready);
        await(end);
        int wrong = 0;
        for (int i = 0; i < SIZE / 4; i++) wrong += there[i] != (uint32_t)i * 3;
        say("wrong in the child: %d", wrong)
    );
    await(ready);
    SHOW(get(child, there, here, SIZE));
    int wrong = 0;
    for (int i = 0; i < SIZE / 4; i++) wrong += here[i] != (uint32_t)i * 7;
    say("wrong here: %d", wrong);
    for (int i = 0; i < SIZE / 4; i++) here[i] = i * 3;
    SHOW(put(child, there, here, SIZE));
    give(end);
    say("%s", outcome(child));
    munmap(there, SIZE);
    free(here);
    close_gate(ready);
    close_gate(end);
}

TEST(what_is_missing) {
    Gate ready = gate(), end = gate();
    pid_t child = CHILD(
        memset(pages, 'x', sizeof pages);
        MUST(munmap(pages + PAGE, PAGE));
        MUST(mprotect(pages + 2 * PAGE, PAGE, PROT_READ));
        give(ready);
        await(end);
        say("in the child: %.8s", pages + PAGE - 8)
    );
    await(ready);
    char text[2 * PAGE];
    SHOW(get(child, pages + PAGE - 100, text, 200));
    SHOW(get(child, pages + PAGE, text, 1));
    SHOW(get(child, pages + 2 * PAGE - 1, text, 2));
    SHOW(get(child, pages + 2 * PAGE, text, 100));
    SHOW(get(child, NULL, text, 1));
    SHOW(get(child, (void *)0x7ffffffff000, text, 1));
    SHOW(get(child, (void *)-4096L, text, 1));
    SHOW(put(child, pages + PAGE - 4, "12345678", 8));
    // It can only be read.
    SHOW(put(child, pages + 2 * PAGE, "12345678", 8));
    // What comes first counts, and the rest is left out.
    struct iovec here = {text, sizeof text}, there[] = {{pages, 10}, {pages + PAGE, 10}, {pages, 10}};
    SHOW(process_vm_readv(child, &here, 1, there, 3, 0));
    // Something is missing here.
    here.iov_base = NULL;
    SHOW(process_vm_readv(child, &here, 1, there, 1, 0));
    give(end);
    say("%s", outcome(child));
    close_gate(ready);
    close_gate(end);
}

TEST(wrong_arguments) {
    Gate end = gate();
    pid_t child = CHILD(await(end));
    char text[8];
    struct iovec here = {text, 8}, there = {words, 8}, nothing = {text, 0}, too_long = {text, -1};
    static struct iovec many[1025];
    SHOW(process_vm_readv(child, &here, 1, &there, 1, 1));
    SHOW(process_vm_readv(child, many, 1025, &there, 1, 0));
    SHOW(process_vm_readv(child, &here, 1, many, 1025, 0));
    SHOW(process_vm_readv(child, &here, 1, many, 1024, 0));
    SHOW(process_vm_readv(child, &too_long, 1, &there, 1, 0));
    SHOW(process_vm_readv(child, NULL, 1, &there, 1, 0));
    SHOW(process_vm_readv(child, &here, 1, NULL, 1, 0));
    SHOW(process_vm_readv(child, &here, 0, &there, 1, 0));
    SHOW(process_vm_readv(child, &here, 1, &there, 0, 0));
    // Whoever has nothing to copy does not learn that there is no such process.
    SHOW(process_vm_readv(99999, &nothing, 1, &there, 1, 0));
    SHOW(process_vm_readv(99999, &here, 1, &nothing, 1, 0));
    SHOW(process_vm_readv(99999, &here, 1, &there, 1, 0));
    SHOW(process_vm_readv(0, &here, 1, &there, 1, 0));
    SHOW(process_vm_readv(-1, &here, 1, &there, 1, 0));
    give(end);
    // It has ended, but nobody has waited for it.
    CHECK(SOON(strstr(read_file(path_of(child, "stat")), ") Z ")));
    SHOW(process_vm_readv(child, &here, 1, &there, 1, 0));
    say("%s", outcome(child));
    close_gate(end);
}

TEST(own_memory) {
    char text[64] = "";
    SHOW(get(getpid(), words, text, sizeof text));
    say("%s", text);
    SHOW(put(getpid(), words, "written at first?", 18));
    say("%s", words);
    // This is how some libraries look whether an address is any good.
    SHOW(get(getpid(), NULL, text, 1));
    SHOW(get(getpid(), (void *)0xfffffffffffffff0, text, 1));
    SHOW(put(getpid(), (void *)constant, "changed", 8));
    strcpy(words, "written at first");
}

TEST(as_a_file) {
    Gate ready = gate(), end = gate();
    pid_t child = CHILD(
        strcpy(words, "0123456789");
        MUST(munmap(pages + PAGE, PAGE));
        give(ready);
        await(end);
        say("in the child: %s, %s", words, constant)
    );
    await(ready);
    int file = MUST(open(path_of(child, "mem"), O_RDWR | O_CLOEXEC));
    char text[64] = "", large[2 * PAGE];
    SHOW(pread(file, text, 10, (off_t)(uintptr_t)words));
    say("%s", text);
    CHECK(lseek(file, (off_t)(uintptr_t)words + 3, SEEK_SET) == (off_t)(uintptr_t)words + 3);
    SHOW(read(file, text, 4));
    SHOW(read(file, text + 4, 3));
    say("%s", text);
    CHECK(lseek(file, 0, SEEK_CUR) == (off_t)(uintptr_t)words + 10);
    CHECK(lseek(file, -8, SEEK_CUR) == (off_t)(uintptr_t)words + 2);
    SHOW(write(file, "ab", 2));
    SHOW(write(file, "cd", 2));
    SHOW(pwrite(file, "is changed all the same", 24, (off_t)(uintptr_t)constant));
    SHOW(pread(file, large, sizeof large, (off_t)(uintptr_t)pages + 96));
    SHOW(pread(file, large, 1, (off_t)(uintptr_t)pages + PAGE));
    SHOW(pwrite(file, "x", 1, (off_t)(uintptr_t)pages + PAGE));
    SHOW(pread(file, large, 1, 0));
    SHOW(pread(file, large, 0, 0));
    SHOW(pread(file, large, 1, 0x7ffffffff000));
    SHOW(pread(file, large, 1, -1));
    SHOW(pread(file, NULL, 1, (off_t)(uintptr_t)words));
    SHOW(lseek(file, 0, SEEK_END));
    SHOW(mmap(NULL, PAGE, PROT_READ, MAP_SHARED, file, 0) == MAP_FAILED ? -1 : 0);
    struct stat st;
    MUST(fstat(file, &st));
    say("size %ld, permissions %o", (long)st.st_size, st.st_mode & 07777);
    SHOW(ftruncate(file, 0));
    give(end);
    say("%s", outcome(child));
    // It stays open, but there is nothing any more.
    SHOW(pread(file, text, 10, (off_t)(uintptr_t)words));
    SHOW(pwrite(file, text, 10, (off_t)(uintptr_t)words));
    SHOW(open(path_of(child, "mem"), O_RDONLY));
    close(file);
    close_gate(ready);
    close_gate(end);
}

ROLE(wait) {
    give((Gate){-1, atoi(argv[0])});
    await((Gate){atoi(argv[1]), -1});
    return 0;
}

// Whoever has opened the memory cannot see that of the next program: it can have more rights.
TEST(another_program) {
    Gate ready = gate(), go = gate(), end = gate();
    char give_to[8], wait_for[8];
    pid_t child = CHILD(
        strcpy(words, "before");
        fcntl(ready.give, F_SETFD, 0);
        fcntl(end.wait, F_SETFD, 0);
        snprintf(give_to, sizeof give_to, "%d", ready.give);
        snprintf(wait_for, sizeof wait_for, "%d", end.wait);
        give(ready);
        await(go);
        execl(self, "waits", "@wait", give_to, wait_for, NULL)
    );
    await(ready);
    int file = MUST(open(path_of(child, "mem"), O_RDONLY | O_CLOEXEC));
    char text[8] = "";
    SHOW(pread(file, text, 7, (off_t)(uintptr_t)words));
    say("%s", text);
    give(go);
    await(ready);
    SHOW(pread(file, text, 7, (off_t)(uintptr_t)words));
    SHOW(opens(path_of(child, "mem"), O_RDONLY));
    close(file);
    give(end);
    say("%s", outcome(child));
    close_gate(ready);
    close_gate(go);
    close_gate(end);
}

// Compares files with what the child reads itself.
TEST(same_files) {
    static char own[32768], others[32768];
    static const char *names[] = {"maps", "auxv"};
    for (int i = 0; i < COUNT(names); i++) {
        int ends[2];
        MUST(pipe2(ends, O_CLOEXEC));
        Gate end = gate();
        pid_t child = CHILD(
            char path[32];
            snprintf(path, sizeof path, "/proc/self/%s", names[i]);
            int file = MUST(open(path, O_RDONLY));
            ssize_t length = 0;
            ssize_t got;
            while ((got = read(file, own + length, sizeof own - length)) > 0) length += got;
            MUST(write(ends[1], own, length));
            await(end)
        );
        ssize_t length = MUST(read(ends[0], own, sizeof own));
        int file = MUST(open(path_of(child, names[i]), O_RDONLY));
        ssize_t others_length = 0;
        ssize_t got;
        while ((got = read(file, others + others_length, sizeof others - others_length)) > 0) others_length += got;
        close(file);
        say("%s: not empty %d, the same %d", names[i], length > 100, length == others_length && !memcmp(own, others, length));
        give(end);
        say("%s", outcome(child));
        close(ends[0]);
        close(ends[1]);
        close_gate(end);
    }
    // One of a process that runs all the time.
    pid_t child = CHILD(for (;;) {});
    say("%d", strstr(read_file(path_of(child, "maps")), self) != NULL);
    say("%d", strstr(read_file(path_of(child, "smaps")), "Rss:") != NULL);
    kill(child, SIGKILL);
    say("%s", outcome(child));
}

// --- Code -----------------------------------------------------------------------------------

typedef int Function(void);

#ifdef __aarch64__
__asm__(".text\n.balign 4096\n.global number\n.type number, %function\nnumber:\n mov w0, #1\n ret\n.balign 4096\n");
static const uint32_t returns_two[] = {0x52800040};
#else
__asm__(".text\n.balign 4096\n.global number\n.type number, @function\nnumber:\n mov $1, %eax\n ret\n.balign 4096\n");
static const uint8_t returns_two[] = {0xb8, 2, 0, 0, 0};
#endif
int number(void);

// Calls it so often that it is worth translating.
static long many_times(void) {
    long sum = 0;
    for (int i = 0; i < 300000; i++) sum += number();
    return sum;
}

TEST(change_code) {
    Gate ready = gate(), end = gate();
    pid_t child = CHILD(
        say("%ld", many_times());
        give(ready);
        await(end);
        say("%ld", many_times())
    );
    await(ready);
    // Only with force, as a debugger does it.
    SHOW(put(child, (void *)number, returns_two, sizeof returns_two));
    int file = MUST(open(path_of(child, "mem"), O_WRONLY | O_CLOEXEC));
    CHECK(pwrite(file, returns_two, sizeof returns_two, (off_t)(uintptr_t)number) == sizeof returns_two);
    close(file);
    give(end);
    say("%s", outcome(child));
    say("%d", number());
    close_gate(ready);
    close_gate(end);
}

static void *count_calls(void *data) {
    *(int *)data = 1;
    while (number() == 1) {}
    return NULL;
}

// Two threads of the child are in the middle of it.
TEST(change_running_code) {
    int *runs = MUST(mmap(NULL, PAGE, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t child = CHILD(
        pthread_t thread;
        pthread_create(&thread, NULL, count_calls, runs);
        count_calls(runs + 1);
        pthread_join(thread, NULL);
        say("both have noticed it")
    );
    CHECK(SOON(runs[0] && runs[1]));
    sleep_ms(50);
    int file = MUST(open(path_of(child, "mem"), O_WRONLY | O_CLOEXEC));
    CHECK(pwrite(file, returns_two, sizeof returns_two, (off_t)(uintptr_t)number) == sizeof returns_two);
    close(file);
    say("%s", outcome(child));
    munmap(runs, PAGE);
}

// Some compilers write their code this way, because no page is writable and executable then.
TEST(own_code) {
    pid_t child = CHILD(
        say("%ld", many_times());
        int file = MUST(open("/proc/self/mem", O_WRONLY));
        CHECK(pwrite(file, returns_two, sizeof returns_two, (off_t)(uintptr_t)number) == sizeof returns_two);
        __builtin___clear_cache((char *)number, (char *)number + sizeof returns_two);
        say("%ld", many_times());
        // Not what comes from a file, but the program cannot write there either.
        CHECK(pwrite(file, "changed", 8, (off_t)(uintptr_t)constant) == 8);
        say("%s", constant)
    );
    say("%s", outcome(child));
}

// --- Who does it ----------------------------------------------------------------------------

TEST(while_it_is_stopped) {
    pid_t child = CHILD(raise(SIGSTOP); say("in the child: %s", words));
    int status;
    MUST(waitpid(child, &status, WUNTRACED));
    say("%s", describe(status));
    char text[64] = "";
    SHOW(get(child, words, text, 17));
    say("%s", text);
    SHOW(put(child, words, "while it slept", 15));
    say("%d", strstr(read_file(path_of(child, "maps")), self) != NULL);
    say("still %s", first_line(strstr(read_file(path_of(child, "stat")), ") ") + 2)[0] == 'T' ? "stopped" : "running");
    kill(child, SIGCONT);
    say("%s", outcome(child));
}

// Neither its result nor its time change for a call that waits in the meantime.
TEST(while_it_waits) {
    Gate ready = gate(), end = gate();
    pid_t child = CHILD(
        int64_t start = now_ms();
        give(ready);
        struct pollfd none = {-1, 0, 0};
        int result = poll(&none, 1, 300);
        int64_t time = now_ms() - start;
        say("poll %d, not too early %d, not too late %d", result, time >= 300, time < 2000);
        struct timespec half = {0, 300000000};
        say("nanosleep %d", nanosleep(&half, NULL));
        await(end)
    );
    await(ready);
    char text[64];
    int bad = 0;
    for (int i = 0; i < 50; i++) {
        bad += get(child, words, text, 17) != 17;
        bad += !strstr(read_file(path_of(child, "maps")), self);
        sleep_ms(5);
    }
    give(end);
    int status;
    MUST(waitpid(child, &status, 0));
    say("bad: %d, %s", bad, describe(status));
    close_gate(ready);
    close_gate(end);
}

// Each one reads what the other one has.
TEST(each_other) {
    Gate end = gate();
    pid_t parent = getpid();
    // With the usual settings of a PC, only parents may do it without this.
    MUST(prctl(PR_SET_PTRACER, PR_SET_PTRACER_ANY, 0, 0, 0));
    pid_t child = CHILD(
        char text[64];
        int bad = 0;
        for (int i = 0; i < 300; i++) {
            bad += get(parent, words, text, 17) != 17;
            bad += i % 10 == 0 && !strstr(read_file(path_of(parent, "maps")), self);
        }
        say("bad: %d", bad);
        await(end)
    );
    char text[64];
    int bad = 0;
    for (int i = 0; i < 300; i++) {
        bad += get(child, words, text, 17) != 17;
        bad += i % 10 == 0 && !strstr(read_file(path_of(child, "maps")), self);
    }
    give(end);
    int status;
    MUST(waitpid(child, &status, 0));
    say("bad: %d, %s", bad, describe(status));
    close_gate(end);
}

static void *sleep_long(void *data) {
    *(pid_t *)data = gettid();
    pause();
    return NULL;
}

// The number of any thread will do.
TEST(threads) {
    Gate ready = gate(), end = gate();
    pid_t *numbers = MUST(mmap(NULL, PAGE, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t child = CHILD(
        pthread_t thread;
        pthread_create(&thread, NULL, sleep_long, numbers);
        CHECK(SOON(numbers[0]));
        give(ready);
        await(end)
    );
    await(ready);
    char text[64] = "", path[64];
    SHOW(get(numbers[0], words, text, 17));
    say("%s", text);
    snprintf(path, sizeof path, "task/%d/mem", numbers[0]);
    int file = MUST(open(path_of(child, path), O_RDONLY | O_CLOEXEC));
    SHOW(pread(file, text, 7, (off_t)(uintptr_t)words));
    close(file);
    snprintf(path, sizeof path, "task/%d/maps", numbers[0]);
    say("%d", strstr(read_file(path_of(child, path)), self) != NULL);
    give(end);
    say("%s", outcome(child));
    munmap(numbers, PAGE);
    close_gate(ready);
    close_gate(end);
}

TEST(shared_memory) {
    Gate ready = gate(), end = gate();
    char *shared = MUST(mmap(NULL, 2 * PAGE, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    pid_t child = CHILD(
        strcpy(shared, "shared by both");
        munmap(shared + PAGE, PAGE);
        give(ready);
        await(end);
        say("in the child: %s", shared)
    );
    await(ready);
    char text[64] = "";
    SHOW(get(child, shared, text, 15));
    say("%s", text);
    SHOW(get(child, shared + PAGE - 10, text, 20));
    SHOW(put(child, shared, "SHARED", 6));
    say("%s", shared);
    give(end);
    say("%s", outcome(child));
    munmap(shared, 2 * PAGE);
    close_gate(ready);
    close_gate(end);
}

// Only for the same user, and only if the program has not said that nobody may look.
TEST(who_may) {
    Gate ready = gate(), end = gate();
    pid_t child = CHILD(prctl(PR_SET_DUMPABLE, 0); give(ready); await(end));
    pid_t other = CHILD(MUST(setuid(1000)); prctl(PR_SET_DUMPABLE, 1); give(ready); await(end));
    await(ready);
    await(ready);
    char text[64];
    pid_t children[] = {child, other};
    for (int i = 0; i < 2; i++) {
        SHOW(get(children[i], words, text, 17));
        SHOW(put(children[i], words, text, 17));
        SHOW(opens(path_of(children[i], "mem"), O_RDONLY));
        SHOW(opens(path_of(children[i], "maps"), O_RDONLY));
        SHOW(opens(path_of(children[i], "auxv"), O_RDONLY));
    }
    pid_t third = CHILD(MUST(setuid(1000)); SHOW(get(getppid(), words, text, 17)));
    say("%s", outcome(third));
    give(end);
    give(end);
    say("%s", outcome(child));
    say("%s", outcome(other));
    close_gate(ready);
    close_gate(end);
}
