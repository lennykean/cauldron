// For programs that make many random calls and print what came out. The same seed always
// makes the same calls, so real Linux and our machine must agree on every result.
//
// To keep the output short, a run of a seed only prints one hash for every 50 steps. If one
// is different, `PROGRAM @trace TEST SEED` prints every step. The runner does this by itself.
#pragma once
#include "test.h"

static uint64_t random_state;
static uint64_t trace_hash;
static bool tracing;

static unsigned pick(unsigned below) {
    random_state ^= random_state << 13;
    random_state ^= random_state >> 7;
    random_state ^= random_state << 17;
    return (unsigned)((random_state >> 20) % below);
}

// Notes the result of a step.
__attribute__((format(printf, 1, 2))) static void step(const char *format, ...) {
    char line[1024];
    va_list arguments;
    va_start(arguments, format);
    vsnprintf(line, sizeof line, format, arguments);
    va_end(arguments);
    for (const char *at = line; *at; at++) trace_hash = (trace_hash ^ (uint8_t)*at) * 0x100000001b3ULL;
    if (tracing) say("%s", line);
}

// Takes 8 bytes at a time, because there is much to hash, and our machine may be slow.
static uint64_t hash_of(const void *data, size_t length) {
    const uint8_t *bytes = data;
    uint64_t hash = 14695981039346656037ULL, word;
    for (; length >= sizeof word; bytes += sizeof word, length -= sizeof word) {
        memcpy(&word, bytes, sizeof word);
        hash = (hash ^ word) * 0x100000001b3ULL;
        hash ^= hash >> 29;
    }
    while (length--) hash = (hash ^ *bytes++) * 0x100000001b3ULL;
    return hash;
}

typedef void Steps(int steps);

// Runs `steps` random steps for a seed. `work` makes them, and calls `block_done` after each 50.
static int current_seed, current_block;

static void block_done(void) {
    if (!tracing) say("seed %d, block %d: %016" PRIx64, current_seed, current_block, trace_hash);
    current_block++;
}

static void run_seed(int seed, int steps, Steps *work) {
    random_state = 0x9e3779b97f4a7c15ULL * (uint64_t)(seed + 1);
    for (int i = 0; i < 10; i++) pick(2);
    trace_hash = 14695981039346656037ULL;
    current_seed = seed;
    current_block = 0;
    work(steps);
}
