// The guest programs of the speed test. `build.sh` turns them into programs.bin.
#include <arm_neon.h>

typedef unsigned long u64;
typedef unsigned int u32;
typedef unsigned char u8;

static u64 integers(u32 *, u32 *, u64 n);
static u64 memory(u32 *to, u32 *from, u64 n);
static u64 sort(u32 *to, u32 *from, u64 n);
static u64 calls(u32 *, u32 *, u64 n);
static u64 text(u32 *to, u32 *from, u64 n);
static u64 doubles(u32 *, u32 *, u64 n);
static u64 lanes(u32 *to, u32 *from, u64 n);

// The numbers are those in main.rs.
u64 start(u32 *to, u32 *from, u64 n, u64 program) {
  if (program == 0) return integers(to, from, n);
  if (program == 1) return memory(to, from, n);
  if (program == 2) return sort(to, from, n);
  if (program == 3) return calls(to, from, n);
  if (program == 4) return text(to, from, n);
  if (program == 5) return doubles(to, from, n);
  return lanes(to, from, n);
}

// Arithmetic, without memory.
__attribute__((noinline)) static u64 integers(u32 *to, u32 *from, u64 n) {
  u64 x = 88172645463325252ul, sum = 0;
  for (u64 i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    sum += x * i + (x & 255 ? i : 3);
  }
  return sum;
}

// Loads and stores of two sizes in 4 KB. One in three instructions is one.
__attribute__((noinline)) static u64 memory(u32 *to, u32 *from, u64 n) {
  u64 sum = 0;
  for (u64 i = 0; i < n; i++) {
    u32 k = from[i & 1023];
    to[k & 1023] += k;
    sum += ((u8 *)to)[(k >> 5) & 4095] + from[(i * 7) & 1023];
  }
  return sum;
}

// Comparisons, and jumps that are hard to predict.
__attribute__((noinline)) static u64 sort(u32 *to, u32 *from, u64 n) {
  u64 result = 0;
  for (u64 round = 0; round < n; round++) {
    for (int i = 0; i < 1024; i++) to[i] = from[i] ^ (u32)round;
    for (int gap = 512; gap > 0; gap /= 2) {
      for (int i = gap; i < 1024; i++) {
        u32 value = to[i];
        int j = i;
        for (; j >= gap && to[j - gap] > value; j -= gap) to[j] = to[j - gap];
        to[j] = value;
      }
    }
    result += to[round & 1023];
  }
  return result;
}

// Calls, with registers on the stack.
__attribute__((noinline)) static u64 calls(u32 *to, u32 *from, u64 n) {
  return n < 2 ? n : calls(to, from, n - 1) + calls(to, from, n - 2);
}

// What the C library does with text: finds its end, compares and copies it, 16 bytes at a time.
__attribute__((noinline)) static u64 text(u32 *to, u32 *from, u64 n) {
  u8 *a = (u8 *)from, *b = (u8 *)to;
  u64 sum = 0;
  for (u64 round = 0; round < n; round++) {
    u8 *at = a + (round & 15);
    for (;; at += 16) {
      uint8x16_t is_zero = vceqzq_u8(vld1q_u8(at));
      u64 mask = vget_lane_u64(vreinterpret_u64_u8(vshrn_n_u16(vreinterpretq_u16_u8(is_zero), 4)), 0);
      if (mask) { at += __builtin_ctzl(mask) >> 2; break; }
      if (at > a + 256) break;
    }
    for (int i = 0; i < 256; i += 32) {
      uint8x16x2_t pair = {{vld1q_u8(a + i), vld1q_u8(a + i + 16)}};
      vst1q_u8(b + i, pair.val[0]);
      vst1q_u8(b + i + 16, pair.val[1]);
    }
    for (int i = 0; i < 256; i += 16) {
      uint8x16_t same = vceqq_u8(vld1q_u8(a + i), vld1q_u8(b + i));
      if (vminvq_u8(same) == 0) break;
      sum += i;
    }
    sum += at - a;
  }
  return sum;
}

// A planet around the sun, with doubles.
__attribute__((noinline)) static u64 doubles(u32 *to, u32 *from, u64 n) {
  // 0.001. A constant would not be part of the code.
  u64 bits = 0x3F50624DD2F1A9FCul;
  __asm__("" : "+r"(bits));
  double x = 1, y = 0, u = 0, v = 1, step = vreinterpret_f64_u64(vdup_n_u64(bits))[0];
  for (u64 i = 0; i < n; i++) {
    double r2 = x * x + y * y;
    double f = step / (r2 * __builtin_sqrt(r2));
    u -= x * f;
    v -= y * f;
    x += u * step;
    y += v * step;
    if (x > 2.0) x = 2.0;
  }
  return (u64)(x * 1000 + y);
}

// Loops with lanes, as compilers make them.
__attribute__((noinline)) static u64 lanes(u32 *to, u32 *from, u64 n) {
  u64 sum = 0;
  float32x4_t scale = vdupq_n_f32(0.5f);
  for (u64 i = 0; i < n; i++) {
    u32 k = i & 1020;
    uint32x4_t a = vld1q_u32(from + k), b = vld1q_u32(to + k);
    b = vaddq_u32(vmulq_n_u32(a, 31), veorq_u32(b, vshrq_n_u32(a, 7)));
    b = vsliq_n_u32(vshrq_n_u32(b, 13), b, 19);
    vst1q_u32(to + k, b);
    uint16x8_t wide = vaddl_u8(vget_low_u8(vreinterpretq_u8_u32(a)), vget_low_u8(vreinterpretq_u8_u32(b)));
    float32x4_t f = vcvtq_f32_u32(vmovl_u16(vget_low_u16(wide)));
    f = vaddq_f32(vmulq_f32(f, scale), scale);
    sum += vaddvq_u32(vcvtq_u32_f32(f)) + vaddvq_u16(wide);
  }
  return sum;
}
