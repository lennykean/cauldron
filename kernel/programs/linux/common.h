// What the programs in this folder share. They are built twice, for Linux and for
// wosix, and must print the same.
#pragma once
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <setjmp.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

// The name of an error, because the texts depend on the C library.
[[maybe_unused]] static const char *error_name(int error) {
    static const struct { int number; const char *name; } names[] = {
#define E(name) {name, #name}
        E(EPERM), E(ENOENT), E(ESRCH), E(EINTR), E(EIO), E(ENXIO), E(E2BIG), E(ENOEXEC), E(EBADF), E(ECHILD),
        E(EAGAIN), E(ENOMEM), E(EACCES), E(EFAULT), E(EBUSY), E(EEXIST), E(EXDEV), E(ENODEV), E(ENOTDIR),
        E(EISDIR), E(EINVAL), E(ENFILE), E(EMFILE), E(ENOTTY), E(ETXTBSY), E(EFBIG), E(ENOSPC), E(ESPIPE),
        E(EROFS), E(EMLINK), E(EPIPE), E(ERANGE), E(ENAMETOOLONG), E(ENOSYS), E(ENOTEMPTY), E(ELOOP),
        E(EOPNOTSUPP), E(ETIMEDOUT),
#undef E
    };
    static char text[32];
    for (size_t i = 0; i < sizeof names / sizeof *names; i++) {
        if (names[i].number == error) return names[i].name;
    }
    snprintf(text, sizeof text, "error %d", error);
    return text;
}

// The result of a call: a number, or the error.
[[maybe_unused]] static const char *result(long value) {
    static char texts[8][32];
    static int next;
    if (value == -1) return error_name(errno);
    char *text = texts[next++ % 8];
    snprintf(text, sizeof texts[0], "%ld", value);
    return text;
}
