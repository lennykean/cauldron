// Memory at addresses above 4 GB that the program has chosen itself. Java wants a multiple of 4 GB for its classes,
// and tcmalloc writes into the upper bits what an address is for. See "Far addresses" in docs/machine.md.
#include "threads.h"
#include <fcntl.h>
#include <linux/futex.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>

#define MB ((size_t)1 << 20)
#define GB ((size_t)1 << 30)
#define RESERVED (MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE | MAP_FIXED_NOREPLACE)
#define NEW (MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED)
#define RW (PROT_READ | PROT_WRITE)
#define SIZE (1040 * MB)

static char *classes;

// Tries one multiple of 4 GB after the other, as Java does.
static char *find_classes(void) {
    if (classes) return classes;
    for (size_t number = 2; number < 200; number++) {
        char *wanted = (char *)(number * 4 * GB);
        char *got = mmap(wanted, SIZE, PROT_NONE, RESERVED, -1, 0);
        if (got == wanted) return classes = got;
        if (got != MAP_FAILED) MUST(munmap(got, SIZE));
    }
    say("no multiple of 4 GB");
    exit(1);
}

static size_t count_other(const char *memory, size_t length, char value) {
    size_t count = 0;
    for (size_t i = 0; i < length; i++) count += memory[i] != value;
    return count;
}

TEST(a_large_piece) {
    char *memory = find_classes();
    say("its lower half: %d", (int)(uintptr_t)memory);
    MUST(mprotect(memory, 4 * MB, RW));
    MUST(mprotect(memory + SIZE - MB, MB, RW));
    say("not zero: %zu %zu", count_other(memory, 4 * MB, 0), count_other(memory + SIZE - MB, MB, 0));
    memset(memory, 'a', 4 * MB);
    memset(memory + SIZE - MB, 'z', MB);
    say("wrong: %zu %zu", count_other(memory, 4 * MB, 'a'), count_other(memory + SIZE - MB, MB, 'z'));
    // A pointer of two halves, and a distance that is not multiplied.
    volatile uint32_t lower = 3 * MB + 5;
    say("%c %c", ((char *)((uintptr_t)memory | lower))[0], memory[lower]);
    MUST(madvise(memory, MB, MADV_DONTNEED));
    say("not zero after madvise: %zu %zu", count_other(memory, MB, 0), count_other(memory + MB, MB, 0) - MB);
}

TEST(taken) {
    char *memory = find_classes();
    SHOW(mmap(memory + 8 * MB, MB, PROT_READ, RESERVED, -1, 0) == MAP_FAILED);
    say("%s", strerror(errno));
    SHOW(mprotect(memory + SIZE, 4096, PROT_READ));
    SHOW(mmap(memory + 1, 4096, PROT_READ, RESERVED, -1, 0) == MAP_FAILED);
    say("%s", strerror(errno));
}

TEST(calls) {
    char *memory = MUST(mmap(find_classes() + 16 * MB, MB, RW, NEW, -1, 0));
    int ends[2];
    MUST(pipe(ends));
    strcpy(memory, "through ");
    strcpy(memory + 100, "a pipe");
    // The list of the pieces is there as well.
    struct iovec *pieces = (struct iovec *)(memory + 4096);
    pieces[0] = (struct iovec){memory, 8};
    pieces[1] = (struct iovec){memory + 100, 7};
    SHOW(writev(ends[1], pieces, 2));
    SHOW(read(ends[0], memory + 8192, 100));
    say("%s", memory + 8192);
    strcpy(memory + 300, "/proc/self/status");
    int file = MUST(open(memory + 300, O_RDONLY));
    SHOW(read(file, memory + 400, 5));
    say("%s", memory + 400);
    MUST(close(file));
    SHOW(write(ends[1], memory + MB, 1));
    struct sigaction *action = (struct sigaction *)(memory + 600), *old = action + 1;
    action->sa_handler = SIG_IGN;
    SHOW(sigaction(SIGUSR1, action, NULL));
    SHOW(sigaction(SIGUSR1, NULL, old));
    say("ignored: %d", old->sa_handler == SIG_IGN);
}

// All parts of a message are there: its header, the list of its pieces, and what comes along with it.
TEST(messages) {
    char *memory = MUST(mmap(find_classes() + 24 * MB, MB, RW, NEW, -1, 0));
    int ends[2];
    MUST(socketpair(AF_UNIX, SOCK_DGRAM, 0, ends));
    struct msghdr *message = (struct msghdr *)memory;
    struct iovec *piece = (struct iovec *)(memory + 200);
    struct cmsghdr *extra = (struct cmsghdr *)(memory + 400);
    strcpy(memory + 600, "a message");
    *piece = (struct iovec){memory + 600, 10};
    *message = (struct msghdr){.msg_iov = piece, .msg_iovlen = 1, .msg_control = extra};
    message->msg_controllen = CMSG_SPACE(sizeof(int));
    *extra = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
    memcpy(CMSG_DATA(extra), &ends[1], sizeof(int));
    SHOW(sendmsg(ends[0], message, 0));
    memset(extra, 0, 100);
    piece->iov_base = memory + 700;
    message->msg_name = memory + 800;
    message->msg_namelen = 100;
    SHOW(recvmsg(ends[1], message, 0));
    say("%s, with a file: %d", memory + 700, extra->cmsg_type == SCM_RIGHTS);
}

TEST(a_file) {
    char *memory = find_classes() + 32 * MB;
    int file = MUST(open("/tmp/chosen_addresses", O_RDWR | O_CREAT | O_TRUNC, 0600));
    MUST(ftruncate(file, 3 * 4096));
    MUST(pwrite(file, "the second page", 16, 4096));
    MUST(mmap(memory, 2 * 4096, RW, MAP_PRIVATE | MAP_FIXED, file, 4096));
    say("%s", memory);
    strcpy(memory, "changed");
    char contents[16];
    MUST(pread(file, contents, 16, 4096));
    say("%s, and in the file: %s", memory, contents);
    MUST(madvise(memory, 4096, MADV_DONTNEED));
    say("%s", memory);
    MUST(close(file));
    MUST(unlink("/tmp/chosen_addresses"));
}

// `free` first, and then what a thread waits for.
static void *wait_for_it(void *argument) {
    int *word = argument;
    __atomic_store_n(word + 1, 1, __ATOMIC_SEQ_CST);
    while (__atomic_load_n(word, __ATOMIC_SEQ_CST) == 0) syscall(SYS_futex, word, FUTEX_WAIT_PRIVATE, 0, NULL);
    return (void *)(intptr_t)*word;
}

TEST(threads) {
    int *word = MUST(mmap(find_classes() + 48 * MB, MB, RW, NEW, -1, 0));
    pthread_t thread;
    pthread_create(&thread, NULL, wait_for_it, word);
    while (!__atomic_load_n(word + 1, __ATOMIC_SEQ_CST)) sched_yield();
    usleep(20000);
    __atomic_store_n(word, 7, __ATOMIC_SEQ_CST);
    syscall(SYS_futex, word, FUTEX_WAKE_PRIVATE, 1);
    void *result;
    pthread_join(thread, &result);
    say("it got %ld", (long)(intptr_t)result);
    int expected = 7;
    say("changed: %d", __atomic_compare_exchange_n(word, &expected, 8, false, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST));
    say("%d", __atomic_fetch_add(word, 2, __ATOMIC_SEQ_CST));
    say("%d", *word);
}

TEST(a_child) {
    char *memory = MUST(mmap(find_classes() + 64 * MB, MB, RW, NEW, -1, 0));
    strcpy(memory, "from the parent");
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        say("%s", memory);
        strcpy(memory, "from the child");
        say("%s", memory);
        fflush(stdout);
        _exit(0);
    }
    waitpid(child, NULL, 0);
    say("%s", memory);
}

TEST(list_of_mappings) {
    char *memory = MUST(mmap(find_classes() + 80 * MB, MB, PROT_READ, NEW, -1, 0));
    char expected[64], line[512];
    snprintf(expected, sizeof expected, "%lx-%lx r--p", (long)memory, (long)memory + (long)MB);
    FILE *maps = fopen("/proc/self/maps", "r");
    unsigned long last = 0, start, end;
    int found = 0, in_order = 1;
    while (fgets(line, sizeof line, maps)) {
        sscanf(line, "%lx-%lx", &start, &end);
        in_order &= start >= last || strstr(line, "vsyscall") != NULL;
        last = end;
        found += !strncmp(line, expected, strlen(expected));
    }
    fclose(maps);
    say("found: %d, in order: %d", found, in_order);
}

// tcmalloc has a part of the memory for each kind of object, far away from each other.
TEST(marks_in_the_upper_bits) {
    char *pieces[8];
    int count = 0;
    for (size_t mark = 1; mark <= 8; mark++) {
        for (size_t place = 1; place < 1000; place++) {
            char *wanted = (char *)(mark << 42 | (0xe9 + place) << 34 | place * 34 * MB);
            char *got = mmap(wanted, 2 * MB, RW, RESERVED, -1, 0);
            if (got != wanted) continue;
            pieces[count++] = got;
            break;
        }
    }
    say("pieces: %d", count);
    for (int i = 0; i < count; i++) memset(pieces[i], 'a' + i, 2 * MB);
    size_t wrong = 0;
    for (int i = 0; i < count; i++) wrong += count_other(pieces[i], 2 * MB, 'a' + i);
    say("wrong: %zu", wrong);
    for (int i = 0; i < count; i++) MUST(munmap(pieces[i], 2 * MB));
}

// For each of them, it takes 1 GB, and opens that from the top.
TEST(large_pieces_from_the_top) {
    char *pieces[6];
    int count = 0;
    for (size_t mark = 1; mark <= 6; mark++) {
        for (size_t place = 1; place < 1000; place++) {
            char *wanted = (char *)(mark << 42 | (0x99 * mark + place) << 30);
            if (mmap(wanted, GB, PROT_NONE, RESERVED, -1, 0) != wanted) continue;
            pieces[count++] = wanted;
            break;
        }
    }
    say("pieces: %d", count);
    size_t wrong = 0;
    for (size_t part = 1; part <= 3; part++) {
        for (int i = 0; i < count; i++) {
            char *memory = pieces[i] + GB - part * 2 * MB;
            MUST(mprotect(memory, 2 * MB, RW));
            memset(memory, 'a' + i, 2 * MB);
        }
    }
    for (int i = 0; i < count; i++) wrong += count_other(pieces[i] + GB - 6 * MB, 6 * MB, 'a' + i);
    say("wrong: %zu", wrong);
    for (int i = 0; i < count; i++) MUST(munmap(pieces[i], GB));
}

// Here, an address with these bits can also be a name of shared memory.
TEST(like_a_name) {
    char *memory = NULL, *got = MAP_FAILED;
    for (size_t number = 0x519; number < 0x530 && got != memory; number++) {
        memory = (char *)(number << 35 | 3 * GB);
        got = mmap(memory, 2 * MB, RW, RESERVED, -1, 0);
    }
    SHOW(got == memory);
    int ends[2];
    MUST(pipe(ends));
    SHOW(write(ends[1], "to there", 9));
    SHOW(read(ends[0], memory + MB, 9));
    say("%s", memory + MB);
    MUST(munmap(memory, 2 * MB));
}

static void touch(char *address) {
    int status;
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        signal(SIGSEGV, SIG_DFL);
        *(volatile char *)address = 1;
        _exit(0);
    }
    waitpid(child, &status, 0);
    say("%s", WIFSIGNALED(status) ? strsignal(WTERMSIG(status)) : "nothing happens");
}

TEST(not_allowed) {
    char *memory = find_classes();
    touch(memory + 100 * MB);
    MUST(mprotect(memory + 100 * MB, MB, PROT_READ));
    touch(memory + 100 * MB);
    MUST(mprotect(memory + 100 * MB, MB, RW));
    touch(memory + 100 * MB);
    MUST(munmap(memory + 100 * MB, MB));
    touch(memory + 100 * MB);
    touch(NULL);
}

TEST(giving_it_back) {
    char *memory = find_classes();
    MUST(munmap(memory, SIZE));
    SHOW(mprotect(memory, 4096, PROT_READ));
    say("%s", MUST(mmap(memory, SIZE, PROT_NONE, RESERVED, -1, 0)) == memory ? "there again" : "somewhere else");
}
