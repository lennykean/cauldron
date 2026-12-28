// For programs about what one waits for: pipes, sockets, terminals, timers.
#pragma once
#include "test.h"
#include <pthread.h>
#include <sys/epoll.h>

// The names of events, for example "IN|HUP". poll and epoll use the same numbers.
UNUSED static const char *events(unsigned mask) {
    static const struct { unsigned bit; const char *name; } names[] = {
        {POLLIN, "IN"}, {POLLPRI, "PRI"}, {POLLOUT, "OUT"}, {POLLERR, "ERR"}, {POLLHUP, "HUP"},
        {POLLNVAL, "NVAL"}, {POLLRDNORM, "RDNORM"}, {POLLRDBAND, "RDBAND"}, {POLLWRNORM, "WRNORM"},
        {POLLWRBAND, "WRBAND"}, {EPOLLMSG, "MSG"}, {EPOLLRDHUP, "RDHUP"}, {EPOLLEXCLUSIVE, "EXCLUSIVE"},
        {EPOLLWAKEUP, "WAKEUP"}, {EPOLLONESHOT, "ONESHOT"}, {EPOLLET, "ET"},
    };
    static char texts[16][100];
    static unsigned next;
    if (mask == 0) return "nothing";
    char *text = texts[__atomic_fetch_add(&next, 1, __ATOMIC_RELAXED) % 16];
    size_t length = 0;
    for (int i = 0; i < COUNT(names); i++) {
        if (!(mask & names[i].bit)) continue;
        length += snprintf(text + length, sizeof texts[0] - length, "%s%s", length ? "|" : "", names[i].name);
        mask &= ~names[i].bit;
    }
    if (mask) snprintf(text + length, sizeof texts[0] - length, "%s%#x", length ? "|" : "", mask);
    return text;
}

// What poll says about a descriptor at this moment. It asks for IN, PRI, OUT and RDHUP.
UNUSED static const char *state(int fd) {
    struct pollfd one = {fd, POLLIN | POLLPRI | POLLOUT | POLLRDHUP, 0};
    if (poll(&one, 1, 0) == -1) return error_name(errno);
    return events((unsigned short)one.revents);
}

UNUSED static void set_nonblocking(int fd, bool on) {
    int flags = MUST(fcntl(fd, F_GETFL));
    MUST(fcntl(fd, F_SETFL, on ? flags | O_NONBLOCK : flags & ~O_NONBLOCK));
}

// Waits until another process, or a thread of this one, sleeps in a call. The other side
// should say first that it is about to: `give(ready); read(...)`. If /proc cannot tell,
// this waits a moment instead. So print nothing that depends on it.
UNUSED static void until_asleep(pid_t id) {
    char path[64], text[512];
    snprintf(path, sizeof path, "/proc/%d/stat", id);
    for (int64_t end = now_ms() + 2000; now_ms() < end; sleep_ms(1)) {
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        ssize_t got = fd == -1 ? 0 : read(fd, text, sizeof text - 1);
        if (fd != -1) close(fd);
        text[got > 0 ? got : 0] = 0;
        char *name_end = strrchr(text, ')');
        if (!name_end) break;
        if (name_end[2] == 'S') return;
    }
    sleep_ms(50);
}

// Whether a wait that began at `start` (from now_ms) took as long as it should.
UNUSED static const char *waited(int64_t start, int milliseconds) {
    int64_t took = now_ms() - start;
    return took >= milliseconds ? "waited long enough" : took > milliseconds / 2 ? "a bit too short" : "did not wait";
}

// The same for waits that Linux counts in ticks: SO_RCVTIMEO, SO_SNDTIMEO, and TIME of a terminal.
// In a busy VM the ticks come late, and then about 1 of 100 such waits is too short, by up to 50 ms.
// So this does all of `work` again until it took long enough, but at most five times.
#define WAIT_IN_TICKS(milliseconds, work) ({ int64_t began; int tries = 5; \
    do { began = now_ms(); work; } while (now_ms() - began < (milliseconds) && --tries); \
    waited(began, milliseconds); })

// Fills memory with the part of a long pattern that begins at `position`. The receiver can
// check any part of it, however the data was split up.
UNUSED static void fill(void *to, size_t length, size_t position) {
    unsigned char *bytes = to;
    for (size_t i = 0; i < length; i++) {
        size_t at = position + i;
        bytes[i] = at ^ at >> 8 ^ at >> 16 ^ at >> 24;
    }
}

UNUSED static bool is_filled(const void *from, size_t length, size_t position) {
    const unsigned char *bytes = from;
    for (size_t i = 0; i < length; i++) {
        size_t at = position + i;
        if (bytes[i] != (unsigned char)(at ^ at >> 8 ^ at >> 16 ^ at >> 24)) return false;
    }
    return true;
}

// Writes or sends the first `total` bytes of the pattern, in parts of `size`. Returns how much it could.
UNUSED static size_t write_pattern(int fd, size_t total, size_t size) {
    static _Thread_local unsigned char buffer[1 << 16];
    size_t done = 0;
    while (done < total) {
        size_t length = total - done < size ? total - done : size;
        fill(buffer, length, done);
        ssize_t written = write(fd, buffer, length);
        if (written == -1 && errno == EINTR) continue;
        if (written <= 0) break;
        done += written;
    }
    return done;
}

// Reads the pattern up to the end, in parts of at most `size`. Returns how much there was, or -1 if it is wrong.
UNUSED static ssize_t read_pattern(int fd, size_t size) {
    static _Thread_local unsigned char buffer[1 << 16];
    size_t done = 0;
    for (;;) {
        ssize_t got = read(fd, buffer, size);
        if (got == -1 && errno == EINTR) continue;
        if (got <= 0) return done;
        if (!is_filled(buffer, got, done)) return -1;
        done += got;
    }
}
