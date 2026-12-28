// Private mappings of files, as the loader uses them for programs and libraries.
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

// The first byte of each page.
static const char *pages(const char *memory, int count) {
    char bytes[16];
    for (int i = 0; i < count; i++) bytes[i] = memory[i * PAGE];
    return visible(bytes, count);
}

// A file with a page of a, a page of b and so on, and then some more of the next letter.
static int make_file(const char *path, int whole_pages, int more) {
    char page[PAGE];
    int fd = MUST(open(path, O_RDWR | O_CREAT | O_TRUNC, 0644));
    for (int i = 0; i <= whole_pages; i++) {
        memset(page, 'a' + i, PAGE);
        MUST(write(fd, page, i < whole_pages ? PAGE : more));
    }
    return fd;
}

TEST(private) {
    int fd = make_file("file", 1, 904);
    char *memory = SHOW_MAP(mmap(NULL, 2 * PAGE, RW, MAP_PRIVATE, fd, 0));
    say("%s, the last byte is %c", pages(memory, 2), memory[4999]);
    say("zero behind the end: %d", is_all(memory + 5000, 2 * PAGE - 5000, 0));
    // Changes are only seen here.
    memory[0] = 'x';
    memory[6000] = 'y';
    char *second = MUST(mmap(NULL, 2 * PAGE, PROT_READ, MAP_PRIVATE, fd, 0));
    char first = 0;
    MUST(pread(fd, &first, 1, 0));
    say("here %c, in another mapping %c, in the file %c", memory[0], second[0], first);
    say("size %ld", size_of("file"));
    munmap(memory, 2 * PAGE);
    munmap(second, 2 * PAGE);
    close(fd);
    unlink("file");
}

TEST(offset) {
    int fd = make_file("file", 4, 0);
    char *memory = SHOW_MAP(mmap(NULL, 2 * PAGE, PROT_READ, MAP_PRIVATE, fd, 2 * PAGE));
    say("%s", pages(memory, 2));
    munmap(memory, 2 * PAGE);
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, fd, 100));
    close(fd);
    unlink("file");
}

TEST(closed_and_removed) {
    int fd = make_file("file", 2, 0);
    char *memory = MUST(mmap(NULL, 2 * PAGE, RW, MAP_PRIVATE, fd, 0));
    SHOW(close(fd));
    SHOW(unlink("file"));
    write_file("file", "something else");
    say("%s", pages(memory, 2));
    munmap(memory, 2 * PAGE);
    unlink("file");
}

TEST(permissions) {
    close(make_file("file", 1, 0));
    int reader = MUST(open("file", O_RDONLY)), writer = MUST(open("file", O_WRONLY)), path = MUST(open("file", O_PATH));
    // A private mapping never writes to the file, so it can be writable.
    char *memory = SHOW_MAP(mmap(NULL, PAGE, RW, MAP_PRIVATE, reader, 0));
    memory[0] = 'x';
    munmap(memory, PAGE);
    SHOW_MAP(mmap(NULL, PAGE, RW, MAP_SHARED, reader, 0));
    memory = SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_SHARED, reader, 0));
    SHOW(mprotect(memory, PAGE, RW));
    munmap(memory, PAGE);
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, writer, 0));
    SHOW_MAP(mmap(NULL, PAGE, PROT_WRITE, MAP_SHARED, writer, 0));
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, path, 0));
    close(reader);
    close(writer);
    close(path);
    unlink("file");
}

TEST(other_things) {
    int ends[2], zero = MUST(open("/dev/zero", O_RDWR)), null = MUST(open("/dev/null", O_RDWR));
    MUST(pipe(ends));
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, ends[0], 0));
    SHOW_MAP(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, null, 0));
    // Programs got memory this way before MAP_ANONYMOUS existed.
    char *memory = SHOW_MAP(mmap(NULL, PAGE, RW, MAP_PRIVATE, zero, 0));
    say("zero: %d", is_all(memory, PAGE, 0));
    memory[0] = 'x';
    munmap(memory, PAGE);
    close(zero);
    close(null);
    close(ends[0]);
    close(ends[1]);
}

// The kernel reads and writes mapped memory too.
TEST(in_calls) {
    int fd = make_file("file", 2, 1000), copy = MUST(open("copy", O_RDWR | O_CREAT | O_TRUNC, 0644));
    char *memory = MUST(mmap(NULL, 3 * PAGE, RW, MAP_PRIVATE, fd, 0));
    SHOW(write(copy, memory, 9192));
    say("copied %s, size %ld", visible((char[]){read_file("copy")[0], read_file("copy")[9191]}, 2), size_of("copy"));
    SHOW(pread(copy, memory + 100, 50, PAGE));
    say("read into it: %s", visible(memory + 98, 4));
    SHOW(pread(fd, memory + PAGE, PAGE, 0));
    say("%s", pages(memory, 3));
    munmap(memory, 3 * PAGE);
    close(fd);
    close(copy);
    unlink("file");
    unlink("copy");
}

TEST(dont_need) {
    int fd = make_file("file", 3, 0);
    char *memory = MUST(mmap(NULL, 3 * PAGE, RW, MAP_PRIVATE, fd, 0));
    memory[0] = memory[PAGE] = 'x';
    say("%s", pages(memory, 3));
    // The changes are gone, and the contents of the file are back.
    SHOW(madvise(memory, PAGE, MADV_DONTNEED));
    say("%s", pages(memory, 3));
    munmap(memory, 3 * PAGE);
    close(fd);
    unlink("file");
}

TEST(protect_and_change) {
    int fd = make_file("file", 3, 0);
    char *memory = MUST(mmap(NULL, 3 * PAGE, PROT_READ, MAP_PRIVATE, fd, 0));
    SHOW(mprotect(memory + PAGE, PAGE, RW));
    memory[PAGE] = 'x';
    SHOW(mprotect(memory + PAGE, PAGE, PROT_READ | PROT_EXEC));
    say("%s, in the file %.1s", pages(memory, 3), read_file("file") + PAGE);
    munmap(memory, 3 * PAGE);
    close(fd);
    unlink("file");
}

TEST(remap) {
    int fd = make_file("file", 4, 0);
    char *memory = MUST(mmap(NULL, PAGE, RW, MAP_PRIVATE, fd, 0));
    memory[0] = 'x';
    // The new pages show the next part of the file.
    memory = SHOW_MAP(mremap(memory, PAGE, 4 * PAGE, MREMAP_MAYMOVE));
    say("%s", pages(memory, 4));
    munmap(memory, 4 * PAGE);
    close(fd);
    unlink("file");
}

// How a program or a library gets into memory: one reservation, then a part for each
// permission, and zero bytes behind the data.
TEST(like_a_loader) {
    int fd = make_file("file", 3, 100);
    char *base = SHOW_MAP(mmap(NULL, 6 * PAGE, PROT_READ, MAP_PRIVATE, fd, 0));
    char *code = MUST(mmap(base + PAGE, PAGE, PROT_READ | PROT_EXEC, MAP_PRIVATE | MAP_FIXED, fd, PAGE));
    char *data = MUST(mmap(base + 2 * PAGE, 2 * PAGE, RW, MAP_PRIVATE | MAP_FIXED, fd, 2 * PAGE));
    memset(data + PAGE + 100, 0, PAGE - 100);
    char *zero = MUST(mmap(base + 4 * PAGE, 2 * PAGE, RW, MAP_PRIVATE | MAP_FIXED | MAP_ANONYMOUS, -1, 0));
    close(fd);
    say("in place: %d", code == base + PAGE && data == base + 2 * PAGE && zero == base + 4 * PAGE);
    say("%s, zero after the data: %d", pages(base, 6), is_all(data + PAGE + 100, 3 * PAGE - 100, 0));
    data[0] = 'x';
    zero[0] = 'y';
    SHOW(mprotect(data, PAGE, PROT_READ));
    say("%s", pages(base, 6));
    SHOW(munmap(base, 6 * PAGE));
    unlink("file");
}

TEST(own_program) {
    int fd = MUST(open(self, O_RDONLY));
    char *memory = MUST(mmap(NULL, PAGE, PROT_READ, MAP_PRIVATE, fd, 0));
    say("%s", visible(memory, 4));
    munmap(memory, PAGE);
    close(fd);
}

TEST(large) {
    enum { SIZE = 20000000 };
    static uint32_t piece[16384];
    int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
    for (uint32_t at = 0; at < SIZE / 4; at += COUNT(piece)) {
        uint32_t count = SIZE / 4 - at < COUNT(piece) ? SIZE / 4 - at : COUNT(piece);
        for (uint32_t i = 0; i < count; i++) piece[i] = (at + i) * 2654435761u;
        MUST(write(fd, piece, count * 4));
    }
    uint32_t *memory = MUST(mmap(NULL, SIZE, RW, MAP_PRIVATE, fd, 0));
    int wrong = 0;
    // From the end to the start, so that nothing can read ahead
    for (uint32_t i = SIZE / 4; i-- > 0;) wrong += memory[i] != i * 2654435761u;
    say("wrong: %d", wrong);
    for (uint32_t i = 0; i < SIZE / 4; i += 1024) memory[i] = i;
    for (uint32_t i = 0; i < SIZE / 4; i++) wrong += memory[i] != (i % 1024 ? i * 2654435761u : i);
    say("wrong after changes: %d", wrong);
    munmap(memory, SIZE);
    close(fd);
    unlink("file");
}
