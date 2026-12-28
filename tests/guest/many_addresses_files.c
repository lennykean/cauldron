// A program maps files when there are no addresses left below the shared memory, as `dotnet watch` does.
#include "test.h"
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/wait.h>

#define MB ((size_t)1 << 20)

// Maps memory until nothing fits below 4 GB any more, which is so from the beginning on a PC.
static void fill_lower_addresses(void) {
    for (size_t size = 32 * MB; size >= 4096; size /= 2) {
        for (int i = 0; i < 100; i++) {
            char *part = MUST(mmap(NULL, size, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
            if ((uintptr_t)part >> 32) break;
        }
    }
}

static void look_at_file(const char *name, int file, int flags) {
    enum { LENGTH = 5 * 4096 };
    char expected[LENGTH], line[4096], sharing = 0;
    MUST(pread(file, expected, LENGTH, 4096));
    char *mapped = MUST(mmap(NULL, LENGTH - 100, PROT_READ, flags, file, 4096));
    unsigned long start, end;
    FILE *maps = fopen("/proc/self/maps", "r");
    while (fgets(line, sizeof line, maps)) {
        if (sscanf(line, "%lx-%lx %*3c%c", &start, &end, &sharing) == 3 && start == (unsigned long)mapped) break;
    }
    fclose(maps);
    say("%s: same: %d, %c, %lu pages, has a name: %d", name, memcmp(mapped, expected, LENGTH) == 0, sharing,
        (end - start) / 4096, strstr(line, "many_addresses") != NULL);
    say("  above 4 GB: %d", (uintptr_t)mapped >> 32 != 0);
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) _exit(memcmp(mapped, expected, LENGTH) == 0 ? 7 : 8);
    int status;
    MUST(waitpid(child, &status, 0));
    say("  in a child: %d", WEXITSTATUS(status));
    if (mprotect(mapped, 4096, PROT_READ | PROT_WRITE) != 0) {
        say("  to write: %s", strerror(errno));
    } else {
        mapped[5]++;
        SHOW(madvise(mapped, 4096, MADV_DONTNEED));
        say("  after writing and forgetting: %d", memcmp(mapped, expected, LENGTH) == 0);
    }
    SHOW(munmap(mapped, LENGTH));
}

// Here, this process gets a place for the file that the other one cannot see later.
static pid_t start_other(int file) {
    int ready[2];
    MUST(pipe(ready));
    fflush(stdout);
    pid_t other = MUST(fork());
    if (other == 0) {
        MUST(mmap(NULL, 400 * MB, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
        char *mapped = MUST(mmap(NULL, 100 * 4096, PROT_READ, MAP_SHARED, file, 0));
        MUST(write(ready[1], mapped, 1));
        pause();
    }
    char byte;
    MUST(read(ready[0], &byte, 1));
    return other;
}

// .NET maps its libraries only to read them, but as shared.
TEST(files) {
    int file = MUST(open("/proc/self/exe", O_RDONLY));
    pid_t other = start_other(file);
    MUST(mmap(NULL, 2100 * MB, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0));
    fill_lower_addresses();
    look_at_file("private", file, MAP_PRIVATE);
    look_at_file("shared", file, MAP_SHARED);
    kill(other, SIGKILL);
    MUST(waitpid(other, NULL, 0));
}

// Maps memory until there is no room at all, as far as this ends before Linux has none.
static void fill_all_addresses(void) {
    for (size_t size = 64 * MB; size >= 4096; size /= 2) {
        for (int i = 0; i < 100; i++) {
            if (mmap(NULL, size, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0) == MAP_FAILED) break;
        }
    }
}

// Java maps a file of 140 MB, although no place of its own is so large any more.
TEST(files_without_room) {
    // A process gets a copy of its own from a file that is as in its image, as long as it has room for one.
    int file = MUST(open("/bin/busybox", O_RDONLY));
    enum { LENGTH = 40 * 4096 };
    static char expected[LENGTH];
    MUST(pread(file, expected, LENGTH, 0));
    fflush(stdout);
    pid_t child = MUST(fork());
    if (child == 0) {
        fill_all_addresses();
        char *mapped = MUST(mmap(NULL, LENGTH, PROT_READ, MAP_SHARED, file, 0));
        say("same: %d", memcmp(mapped, expected, LENGTH) == 0);
        char *again = MUST(mmap(NULL, LENGTH, PROT_READ, MAP_SHARED, file, 0));
        say("again: %d", memcmp(again, expected, LENGTH) == 0);
        SHOW(mprotect(mapped, 4096, PROT_READ | PROT_WRITE));
        SHOW(munmap(mapped, LENGTH));
        _exit(0);
    }
    int status;
    MUST(waitpid(child, &status, 0));
    say("status: %d", status);
    close(file);
}
