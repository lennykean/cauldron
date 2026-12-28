// What happens to programs that reach their limits, and the sizes that the C library tells them.
// See limits.c for the rules of the calls.
// wrong in qemu: addresses stack
#include "users.h"
#include <sys/sysinfo.h>

static const char *amount(rlim_t value) {
    static char text[4][24];
    static unsigned next;
    char *to = text[next++ % 4];
    if (value == RLIM_INFINITY) return "unlimited";
    snprintf(to, sizeof text[0], "%llu", (unsigned long long)value);
    return to;
}

static void show_limit(const char *name, int resource) {
    struct rlimit limit;
    MUST(getrlimit(resource, &limit));
    say("%s: %s, at most %s", name, amount(limit.rlim_cur), amount(limit.rlim_max));
}

static int set_limit(int resource, rlim_t soft, rlim_t hard) {
    return setrlimit(resource, &(struct rlimit){soft, hard});
}

TEST(of_another_process) {
    struct rlimit limit = {300, 400}, before;
    Gate end = gate();
    pid_t child = CHILD(await(end); show_limit("the child", RLIMIT_NOFILE));
    SHOW(prlimit(child, RLIMIT_NOFILE, &limit, &before));
    say("before: %s, at most %s", amount(before.rlim_cur), amount(before.rlim_max));
    SHOW(prlimit(child, RLIMIT_NOFILE, NULL, &limit));
    say("now: %s, at most %s", amount(limit.rlim_cur), amount(limit.rlim_max));
    SHOW(prlimit(999999, RLIMIT_NOFILE, NULL, &limit));
    give(end);
    outcome(child);
    close_gate(end);
}

ROLE(open_files) {
    show_limit("after exec", RLIMIT_NOFILE);
    say("sysconf %ld, getdtablesize %d", sysconf(_SC_OPEN_MAX), getdtablesize());
    return 0;
}

// `ulimit -n` counts for the programs that a shell starts afterwards.
TEST(open_files) {
    IN_CHILD(
        MUST(set_limit(RLIMIT_NOFILE, 100, 200));
        execl(self, "limits_reached", "@open_files", NULL);
        say("exec: %s", error_name(errno));
    );
}

static void on_limit(int signal) {
    say("%s", signal_name(signal));
}

// See also limits.c. This one has a handler for the signal, and other kinds of files.
TEST(file_size) {
    IN_CHILD(
        signal(SIGXFSZ, on_limit);
        int fd = MUST(open("file", O_RDWR | O_CREAT | O_TRUNC, 0644));
        MUST(set_limit(RLIMIT_FSIZE, 1000, 1000));
        char text[600] = "";
        SHOW(write(fd, text, 600));
        // What still fits is written.
        SHOW(write(fd, text, 600));
        SHOW(write(fd, text, 600));
        SHOW(ftruncate(fd, 1001));
        SHOW(pwrite(fd, text, 1, 5000));
        signal(SIGXFSZ, SIG_IGN);
        SHOW(write(fd, text, 1));
        say("size %ld", size_of("file"));
        // Only files count, and nothing else.
        int ends[2];
        MUST(pipe(ends));
        SHOW(write(ends[1], text, 600) + write(ends[1], text, 600));
        signal(SIGXFSZ, SIG_DFL);
        write(fd, text, 1);
        say("still here");
    );
    unlink("file");
}

TEST(addresses) {
    IN_CHILD(
        MUST(set_limit(RLIMIT_AS, 100 << 20, RLIM_INFINITY));
        void *little = mmap(NULL, 10 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        say("10 MB: %s", little == MAP_FAILED ? error_name(errno) : "0");
        // What nobody can use counts as well.
        void *much = mmap(NULL, 200 << 20, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        say("200 MB: %s", much == MAP_FAILED ? error_name(errno) : "0");
        void *volatile from_library = malloc(200 << 20);
        say("malloc: %s", from_library ? "0" : error_name(errno));
        MUST(set_limit(RLIMIT_AS, RLIM_INFINITY, RLIM_INFINITY));
        much = mmap(NULL, 200 << 20, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        say("200 MB without the limit: %s", much == MAP_FAILED ? error_name(errno) : "0");
    );
}

static int __attribute__((noinline)) use_stack(int megabytes) {
    volatile char piece[1 << 20];
    for (int i = 0; i < COUNT(piece); i += 4096) piece[i] = 1;
    return megabytes > 1 ? use_stack(megabytes - 1) + piece[4096] : piece[0];
}

ROLE(deep) {
    show_limit("stack", RLIMIT_STACK);
    say("used %d MB", use_stack(atoi(argv[0])));
    return 0;
}

// The new size counts after exec.
TEST(stack) {
    IN_CHILD(say("used %d MB", use_stack(7)));
    IN_CHILD(
        MUST(set_limit(RLIMIT_STACK, 32 << 20, RLIM_INFINITY));
        execl(self, "limits_reached", "@deep", "30", NULL);
        say("exec: %s", error_name(errno));
    );
}

// This counts all processes of a user, but root may have more.
TEST(processes) {
    enum { SOMEBODY = 54321 };
    IN_CHILD(
        MUST(set_limit(RLIMIT_NPROC, 1, 1000));
        IN_CHILD(say("root can start another one"));
        become(SOMEBODY, SOMEBODY, 0);
        SHOW(fork());
        MUST(set_limit(RLIMIT_NPROC, 1000, 1000));
        IN_CHILD(say("now it works"));
    );
}

TEST(sysconf) {
    SHOW(sysconf(_SC_PAGESIZE));
    SHOW(sysconf(_SC_CLK_TCK));
    SHOW(sysconf(_SC_OPEN_MAX));
    SHOW(sysconf(_SC_IOV_MAX));
    SHOW(pathconf("/", _PC_NAME_MAX));
    SHOW(pathconf("/", _PC_PATH_MAX));
    SHOW(pathconf("/", _PC_PIPE_BUF));
    long configured = sysconf(_SC_NPROCESSORS_CONF), online = sysconf(_SC_NPROCESSORS_ONLN);
    say("processors: %d", online >= 1 && configured >= online && get_nprocs() == online);
    long pages = sysconf(_SC_PHYS_PAGES), available = sysconf(_SC_AVPHYS_PAGES);
    say("memory: %d", pages > (64 << 20) / 4096 && available > 0 && available <= pages);
}
