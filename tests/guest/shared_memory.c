// Memory that several mappings and processes share: anonymous, files, /dev/shm and memfd.
#include "tools.h"

enum { PAGE = 4096, RW = PROT_READ | PROT_WRITE };

// Makes a mapping, and prints whether that worked. The address is different in each run.
#define SHOW_MAP(call) ({ \
    char *mapped = (call); \
    say("%s: %s", #call, mapped == MAP_FAILED ? error_name(errno) : "mapped"); \
    mapped; })

static bool is_all(const char *memory, size_t length, char value) {
    for (size_t i = 0; i < length; i++) if (memory[i] != value) return false;
    return true;
}

static char *share(int fd, size_t length) {
    return MUST(mmap(NULL, length, RW, MAP_SHARED | (fd == -1 ? MAP_ANONYMOUS : 0), fd, 0));
}

// A file with this many zero bytes
static int make_file(const char *path, size_t size) {
    int fd = MUST(open(path, O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(ftruncate(fd, size));
    return fd;
}

TEST(alone) {
    char *memory = SHOW_MAP(mmap(NULL, 3 * PAGE, RW, MAP_SHARED | MAP_ANONYMOUS, -1, 0));
    say("zero: %d", is_all(memory, 3 * PAGE, 0));
    memset(memory, 'x', 3 * PAGE);
    say("%s", visible(memory + PAGE - 2, 4));
    SHOW(munmap(memory, 3 * PAGE));
    memory = share(-1, 3 * PAGE);
    say("zero again: %d", is_all(memory, 3 * PAGE, 0));
    munmap(memory, 3 * PAGE);
}

TEST(file) {
    char text[8] = "";
    int fd = make_file("file", 100);
    char *memory = SHOW_MAP(mmap(NULL, PAGE, RW, MAP_SHARED, fd, 0));
    strcpy(memory, "by mapping");
    SHOW(pread(fd, text, 5, 3));
    say("read %.5s", text);
    SHOW(pwrite(fd, "call", 4, 3));
    say("%s", memory);
    // This does not make the file longer.
    memory[200] = 'x';
    SHOW(munmap(memory, PAGE));
    say("%s, size %ld", read_file("file"), size_of("file"));
    close(fd);
    unlink("file");
}

TEST(two_mappings) {
    int fd = make_file("file", 2 * PAGE), again = MUST(open("file", O_RDWR));
    char *first = share(fd, 2 * PAGE), *second = share(again, 2 * PAGE);
    char *part = MUST(mmap(NULL, PAGE, RW, MAP_SHARED, fd, PAGE));
    char *private = MUST(mmap(NULL, 2 * PAGE, RW, MAP_PRIVATE, fd, 0));
    private[0] = 'p';
    first[0] = 'a';
    second[PAGE] = 'b';
    part[1] = 'c';
    say("%s %s %s %s", visible(first, 1), visible(first + PAGE, 2), visible(second, 1), visible(part, 2));
    say("private: %c", private[0]);
    munmap(first, 2 * PAGE);
    say("%s %s", visible(second, 1), visible(second + PAGE, 2));
    munmap(second, 2 * PAGE);
    munmap(part, PAGE);
    munmap(private, 2 * PAGE);
    close(fd);
    close(again);
    unlink("file");
}

// LMDB reads like this, and writes with pwrite.
TEST(read_only) {
    int fd = make_file("file", PAGE), reader = MUST(open("file", O_RDONLY));
    char *memory = SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_SHARED, reader, 0));
    say("%s", visible(memory, 5));
    MUST(pwrite(fd, "hello", 5, 0));
    say("%s", visible(memory, 5));
    munmap(memory, PAGE);
    close(fd);
    close(reader);
    unlink("file");
}

// Maps a file that is open for reading, and writes to it through another descriptor. What do the
// mapping and the old descriptor have then?
static void write_behind(const char *path, int reader) {
    char *memory = MUST(mmap(NULL, PAGE, PROT_READ, MAP_SHARED, reader, 0)), text[5];
    int writer = MUST(open(path, O_RDWR));
    MUST(pwrite(writer, "hello", 5, 0));
    MUST(pread(reader, text, 5, 0));
    say("the mapping has the %s text", memcmp(memory, "hello", 5) == 0 ? "new" : "old");
    say("the descriptor reads the %s text", memcmp(text, "hello", 5) == 0 ? "new" : "old");
    munmap(memory, PAGE);
    close(writer);
}

// Nobody has opened the file for writing yet when it is mapped.
TEST(read_only_before_the_writer) {
    close(make_file("file", PAGE));
    int reader = MUST(open("file", O_RDONLY));
    write_behind("file", reader);
    close(reader);
    unlink("file");
}

// A file of the image is different, because Docker puts the container's own files over those of
// the image (overlayfs). The first opening for writing copies the file. A mapping from before
// keeps the old one, but reading gives the new one.
//
// With Linux, an old descriptor even gives the old file to mappings that are made after the copy.
// We show the new contents there on purpose, see "Shared memory" in docs/machine.md. So no test
// asks for it.
TEST(image_file_before_the_writer) {
    int reader = MUST(open("/etc/motd", O_RDONLY));
    write_behind("/etc/motd", reader);
    close(reader);
}

TEST(image_file_after_the_writer) {
    close(MUST(open("/etc/issue", O_RDWR)));
    int reader = MUST(open("/etc/issue", O_RDONLY));
    write_behind("/etc/issue", reader);
    close(reader);
}

TEST(sync) {
    int fd = make_file("file", 3 * PAGE);
    char *memory = share(fd, 3 * PAGE);
    memory[0] = 'a';
    memory[2 * PAGE] = 'c';
    SHOW(msync(memory, 3 * PAGE, MS_SYNC));
    SHOW(msync(memory + PAGE, PAGE, MS_ASYNC));
    SHOW(msync(memory, PAGE, MS_SYNC | MS_INVALIDATE));
    say("%.1s %.1s", read_file("file"), read_file("file") + 2 * PAGE);
    munmap(memory, 3 * PAGE);
    close(fd);
    unlink("file");
}

/// `MAP_SHARED_VALIDATE` is how a program asks whether a flag means something. Databases ask for `MAP_SYNC` like that, and
/// write to their log in another way if they get no memory that keeps its contents.
TEST(validated) {
    int fd = MUST(open("file", O_CREAT | O_RDWR, 0600));
    MUST(ftruncate(fd, PAGE));
    void *free_place = MUST(mmap(NULL, PAGE, RW, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    munmap(free_place, PAGE);
    static const struct { const char *name; int flags; } ASKED[] = {
        {"nothing", 0}, {"MAP_SYNC", 0x80000}, {"MAP_NORESERVE", MAP_NORESERVE}, {"MAP_POPULATE", MAP_POPULATE},
        {"MAP_FIXED_NOREPLACE", 0x100000}, {"an unknown flag", 0x200000},
    };
    for (size_t i = 0; i < sizeof ASKED / sizeof *ASKED; i++) {
        void *shared = mmap(free_place, PAGE, RW, 3 | ASKED[i].flags, fd, 0);
        say("%s: %s", ASKED[i].name, shared == MAP_FAILED ? error_name(errno) : "mapped");
        if (shared != MAP_FAILED) munmap(shared, PAGE);
    }
    void *old = mmap(NULL, PAGE, RW, MAP_SHARED | 0x80000, fd, 0);
    say("MAP_SYNC without the question: %s", old == MAP_FAILED ? error_name(errno) : "mapped");
    void *anonymous = mmap(NULL, PAGE, RW, 3 | MAP_ANONYMOUS, -1, 0);
    say("without a file: %s", anonymous == MAP_FAILED ? error_name(errno) : "mapped");
    close(fd);
    unlink("file");
}

// The mapping may be larger than the file, and the file grows into it.
TEST(growing_file) {
    char text[4] = "";
    int fd = make_file("file", PAGE);
    char *memory = share(fd, 4 * PAGE);
    memory[0] = 'a';
    SHOW(ftruncate(fd, 4 * PAGE));
    say("zero: %d", is_all(memory + PAGE, 3 * PAGE, 0));
    memory[3 * PAGE] = 'd';
    SHOW(pread(fd, text, 1, 3 * PAGE));
    say("read %s", text);
    MUST(pwrite(fd, "c", 1, 2 * PAGE));
    say("mapped %c", memory[2 * PAGE]);
    munmap(memory, 4 * PAGE);
    close(fd);
    unlink("file");
}

TEST(growing_mapping) {
    int fd = make_file("file", PAGE);
    char *memory = share(fd, PAGE);
    memory[0] = 'a';
    MUST(ftruncate(fd, 3 * PAGE));
    memory = SHOW_MAP(mremap(memory, PAGE, 3 * PAGE, MREMAP_MAYMOVE));
    say("still there: %c", memory[0]);
    memory[2 * PAGE] = 'c';
    munmap(memory, 3 * PAGE);
    say("%.1s %.1s", read_file("file"), read_file("file") + 2 * PAGE);
    close(fd);
    unlink("file");
}

TEST(protection) {
    char *memory = share(-1, 3 * PAGE);
    memset(memory, 'x', 3 * PAGE);
    SHOW(mprotect(memory + PAGE, PAGE, PROT_READ));
    SHOW(mprotect(memory, 3 * PAGE, RW));
    SHOW(munmap(memory + PAGE, PAGE));
    say("%c %c", memory[0], memory[2 * PAGE]);
    munmap(memory, 3 * PAGE);
}

// The kernel and the C library work with this memory too, with addresses of all kinds.
TEST(in_calls) {
    char *memory = share(-1, 2 * PAGE), text[64];
    struct stat *st = (struct stat *)(memory + 256);
    int *ends = (int *)(memory + 1024);
    strcpy(memory, "file");
    int fd = MUST(open(memory, O_RDWR | O_CREAT | O_TRUNC, 0644));
    for (int i = 0; i < 26; i++) memory[PAGE - 13 + i] = 'a' + i;
    SHOW(write(fd, memory + PAGE - 13, 26));
    SHOW(fstat(fd, st));
    say("size %ld", (long)st->st_size);
    SHOW(pread(fd, memory + 2001, 26, 0));
    say("%.26s", memory + 2001);
    struct iovec *parts = (struct iovec *)(memory + 512);
    parts[0] = (struct iovec){memory + 3000, 3};
    parts[1] = (struct iovec){text, 4};
    SHOW(preadv(fd, parts, 2, 10));
    say("%.3s %.4s", memory + 3000, text);
    SHOW(pipe(ends));
    SHOW(write(ends[1], memory + PAGE - 13, 26));
    SHOW(read(ends[0], memory + 3001, 26));
    say("%.26s", memory + 3001);
    close(ends[0]);
    close(ends[1]);
    close(fd);
    unlink("file");
    munmap(memory, 2 * PAGE);
}

TEST(copy) {
    char *memory = share(-1, 3 * PAGE), own[600];
    int wrong = 0;
    for (int i = 0; i < 3 * PAGE; i++) memory[i] = i * 7 + i / 256;
    // The C library copies in different ways, depending on length and address.
    for (int length = 0; length < 300; length += 7) {
        for (int offset = 0; offset < 17; offset++) {
            int from = PAGE - 100 + offset, to = 2 * PAGE - 60 + 3 * offset;
            memcpy(own + offset, memory + from, length);
            wrong += memcmp(own + offset, memory + from, length) != 0;
            memset(memory + to, 1, length + 1);
            memcpy(memory + to, own + offset, length);
            wrong += memcmp(memory + to, memory + from, length) != 0 || memory[to + length] != 1;
        }
    }
    say("wrong: %d", wrong);
    memset(memory, 'x', 1000);
    memory[777] = 0;
    say("length %zu, found at %td", strlen(memory + 3), (char *)memchr(memory + 5, 0, 1000) - memory);
    munmap(memory, 3 * PAGE);
}

TEST(shm_open) {
    struct stat st;
    SHOW(shm_open("/none", O_RDWR, 0600));
    int fd = MUST(shm_open("/numbers", O_RDWR | O_CREAT | O_EXCL, 0600));
    SHOW(shm_open("/numbers", O_RDWR | O_CREAT | O_EXCL, 0600));
    SHOW(ftruncate(fd, 2 * PAGE));
    MUST(stat("/dev/shm/numbers", &st));
    say("size %ld, mode %o, closed by exec: %d", (long)st.st_size, st.st_mode, fcntl(fd, F_GETFD) == FD_CLOEXEC);
    int again = MUST(shm_open("/numbers", O_RDWR, 0));
    char *first = share(fd, 2 * PAGE), *second = share(again, 2 * PAGE);
    close(fd);
    close(again);
    first[PAGE] = 'x';
    say("%c", second[PAGE]);
    SHOW(shm_unlink("/numbers"));
    SHOW(shm_unlink("/numbers"));
    // It goes on as long as somebody uses it.
    second[0] = 'y';
    say("%c", first[0]);
    munmap(first, 2 * PAGE);
    munmap(second, 2 * PAGE);
}

TEST(memfd) {
    char path[64], target[64] = "";
    struct stat st;
    int fd = MUST(memfd_create("some name", MFD_CLOEXEC));
    MUST(write(fd, "hello", 5));
    MUST(fstat(fd, &st));
    say("size %ld, mode %o, links %d", (long)st.st_size, st.st_mode, (int)st.st_nlink);
    snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
    SHOW(readlink(path, target, sizeof target - 1));
    say("%s", target);
    char *memory = share(fd, PAGE);
    memory[0] = 'j';
    say("%s, and again %s", visible(memory, 6), read_file(path));
    munmap(memory, PAGE);
    close(fd);
}

TEST(sealing) {
    int fd = MUST(memfd_create("sealed", MFD_CLOEXEC | MFD_ALLOW_SEALING));
    MUST(ftruncate(fd, PAGE));
    SHOW(fcntl(fd, F_GET_SEALS));
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW));
    SHOW(ftruncate(fd, 0));
    SHOW(ftruncate(fd, 2 * PAGE));
    SHOW(pwrite(fd, "x", 1, 0));
    char *memory = share(fd, PAGE);
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE));
    munmap(memory, PAGE);
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE));
    SHOW(pwrite(fd, "x", 1, 0));
    SHOW_MAP(mmap(NULL, PAGE, RW, MAP_SHARED, fd, 0));
    memory = SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, fd, 0));
    munmap(memory, PAGE);
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_SEAL));
    SHOW(fcntl(fd, F_GET_SEALS));
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_GROW));
    close(fd);
    fd = MUST(memfd_create("not sealed", MFD_CLOEXEC));
    SHOW(fcntl(fd, F_GET_SEALS));
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE));
    close(fd);
}

TEST(with_a_child) {
    char *memory = share(-1, 2 * PAGE);
    memory[0] = 'a';
    Gate to_child = gate(), to_parent = gate();
    pid_t child = CHILD(
        say("child sees %c", memory[0]);
        memory[1] = 'b';
        give(to_parent);
        await(to_child);
        say("child sees %.3s", memory);
        memory[PAGE] = 'd';
        munmap(memory, 2 * PAGE));
    await(to_parent);
    say("parent sees %.2s", memory);
    memory[2] = 'c';
    give(to_child);
    say("%s", outcome(child));
    // The child has ended, but its changes stay.
    say("parent sees %.3s and %c", memory, memory[PAGE]);
    close_gate(to_child);
    close_gate(to_parent);
    munmap(memory, 2 * PAGE);
}

// Each process maps the file itself.
TEST(file_in_two_processes) {
    int fd = make_file("file", 3 * PAGE);
    Gate to_child = gate(), to_parent = gate();
    pid_t child = CHILD(
        // This one shifts the addresses.
        share(-1, 5 * PAGE);
        int own = MUST(open("file", O_RDWR));
        char *memory = MUST(mmap(NULL, 2 * PAGE, RW, MAP_SHARED, own, PAGE));
        close(own);
        await(to_child);
        say("child sees %c", memory[0]);
        memory[PAGE] = 'b';
        give(to_parent);
        await(to_child));
    char *memory = share(fd, 3 * PAGE);
    memory[PAGE] = 'a';
    give(to_child);
    await(to_parent);
    say("parent sees %c", memory[2 * PAGE]);
    munmap(memory, 3 * PAGE);
    say("in the file: %.1s", read_file("file") + 2 * PAGE);
    give(to_child);
    say("%s", outcome(child));
    close_gate(to_child);
    close_gate(to_parent);
    close(fd);
    unlink("file");
}

TEST(atomics) {
    enum { PROCESSES = 4, ROUNDS = 50000 };
    struct { _Atomic long added; _Atomic int swapped, lock; long plain; _Atomic unsigned char small[3]; } *shared =
        (void *)share(-1, PAGE);
    pid_t children[PROCESSES];
    for (int i = 0; i < PROCESSES; i++) {
        children[i] = CHILD(
            for (int j = 0; j < ROUNDS; j++) {
                shared->added += 3;
                int seen = shared->swapped;
                while (!__atomic_compare_exchange_n((int *)&shared->swapped, &seen, seen + 1, true, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {}
                while (shared->lock || __atomic_exchange_n((int *)&shared->lock, 1, __ATOMIC_ACQUIRE)) sched_yield();
                shared->plain++;
                __atomic_store_n((int *)&shared->lock, 0, __ATOMIC_RELEASE);
                shared->small[1]++;
            });
    }
    for (int i = 0; i < PROCESSES; i++) MUST(waitpid(children[i], NULL, 0));
    say("added %ld, swapped %d, under a lock %ld", shared->added, shared->swapped, shared->plain);
    say("a byte between others: %d %d %d", shared->small[0], shared->small[1], shared->small[2]);
    munmap(shared, PAGE);
}

TEST(large) {
    enum { SIZE = 32 << 20 };
    uint32_t *memory = (uint32_t *)share(-1, SIZE);
    say("%s", outcome(CHILD(for (uint32_t i = 0; i < SIZE / 4; i++) memory[i] = i * 2654435761u)));
    int wrong = 0;
    for (uint32_t i = 0; i < SIZE / 4; i++) wrong += memory[i] != i * 2654435761u;
    say("wrong: %d", wrong);
    munmap(memory, SIZE);
}

// A buffer that begins again behind its end. Few programs do this, but they rely on it.
TEST(fixed_address) {
    int fd = MUST(memfd_create("ring", MFD_CLOEXEC));
    MUST(ftruncate(fd, PAGE));
    char *memory = MUST(mmap(NULL, 2 * PAGE, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    SHOW(mmap(memory, PAGE, RW, MAP_SHARED | MAP_FIXED, fd, 0) == memory);
    SHOW(mmap(memory + PAGE, PAGE, RW, MAP_SHARED | MAP_FIXED, fd, 0) == memory + PAGE);
    memcpy(memory + PAGE - 3, "around", 6);
    say("%.3s", memory);
    munmap(memory, 2 * PAGE);
    close(fd);
}
