// Helpers for the programs about files, memory, users and /proc.
#pragma once
#include "test.h"

// Can this file be opened? 0, or the error.
UNUSED static int opens(const char *path, int flags) {
    int fd = open(path, flags, 0644);
    return fd == -1 ? -1 : close(fd);
}

UNUSED static long size_of(const char *path) {
    struct stat st;
    return stat(path, &st) ? -1 : (long)st.st_size;
}

// Bytes as text. Those that are zero become dots, and others that have no form \x and a number.
UNUSED static const char *visible(const void *data, ssize_t length) {
    static char text[4][512];
    static unsigned next;
    char *to = text[next++ % 4], *at = to;
    const unsigned char *bytes = data;
    for (ssize_t i = 0; i < length && at - to < 500; i++) {
        if (bytes[i] >= 0x20 && bytes[i] < 0x7f) *at++ = bytes[i];
        else if (bytes[i] == 0) *at++ = '.';
        else at += sprintf(at, "\\x%02x", bytes[i]);
    }
    *at = 0;
    return to;
}

// Runs something in a child process, which then ends with 0. Returns the child's number.
//   say("%s", outcome(CHILD(say("hello from the child"))));
#define CHILD(...) ({ \
    pid_t started = fork(); \
    if (started == 0) { \
        alarm(20); \
        __VA_ARGS__; \
        _exit(0); \
    } \
    if (started == -1) say("fork: %s", error_name(errno)); \
    started; })

UNUSED static int compare_texts(const void *a, const void *b) {
    return strcmp(*(char *const *)a, *(char *const *)b);
}

// What is in a folder, sorted, with a sign for the type as in `ls -F`: / folder, @ link, | pipe,
// = socket, % device. The types come from readdir.
UNUSED static const char *listing(const char *path) {
    static char texts[4][4096];
    static unsigned next;
    char *names[200], *text = texts[next++ % 4];
    int count = 0;
    size_t length = 0;
    DIR *folder = opendir(path);
    if (!folder) return error_name(errno);
    for (struct dirent *entry; count < COUNT(names) && (entry = readdir(folder));) {
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        int type = entry->d_type;
        const char *sign = type == DT_DIR ? "/" : type == DT_LNK ? "@" : type == DT_FIFO ? "|" : type == DT_SOCK ? "="
            : type == DT_CHR || type == DT_BLK ? "%" : type == DT_REG ? "" : "?";
        if (asprintf(&names[count], "%s%s", visible(entry->d_name, strlen(entry->d_name)), sign) > 0) count++;
    }
    closedir(folder);
    qsort(names, count, sizeof *names, compare_texts);
    text[0] = 0;
    for (int i = 0; i < count; i++) {
        length += snprintf(text + length, length < sizeof texts[0] ? sizeof texts[0] - length : 0, "%s%s", i ? " " : "", names[i]);
        free(names[i]);
    }
    return count ? text : "empty";
}

// A program can run the tests of another one again, in the folder of another file system:
//   #define PLACE "/dev/shm"
//   #include "files.c"
#ifndef PLACE
// A folder on another file system than the one where the tests run.
#define ELSEWHERE "/dev/shm"
#else
#define ELSEWHERE "/tmp"
UNUSED static void run_in_place(Test *test) {
    char before[PATH_MAX];
    if (!getcwd(before, sizeof before) || mkdir(PLACE "/test", 0755) || chdir(PLACE "/test")) say("%s: %s", PLACE, error_name(errno));
    test();
    if (chdir(before) || rmdir(PLACE "/test")) say("%s, afterwards: %s", PLACE, error_name(errno));
}

#undef TEST
#define TEST(title) \
    static void in_place_##title(void); \
    static void test_##title(void) { run_in_place(in_place_##title); } \
    __attribute__((constructor)) static void add_test_##title(void) { \
        tests[test_count].name = #title; \
        tests[test_count++].run = test_##title; \
    } \
    static void in_place_##title(void)
#endif
