// More programs for cpu/bench/run.mjs, with floating point numbers and vector registers. The others
// are compiled without them, and show how fast general registers are.
#include <arm_neon.h>
#include <stddef.h>
#include <stdint.h>

#define PROGRAM __attribute__((noinline, used, visibility("default")))
#define CALLED static __attribute__((noinline))

typedef uint8_t u8;
typedef uint32_t u32;
typedef uint64_t u64;

static u64 space[1 << 18];

static u64 next_random(u64 *state) {
    *state = *state * 6364136223846793005u + 1442695040888963407u;
    return *state >> 33;
}

static u64 bits_of(double x) {
    return vget_lane_u64(vreinterpret_u64_f64(vdup_n_f64(x)), 0);
}

// --- One number at a time ---------------------------------------------------------------

// The outer planets around the sun, as in the Computer Language Benchmarks Game.
typedef struct { double x, y, z, vx, vy, vz, mass; } Body;

CALLED void move_bodies(Body *bodies, double step) {
    for (int i = 0; i < 5; i++) {
        Body *a = &bodies[i];
        for (int j = i + 1; j < 5; j++) {
            Body *b = &bodies[j];
            double x = a->x - b->x, y = a->y - b->y, z = a->z - b->z;
            double square = x * x + y * y + z * z;
            double force = step / (square * __builtin_sqrt(square));
            a->vx -= x * b->mass * force, a->vy -= y * b->mass * force, a->vz -= z * b->mass * force;
            b->vx += x * a->mass * force, b->vy += y * a->mass * force, b->vz += z * a->mass * force;
        }
    }
    for (int i = 0; i < 5; i++) {
        Body *a = &bodies[i];
        a->x += step * a->vx, a->y += step * a->vy, a->z += step * a->vz;
    }
}

PROGRAM u64 planets(u64 n) {
    Body *bodies = (Body *)space;
    for (int i = 0; i < 5; i++) {
        double far = i * i * 3.1 + i;
        bodies[i] = (Body){far, far * 0.31 + i, far * 0.07, -0.21 * i, 0.4 / (i + 1), 0.01 * i, i ? 0.02 * i : 39.47};
    }
    for (u64 i = 0; i < n; i++) move_bodies(bodies, 0.01);
    u64 result = 0;
    for (int i = 0; i < 5; i++) result = result * 31 + bits_of(bodies[i].x) + bits_of(bodies[i].vy);
    return result;
}

// Which points belong to the Mandelbrot set, in a square of `n` by `n`.
PROGRAM u64 mandelbrot(u64 n) {
    u64 result = 0;
    for (u64 row = 0; row < n; row++) {
        for (u64 column = 0; column < n; column++) {
            double a = 2.0 * column / n - 1.5, b = 2.0 * row / n - 1.0;
            double x = 0, y = 0, xx = 0, yy = 0;
            int left = 50;
            while (left && xx + yy < 4.0) {
                y = 2 * x * y + b;
                x = xx - yy + a;
                xx = x * x, yy = y * y;
                left--;
            }
            result = result * 3 + left;
        }
    }
    return result;
}

// What JavaScript does with numbers: all are doubles, and many are used as integers.
PROGRAM u64 convert(u64 n) {
    double *numbers = (double *)space;
    for (int i = 0; i < 1024; i++) numbers[i] = (i * 7919 % 1024) * 0.75;
    double sum = 0;
    for (u64 i = 0; i < n; i++) {
        double value = numbers[i & 1023];
        int32_t integer = (int32_t)value;
        if ((double)integer == value) {
            sum += numbers[integer & 1023];
        } else {
            sum -= value * 0.5;
        }
        if (sum > 1e6) sum = __builtin_floor(sum / 3);
    }
    return bits_of(sum);
}

// --- Vectors ------------------------------------------------------------------------------------

// Multiplies matrices of `n` by `n` singles. The compiler uses all four lanes.
PROGRAM u64 singles(u64 n) {
    float *a = (float *)space, *b = a + n * n, *c = b + n * n;
    for (u64 i = 0; i < n * n; i++) a[i] = i * 0.37f, b[i] = i * 0.11f - 3, c[i] = 0;
    for (u64 i = 0; i < n; i++) {
        for (u64 k = 0; k < n; k++) {
            float factor = a[i * n + k];
            for (u64 j = 0; j < n; j++) c[i * n + j] = __builtin_fmaf(factor, b[k * n + j], c[i * n + j]);
        }
    }
    u64 result = 0;
    for (u64 i = 0; i < n * n; i++) result = result * 31 + (u64)(int64_t)c[i];
    return result;
}

// What the C library does with text: finds its end, looks for a letter, compares and copies.
CALLED u64 find(const u8 *text, u8 letter) {
    uint8x16_t wanted = vdupq_n_u8(letter);
    for (const u8 *at = text;; at += 16) {
        uint8x16_t block = vld1q_u8(at);
        uint8x16_t found = vorrq_u8(vceqzq_u8(block), vceqq_u8(block, wanted));
        u64 mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(found), 4)), 0);
        if (mask) return at - text + (__builtin_ctzll(mask) >> 2);
    }
}

CALLED u64 length_of(const u8 *text) {
    for (const u8 *at = text;; at += 16) {
        uint8x16_t block = vld1q_u8(at);
        if (vminvq_u8(block) == 0) {
            while (*at) at++;
            return at - text;
        }
    }
}

CALLED void copy_text(u8 *to, const u8 *from, u64 length) {
    for (; length >= 32; length -= 32, to += 32, from += 32) vst1q_u8_x2(to, vld1q_u8_x2(from));
    while (length--) *to++ = *from++;
}

CALLED int is_same(const u8 *a, const u8 *b, u64 length) {
    for (; length >= 16; length -= 16, a += 16, b += 16) {
        uint64x2_t differs = vreinterpretq_u64_u8(veorq_u8(vld1q_u8(a), vld1q_u8(b)));
        if (vgetq_lane_u64(vpaddq_u64(differs, differs), 0)) return 0;
    }
    while (length--) if (*a++ != *b++) return 0;
    return 1;
}

PROGRAM u64 text(u64 n) {
    u8 *from = (u8 *)space, *to = from + (1 << 20);
    u64 random = 1, result = 0;
    for (int i = 0; i < 1 << 16; i++) from[i] = i % 97 == 96 ? 0 : 'a' + next_random(&random) % 20;
    for (u64 i = 0; i < n; i++) {
        const u8 *line = from + next_random(&random) % (1 << 15);
        u64 length = length_of(line);
        copy_text(to, line, length + 1);
        result = result * 31 + find(to, 'e') + is_same(to, line, length) + length;
    }
    return result;
}

// Mixes two pictures with `n` rows of 1,024 pixels, 8 bits for each color.
PROGRAM u64 pixels(u64 n) {
    u8 *a = (u8 *)space, *b = a + 4096, *to = b + 4096;
    for (int i = 0; i < 4096; i++) a[i] = i * 7, b[i] = i * 13 + 5;
    for (u64 row = 0; row < n; row++) {
        uint8x8_t much = vdup_n_u8(row & 255), little = vdup_n_u8(255 - (row & 255));
        for (int i = 0; i < 4096; i += 32) {
            uint8x8x4_t x = vld4_u8(a + i), y = vld4_u8(b + i);
            for (int color = 0; color < 3; color++) {
                uint16x8_t sum = vmlal_u8(vmull_u8(x.val[color], much), y.val[color], little);
                x.val[color] = vqrshrn_n_u16(sum, 8);
            }
            vst4_u8(to + i, x);
        }
        a[row & 4095] ^= to[(row * 31) & 4095];
    }
    u64 result = 0;
    for (int i = 0; i < 4096; i++) result = result * 31 + to[i];
    return result;
}
