// What a program finds about itself in /proc/self, and that it agrees with what the calls say.
// wrong in qemu: exe_after_it_was_removed changed_arguments titles stat
#include "proc.h"
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/prctl.h>

static const char *target_of(int fd) {
    char path[64];
    snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
    return target(path);
}

TEST(number) {
    char wanted[32];
    snprintf(wanted, sizeof wanted, "%d", getpid());
    say("/proc/self is a link to the process: %d", !strcmp(target("/proc/self"), wanted));
    snprintf(wanted, sizeof wanted, "%d/task/%d", getpid(), gettid());
    say("/proc/thread-self is a link to the thread: %d", !strcmp(target("/proc/thread-self"), wanted));
}

TEST(exe) {
    say("exe is the program: %d", !strcmp(target("/proc/self/exe"), self));
}

ROLE(remove) {
    char start[4] = "";
    unlink(argv[0]);
    say("exe %s", strrchr(target("/proc/self/exe"), '/'));
    SHOW(read_bytes("/proc/self/exe", start, 4));
    say("%s", visible(start, 4));
    return 0;
}

// A program that an update has replaced still runs, and still finds itself.
TEST(exe_after_it_was_removed) {
    char *piece = malloc(1 << 20);
    int from = MUST(open(self, O_RDONLY)), to = MUST(open("copy", O_WRONLY | O_CREAT | O_TRUNC, 0755));
    for (ssize_t got; (got = read(from, piece, 1 << 20)) > 0;) MUST(write(to, piece, got));
    free(piece);
    close(from);
    close(to);
    pid_t child = CHILD(
        execl("./copy", "copy", "@remove", "copy", NULL);
        say("exec: %s", error_name(errno));
    );
    say("%s", outcome(child));
}

TEST(folders) {
    char here[PATH_MAX];
    MUST(mkdir("folder", 0755));
    MUST(chdir("folder"));
    say("cwd: %d", !strcmp(target("/proc/self/cwd"), getcwd(here, sizeof here)));
    write_file("file", "content");
    say("a file in it: %s", read_file("/proc/self/cwd/file"));
    unlink("file");
    MUST(rmdir("../folder"));
    say("after it was removed: %s", strrchr(target("/proc/self/cwd"), '/'));
    MUST(chdir(".."));
    say("root: %s", target("/proc/self/root"));
}

TEST(open_files) {
    char wanted[64];
    int ends[2];
    struct stat st;
    write_file("file", "x");
    write_file("gone", "x");
    int file = MUST(open("file", O_RDONLY)), gone = MUST(open("gone", O_RDONLY)), folder = MUST(open("/usr/lib/", O_RDONLY));
    unlink("gone");
    MUST(pipe(ends));
    say("a file: %s", strrchr(target_of(file), '/'));
    say("a file that was removed: %s", strrchr(target_of(gone), '/'));
    say("a folder: %s", target_of(folder));
    MUST(rename("file", "new"));
    say("a file that has a new name: %s", strrchr(target_of(file), '/'));
    MUST(fstat(ends[0], &st));
    snprintf(wanted, sizeof wanted, "pipe:[%lu]", (unsigned long)st.st_ino);
    say("a pipe with its number: %d %d", !strcmp(target_of(ends[0]), wanted), !strcmp(target_of(ends[1]), wanted));
    say("nothing: %s", target_of(999));
    close(file);
    close(gone);
    close(folder);
    close(ends[0]);
    close(ends[1]);
    unlink("new");
}

TEST(special_files) {
    char wanted[64];
    struct stat st;
    int sock = MUST(socket(AF_UNIX, SOCK_STREAM, 0)), events = MUST(eventfd(0, 0)), epoll = MUST(epoll_create1(0));
    int memory = MUST(memfd_create("some name", 0));
    MUST(fstat(sock, &st));
    snprintf(wanted, sizeof wanted, "socket:[%lu]", (unsigned long)st.st_ino);
    say("a socket with its number: %d", !strcmp(target_of(sock), wanted));
    say("eventfd: %s", target_of(events));
    say("epoll: %s", target_of(epoll));
    say("memfd: %s", target_of(memory));
    close(sock);
    close(events);
    close(epoll);
    close(memory);
}

// Programs close everything they have inherited like this.
TEST(list_of_open_files) {
    int fd = MUST(open("/dev/null", O_RDONLY));
    MUST(dup2(fd, 77));
    DIR *list = opendir("/proc/self/fd");
    int found = 0, own = 0, others = 0, dots = 0;
    for (struct dirent *entry; (entry = readdir(list));) {
        if (entry->d_name[0] == '.') { dots++; continue; }
        int number = atoi(entry->d_name);
        found += number == fd || number == 77;
        own += number == dirfd(list);
        others += entry->d_type != DT_LNK || fcntl(number, F_GETFD) == -1;
    }
    say("found %d, the list itself %d, wrong %d, dots %d", found, own, others, dots);
    closedir(list);
    close(77);
    close(fd);
    SHOW(access("/proc/self/fd/77", F_OK));
}

TEST(fdinfo) {
    char path[64];
    write_file("file", "0123456789");
    int fd = MUST(open("file", O_RDWR | O_APPEND | O_CLOEXEC));
    lseek(fd, 7, SEEK_SET);
    snprintf(path, sizeof path, "/proc/self/fdinfo/%d", fd);
    const char *text = read_file(path);
    say("pos %s", field(text, "pos"));
    unsigned flags = strtoul(field(text, "flags"), NULL, 8);
    say("read and write %d, append %d, close on exec %d", (flags & O_ACCMODE) == O_RDWR, !!(flags & O_APPEND), !!(flags & O_CLOEXEC));
    say("mnt_id is a number: %d", atoi(field(text, "mnt_id")) > 0);
    close(fd);
    unlink("file");
}

// Opens the same file once more, with a position and an access mode of its own.
TEST(open_again) {
    char path[64], text[16];
    write_file("file", "0123456789");
    int fd = MUST(open("file", O_RDONLY));
    MUST(read(fd, text, 4));
    snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
    int again = MUST(open(path, O_RDWR));
    SHOW(read(again, text, 3));
    say("read %.3s", text);
    SHOW(write(again, "x", 1));
    SHOW(lseek(fd, 0, SEEK_CUR));
    close(again);
    // Also when it has no name any more.
    unlink("file");
    say("%s", read_file(path));
    snprintf(path, sizeof path, "/dev/fd/%d", fd);
    say("%s", read_file(path));
    close(fd);
    SHOW(open(path, O_RDONLY));
}

// Shells do this for `<(command)`.
TEST(open_a_pipe_again) {
    char path[64], text[16];
    int ends[2];
    MUST(pipe(ends));
    snprintf(path, sizeof path, "/dev/fd/%d", ends[0]);
    int reader = MUST(open(path, O_RDONLY)), writer = MUST(open(path, O_WRONLY));
    MUST(write(ends[1], "one ", 4));
    MUST(write(writer, "two", 3));
    SHOW(read(reader, text, sizeof text));
    say("read %.7s", text);
    close(ends[1]);
    close(writer);
    SHOW(read(reader, text, 1));
    close(reader);
    close(ends[0]);
}

TEST(open_a_socket_again) {
    char path[64];
    int fd = MUST(socket(AF_UNIX, SOCK_STREAM, 0));
    snprintf(path, sizeof path, "/proc/self/fd/%d", fd);
    SHOW(open(path, O_RDWR));
    close(fd);
}

TEST(standard_files) {
    say("/dev/fd: %s", target("/dev/fd"));
    say("/dev/stdin: %s", target("/dev/stdin"));
    say("/dev/stdout: %s", target("/dev/stdout"));
    say("/dev/stderr: %s", target("/dev/stderr"));
    int ends[2], before = MUST(dup(0));
    MUST(pipe(ends));
    MUST(dup2(ends[0], 0));
    MUST(write(ends[1], "from the pipe", 13));
    close(ends[1]);
    say("%s", read_file("/dev/stdin"));
    MUST(dup2(before, 0));
    close(before);
    close(ends[0]);
}

ROLE(show) {
    char text[512];
    ssize_t length = read_bytes("/proc/self/cmdline", text, sizeof text);
    say("cmdline %s", visible(text, length));
    // What a program changes later does not show.
    setenv("LATER", "x", 1);
    length = read_bytes("/proc/self/environ", text, sizeof text);
    say("environ %s", visible(text, length));
    say("comm %s", first_line(read_file("/proc/self/comm")));
    return 0;
}

TEST(arguments) {
    pid_t child = CHILD(
        char *arguments[] = {"any name", "@show", "", "two words", NULL};
        char *variables[] = {"A=1", "B=x y", NULL};
        execve(self, arguments, variables);
        say("exec: %s", error_name(errno));
    );
    say("%s", outcome(child));
}

// Servers change their arguments, so that `ps` shows what they do.
ROLE(title) {
    char text[64];
    // argv begins after the role.
    memcpy(argv[0], "working", 7);
    ssize_t length = read_bytes("/proc/self/cmdline", text, sizeof text);
    say("%s", visible(text, length));
    return 0;
}

TEST(changed_arguments) {
    pid_t child = CHILD(
        execl(self, "server", "@title", "waiting", "rest", NULL);
        say("exec: %s", error_name(errno));
    );
    say("%s", outcome(child));
}

static const char *arguments_of(pid_t pid) {
    static char text[200];
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/cmdline", pid);
    return visible(text, read_bytes(path, text, sizeof text));
}

// Waits for a byte from a child, and then until it has nothing to do any more.
static const char *title_when_asleep(pid_t child, int from) {
    char path[64], byte;
    snprintf(path, sizeof path, "/proc/%d/stat", child);
    MUST(read(from, &byte, 1));
    while (strrchr(read_file(path), ')')[2] != 'S') sleep_ms(1);
    return arguments_of(child);
}

// A title may be longer than the arguments, and go on where the environment was. nginx does
// that in the main process and in those that it starts, and sshd and Postgres too.
ROLE(long_title) {
    char *start = argv[-2], *variables = environ[0], *end = variables;
    for (char **variable = environ; *variable; variable++) end = *variable + strlen(*variable) + 1;
    static char *none[] = {NULL};
    environ = none;
    unsigned long places[53] = {0};
    char *at = strrchr(read_file("/proc/self/stat"), ')') + 3;
    for (int field = 4; field <= 52; field++) places[field] = strtoul(at, &at, 10);
    say("stat has the places: %d %d %d %d", places[48] == (unsigned long)start, places[49] == (unsigned long)variables,
        places[50] == (unsigned long)variables, places[51] == (unsigned long)end);

    memset(start, 0, end - start);
    strcpy(start, "server: longer than the arguments");
    say("title %s", arguments_of(getpid()));
    int to_child[2], to_parent[2];
    MUST(pipe(to_child));
    MUST(pipe(to_parent));
    char byte;
    pid_t child = fork();
    if (!child) {
        memset(start, 0, end - start);
        strcpy(start, "server: its child, with a title that is even longer");
        MUST(write(to_parent[1], "", 1));
        MUST(read(to_child[0], &byte, 1));
        memset(start, 0, end - start);
        strcpy(start, "short");
        MUST(write(to_parent[1], "", 1));
        pause();
    }
    say("child %s", title_when_asleep(child, to_parent[0]));
    say("parent %s", arguments_of(getpid()));
    MUST(write(to_child[1], "", 1));
    say("child %s", title_when_asleep(child, to_parent[0]));
    kill(child, SIGKILL);
    waitpid(child, NULL, 0);
    execl("/proc/self/exe", "new", "@title", "waiting", NULL);
    return 1;
}

TEST(titles) {
    pid_t child = CHILD(
        char *variables[] = {"A=1", "B=some more room for a long title of a server", NULL};
        execle(self, "server", "@long_title", "one", NULL, variables);
        say("exec: %s", error_name(errno));
    );
    say("%s", outcome(child));
}

TEST(name) {
    char before[16], name[17] = "";
    MUST(prctl(PR_GET_NAME, before));
    say("%s", before);
    SHOW(prctl(PR_SET_NAME, "a name that is too long"));
    MUST(prctl(PR_GET_NAME, name));
    say("%s, %s", name, first_line(read_file("/proc/self/comm")));
    write_file("/proc/self/comm", "shorter");
    MUST(prctl(PR_GET_NAME, name));
    say("%s, %s", name, field(read_file("/proc/self/status"), "Name"));
    MUST(prctl(PR_SET_NAME, before));
}

// Linux counts pages for each CPU first, so what a small program uses can show as nothing.
static void use_memory(void) {
    static char memory[20 << 20];
    memset(memory, 1, sizeof memory);
    __asm__ volatile("" : : "r"(memory) : "memory");
}

TEST(stat) {
    char before[16], name[17] = "", state;
    int parent, group, session, terminal;
    long numbers[53] = {0};
    use_memory();
    const double up = atof(read_file("/proc/uptime"));
    MUST(prctl(PR_GET_NAME, before));
    // The name may contain anything, so programs look for the last bracket.
    MUST(prctl(PR_SET_NAME, "odd) name ("));
    const char *text = read_file("/proc/self/stat"), *end = strrchr(text, ')');
    MUST(prctl(PR_SET_NAME, before));
    memcpy(name, strchr(text, '(') + 1, end - strchr(text, '(') - 1);
    say("%s", name);
    sscanf(end + 2, "%c %d %d %d %d", &state, &parent, &group, &session, &terminal);
    // Numbered as in the manual, where the state is field 3.
    int count = 3;
    for (char *at = (char *)end + 3; *at == ' ' && count < 53;) numbers[++count] = strtoul(at, &at, 10);
    say("%d fields", count);
    say("pid %d, state %c, parent %d, group %d, session %d, terminal %d", atoi(text) == getpid(), state,
        parent == getppid(), group == getpgrp(), session == getsid(0), terminal);
    say("nice %ld, threads %ld", numbers[19], numbers[20]);
    // The time when it started counts from the start of the PC, in hundredths of a second.
    say("started %d, pages in memory %d, not more than its size %d", numbers[22] >= 0 && numbers[22] <= up * 100,
        numbers[24] > 4000, numbers[23] >= 4096 * numbers[24]);
}

TEST(status) {
    static const char *const names[] = {"State", "TracerPid", "Uid", "Gid", "Umask", "SigPnd", "ShdPnd",
        "CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb", "NoNewPrivs", "Seccomp"};
    static const char *const sizes[] = {"VmPeak", "VmSize", "VmHWM", "VmRSS", "VmData", "VmStk"};
    use_memory();
    umask(027);
    const char *text = read_file("/proc/self/status");
    umask(022);
    say("numbers: %d %d %d", atoi(field(text, "Pid")) == getpid(), atoi(field(text, "Tgid")) == getpid(),
        atoi(field(text, "PPid")) == getppid());
    for (int i = 0; i < COUNT(names); i++) {
        const char *value = field(text, names[i]);
        say("%s %s", names[i], visible(value, strlen(value)));
    }
    for (int i = 0; i < COUNT(sizes); i++) {
        long size;
        char unit[8] = "";
        sscanf(field(text, sizes[i]), "%ld %7s", &size, unit);
        say("%s: %d %s", sizes[i], size > 0, unit);
    }
}

static bool has(const char *name, int signal) {
    return strtoull(field(read_file("/proc/self/status"), name), NULL, 16) >> (signal - 1) & 1;
}

static void ignore(UNUSED int signal) {}

TEST(signals) {
    sigset_t some, before;
    sigemptyset(&some);
    sigaddset(&some, SIGUSR1);
    signal(SIGUSR1, ignore);
    signal(SIGUSR2, SIG_IGN);
    say("has a handler %d, ignored %d, blocked %d", has("SigCgt", SIGUSR1), has("SigIgn", SIGUSR2), has("SigBlk", SIGUSR1));
    sigprocmask(SIG_BLOCK, &some, &before);
    kill(getpid(), SIGUSR1);
    say("blocked %d, waiting for the process %d, for the thread %d", has("SigBlk", SIGUSR1), has("ShdPnd", SIGUSR1), has("SigPnd", SIGUSR1));
    sigprocmask(SIG_SETMASK, &before, NULL);
    say("blocked %d, waiting %d", has("SigBlk", SIGUSR1), has("ShdPnd", SIGUSR1));
    signal(SIGUSR1, SIG_DFL);
    signal(SIGUSR2, SIG_DFL);
    say("ignored %d", has("SigIgn", SIGUSR2));
}

// Node, Redis and many others show this as the memory they use.
TEST(memory_in_use) {
    const size_t size = 30 << 20;
    long before[7] = {0}, after = 0;
    use_memory();
    int count = sscanf(read_file("/proc/self/statm"), "%ld %ld %ld %ld %ld %ld %ld", before, before + 1, before + 2,
        before + 3, before + 4, before + 5, before + 6);
    say("%d numbers, in memory %d, not more than all of it %d", count, before[1] > 4000, before[1] <= before[0]);
    char *memory = MUST(mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    memset(memory, 1, size);
    sscanf(read_file("/proc/self/statm"), "%*d %ld", &after);
    say("more after using more: %d", (after - before[1]) * 4096 > (long)size * 9 / 10);
    munmap(memory, size);
    sscanf(read_file("/proc/self/statm"), "%*d %ld", &after);
    say("less after giving it back: %d", (after - before[1]) * 4096 < (long)size / 10);
}
