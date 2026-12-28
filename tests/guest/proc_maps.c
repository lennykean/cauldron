// The list of a program's memory in /proc/self/maps. Node, Java, Go and the C library look things up in it.
// wrong in qemu: heap smaps smaps_after_fork
#include "proc.h"
#include <pthread.h>

typedef struct {
    unsigned long start, end, offset, node;
    unsigned major, minor;
    char rights[5], name[256];
} Mapping;

static Mapping mappings[1000];
static int mapping_count;

// Without fopen, because that would change what is there.
static void read_mappings(void) {
    mapping_count = 0;
    for (const char *line = read_file("/proc/self/maps"); *line && mapping_count < COUNT(mappings);) {
        Mapping *to = &mappings[mapping_count++];
        *to = (Mapping){0};
        int count = sscanf(line, "%lx-%lx %4s %lx %x:%x %lu%*[ ]%255[^\n]", &to->start, &to->end, to->rights, &to->offset,
            &to->major, &to->minor, &to->node, to->name);
        if (count < 7) say("not a line: %s", first_line(line));
        line += strcspn(line, "\n");
        line += *line == '\n';
    }
}

static const Mapping *find(const void *address) {
    static const Mapping none = {.rights = "none"};
    for (int i = 0; i < mapping_count; i++) {
        if (mappings[i].start <= (unsigned long)address && (unsigned long)address < mappings[i].end) return &mappings[i];
    }
    return &none;
}

static void show(const char *what, const void *address) {
    const Mapping *found = find(address);
    const char *slash = strrchr(found->name, '/');
    say("%s: %s %s", what, found->rights, slash ? slash + 1 : found->name[0] ? found->name : "without a name");
}

TEST(format) {
    int wrong = 0;
    unsigned long end = 0;
    read_mappings();
    for (int i = 0; i < mapping_count; i++) {
        const Mapping *one = &mappings[i];
        wrong += one->start < end || one->end <= one->start || one->start % 4096 || one->end % 4096 || one->offset % 4096;
        end = one->end;
    }
    say("more than 3 lines %d, wrong %d", mapping_count > 3, wrong);
}

static int variable = 1;
static int zeroed[10000];

TEST(program) {
    char local = 0;
    zeroed[5000] = 1;
    read_mappings();
    show("code", (void *)test_program);
    // Some linkers put these next to the code.
    const Mapping *constants = find("a string");
    say("constants: %.2s, in the program %d", constants->rights, strstr(constants->name, "/proc_maps") != NULL);
    show("variables", &variable);
    show("variables without a value", &zeroed[5000]);
    show("the stack", &local);
    show("environment", environ[0]);
}

TEST(heap) {
    // musl's sbrk only says where the end is.
    char *end = (char *)syscall(SYS_brk, 0);
    char *more = (char *)syscall(SYS_brk, end + 100000);
    say("grew by %d", (int)(more - end));
    more[-1] = 1;
    read_mappings();
    show("the last byte", more - 1);
    say("behind it: %s", find(more + 8192)->rights);
    MUST(syscall(SYS_brk, end));
}

TEST(anonymous) {
    char *memory = MUST(mmap(NULL, 5 * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    MUST(mprotect(memory + 4096, 4096, PROT_READ));
    MUST(mprotect(memory + 2 * 4096, 4096, PROT_NONE));
    MUST(munmap(memory + 3 * 4096, 4096));
    read_mappings();
    static const char *const names[] = {"first page", "only to read", "nothing allowed", "given back", "last page"};
    for (int i = 0; i < 5; i++) say("%s: %s", names[i], find(memory + i * 4096)->rights);
    munmap(memory, 5 * 4096);
}

TEST(files) {
    struct stat st;
    static char data[8192];
    int fd = MUST(open("file name", O_RDWR | O_CREAT | O_TRUNC, 0644));
    MUST(write(fd, data, sizeof data));
    MUST(fstat(fd, &st));
    char *own = MUST(mmap(NULL, 4096, PROT_READ, MAP_PRIVATE, fd, 4096));
    char *shared = MUST(mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0));
    close(fd);
    read_mappings();
    const Mapping *found = find(own);
    say("private: %s %s, offset %lu, file number %d", found->rights, strrchr(found->name, '/'), found->offset, found->node == st.st_ino);
    found = find(shared);
    say("shared: %s %s, offset %lu, file number %d", found->rights, strrchr(found->name, '/'), found->offset, found->node == st.st_ino);
    unlink("file name");
    read_mappings();
    say("after it was removed: %s", strrchr(find(own)->name, '/'));
    munmap(own, 4096);
    munmap(shared, 8192);
}

static void *look(UNUSED void *none) {
    char local;
    pthread_attr_t attributes;
    void *start;
    size_t size;
    read_mappings();
    say("the stack of a thread: %.3s", find(&local)->rights);
    MUST(-pthread_getattr_np(pthread_self(), &attributes));
    pthread_attr_getstack(&attributes, &start, &size);
    say("the C library knows where it is: %d", (char *)start < &local && &local < (char *)start + size);
    pthread_attr_destroy(&attributes);
    return NULL;
}

// Garbage collectors ask for this, and glibc finds the stack of the main thread in `maps`.
TEST(stacks) {
    char local;
    pthread_attr_t attributes;
    pthread_t thread;
    void *start;
    size_t size;
    MUST(-pthread_getattr_np(pthread_self(), &attributes));
    pthread_attr_getstack(&attributes, &start, &size);
    say("the stack of the main thread: %d", (char *)start < &local && &local < (char *)start + size);
    pthread_attr_destroy(&attributes);
    MUST(-pthread_create(&thread, NULL, look, NULL));
    pthread_join(thread, NULL);
}

// The sum of all lines in smaps that begin with a name, in kB.
static void add_up(const char *const names[], long sizes[], int count) {
    char line[512];
    FILE *file = fopen("/proc/self/smaps", "r");
    while (fgets(line, sizeof line, file)) {
        for (int i = 0; i < count; i++) {
            if (!strncmp(line, names[i], strlen(names[i]))) sizes[i] += atol(line + strlen(names[i]));
        }
    }
    fclose(file);
}

// Redis adds up these numbers after a fork, to see how much memory the copy costs.
TEST(smaps) {
    long sizes[5] = {0};
    static const char *const names[] = {"Size:", "Rss:", "Pss:", "Private_Dirty:", "Anonymous:"};
    char *memory = MUST(mmap(NULL, 10 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    memset(memory, 1, 5 << 20);
    add_up(names, sizes, COUNT(names));
    for (int i = 0; i < COUNT(names); i++) say("%s at least %d MB: %d", names[i], i == 0 ? 10 : 5, sizes[i] >= (i == 0 ? 10 : 5) * 1024);
    munmap(memory, 10 << 20);
}

// Redis does not start on arm64 if the child finds no page that it shares with its parent.
TEST(smaps_after_fork) {
    static const char *const names[] = {"Shared_Dirty:"};
    char *memory = MUST(mmap(NULL, 10 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    memset(memory, 1, 5 << 20);
    pid_t child = MUST(fork());
    if (!child) {
        long shared[1] = {0};
        add_up(names, shared, 1);
        say("Shared_Dirty: at least 5 MB: %d", shared[0] >= 5 * 1024);
        fflush(stdout);
        _exit(0);
    }
    MUST(waitpid(child, NULL, 0));
    munmap(memory, 10 << 20);
}

TEST(path_across_pages) {
    char *pages = MUST(mmap(NULL, 2 * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    const char path[] = "/proc/self/maps";
    for (int in_first = 1; in_first <= (int)sizeof path; in_first += 5) {
        char *text = strcpy(pages + 4096 - in_first, path), byte;
        int file = MUST(open(text, O_RDONLY));
        say("%d in the first page: %zd", in_first, MUST(read(file, &byte, 1)));
        close(file);
    }
}
