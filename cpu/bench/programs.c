// What cpu/bench/run.mjs measures: small programs that only calculate. Each one gets a size, and
// returns a number that depends on everything it did.
//
// They use neither a C library nor system calls, and the same source is compiled for this PC.
#include <stddef.h>
#include <stdint.h>

#define PROGRAM __attribute__((noinline, used, visibility("default")))
#define CALLED static __attribute__((noinline))

typedef uint8_t u8;
typedef uint32_t u32;
typedef uint64_t u64;

// All programs work in here.
static u64 space[1 << 20];

static u64 next_random(u64 *state) {
    *state = *state * 6364136223846793005u + 1442695040888963407u;
    return *state >> 33;
}

// --- Loops ------------------------------------------------------------------------------

// Prime numbers up to `n`.
PROGRAM u64 sieve(u64 n) {
    u8 *is_composite = (u8 *)space;
    for (u64 i = 0; i <= n; i++) is_composite[i] = 0;
    u64 count = 0;
    for (u64 i = 2; i <= n; i++) {
        if (is_composite[i]) continue;
        count++;
        for (u64 j = i * i; j <= n; j += i) is_composite[j] = 1;
    }
    return count;
}

// Multiplies two matrices of `n` by `n` numbers.
PROGRAM u64 matrix(u64 n) {
    u64 *a = space, *b = a + n * n, *c = b + n * n;
    for (u64 i = 0; i < n * n; i++) {
        a[i] = i * 7 + 3;
        b[i] = i * 5 + 1;
    }
    for (u64 i = 0; i < n; i++) {
        for (u64 j = 0; j < n; j++) {
            u64 sum = 0;
            for (u64 k = 0; k < n; k++) sum += a[i * n + k] * b[k * n + j];
            c[i * n + j] = sum;
        }
    }
    u64 result = 0;
    for (u64 i = 0; i < n * n; i++) result = result * 31 + c[i];
    return result;
}

// Copies `n` MB in pieces of many sizes.
CALLED void copy_bytes(u8 *to, const u8 *from, u64 length) {
    while (length >= 32) {
        u64 a, b, c, d;
        __builtin_memcpy(&a, from, 8);
        __builtin_memcpy(&b, from + 8, 8);
        __builtin_memcpy(&c, from + 16, 8);
        __builtin_memcpy(&d, from + 24, 8);
        __builtin_memcpy(to, &a, 8);
        __builtin_memcpy(to + 8, &b, 8);
        __builtin_memcpy(to + 16, &c, 8);
        __builtin_memcpy(to + 24, &d, 8);
        to += 32;
        from += 32;
        length -= 32;
    }
    while (length--) *to++ = *from++;
}

PROGRAM u64 copy(u64 n) {
    u8 *from = (u8 *)space, *to = from + (1 << 20);
    u64 random = 1;
    for (u64 i = 0; i < 1 << 17; i++) space[i] = i;
    for (u64 left = n << 20; left;) {
        u64 length = next_random(&random) % 4096;
        if (length > left) length = left;
        copy_bytes(to + next_random(&random) % 65536, from + next_random(&random) % 65536, length);
        left -= length;
    }
    u64 result = 0;
    for (u64 i = 0; i < 70000; i++) result = result * 31 + to[i];
    return result;
}

// SHA-256 over `n` blocks.
CALLED void sha256_block(u32 state[8], const u32 block[16]) {
    static const u32 constants[64] = {
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    };
#define ROTATE(x, n) ((x) >> (n) | (x) << (32 - (n)))
    u32 w[64];
    for (int i = 0; i < 16; i++) w[i] = __builtin_bswap32(block[i]);
    for (int i = 16; i < 64; i++) {
        u32 s0 = ROTATE(w[i - 15], 7) ^ ROTATE(w[i - 15], 18) ^ w[i - 15] >> 3;
        u32 s1 = ROTATE(w[i - 2], 17) ^ ROTATE(w[i - 2], 19) ^ w[i - 2] >> 10;
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    u32 a = state[0], b = state[1], c = state[2], d = state[3];
    u32 e = state[4], f = state[5], g = state[6], h = state[7];
    for (int i = 0; i < 64; i++) {
        u32 s1 = ROTATE(e, 6) ^ ROTATE(e, 11) ^ ROTATE(e, 25);
        u32 t1 = h + s1 + ((e & f) ^ (~e & g)) + constants[i] + w[i];
        u32 s0 = ROTATE(a, 2) ^ ROTATE(a, 13) ^ ROTATE(a, 22);
        u32 t2 = s0 + ((a & b) ^ (a & c) ^ (b & c));
        h = g, g = f, f = e, e = d + t1, d = c, c = b, b = a, a = t1 + t2;
    }
    state[0] += a, state[1] += b, state[2] += c, state[3] += d;
    state[4] += e, state[5] += f, state[6] += g, state[7] += h;
}

PROGRAM u64 sha256(u64 n) {
    u32 state[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    u32 *block = (u32 *)space;
    for (int i = 0; i < 16; i++) block[i] = i * 0x01010101;
    for (u64 i = 0; i < n; i++) {
        block[0] = (u32)i;
        sha256_block(state, block);
    }
    return (u64)state[0] << 32 | state[1];
}

// --- Calls ------------------------------------------------------------------------------

PROGRAM u64 fib(u64 n) {
    return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

// A sort like the C library's: it calls a function for each comparison.
typedef int Compare(const void *, const void *);

CALLED int compare_numbers(const void *a, const void *b) {
    u32 x = *(const u32 *)a, y = *(const u32 *)b;
    return x < y ? -1 : x > y;
}

CALLED void swap(u8 *a, u8 *b, size_t size) {
    while (size >= 4) {
        u32 x = *(u32 *)a;
        *(u32 *)a = *(u32 *)b;
        *(u32 *)b = x;
        a += 4, b += 4, size -= 4;
    }
}

CALLED void sort_range(u8 *base, size_t count, size_t size, Compare *compare) {
    while (count > 1) {
        swap(base, base + count / 2 * size, size);
        size_t last = 0;
        for (size_t i = 1; i < count; i++) {
            if (compare(base + i * size, base) < 0) swap(base + ++last * size, base + i * size, size);
        }
        swap(base, base + last * size, size);
        sort_range(base, last, size, compare);
        base += (last + 1) * size;
        count -= last + 1;
    }
}

PROGRAM u64 sort(u64 n) {
    u32 *numbers = (u32 *)space;
    u64 random = 42;
    for (u64 i = 0; i < n; i++) numbers[i] = (u32)next_random(&random);
    sort_range((u8 *)numbers, n, 4, compare_numbers);
    u64 result = 0;
    for (u64 i = 0; i < n; i++) result = result * 31 + numbers[i];
    return result;
}

// A binary tree: `n` insertions, and then a walk through all of it.
typedef struct Node {
    struct Node *left, *right;
    u64 key, count;
} Node;

CALLED Node *insert(Node *node, u64 key, Node **free) {
    if (!node) {
        node = (*free)++;
        node->left = node->right = 0;
        node->key = key;
        node->count = 1;
    } else if (key < node->key) {
        node->left = insert(node->left, key, free);
    } else if (key > node->key) {
        node->right = insert(node->right, key, free);
    } else {
        node->count++;
    }
    return node;
}

CALLED u64 walk(const Node *node, u64 depth) {
    if (!node) return depth;
    return walk(node->left, depth + 1) * 3 + walk(node->right, depth + 1) + node->key * node->count;
}

PROGRAM u64 tree(u64 n) {
    Node *free = (Node *)space, *root = 0;
    u64 random = 7;
    for (u64 i = 0; i < n; i++) root = insert(root, next_random(&random) % (4 * n), &free);
    return walk(root, 0);
}

// --- What programs do ------------------------------------------------------------------------

// Counts words in a hash table: `n` insertions of short strings.
typedef struct {
    u32 hash, length;
    const u8 *text;
    u64 count;
} Entry;

CALLED u32 hash_text(const u8 *text, u32 length) {
    u32 hash = 2166136261u;
    for (u32 i = 0; i < length; i++) hash = (hash ^ text[i]) * 16777619;
    return hash;
}

CALLED int is_same(const u8 *a, const u8 *b, u32 length) {
    for (u32 i = 0; i < length; i++) {
        if (a[i] != b[i]) return 0;
    }
    return 1;
}

CALLED Entry *find(Entry *entries, u32 mask, const u8 *text, u32 length) {
    u32 hash = hash_text(text, length);
    for (u32 at = hash & mask;; at = (at + 1) & mask) {
        Entry *entry = &entries[at];
        if (!entry->text) {
            *entry = (Entry){hash, length, text, 0};
            return entry;
        }
        if (entry->hash == hash && entry->length == length && is_same(entry->text, text, length)) return entry;
    }
}

PROGRAM u64 hash(u64 n) {
    const u32 mask = (1 << 15) - 1;
    Entry *entries = (Entry *)space;
    u8 *text = (u8 *)(entries + mask + 1);
    for (u32 i = 0; i <= mask; i++) entries[i].text = 0;
    // Words with 3 to 10 letters.
    u64 random = 99;
    u32 starts[1024], length = 0;
    for (u32 i = 0; i < 1024; i++) {
        starts[i] = length;
        for (u32 left = 3 + next_random(&random) % 8; left; left--) text[length++] = 'a' + next_random(&random) % 26;
        text[length++] = 0;
    }
    for (u64 i = 0; i < n; i++) {
        const u8 *word = text + starts[next_random(&random) % 1024];
        u32 length = 0;
        while (word[length]) length++;
        find(entries, mask, word, length)->count += i;
    }
    u64 result = 0;
    for (u32 i = 0; i <= mask; i++) {
        if (entries[i].text) result = result * 31 + entries[i].count;
    }
    return result;
}

// An interpreter for a small language, with computed goto as in Python, Lua and others. It runs a
// loop with `n` rounds.
enum { PUSH, LOAD, STORE, ADD, SUB, MUL, XOR, SHR, LESS, JUMP_IF, JUMP, END };

CALLED u64 interpret(const u8 *code, u64 *locals) {
    static const void *const targets[] = {&&push, &&load, &&store, &&add, &&sub, &&mul, &&xor, &&shr, &&less, &&jump_if, &&jump, &&end};
    u64 stack[32], *top = stack;
    const u8 *pc = code;
#define NEXT goto *targets[*pc++]
#define BINARY(expression) do { u64 b = *--top, a = top[-1]; top[-1] = (expression); } while (0)
    NEXT;
push:
    *top++ = *pc++;
    NEXT;
load:
    *top++ = locals[*pc++];
    NEXT;
store:
    locals[*pc++] = *--top;
    NEXT;
add:
    BINARY(a + b);
    NEXT;
sub:
    BINARY(a - b);
    NEXT;
mul:
    BINARY(a * b);
    NEXT;
xor:
    BINARY(a ^ b);
    NEXT;
shr:
    BINARY(a >> (b & 63));
    NEXT;
less:
    BINARY(a < b);
    NEXT;
jump_if:
    pc = *--top ? code + *pc : pc + 1;
    NEXT;
jump:
    pc = code + *pc;
    NEXT;
end:
    return top[-1];
}

PROGRAM u64 bytecode(u64 n) {
    // x = 1; i = 0; while (i < n) { x = (x * 31 + i) ^ (x >> 7); i = i + 1; } x
    static const u8 code[] = {
        PUSH, 1, STORE, 0, PUSH, 0, STORE, 1,
        // 8: the loop
        LOAD, 1, LOAD, 2, LESS, JUMP_IF, 18, LOAD, 0, END,
        // 18: its body
        LOAD, 0, PUSH, 31, MUL, LOAD, 1, ADD, LOAD, 0, PUSH, 7, SHR, XOR, STORE, 0,
        LOAD, 1, PUSH, 1, ADD, STORE, 1, JUMP, 8,
    };
    u64 locals[3] = {0, 0, n};
    return interpret(code, locals);
}

// Reads JSON: a switch for each character, and a function that calls itself.
CALLED const u8 *read_value(const u8 *at, u64 *sum) {
    for (;;) {
        switch (*at) {
        case ' ': case '\n': case '\t': case ',': case ':':
            at++;
            continue;
        case '{': case '[': {
            u8 close = *at == '{' ? '}' : ']';
            at++;
            while (*at != close) {
                at = read_value(at, sum);
                while (*at == ' ' || *at == '\n' || *at == ',' || *at == ':') at++;
            }
            *sum = *sum * 3 + 1;
            return at + 1;
        }
        case '"':
            for (at++; *at != '"'; at++) {
                if (*at == '\\') at++;
                *sum += *at;
            }
            return at + 1;
        case '-': case '0': case '1': case '2': case '3': case '4':
        case '5': case '6': case '7': case '8': case '9': {
            int is_negative = *at == '-';
            u64 number = 0;
            if (is_negative) at++;
            for (; *at >= '0' && *at <= '9'; at++) number = number * 10 + (*at - '0');
            *sum = *sum * 5 + (is_negative ? -number : number);
            return at;
        }
        case 't': case 'n':
            *sum += *at;
            return at + 4;
        case 'f':
            *sum += 9;
            return at + 5;
        default:
            return at;
        }
    }
}

PROGRAM u64 json(u64 n) {
    static const char text[] =
        "{\"name\": \"cauldron\", \"ports\": [80, 443, 8080], \"env\": {\"PATH\": \"/usr/bin:/bin\", \"HOME\": \"/root\"},\n"
        " \"mounts\": [{\"from\": \"/data\", \"to\": \"/var/lib\", \"readonly\": false}, {\"from\": \"/tmp\", \"to\": \"/tmp\"}],\n"
        " \"limits\": {\"memory\": 536870912, \"cpus\": 2, \"swap\": -1}, \"tty\": true, \"user\": null, \"args\": [\"sh\", \"-c\", \"echo \\\"hi\\\"\"]}";
    u64 sum = 0;
    for (u64 i = 0; i < n; i++) read_value((const u8 *)text, &sum);
    return sum;
}
