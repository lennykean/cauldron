// What compilers make of ordinary code: integers, branches, tables of jumps, recursion,
// function pointers, strings. If one of these fails, look at the CPU, not at the kernel.
#include "test.h"
#include <alloca.h>
#include <strings.h>

// A generator of numbers, so that the compiler cannot compute the results.
static uint64_t state = 88172645463325252ULL;

static uint64_t next(void) {
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    return state;
}

static void seed(void) {
    state = 88172645463325252ULL;
}

static uint64_t mix(uint64_t hash, uint64_t value) {
    return (hash ^ value) * 0x100000001b3ULL;
}

static const uint64_t special[] = {
    0, 1, 2, 3, 7, 0x7f, 0x80, 0xff, 0x100, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff,
    0x100000000, 0x7fffffffffffffff, 0x8000000000000000, 0xfffffffffffffffe, 0xffffffffffffffff,
};

#define ARITHMETIC(type, wide) \
    static uint64_t __attribute__((noinline)) arithmetic_##type(type a, type b) { \
        uint64_t hash = 14695981039346656037ULL; \
        hash = mix(hash, (type)((wide)a + (wide)b)); \
        hash = mix(hash, (type)((wide)a - (wide)b)); \
        hash = mix(hash, (type)((wide)a * (wide)b)); \
        if (b != 0 && !(b == (type)-1 && (type)-1 < 0)) { \
            hash = mix(hash, (type)(a / b)); \
            hash = mix(hash, (type)(a % b)); \
        } \
        hash = mix(hash, a < b); \
        hash = mix(hash, a <= b); \
        hash = mix(hash, (type)(a >> (b & (sizeof(type) * 8 - 1)))); \
        hash = mix(hash, (type)((wide)a << (b & (sizeof(type) * 8 - 1)))); \
        type out; \
        hash = mix(hash, __builtin_add_overflow(a, b, &out)); \
        hash = mix(hash, __builtin_sub_overflow(a, b, &out)); \
        hash = mix(hash, __builtin_mul_overflow(a, b, &out)); \
        hash = mix(hash, (type)out); \
        return hash; \
    }

ARITHMETIC(int8_t, uint64_t)
ARITHMETIC(uint8_t, uint64_t)
ARITHMETIC(int16_t, uint64_t)
ARITHMETIC(uint16_t, uint64_t)
ARITHMETIC(int32_t, uint64_t)
ARITHMETIC(uint32_t, uint64_t)
ARITHMETIC(int64_t, uint64_t)
ARITHMETIC(uint64_t, uint64_t)

#define RUN_ARITHMETIC(type) do { \
        uint64_t hash = 0; \
        for (int i = 0; i < COUNT(special); i++) \
            for (int j = 0; j < COUNT(special); j++) \
                hash = mix(hash, arithmetic_##type((type)special[i], (type)special[j])); \
        seed(); \
        for (int i = 0; i < 20000; i++) { \
            type a = (type)next(), b = (type)next(); \
            hash = mix(hash, arithmetic_##type(a, b)); \
        } \
        say("%s %016" PRIx64, #type, hash); \
    } while (0)

TEST(arithmetic) {
    RUN_ARITHMETIC(int8_t);
    RUN_ARITHMETIC(uint8_t);
    RUN_ARITHMETIC(int16_t);
    RUN_ARITHMETIC(uint16_t);
    RUN_ARITHMETIC(int32_t);
    RUN_ARITHMETIC(uint32_t);
    RUN_ARITHMETIC(int64_t);
    RUN_ARITHMETIC(uint64_t);
}

static __attribute__((noinline)) unsigned __int128 divide(unsigned __int128 a, unsigned __int128 b) {
    return a / b;
}

TEST(wide_numbers) {
    seed();
    uint64_t hash = 0;
    for (int i = 0; i < 5000; i++) {
        unsigned __int128 a = (unsigned __int128)next() << 64 | next();
        unsigned __int128 b = (unsigned __int128)(next() >> (i % 64)) << 64 | next();
        __int128 c = (__int128)a;
        unsigned __int128 sum = a + b, product = a * b, quotient = divide(a, b), rest = a % (b | 1);
        hash = mix(hash, (uint64_t)sum), hash = mix(hash, (uint64_t)(sum >> 64));
        hash = mix(hash, (uint64_t)product), hash = mix(hash, (uint64_t)(product >> 64));
        hash = mix(hash, (uint64_t)quotient), hash = mix(hash, (uint64_t)(quotient >> 64));
        hash = mix(hash, (uint64_t)rest), hash = mix(hash, (uint64_t)(rest >> 64));
        hash = mix(hash, (uint64_t)(c >> (i % 128))), hash = mix(hash, (uint64_t)((a << (i % 128)) >> 64));
    }
    say("%016" PRIx64, hash);
    // The high half of a product of 64-bit numbers.
    uint64_t a = 0xfedcba9876543210, b = 0x0123456789abcdef;
    say("%016" PRIx64 " %016" PRIx64, (uint64_t)(((unsigned __int128)a * b) >> 64),
        (uint64_t)(((__int128)(int64_t)a * (int64_t)b) >> 64));
}

TEST(bits) {
    seed();
    uint64_t hash = 0;
    for (int i = 0; i < 20000; i++) {
        uint64_t a = next() >> (i % 63);
        uint32_t w = (uint32_t)a | 1;
        a |= 1;
        hash = mix(hash, __builtin_clzll(a) * 1000000 + __builtin_ctzll(a) * 1000 + __builtin_popcountll(a));
        hash = mix(hash, __builtin_clz(w) * 1000000 + __builtin_ctz(w) * 1000 + __builtin_popcount(w));
        hash = mix(hash, __builtin_bswap64(a)), hash = mix(hash, __builtin_bswap32(w)), hash = mix(hash, __builtin_bswap16((uint16_t)w));
        int by = i % 64;
        hash = mix(hash, a << by | a >> ((64 - by) & 63));
        hash = mix(hash, w << (by & 31) | w >> ((32 - by) & 31));
        hash = mix(hash, (a >> 7) & 0x1fff), hash = mix(hash, (uint64_t)((int64_t)(a << 13) >> 44));
        hash = mix(hash, __builtin_parityll(a)), hash = mix(hash, __builtin_ffsll((long long)(a << (i % 20))));
    }
    say("%016" PRIx64, hash);
}

static __attribute__((noinline)) int fibonacci(int n) {
    return n < 2 ? n : fibonacci(n - 1) + fibonacci(n - 2);
}

static __attribute__((noinline)) unsigned ackermann(unsigned m, unsigned n) {
    if (m == 0) return n + 1;
    if (n == 0) return ackermann(m - 1, 1);
    return ackermann(m - 1, ackermann(m, n - 1));
}

TEST(recursion) {
    say("fibonacci(27) = %d", fibonacci(27));
    say("ackermann(2, 500) = %u", ackermann(2, 500));
}

enum { PUSH, ADD, MULTIPLY, XOR, LOAD, STORE, LESS, JUMP_IF, JUMP, SHIFT, STOP };

// A small interpreter, as in many languages: a loop with a table of jumps.
static __attribute__((noinline)) uint64_t interpret(const int *code, long *steps) {
    uint64_t stack[16], variables[4] = {0};
    int top = 0;
    for (const int *at = code;; (*steps)++) {
        switch (*at++) {
            case PUSH: stack[top++] = (uint64_t)*at++; break;
            case ADD: top--; stack[top - 1] += stack[top]; break;
            case MULTIPLY: top--; stack[top - 1] *= stack[top]; break;
            case XOR: top--; stack[top - 1] ^= stack[top]; break;
            case LOAD: stack[top++] = variables[*at++]; break;
            case STORE: variables[*at++] = stack[--top]; break;
            case LESS: top--; stack[top - 1] = stack[top - 1] < stack[top]; break;
            case JUMP_IF: { int to = *at++; if (stack[--top]) at = code + to; break; }
            case JUMP: at = code + *at; break;
            case SHIFT: stack[top - 1] >>= *at++; break;
            case STOP: return variables[1];
        }
    }
}

TEST(interpreter) {
    static const int code[] = {
        PUSH, 1, STORE, 1,
        /* 4 */ LOAD, 1, PUSH, 31, MULTIPLY, LOAD, 0, ADD, LOAD, 1, SHIFT, 11, XOR, STORE, 1,
        LOAD, 0, PUSH, 1, ADD, STORE, 0,
        LOAD, 0, PUSH, 300000, LESS, JUMP_IF, 4, STOP,
    };
    long steps = 0;
    uint64_t value = interpret(code, &steps);
    say("%016" PRIx64 " after %ld steps", value, steps);
}

static int by_value(const void *a, const void *b) {
    uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
    return x < y ? -1 : x > y;
}

TEST(sorting) {
    enum { N = 100000 };
    uint32_t *numbers = malloc(N * sizeof *numbers);
    seed();
    for (int i = 0; i < N; i++) numbers[i] = (uint32_t)next();
    qsort(numbers, N, sizeof *numbers, by_value);
    uint64_t hash = 0;
    int wrong = 0;
    for (int i = 0; i < N; i++) hash = mix(hash, numbers[i]), wrong += i && numbers[i - 1] > numbers[i];
    say("%d wrong, %016" PRIx64, wrong, hash);
    uint32_t key = numbers[N / 3];
    uint32_t *found = bsearch(&key, numbers, N, sizeof *numbers, by_value);
    say("found %d", found && *found == key);
    free(numbers);
}

static uint32_t rotate(uint32_t x, int n) {
    return x >> n | x << (32 - n);
}

static void sha256(const uint8_t *data, size_t length, uint32_t h[8]) {
    static uint32_t k[64];
    static const uint8_t primes[] = {2, 3, 5, 7, 11, 13, 17, 19};
    // The constants are the first bits of roots of prime numbers, so this also needs exact doubles.
    if (!k[0]) {
        int count = 0;
        for (int n = 2; count < 64; n++) {
            bool prime = true;
            for (int d = 2; d * d <= n; d++) prime &= n % d != 0;
            if (!prime) continue;
            // The third root, found bit by bit: x^3 <= n * 2^96 with x < 2^35.
            unsigned __int128 x = 0;
            for (int bit = 34; bit >= 0; bit--) {
                unsigned __int128 y = x | (unsigned __int128)1 << bit;
                if (y * y * y <= (unsigned __int128)n << 96) x = y;
            }
            k[count++] = (uint32_t)x;
        }
    }
    for (int i = 0; i < 8; i++) {
        unsigned __int128 x = 0;
        for (int bit = 35; bit >= 0; bit--) {
            unsigned __int128 y = x | (unsigned __int128)1 << bit;
            if (y * y <= (unsigned __int128)primes[i] << 64) x = y;
        }
        h[i] = (uint32_t)x;
    }
    uint8_t last[128] = {0};
    size_t whole = length / 64 * 64, rest = length - whole, blocks = whole / 64 + (rest < 56 ? 1 : 2);
    memcpy(last, data + whole, rest);
    last[rest] = 0x80;
    for (int i = 0; i < 8; i++) last[(rest < 56 ? 64 : 128) - 1 - i] = (uint8_t)(length * 8 >> (8 * i));
    for (size_t block = 0; block < blocks; block++) {
        const uint8_t *from = block * 64 < whole ? data + block * 64 : last + (block * 64 - whole);
        uint32_t w[64], s[8];
        for (int i = 0; i < 16; i++) w[i] = (uint32_t)from[i * 4] << 24 | from[i * 4 + 1] << 16 | from[i * 4 + 2] << 8 | from[i * 4 + 3];
        for (int i = 16; i < 64; i++) {
            uint32_t a = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ w[i - 15] >> 3;
            uint32_t b = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ w[i - 2] >> 10;
            w[i] = w[i - 16] + a + w[i - 7] + b;
        }
        memcpy(s, h, sizeof s);
        for (int i = 0; i < 64; i++) {
            uint32_t one = rotate(s[4], 6) ^ rotate(s[4], 11) ^ rotate(s[4], 25), choice = (s[4] & s[5]) ^ (~s[4] & s[6]);
            uint32_t t1 = s[7] + one + choice + k[i] + w[i];
            uint32_t zero = rotate(s[0], 2) ^ rotate(s[0], 13) ^ rotate(s[0], 22), most = (s[0] & s[1]) ^ (s[0] & s[2]) ^ (s[1] & s[2]);
            memmove(s + 1, s, 28);
            s[4] += t1;
            s[0] = t1 + zero + most;
        }
        for (int i = 0; i < 8; i++) h[i] += s[i];
    }
}

static void say_sha256(const char *what, const void *data, size_t length) {
    uint32_t h[8];
    sha256(data, length, h);
    say("%s %08x%08x%08x%08x%08x%08x%08x%08x", what, h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
}

TEST(sha256) {
    say_sha256("empty", "", 0);
    say_sha256("abc", "abc", 3);
    enum { SIZE = 1 << 20 };
    uint8_t *data = malloc(SIZE);
    for (int i = 0; i < SIZE; i++) data[i] = (uint8_t)(i * 7 + (i >> 8));
    say_sha256("1 MB", data, SIZE);
    free(data);
}

typedef struct { char name[14]; short number; double weight; char *next; } Record;

static __attribute__((noinline)) Record by_copy(Record record, int by) {
    record.number += (short)by;
    record.weight *= by;
    record.name[0]++;
    return record;
}

static __attribute__((noinline)) long many(int a, long b, int8_t c, short d, unsigned e, long f, int g, int h, int i, int8_t j, long k, ...) {
    va_list list;
    va_start(list, k);
    long sum = a + b * 2 + c * 3 + d * 4 + e * 5L + f * 6 + g * 7 + h * 8 + i * 9 + j * 10 + k * 11;
    sum += va_arg(list, int);
    sum += (long)(va_arg(list, double) * 100);
    sum += va_arg(list, long);
    const char *text = va_arg(list, const char *);
    sum += (long)strlen(text);
    for (int n = 0; n < 9; n++) sum += (long)va_arg(list, double) * n;
    va_end(list);
    return sum;
}

TEST(calling) {
    Record record = {"record", 40, 1.5, NULL};
    for (int i = 1; i < 4; i++) record = by_copy(record, i);
    say("%s %d %g", record.name, record.number, record.weight);
    long sum = many(1, -2, 3, -4, 5, -6, 7, -8, 9, -10, 11, 12, 13.25, 14L, "fifteen", 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0);
    say("many arguments: %ld", sum);
    static int (*const functions[])(int) = {abs, fibonacci};
    int total = 0;
    for (int i = 0; i < 40; i++) total += functions[i % 2](i % 2 ? i / 3 : -i);
    say("function pointers: %d", total);
}

TEST(memory_functions) {
    // All combinations of small sizes and alignments, and some large ones.
    static uint8_t from[9000], to[9000], wanted[9000];
    seed();
    int wrong = 0;
    static const int sizes[] = {0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 15, 16, 17, 23, 31, 32, 33, 47, 48, 63, 64, 65, 95, 96, 97,
        127, 128, 129, 191, 255, 256, 257, 500, 1023, 1024, 1025, 4095, 4096, 4097, 8000};
    for (int s = 0; s < COUNT(sizes); s++) {
        int size = sizes[s];
        for (int a = 0; a < 17; a += size > 1000 ? 5 : 1) {
            for (int b = 0; b < 17; b += size > 1000 ? 7 : 1) {
                for (int i = 0; i < size + 40; i++) from[i] = (uint8_t)(i * 31 + size + a), to[i] = wanted[i] = 0xee;
                for (int i = 0; i < size; i++) wanted[b + i] = from[a + i];
                memcpy(to + b, from + a, size);
                wrong += memcmp(to, wanted, size + 40) != 0;
                memset(to + b, a, size);
                for (int i = 0; i < size; i++) wrong += to[b + i] != a;
                wrong += to[b + size] != 0xee;
                // Overlapping, in both directions.
                for (int i = 0; i < size + 40; i++) to[i] = (uint8_t)(i * 13 + i / 256);
                memcpy(wanted, to, size + 40);
                for (int i = size - 1; i >= 0; i--) wanted[b + i] = (uint8_t)((a + i) * 13 + (a + i) / 256);
                memmove(to + b, to + a, size);
                wrong += memcmp(to, wanted, size + 40) != 0;
            }
        }
    }
    say("%d wrong", wrong);
}

TEST(string_functions) {
    static char text[600];
    int wrong = 0;
    for (int start = 0; start < 33; start++) {
        for (int length = 0; length < 200; length += 1 + length / 40) {
            memset(text, 'x', sizeof text);
            for (int i = 0; i < length; i++) text[start + i] = (char)('a' + i % 20);
            text[start + length] = 0;
            wrong += strlen(text + start) != (size_t)length;
            wrong += strnlen(text + start, 50) != (size_t)(length < 50 ? length : 50);
            wrong += strchr(text + start, 'z') != NULL;
            wrong += strchr(text + start, 0) != text + start + length;
            wrong += memchr(text + start, 'x', length + 50) != text + start + length + 1;
            if (length > 25) wrong += strchr(text + start, 't') != text + start + 19;
            if (length > 25) wrong += strrchr(text + start, 'a') != text + start + (length - 1) / 20 * 20;
            char other[600];
            strcpy(other, text + start);
            wrong += strcmp(other, text + start) != 0;
            if (length) other[length - 1]++, wrong += strcmp(other, text + start) <= 0, wrong += strncmp(other, text + start, length - 1) != 0;
            if (length) wrong += memcmp(other, text + start, length) <= 0;
        }
    }
    say("%d wrong", wrong);
    say("%s", strstr("a needle in a haystack of needles", "needles"));
    say("%zu %zu %s", strspn("112358x", "0123456789"), strcspn("hello, world", ", "), strpbrk("key=value", "=:"));
    char list[] = "one,two;;three";
    for (char *at, *part = strtok_r(list, ",;", &at); part; part = strtok_r(NULL, ",;", &at)) say("<%s>", part);
    say("%d %d", strcasecmp("HeLLo", "hEllO"), strncasecmp("abcX", "ABCy", 3));
}

TEST(numbers_as_text) {
    say("%d %i %u %x %X %o %c %%", INT_MIN, INT_MAX, UINT_MAX, 0xbeef, 0xbeef, 0777, 'c');
    say("%ld %lu %lld %hhd %hd %zu %jd %td", LONG_MIN, ULONG_MAX, LLONG_MAX, 300, 70000, (size_t)-1, (intmax_t)-5, (ptrdiff_t)-6);
    say("[%8d] [%-8d] [%08d] [%+d] [% d] [%#x] [%#o] [%.3d] [%*d] [%-*d]", 42, 42, 42, 42, 42, 42, 42, 5, 6, 42, 6, 42);
    say("[%s] [%10s] [%-10s] [%.3s] [%10.3s]", "text", "text", "text", "text", "text");
    say("%ld %ld %ld %lu", strtol("  -0x1fz", NULL, 0), strtol("0755", NULL, 0), strtol("zz", NULL, 36), strtoul("-1", NULL, 10));
    errno = 0;
    long big = strtol("99999999999999999999", NULL, 10);
    say("%ld %s", big, error_name(errno));
    int a, b, n = sscanf("12 abc 0x1F rest", "%d %*s %x", &a, &b);
    say("%d: %d %d", n, a, b);
}

TEST(long_jump) {
    static jmp_buf place;
    static volatile int rounds;
    rounds = 0;
    int value = setjmp(place);
    if (value < 5) {
        rounds++;
        longjmp(place, value + 1);
    }
    say("came back %d times", rounds);
}

static __attribute__((noinline)) int with_array(int n) {
    int sum = 0;
    int array[n];
    int8_t *more = alloca(n * 3);
    for (int i = 0; i < n; i++) array[i] = i, more[i * 3] = (int8_t)i;
    for (int i = 0; i < n; i++) sum += array[i] + more[i * 3];
    return n > 10 ? sum + with_array(n / 2) : sum;
}

TEST(arrays_on_the_stack) {
    say("%d", with_array(1000));
}
