// How Go, Java and Node find out that they are in a container, and how much of the PC they may use.
#include "proc.h"
#include <ctype.h>
#include <mntent.h>
#include <sys/sysmacros.h>

TEST(mounts) {
    static const char *const places[] = {"/", "/proc", "/proc/sys", "/dev", "/dev/pts", "/dev/shm", "/dev/mqueue", "/sys",
        "/sys/fs/cgroup", "/etc/hosts", "/etc/hostname", "/etc/resolv.conf"};
    say("/proc/mounts is %s, /etc/mtab is %s", target("/proc/mounts"), target("/etc/mtab"));
    for (int i = 0; i < COUNT(places); i++) {
        const char *rights = "missing";
        char type[32] = "";
        FILE *list = setmntent("/proc/self/mounts", "r");
        for (struct mntent *one; (one = getmntent(list));) {
            if (strcmp(one->mnt_dir, places[i])) continue;
            rights = hasmntopt(one, "ro") ? "read only" : "writable";
            snprintf(type, sizeof type, "%s", one->mnt_type);
        }
        endmntent(list);
        // The three files come from a folder of Docker, and it depends on the PC what that is on.
        say("%s: %s %s", places[i], !strncmp(places[i], "/etc/", 5) ? "a file," : type, rights);
    }
}

TEST(mountinfo) {
    static const char *const places[] = {"/", "/proc", "/dev/shm", "/sys/fs/cgroup"};
    const char *text = read_file("/proc/self/mountinfo");
    for (int i = 0; i < COUNT(places); i++) {
        for (const char *line = text; *line; line += strcspn(line, "\n"), line += *line == '\n') {
            int id, parent;
            unsigned major, minor;
            char root[256], place[256], options[256], type[32] = "";
            if (sscanf(line, "%d %d %u:%u %255s %255s %255s", &id, &parent, &major, &minor, root, place, options) != 7) {
                say("not a line: %s", first_line(line));
                return;
            }
            if (strcmp(place, places[i])) continue;
            // The type comes after any number of other fields.
            sscanf(strstr(line, " - "), " - %31s", type);
            struct stat st;
            MUST(stat(place, &st));
            say("%s: root %s, type %s, the device that stat says %d", place, root, type, st.st_dev == makedev(major, minor));
        }
    }
}

// Programs that send telemetry look for the ID of their container here.
TEST(container_id) {
    static const char above[] = "/docker/containers/";
    const char *text = read_file("/proc/self/mountinfo");
    for (const char *line = text; *line; line += strcspn(line, "\n"), line += *line == '\n') {
        char root[256], place[256];
        const char *id;
        if (sscanf(line, "%*d %*d %*s %255s %255s", root, place) != 2 || !(id = strstr(root, above))) continue;
        id += strlen(above);
        size_t digits = strspn(id, "0123456789abcdef");
        say("%s: %zu digits, and then %s", place, digits, id + digits);
    }
}

TEST(own_group) {
    say("%s", first_line(read_file("/proc/self/cgroup")));
    say("type %s", first_line(read_file("/sys/fs/cgroup/cgroup.type")));
    char controllers[256];
    snprintf(controllers, sizeof controllers, " %s ", first_line(read_file("/sys/fs/cgroup/cgroup.controllers")));
    say("cpu %d, memory %d, pids %d", strstr(controllers, " cpu ") != NULL, strstr(controllers, " memory ") != NULL,
        strstr(controllers, " pids ") != NULL);
    bool found = false;
    const char *text = read_file("/sys/fs/cgroup/cgroup.procs");
    for (const char *line = text; *line; line += strcspn(line, "\n"), line += *line == '\n') found |= atoi(line) == getpid();
    say("this process is in it: %d", found);
}

// A number, or -1 for "max". -2 if it is neither.
static long limit_in(const char *path) {
    const char *text = first_line(read_file(path));
    long value;
    if (!strcmp(text, "max")) return -1;
    return sscanf(text, "%ld", &value) == 1 ? value : -2;
}

// The number behind a word at the start of a line. -1 if there is none.
static long value_in(const char *path, const char *word) {
    const char *text = read_file(path);
    size_t length = strlen(word);
    for (const char *line = text; *line; line += strcspn(line, "\n"), line += *line == '\n') {
        if (!strncmp(line, word, length) && line[length] == ' ') return atol(line + length);
    }
    return -1;
}

TEST(memory) {
    enum { USED = 30 << 20 };
    char *memory = MUST(mmap(NULL, USED, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0));
    memset(memory, 1, USED);
    long most = limit_in("/sys/fs/cgroup/memory.max"), now = limit_in("/sys/fs/cgroup/memory.current");
    say("memory.max is max or enough to work with: %d", most == -1 || most >= 64 << 20);
    // Linux counts a little later than the memory is in use.
    const long enough = USED / 10 * 9;
    say("memory.current has what this program uses: %d, and is less than the limit: %d", now >= enough, most == -1 || now < most);
    say("memory.high %s", first_line(read_file("/sys/fs/cgroup/memory.high")));
    say("memory.swap.max is a limit: %d", limit_in("/sys/fs/cgroup/memory.swap.max") >= -1);
    say("memory.swap.current %ld", limit_in("/sys/fs/cgroup/memory.swap.current"));
    // What Docker subtracts to show the use of a container.
    long cached = value_in("/sys/fs/cgroup/memory.stat", "inactive_file"), anonymous = value_in("/sys/fs/cgroup/memory.stat", "anon");
    say("memory.stat: inactive_file %d, anon has what this program uses: %d", cached >= 0, anonymous >= enough);
    munmap(memory, USED);
    say("oom_kill %ld", value_in("/sys/fs/cgroup/memory.events", "oom_kill"));
}

// Files in /dev/shm use memory, also when no program has them open.
TEST(files_in_memory) {
    enum { SIZE = 10 << 20 };
    static char block[1 << 20];
    memset(block, 1, sizeof block);
    long before = value_in("/sys/fs/cgroup/memory.stat", "shmem");
    int fd = MUST(open("/dev/shm/cgroup-test", O_CREAT | O_TRUNC | O_WRONLY, 0600));
    for (int i = 0; i < SIZE / sizeof block; i++) MUST(write(fd, block, sizeof block));
    MUST(close(fd));
    long more = value_in("/sys/fs/cgroup/memory.stat", "shmem") - before;
    say("a file of 10 MB counts: %d", more >= SIZE / 10 * 9 && more <= SIZE * 2);
    MUST(unlink("/dev/shm/cgroup-test"));
    long left = value_in("/sys/fs/cgroup/memory.stat", "shmem") - before;
    say("and not when it is gone: %d", left < SIZE / 10);
}

TEST(cpu) {
    char quota[32] = "";
    long period = 0, value;
    int count = sscanf(read_file("/sys/fs/cgroup/cpu.max"), "%31s %ld", quota, &period);
    say("cpu.max: %d fields, max or a number: %d, of %ld", count, !strcmp(quota, "max") || (sscanf(quota, "%ld", &value) == 1 && value > 0), period);
    say("cpu.weight %ld", limit_in("/sys/fs/cgroup/cpu.weight"));
    say("cpu.stat: %d %d", value_in("/sys/fs/cgroup/cpu.stat", "usage_usec") > 0, value_in("/sys/fs/cgroup/cpu.stat", "nr_throttled") >= 0);
    say("cpuset.cpus.effective is a list: %d", isdigit(read_file("/sys/fs/cgroup/cpuset.cpus.effective")[0]) != 0);
}

TEST(pids) {
    say("pids.max is a limit: %d", limit_in("/sys/fs/cgroup/pids.max") >= -1);
    say("pids.current: %d", limit_in("/sys/fs/cgroup/pids.current") >= 1);
}

TEST(cannot_change_it) {
    SHOW(open("/sys/fs/cgroup/memory.max", O_WRONLY));
    SHOW(mkdir("/sys/fs/cgroup/new", 0755));
}

// Old programs look for version 1 of all this, and go on when it is not there.
TEST(no_version_1) {
    SHOW(access("/sys/fs/cgroup/memory/memory.limit_in_bytes", F_OK));
    SHOW(access("/sys/fs/cgroup/cpu/cpu.cfs_quota_us", F_OK));
}

// Another way to ask whether this is a container.
TEST(marks) {
    SHOW(access("/.dockerenv", F_OK));
    say("size %ld", size_of("/.dockerenv"));
    say("container=%s", getenv("container") ? getenv("container") : "not set");
}
