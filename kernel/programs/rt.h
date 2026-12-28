// What the test programs share. There is no C library here, only wosix.
#pragma once
#include "wosix.h"

typedef __SIZE_TYPE__ size_t;

extern unsigned char __heap_base;
static size_t heap_used;

/// Memory that is never given back.
[[maybe_unused]] static void *take(size_t size) {
    size_t start = ((size_t)&__heap_base + heap_used + 15) & ~(size_t)15;
    heap_used = start + size - (size_t)&__heap_base;
    size_t missing = start + size > __builtin_wasm_memory_size(0) * 65536
        ? start + size - __builtin_wasm_memory_size(0) * 65536
        : 0;
    if (missing && __builtin_wasm_memory_grow(0, (missing + 65535) / 65536) == (size_t)-1) __builtin_trap();
    return (void *)start;
}

static size_t length(const char *text) {
    size_t len = 0;
    while (text[len]) len++;
    return len;
}

[[maybe_unused]] static bool same(const char *a, const char *b) {
    while (*a && *a == *b) a++, b++;
    return *a == *b;
}

[[maybe_unused]] static void write_all(int fd, const void *data, size_t size) {
    const char *at = data;
    while (size) {
        int count = wosix_write(fd, at, size);
        if (count < 0) wosix_exit(100 - count);
        at += count;
        size -= count;
    }
}

[[maybe_unused]] static void say(int fd, const char *text) { write_all(fd, text, length(text)); }

[[maybe_unused]] static char *number_text(long long value) {
    static char text[24];
    char *at = text + sizeof text;
    bool negative = value < 0;
    unsigned long long left = negative ? -(unsigned long long)value : (unsigned long long)value;
    *--at = 0;
    do *--at = '0' + left % 10;
    while (left /= 10);
    if (negative) *--at = '-';
    return at;
}

[[maybe_unused]] static void say_number(int fd, long long value) { say(fd, number_text(value)); }

[[maybe_unused]] static long long to_number(const char *text) {
    long long value = 0;
    while (*text >= '0' && *text <= '9') value = value * 10 + *text++ - '0';
    return value;
}

/// The time in nanoseconds.
[[maybe_unused]] static long long now(void) {
    struct wosix_timespec time;
    wosix_clock_gettime(WOSIX_CLOCK_MONOTONIC, &time);
    return time.sec * 1000000000 + time.nsec;
}

/// Starts a program with these arguments. `in` and `out` become its input and
/// output. The caller's other files are passed on, unless they have O_CLOEXEC.
[[maybe_unused]] static int start(char **args, int in, int out, uint32_t flags) {
    char path[64] = "/bin/";
    size_t at = args[0][0] == '/' ? 0 : 5;
    for (size_t i = 0; args[0][i] && at < sizeof path - 1; i++) path[at++] = args[0][i];
    struct wosix_string strings[32];
    uint32_t count = 0;
    for (; args[count] && count < 32; count++) {
        strings[count] = (struct wosix_string){args[count], length(args[count])};
    }
    struct wosix_spawn_action actions[] = {
        {.kind = WOSIX_SPAWN_DUP, .fd = 0, .source = in},
        {.kind = WOSIX_SPAWN_DUP, .fd = 1, .source = out},
    };
    struct wosix_spawn_options options = {
        .path = {path, at},
        .args = strings,
        .args_count = count,
        .actions = actions,
        .actions_count = 2,
        .flags = flags,
    };
    return wosix_spawn(&options, sizeof options);
}

int main(int argc, char **argv);

__attribute__((export_name("_start"))) void _start(void) {
    int size = wosix_getargs(0, 0);
    char *block = take(size);
    wosix_getargs(block, size);
    struct wosix_args_header *header = (void *)block;
    char **argv = take((header->args_count + 1) * sizeof *argv);
    char *at = block + sizeof *header;
    for (uint32_t i = 0; i < header->args_count; i++) {
        argv[i] = at;
        at += length(at) + 1;
    }
    argv[header->args_count] = 0;
    wosix_exit(main(header->args_count, argv));
}
