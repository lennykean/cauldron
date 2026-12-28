// What /proc says about other processes and about threads, as `ps`, `top` and `pgrep` read it.
// wrong in qemu: child another_program threads
#include "proc.h"
#include <pthread.h>
#include <sys/prctl.h>

static const char *path_of(pid_t pid, const char *name) {
    static char text[4][64];
    static unsigned next;
    char *to = text[next++ % 4];
    snprintf(to, sizeof text[0], "/proc/%d/%s", pid, name);
    return to;
}

static char state_of(pid_t pid) {
    return field(read_file(path_of(pid, "status")), "State")[0];
}

static int parent_of(pid_t pid) {
    int parent = -1;
    const char *end = strrchr(read_file(path_of(pid, "stat")), ')');
    if (end) sscanf(end + 1, " %*c %d", &parent);
    return parent;
}

TEST(child) {
    Gate ready = gate(), end = gate();
    char text[16];
    pid_t child = CHILD(
        MUST(chdir("/usr"));
        MUST(prctl(PR_SET_NAME, "sleeper"));
        give(ready);
        await(end)
    );
    await(ready);
    say("comm %s", first_line(read_file(path_of(child, "comm"))));
    say("cwd %s, root %s", target(path_of(child, "cwd")), target(path_of(child, "root")));
    say("exe is the same: %d", !strcmp(target(path_of(child, "exe")), self));
    say("parent %d %d", parent_of(child) == getpid(), atoi(field(read_file(path_of(child, "status")), "PPid")) == getpid());
    say("sleeps: %d", SOON(state_of(child) == 'S'));
    snprintf(text, sizeof text, "fd/%d", end.wait);
    say("open files: %d", !strcmp(target(path_of(child, text)), target(path_of(getpid(), text))));
    give(end);
    say("%s", outcome(child));
    say("then its files are gone: %s", result(access(path_of(child, "comm"), F_OK)));
    close_gate(ready);
    close_gate(end);
}

ROLE(sleep) {
    // The numbers of the two ends that are for this program.
    write(atoi(argv[0]), "x", 1);
    char byte;
    read(atoi(argv[1]), &byte, 1);
    return 0;
}

TEST(another_program) {
    Gate ready = gate(), end = gate();
    char text[128], give_to[8], wait_for[8];
    pid_t child = CHILD(
        fcntl(ready.give, F_SETFD, 0);
        fcntl(end.wait, F_SETFD, 0);
        snprintf(give_to, sizeof give_to, "%d", ready.give);
        snprintf(wait_for, sizeof wait_for, "%d", end.wait);
        char *variables[] = {"COLOR=blue", NULL};
        MUST(prctl(PR_SET_NAME, "before exec"));
        execle(self, "my program", "@sleep", give_to, wait_for, "last one", NULL, variables);
        say("exec: %s", error_name(errno));
    );
    await(ready);
    ssize_t length = read_bytes(path_of(child, "cmdline"), text, sizeof text);
    // The two numbers are not the same everywhere.
    say("cmdline %s, %s", visible(text, 18), visible(text + length - 9, 9));
    length = read_bytes(path_of(child, "environ"), text, sizeof text);
    say("environ %s", visible(text, length));
    say("comm %s", first_line(read_file(path_of(child, "comm"))));
    give(end);
    say("%s", outcome(child));
    close_gate(ready);
    close_gate(end);
}

TEST(stopped) {
    Gate end = gate();
    pid_t child = CHILD(await(end));
    MUST(kill(child, SIGSTOP));
    say("stopped: %d", SOON(state_of(child) == 'T'));
    say("%s", field(read_file(path_of(child, "status")), "State"));
    MUST(kill(child, SIGCONT));
    say("goes on: %d", SOON(state_of(child) == 'S'));
    give(end);
    say("%s", outcome(child));
    close_gate(end);
}

// A process that has ended, but nobody has asked for its result.
TEST(zombie) {
    char text[16];
    pid_t child = CHILD(_exit(7));
    say("ended: %d", SOON(state_of(child) == 'Z'));
    say("%s", field(read_file(path_of(child, "status")), "State"));
    say("parent %d", parent_of(child) == getpid());
    say("comm %s", first_line(read_file(path_of(child, "comm"))));
    say("cmdline has %zd bytes", read_bytes(path_of(child, "cmdline"), text, sizeof text));
    say("exe %s, cwd %s", target(path_of(child, "exe")), target(path_of(child, "cwd")));
    SHOW(kill(child, 0));
    say("%s", outcome(child));
    say("then its files are gone: %s", result(access(path_of(child, "stat"), F_OK)));
}

TEST(opened_before_it_ended) {
    Gate end = gate();
    char text[16];
    pid_t child = CHILD(await(end));
    int fd = MUST(open(path_of(child, "stat"), O_RDONLY)), folder = MUST(open(path_of(child, ""), O_RDONLY | O_DIRECTORY));
    give(end);
    outcome(child);
    SHOW(read(fd, text, sizeof text));
    SHOW(openat(folder, "stat", O_RDONLY));
    close(fd);
    close(folder);
    close_gate(end);
}

static int listed(pid_t pid) {
    DIR *list = opendir("/proc");
    int count = 0;
    for (struct dirent *entry; (entry = readdir(list));) count += atoi(entry->d_name) == pid;
    closedir(list);
    return count;
}

TEST(list_of_processes) {
    Gate end = gate();
    pid_t child = CHILD(await(end));
    say("this one %d, the child %d", listed(getpid()), listed(child));
    // The names that are numbers come in order, and are folders.
    DIR *list = opendir("/proc");
    int last = 0, wrong = 0;
    for (struct dirent *entry; (entry = readdir(list));) {
        int number = atoi(entry->d_name);
        if (!number) continue;
        wrong += number < last || entry->d_type != DT_DIR;
        last = number;
    }
    closedir(list);
    say("wrong %d", wrong);
    give(end);
    outcome(child);
    say("the child when it has ended %d", listed(child));
    close_gate(end);
}

static Gate started, finish;
static pid_t second;

static void *run(UNUSED void *none) {
    second = gettid();
    MUST(prctl(PR_SET_NAME, "second thread"));
    give(started);
    await(finish);
    return NULL;
}

static int count_threads(void) {
    DIR *list = opendir("/proc/self/task");
    int count = 0;
    for (struct dirent *entry; (entry = readdir(list));) count += entry->d_name[0] != '.';
    closedir(list);
    return count;
}

TEST(threads) {
    char path[64];
    pthread_t thread;
    started = gate();
    finish = gate();
    say("before: %d", count_threads());
    MUST(-pthread_create(&thread, NULL, run, NULL));
    await(started);
    say("with another one: %d, status says %s", count_threads(), field(read_file("/proc/self/status"), "Threads"));
    snprintf(path, sizeof path, "/proc/self/task/%d/comm", second);
    say("its name is %s, that of the first one %s", first_line(read_file(path)), first_line(read_file("/proc/self/comm")));
    snprintf(path, sizeof path, "/proc/self/task/%d/status", second);
    const char *text = read_file(path);
    say("Pid %d, Tgid %d", atoi(field(text, "Pid")) == second, atoi(field(text, "Tgid")) == getpid());
    give(finish);
    pthread_join(thread, NULL);
    say("after it has ended: %d", SOON(count_threads() == 1));
    close_gate(started);
    close_gate(finish);
}

static int count_lines(const char *path) {
    char line[512];
    int count = 0;
    FILE *file = fopen(path, "r");
    if (!file) return -1;
    while (fgets(line, sizeof line, file)) count++;
    fclose(file);
    return count;
}

static void *look_at_own_memory(UNUSED void *none) {
    return (void *)(long)count_lines(path_of(gettid(), "maps"));
}

// The number of a thread works as well as that of its process, but is in no list.
TEST(by_the_number_of_a_thread) {
    char path[64];
    pthread_t thread;
    void *lines;
    started = gate();
    finish = gate();
    MUST(-pthread_create(&thread, NULL, run, NULL));
    await(started);
    say("listed: %d", listed(second));
    say("its name is %s", first_line(read_file(path_of(second, "comm"))));
    const char *text = read_file(path_of(second, "status"));
    say("Pid %d, Tgid %d", atoi(field(text, "Pid")) == second, atoi(field(text, "Tgid")) == getpid());
    say("exe is the same: %d", !strcmp(target(path_of(second, "exe")), self));
    say("maps: %d", count_lines(path_of(second, "maps")) > 5);
    snprintf(path, sizeof path, "/proc/%d/task/%d/comm", second, getpid());
    say("the first thread: %d", access(path, F_OK) == 0);
    say("this process by its thread: %d", parent_of(second) == getppid());
    pid_t child = FORK(say("from another process: %s", first_line(read_file(path_of(second, "comm")))));
    outcome(child);
    give(finish);
    pthread_join(thread, NULL);
    say("after it has ended: %d", SOON(access(path_of(second, "comm"), F_OK) != 0));
    MUST(-pthread_create(&thread, NULL, look_at_own_memory, NULL));
    pthread_join(thread, &lines);
    say("a thread about itself: %d", (long)lines > 5);
    close_gate(started);
    close_gate(finish);
}

TEST(for_other_users) {
    char text[16];
    pid_t parent = getpid();
    pid_t child = CHILD(
        MUST(setgid(1000));
        MUST(setuid(1000));
        SHOW(opens(path_of(parent, "status"), O_RDONLY));
        SHOW(opens(path_of(parent, "cmdline"), O_RDONLY));
        SHOW(opens(path_of(parent, "stat"), O_RDONLY));
        SHOW(opens(path_of(parent, "environ"), O_RDONLY));
        SHOW(opens(path_of(parent, "maps"), O_RDONLY));
        SHOW(opens(path_of(parent, "fd"), O_RDONLY));
        SHOW(readlink(path_of(parent, "exe"), text, sizeof text));
        SHOW(readlink(path_of(parent, "cwd"), text, sizeof text));
    );
    say("%s", outcome(child));
}

static const char *limit(const char *name) {
    static char values[128];
    const char *line = strstr(read_file("/proc/self/limits"), name);
    char soft[24] = "", hard[24] = "", unit[24] = "";
    if (line) sscanf(line + strlen(name), "%23s %23s %23s", soft, hard, unit);
    snprintf(values, sizeof values, "%s %s %s", soft, hard, unit);
    return values;
}

TEST(limits) {
    say("%s", first_line(read_file("/proc/self/limits")));
    say("open files: %s", limit("Max open files"));
    say("stack: %s", limit("Max stack size"));
    say("file size: %s", limit("Max file size"));
    pid_t child = CHILD(
        MUST(setrlimit(RLIMIT_NOFILE, &(struct rlimit){100, 200}));
        say("open files: %s", limit("Max open files"));
    );
    outcome(child);
}

// Postgres and others change this for their children.
TEST(oom_score_adj) {
    pid_t child = CHILD(
        say("%s", first_line(read_file("/proc/self/oom_score_adj")));
        write_file("/proc/self/oom_score_adj", "300");
        say("%s", first_line(read_file("/proc/self/oom_score_adj")));
        int fd = MUST(open("/proc/self/oom_score_adj", O_WRONLY));
        // This would need CAP_SYS_RESOURCE.
        SHOW(write(fd, "-500", 4));
        SHOW(write(fd, "2000", 4));
        SHOW(write(fd, "x", 1));
        close(fd);
        outcome(CHILD(say("in a child: %s", first_line(read_file("/proc/self/oom_score_adj")))));
    );
    outcome(child);
    say("%s", first_line(read_file("/proc/self/oom_score_adj")));
}
