// For the programs about Unix sockets.
#pragma once
#include "events.h"
#include <linux/sockios.h>
#include <sys/un.h>

typedef struct { struct sockaddr_un at; socklen_t length; } Name;

// The address for a path. "@name" stands for an abstract one, which is not a file.
UNUSED static Name name(const char *text) {
    Name name = {.at.sun_family = AF_UNIX};
    size_t length = strlen(text);
    memcpy(name.at.sun_path, text, length);
    if (text[0] == '@') name.at.sun_path[0] = 0;
    name.length = offsetof(struct sockaddr_un, sun_path) + length + (text[0] != '@');
    return name;
}

UNUSED static int bind_to(int fd, const char *path) {
    Name to = name(path);
    return bind(fd, (struct sockaddr *)&to.at, to.length);
}

UNUSED static int connect_to(int fd, const char *path) {
    Name to = name(path);
    return connect(fd, (struct sockaddr *)&to.at, to.length);
}

// A socket that is bound and, for streams, listens.
UNUSED static int serve(const char *path, int type) {
    int fd = MUST(socket(AF_UNIX, type, 0));
    MUST(bind_to(fd, path));
    if ((type & 15) != SOCK_DGRAM) MUST(listen(fd, 10));
    return fd;
}

UNUSED static int connected(const char *path, int type) {
    int fd = MUST(socket(AF_UNIX, type, 0));
    MUST(connect_to(fd, path));
    return fd;
}

// An address as text, with its length.
UNUSED static const char *written(const Name *name) {
    static char texts[4][400];
    static unsigned next;
    char *text = texts[next++ % 4];
    int length = (int)name->length - (int)offsetof(struct sockaddr_un, sun_path);
    if (length <= 0) {
        snprintf(text, sizeof texts[0], "no name (%d)", (int)name->length);
        return text;
    }
    size_t at = 0;
    for (int i = 0; i < length && at < sizeof texts[0] - 20; i++) {
        char byte = name->at.sun_path[i];
        at += sprintf(text + at, byte ? "%c" : i == 0 ? "@" : "\\0", byte);
    }
    sprintf(text + at, " (%d)", (int)name->length);
    return text;
}

UNUSED static const char *own_name(int fd) {
    Name name = {.length = sizeof name.at};
    if (getsockname(fd, (struct sockaddr *)&name.at, &name.length) == -1) return error_name(errno);
    return written(&name);
}

UNUSED static const char *peer_name(int fd) {
    Name name = {.length = sizeof name.at};
    if (getpeername(fd, (struct sockaddr *)&name.at, &name.length) == -1) return error_name(errno);
    return written(&name);
}

// What one call of recv returns: the text, "the end" or the error.
UNUSED static const char *take(int fd, size_t most, int flags) {
    static char texts[4][120];
    static unsigned next;
    char bytes[100];
    ssize_t got = recv(fd, bytes, most < sizeof bytes ? most : sizeof bytes, flags);
    if (got == -1) return error_name(errno);
    if (got == 0) return "the end";
    char *text = texts[next++ % 4];
    snprintf(text, sizeof texts[0], "\"%.*s\"", (int)got, bytes);
    return text;
}

UNUSED static int option(int fd, int level, int name) {
    int value = -1;
    socklen_t length = sizeof value;
    return getsockopt(fd, level, name, &value, &length) == -1 ? -1 : value;
}

UNUSED static int set_option(int fd, int level, int name, int value) {
    return setsockopt(fd, level, name, &value, sizeof value);
}

UNUSED static void close_pair(int pair[2]) {
    close(pair[0]);
    close(pair[1]);
}
