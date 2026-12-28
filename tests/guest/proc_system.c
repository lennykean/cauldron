// What /proc and /sys say about the whole machine. The numbers differ from PC to PC, so this checks that
// they are there, can be read the way programs do it, and agree with what the calls say.
#include "proc.h"
#include <sys/sysinfo.h>
#include <sys/utsname.h>

static long number_in(const char *path) {
    long value = -1;
    char end = 0;
    int count = sscanf(read_file(path), "%ld%c", &value, &end);
    return count == 2 && end == '\n' ? value : -1;
}

TEST(meminfo) {
    static const char *const names[] = {"MemTotal", "MemFree", "MemAvailable", "Buffers", "Cached", "SwapTotal", "SwapFree", "Shmem",
        "Hugepagesize"};
    const char *text = read_file("/proc/meminfo");
    for (int i = 0; i < COUNT(names); i++) {
        long size = -1;
        char unit[8] = "";
        sscanf(field(text, names[i]), "%ld %7s", &size, unit);
        say("%s: %d %s", names[i], size >= 0, unit);
    }
    long total = atol(field(text, "MemTotal")), available = atol(field(text, "MemAvailable"));
    say("available is less than all: %d", available > 0 && available < total);
    struct sysinfo info;
    MUST(sysinfo(&info));
    say("sysinfo says the same: %d", (long)(info.totalram * info.mem_unit / 1024) == total);
    say("sysconf says the same: %d", sysconf(_SC_PHYS_PAGES) * 4 == total);
}

TEST(cpus) {
    int listed = 0, counted = 0, from = 0, to = 0;
    char name[16];
    const char *text = read_file("/proc/cpuinfo");
    for (const char *at = text; (at = strstr(at, "processor\t:")); at++) listed += at == text || at[-1] == '\n';
    text = read_file("/proc/stat");
    for (const char *at = text; (at = strstr(at, "\ncpu")); at++) counted += sscanf(at, "\ncpu%15[0-9] ", name) == 1;
    say("cpuinfo and stat agree: %d", listed > 0 && listed == counted);
    say("sysconf says the same: %d", sysconf(_SC_NPROCESSORS_CONF) == listed && sysconf(_SC_NPROCESSORS_ONLN) == listed);
    int count = sscanf(read_file("/sys/devices/system/cpu/online"), "%d-%d", &from, &to);
    say("and /sys too: %d", (count == 2 ? to - from + 1 : 1) == listed);
    cpu_set_t set;
    MUST(sched_getaffinity(0, sizeof set, &set));
    say("this program can use some of them: %d", CPU_COUNT(&set) > 0 && CPU_COUNT(&set) <= listed);
}

TEST(stat) {
    const long up = atol(read_file("/proc/uptime"));
    const char *text = read_file("/proc/stat");
    long times[10] = {0};
    int count = sscanf(text, "cpu %ld %ld %ld %ld %ld %ld %ld %ld %ld %ld", times, times + 1, times + 2, times + 3, times + 4,
        times + 5, times + 6, times + 7, times + 8, times + 9);
    say("%d times", count);
    static const char *const names[] = {"ctxt", "btime", "processes", "procs_running", "procs_blocked"};
    for (int i = 0; i < COUNT(names); i++) {
        char start[32];
        long value = -1;
        snprintf(start, sizeof start, "\n%s ", names[i]);
        const char *at = strstr(text, start);
        if (at) sscanf(at + strlen(start), "%ld", &value);
        say("%s: %d", names[i], value >= 0);
        if (i == 1) say("the PC started then: %d", labs(time(NULL) - value - up) < 10);
    }
}

TEST(uptime) {
    double up = 0, idle = 0;
    struct timespec now;
    struct sysinfo info;
    say("%d numbers", sscanf(read_file("/proc/uptime"), "%lf %lf\n", &up, &idle));
    MUST(clock_gettime(CLOCK_BOOTTIME, &now));
    MUST(sysinfo(&info));
    say("the clock agrees: %d", now.tv_sec - up < 10 && now.tv_sec - up > -2);
    say("sysinfo agrees: %d", info.uptime - up < 10 && info.uptime - up > -2);
}

TEST(loadavg) {
    double load[3], same[3];
    int running, all, last;
    say("%d numbers", sscanf(read_file("/proc/loadavg"), "%lf %lf %lf %d/%d %d\n", load, load + 1, load + 2, &running, &all, &last));
    say("running %d, all %d", running > 0, all >= running);
    SHOW(getloadavg(same, 3));
}

TEST(names) {
    struct utsname name;
    char wanted[256], text[256];
    MUST(uname(&name));
    say("ostype %s", first_line(read_file("/proc/sys/kernel/ostype")));
    say("osrelease agrees: %d", !strcmp(first_line(read_file("/proc/sys/kernel/osrelease")), name.release));
    say("version agrees: %d", !strcmp(first_line(read_file("/proc/sys/kernel/version")), name.version));
    say("hostname agrees: %d", !strcmp(first_line(read_file("/proc/sys/kernel/hostname")), name.nodename));
    snprintf(wanted, sizeof wanted, "Linux version %s ", name.release);
    snprintf(text, sizeof text, "%s", read_file("/proc/version"));
    say("/proc/version starts with \"Linux version\" and the release: %d", !strncmp(text, wanted, strlen(wanted)));
}

static bool is_uuid(const char *text) {
    return strlen(text) == 36 && strspn(text, "0123456789abcdef-") == 36 && text[8] == '-' && text[13] == '-' && text[14] == '4'
        && text[18] == '-' && text[23] == '-';
}

TEST(random_ids) {
    const char *first = first_line(read_file("/proc/sys/kernel/random/uuid")), *second = first_line(read_file("/proc/sys/kernel/random/uuid"));
    say("uuid %d %d, always new: %d", is_uuid(first), is_uuid(second), strcmp(first, second) != 0);
    first = first_line(read_file("/proc/sys/kernel/random/boot_id"));
    second = first_line(read_file("/proc/sys/kernel/random/boot_id"));
    say("boot_id %d, always the same: %d", is_uuid(first), !strcmp(first, second));
}

// Settings that programs read when they start, to choose a size or to warn.
TEST(settings) {
    static const struct { const char *path; long least; } known[] = {
        {"kernel/pid_max", 32768}, {"kernel/threads-max", 1000}, {"kernel/ngroups_max", 65536}, {"kernel/cap_last_cap", 40},
        {"kernel/random/entropy_avail", 1}, {"kernel/randomize_va_space", 0}, {"kernel/perf_event_paranoid", -1},
        {"vm/overcommit_memory", 0}, {"vm/max_map_count", 65530}, {"vm/swappiness", 0}, {"vm/nr_hugepages", 0},
        {"fs/file-max", 1000}, {"fs/nr_open", 1024}, {"fs/pipe-max-size", 65536}, {"fs/inotify/max_user_watches", 1000},
        {"fs/inotify/max_user_instances", 1}, {"fs/aio-max-nr", 1},
    };
    char path[64];
    for (int i = 0; i < COUNT(known); i++) {
        snprintf(path, sizeof path, "/proc/sys/%s", known[i].path);
        say("%s: %d", known[i].path, number_in(path) >= known[i].least);
    }
}

static void show_settings(const char *const *names, int count) {
    char path[64];
    for (int i = 0; i < count; i++) {
        snprintf(path, sizeof path, "/proc/sys/%s", names[i]);
        const char *value = first_line(read_file(path));
        say("%s %s", names[i], visible(value, strlen(value)));
    }
}

// Every container starts with these, whatever the PC has. Docker changes two of them for all containers:
// any user may use low ports, and `ping` works without rights.
TEST(network_settings) {
    static const char *const names[] = {"net/core/somaxconn", "net/ipv4/ip_local_port_range",
        "net/ipv4/ip_unprivileged_port_start", "net/ipv4/ping_group_range", "net/ipv4/tcp_keepalive_time",
        "net/ipv4/tcp_fin_timeout"};
    show_settings(names, COUNT(names));
}

TEST(ipc_settings) {
    static const char *const names[] = {"kernel/shmmax", "kernel/shmall", "kernel/shmmni", "kernel/sem", "kernel/msgmax",
        "kernel/msgmnb", "kernel/msgmni", "fs/mqueue/msg_max", "fs/mqueue/msgsize_max"};
    show_settings(names, COUNT(names));
}

// `sysctl -w` in a container.
TEST(cannot_change_settings) {
    SHOW(open("/proc/sys/net/core/somaxconn", O_WRONLY));
    SHOW(open("/proc/sys/vm/overcommit_memory", O_RDWR));
    SHOW(open("/sys/kernel/mm/transparent_hugepage/enabled", O_WRONLY));
}

// These files have no size, so programs have to read until there is nothing left.
TEST(read_in_pieces) {
    static const char *const paths[] = {"/proc/version", "/proc/filesystems", "/proc/self/limits", "/proc/sys/kernel/osrelease"};
    for (int i = 0; i < COUNT(paths); i++) {
        char whole[8192], pieces[8192];
        struct stat st;
        MUST(stat(paths[i], &st));
        ssize_t length = read_bytes(paths[i], whole, sizeof whole), at = 0;
        int fd = MUST(open(paths[i], O_RDONLY));
        for (ssize_t got; (got = read(fd, pieces + at, 7)) > 0;) at += got;
        say("%s: size %ld, a file %d, the same in pieces %d", paths[i], (long)st.st_size, S_ISREG(st.st_mode),
            at == length && !memcmp(whole, pieces, length));
        MUST(lseek(fd, 3, SEEK_SET));
        ssize_t got = MUST(read(fd, pieces, 5));
        CHECK(got > 0 && !memcmp(pieces, whole + 3, got));
        close(fd);
    }
}

TEST(filesystems) {
    static const char *const names[] = {"nodev\ttmpfs\n", "nodev\tproc\n", "nodev\toverlay\n", "nodev\tdevpts\n", "nodev\tcgroup2\n"};
    const char *text = read_file("/proc/filesystems");
    for (int i = 0; i < COUNT(names); i++) say("%.*s: %d", (int)strlen(names[i]) - 7, names[i] + 6, strstr(text, names[i]) != NULL);
}

TEST(network_files) {
    static const char *const names[] = {"tcp", "tcp6", "udp", "udp6", "unix", "route", "dev", "if_inet6"};
    char path[64];
    say("/proc/net is %s", target("/proc/net"));
    for (int i = 0; i < COUNT(names); i++) {
        snprintf(path, sizeof path, "/proc/net/%s", names[i]);
        say("%s: %s", names[i], result(opens(path, O_RDONLY)));
    }
    say("dev has lo: %d", strstr(read_file("/proc/net/dev"), " lo:") != NULL);
}

// Redis warns if this is `always`, and Go and jemalloc choose how they ask for memory.
TEST(huge_pages) {
    const char *text = read_file("/sys/kernel/mm/transparent_hugepage/enabled"), *chosen = strchr(text, '[');
    say("one of always, madvise and never: %d", chosen && (!strncmp(chosen, "[always]", 8) || !strncmp(chosen, "[madvise]", 9) || !strncmp(chosen, "[never]", 7)));
    say("size of a huge page: %d", number_in("/sys/kernel/mm/transparent_hugepage/hpage_pmd_size") >= 2 << 20);
}

TEST(other_files) {
    static const char *const paths[] = {"/proc/cmdline", "/proc/devices", "/proc/diskstats", "/proc/partitions", "/proc/swaps",
        "/proc/vmstat", "/sys/devices/system/cpu/possible", "/sys/devices/system/cpu/present",
        "/sys/devices/system/node/online", "/sys/devices/system/clocksource/clocksource0/current_clocksource",
        "/sys/class/net/lo/mtu", "/sys/block"};
    for (int i = 0; i < COUNT(paths); i++) say("%s: %s", paths[i], result(opens(paths[i], O_RDONLY)));
}
