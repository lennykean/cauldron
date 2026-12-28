/* Facts about the system, that wosix has no calls for. */

#define _GNU_SOURCE
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/sysinfo.h>
#include <sys/time.h>
#include <sys/times.h>
#include <sys/utsname.h>
#include <time.h>
#include "syscall.h"

static long read_file(const char *path, void *to, unsigned long size)
{
	int fd = wosix_openat(WOSIX_AT_FDCWD, path, strlen(path), WOSIX_O_RDONLY | WOSIX_O_CLOEXEC, 0);
	if (fd < 0) return fd;
	long len = wosix_read(fd, to, size);
	wosix_close(fd);
	return len;
}

/* The host name is in a file, which the container layer provides. */
hidden long __wosix_uname(void *to)
{
	struct utsname *name = to;
	*name = (struct utsname){
		.sysname = "wosix",
		.nodename = "localhost",
		.release = "1",
		.version = "1",
		.machine = "wasm32",
	};
	char text[sizeof name->nodename];
	long len = read_file("/etc/hostname", text, sizeof text - 1);
	if (len <= 0) return 0;
	text[len] = 0;
	*strchrnul(text, '\n') = 0;
	if (*text) memcpy(name->nodename, text, sizeof text);
	return 0;
}

/* What the kernel allows. A program can only make its limits smaller, and wosix
 * has no call for that yet. */
hidden long __wosix_getrlimit(int resource, const void *new, void *old)
{
	unsigned long long limit = ~0ULL;
	switch (resource) {
	case RLIMIT_NOFILE: limit = 256; break;
	case RLIMIT_NPROC: limit = 120; break;
	case RLIMIT_STACK: limit = 1 << 20; break;
	case RLIMIT_CORE: limit = 0; break;
	}
	if ((unsigned)resource >= RLIM_NLIMITS) return -EINVAL;
	if (new) {
		const unsigned long long *wanted = new;
		if (wanted[0] != limit || wanted[1] != limit) return -EPERM;
	}
	if (old) ((unsigned long long *)old)[0] = ((unsigned long long *)old)[1] = limit;
	return 0;
}

/* The number that comes after a name in the text of /proc/meminfo. */
static unsigned long kilobytes(const char *text, const char *name)
{
	const char *line = strstr(text, name);
	return line ? strtoul(line + strlen(name), 0, 10) : 0;
}

/* Everything that Linux says here is in /proc too. The memory does not fit into 32 bits, so
 * this counts kilobytes. */
hidden long __wosix_sysinfo(void *to)
{
	struct sysinfo *info = to;
	char text[2048];
	long len = read_file("/proc/meminfo", text, sizeof text - 1);
	if (len < 0) return len;
	text[len] = 0;
	*info = (struct sysinfo){
		.mem_unit = 1024,
		.totalram = kilobytes(text, "MemTotal:"),
		.freeram = kilobytes(text, "MemFree:"),
		.sharedram = kilobytes(text, "Shmem:"),
		.bufferram = kilobytes(text, "Buffers:"),
		.totalswap = kilobytes(text, "SwapTotal:"),
		.freeswap = kilobytes(text, "SwapFree:"),
	};

	len = read_file("/proc/uptime", text, sizeof text - 1);
	text[len < 0 ? 0 : len] = 0;
	info->uptime = strtoul(text, 0, 10);

	/* Such as "0.25 1.10 0.08 1/42 1234": three loads, then how many threads there are. */
	len = read_file("/proc/loadavg", text, sizeof text - 1);
	text[len < 0 ? 0 : len] = 0;
	char *at = text;
	for (int i = 0; i < 3; i++) {
		unsigned long whole = strtoul(at, &at, 10);
		unsigned long hundredths = *at == '.' ? strtoul(at + 1, &at, 10) : 0;
		info->loads[i] = (whole << 16) + ((hundredths << 16) + 99) / 100;
	}
	at = strchrnul(at, '/');
	info->procs = *at ? strtoul(at + 1, 0, 10) : 0;
	return 0;
}

/* How long the process has used a processor, and its children that have ended. In
 * hundredths of a second, and for both the user's time comes first and the kernel's second. */
struct cpu_times { unsigned long own[2], children[2]; };

static struct cpu_times cpu_times(void)
{
	struct cpu_times times;
	char text[1024];
	long len = read_file("/proc/self/stat", text, sizeof text - 1);
	text[len < 0 ? 0 : len] = 0;
	/* The second value is the program's name in brackets, which can contain anything. The
	 * times are values 14 to 17. */
	char *at = strrchr(text, ')');
	for (int value = 2; at && value < 14; value++) at = strchr(at + 1, ' ');
	for (int i = 0; i < 2; i++) times.own[i] = at ? strtoul(at, &at, 10) : 0;
	for (int i = 0; i < 2; i++) times.children[i] = at ? strtoul(at, &at, 10) : 0;
	return times;
}

/* Linux's struct rusage with 32-bit times. The rest of it stays 0. */
static void write_usage(long to[18], const unsigned long times[2])
{
	memset(to, 0, 18 * sizeof *to);
	for (int i = 0; i < 2; i++) {
		to[2 * i] = times[i] / 100;
		to[2 * i + 1] = times[i] % 100 * 10000;
	}
}

hidden long __wosix_getrusage(int who, void *to)
{
	struct cpu_times times = cpu_times();
	if (who != RUSAGE_SELF && who != RUSAGE_CHILDREN) return -EINVAL;
	write_usage(to, who == RUSAGE_SELF ? times.own : times.children);
	return 0;
}

/* The time of one child is what the time of all children grows by. */
hidden long __wosix_wait4(int pid, int *status, int options, void *usage)
{
	struct cpu_times before = cpu_times();
	long child = wosix_wait(pid, status, options);
	if (child <= 0) return child;
	struct cpu_times after = cpu_times();
	for (int i = 0; i < 2; i++) after.children[i] -= before.children[i];
	write_usage(usage, after.children);
	return child;
}

hidden long __wosix_times(void *to)
{
	struct timespec now;
	if (to) {
		struct cpu_times times = cpu_times();
		*(struct tms *)to = (struct tms){ times.own[0], times.own[1], times.children[0], times.children[1] };
	}
	clock_gettime(CLOCK_MONOTONIC, &now);
	return now.tv_sec * 100 + now.tv_nsec / 10000000;
}

/* Both arguments have seconds and microseconds: first of the interval, then of the time
 * until the signal. */
hidden long __wosix_setitimer(int which, const long new[4], long old[4])
{
	const long long second = 1000000000;
	if (which != ITIMER_REAL) return -EINVAL;
	long long left = wosix_alarm(new[2] * second + new[3] * 1000LL, new[0] * second + new[1] * 1000LL);
	if (left < 0) return left;
	old[0] = old[1] = 0;
	old[2] = left / second;
	old[3] = left % second / 1000;
	return 0;
}

hidden long __wosix_getrandom(void *to, unsigned long len)
{
	return read_file("/dev/urandom", to, len);
}
