// Helpers for the programs about /proc and /sys.
#pragma once
#include "tools.h"

// Where a link points to, or the error.
UNUSED static const char *target(const char *path) {
    static char text[4][PATH_MAX];
    static unsigned next;
    char *to = text[next++ % 4];
    ssize_t length = readlink(path, to, PATH_MAX - 1);
    if (length == -1) return error_name(errno);
    to[length] = 0;
    return to;
}

UNUSED static const char *first_line(const char *text) {
    static char line[4][256];
    static unsigned next;
    char *to = line[next++ % 4];
    snprintf(to, sizeof line[0], "%.*s", (int)strcspn(text, "\n"), text);
    return to;
}

// The value of a line such as "Name:   value".
UNUSED static const char *field(const char *text, const char *name) {
    size_t length = strlen(name);
    for (const char *line = text; *line; line += strcspn(line, "\n"), line += *line == '\n') {
        if (!strncmp(line, name, length) && line[length] == ':') {
            line += length + 1;
            return first_line(line + strspn(line, " \t"));
        }
    }
    return "missing";
}

// For files with zero bytes in them.
UNUSED static ssize_t read_bytes(const char *path, void *to, size_t size) {
    int fd = MUST(open(path, O_RDONLY | O_CLOEXEC));
    ssize_t length = MUST(read(fd, to, size));
    close(fd);
    return length;
}
