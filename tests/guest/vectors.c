// Vector instructions: what compilers make of loops, and the instructions that libraries
// use directly for text, hashes and encryption.
// flags: -ffp-contract=off
#include "test.h"
#include <sys/auxv.h>
#if defined __aarch64__
#include <arm_neon.h>
#else
#include <immintrin.h>
#endif

typedef int8_t B __attribute__((vector_size(16)));
typedef uint8_t UB __attribute__((vector_size(16)));
typedef int16_t H __attribute__((vector_size(16)));
typedef uint16_t UH __attribute__((vector_size(16)));
typedef int32_t S __attribute__((vector_size(16)));
typedef uint32_t US __attribute__((vector_size(16)));
typedef int64_t D __attribute__((vector_size(16)));
typedef uint64_t UD __attribute__((vector_size(16)));
typedef float FS __attribute__((vector_size(16)));
typedef double FD __attribute__((vector_size(16)));

static uint64_t state;

static uint64_t next(void) {
    state = state * 6364136223846793005ULL + 1442695040888963407ULL;
    return state ^ state >> 29;
}

static uint64_t mix(uint64_t hash, const void *data, size_t length) {
    const uint8_t *bytes = data;
    for (size_t i = 0; i < length; i++) hash = (hash ^ bytes[i]) * 0x100000001b3ULL;
    return hash;
}

#define ADD_TO(hash, vector) do { __typeof__(vector) value = (vector); hash = mix(hash, &value, sizeof value); } while (0)

// The operations that all types of whole numbers have.
#define WHOLE(type, element) \
    static __attribute__((noinline)) uint64_t whole_##type(uint64_t hash, type a, type b) { \
        ADD_TO(hash, a + b); ADD_TO(hash, a - b); ADD_TO(hash, a * b); \
        ADD_TO(hash, a & b); ADD_TO(hash, a | b); ADD_TO(hash, a ^ b); ADD_TO(hash, ~a); ADD_TO(hash, -a); \
        ADD_TO(hash, a == b); ADD_TO(hash, a > b); ADD_TO(hash, a >= b); \
        __typeof__(a > b) more = a > b; \
        ADD_TO(hash, ((__typeof__(more))a & more) | ((__typeof__(more))b & ~more)); \
        ADD_TO(hash, ((__typeof__(more))b & more) | ((__typeof__(more))a & ~more)); \
        ADD_TO(hash, a >> 3); ADD_TO(hash, a << 5); \
        ADD_TO(hash, a << (b & (element)(sizeof(element) * 8 - 1))); \
        ADD_TO(hash, a >> (b & (element)(sizeof(element) * 8 - 1))); \
        return hash; \
    }

WHOLE(B, int8_t) WHOLE(UB, uint8_t) WHOLE(H, int16_t) WHOLE(UH, uint16_t)
WHOLE(S, int32_t) WHOLE(US, uint32_t) WHOLE(D, int64_t) WHOLE(UD, uint64_t)

#define RUN(function, type) do { \
        uint64_t hash = 14695981039346656037ULL; \
        state = 42; \
        for (int i = 0; i < 2000; i++) { \
            uint64_t from[4] = {next(), next(), next(), next()}; \
            if (i % 5 == 0) from[2] = from[0]; \
            type a, b; \
            memcpy(&a, from, 16), memcpy(&b, from + 2, 16); \
            hash = function(hash, a, b); \
        } \
        say("%s %016" PRIx64, #type, hash); \
    } while (0)

TEST(whole_numbers) {
    RUN(whole_B, B); RUN(whole_UB, UB); RUN(whole_H, H); RUN(whole_UH, UH);
    RUN(whole_S, S); RUN(whole_US, US); RUN(whole_D, D); RUN(whole_UD, UD);
}

static __attribute__((noinline)) uint64_t shuffles(uint64_t hash, UB a, UB b) {
    ADD_TO(hash, __builtin_shufflevector(a, b, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23));
    ADD_TO(hash, __builtin_shufflevector(a, b, 8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31));
    ADD_TO(hash, __builtin_shufflevector(a, b, 0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30));
    ADD_TO(hash, __builtin_shufflevector(a, b, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20));
    ADD_TO(hash, __builtin_shufflevector(a, a, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0));
    ADD_TO(hash, __builtin_shufflevector(a, a, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3));
    ADD_TO(hash, __builtin_shufflevector((S)a, (S)b, 0, 4, 1, 5));
    ADD_TO(hash, __builtin_shufflevector((S)a, (S)a, 2, 3, 0, 1));
    ADD_TO(hash, __builtin_shufflevector((D)a, (D)b, 1, 2));
    ADD_TO(hash, __builtin_shuffle(a, b & 15));
    return hash;
}

TEST(moving_elements) {
    RUN(shuffles, UB);
    S four = {1, 2, 3, 4};
    four[2] = 77;
    say("%d %d %d %d", four[0], four[1], four[2], four[3]);
}

TEST(floats) {
    volatile FS a = {1.5f, -2.25f, 1e20f, 0.1f}, b = {3, 0.5f, 1e20f, 0.3f};
    FS sum = a + b, difference = a - b, product = a * b, quotient = a / b;
    S less = a < b, equal = a == b;
    for (int i = 0; i < 4; i++) {
        say("%.9g %.9g %.9g %.9g %d %d", (double)sum[i], (double)difference[i], (double)product[i], (double)quotient[i], less[i], equal[i]);
    }
    volatile FD c = {1.0 / 3, -1e300}, d = {7, 1e10};
    FD many = c * d + c / d - d;
    say("%.17g %.17g", many[0], many[1]);
}

TEST(converting) {
    volatile S whole = {-1, 0x7fffffff, 1000, 0};
    FS floats = __builtin_convertvector(whole, FS);
    volatile FS some = {-1.9f, 1.9f, 1e6f, -0.0f};
    S back = __builtin_convertvector(some, S);
    for (int i = 0; i < 4; i++) say("%.9g %d", (double)floats[i], back[i]);
    typedef int32_t Half __attribute__((vector_size(8)));
    typedef float HalfFloat __attribute__((vector_size(8)));
    volatile Half two = {-5, 123456789};
    FD doubles = __builtin_convertvector(two, FD);
    HalfFloat narrow = __builtin_convertvector(doubles, HalfFloat);
    say("%.17g %.17g %.9g %.9g", doubles[0], doubles[1], (double)narrow[0], (double)narrow[1]);
}

// Loops that compilers turn into vector instructions.
static __attribute__((noinline)) int sum_bytes(const uint8_t *data, int length) {
    int sum = 0;
    for (int i = 0; i < length; i++) sum += data[i];
    return sum;
}

static __attribute__((noinline)) long dot(const int16_t *a, const int16_t *b, int length) {
    long sum = 0;
    for (int i = 0; i < length; i++) sum += a[i] * b[i];
    return sum;
}

static __attribute__((noinline)) void blend(uint8_t *to, const uint8_t *a, const uint8_t *b, int length) {
    for (int i = 0; i < length; i++) to[i] = (uint8_t)((a[i] * 3 + b[i] * 5 + 4) >> 3);
}

static __attribute__((noinline)) int largest(const int *data, int length) {
    int most = data[0];
    for (int i = 1; i < length; i++) most = data[i] > most ? data[i] : most;
    return most;
}

static __attribute__((noinline)) void gray(uint8_t *to, const uint8_t *rgb, int pixels) {
    for (int i = 0; i < pixels; i++) to[i] = (uint8_t)((rgb[i * 3] * 77 + rgb[i * 3 + 1] * 150 + rgb[i * 3 + 2] * 29) >> 8);
}

static __attribute__((noinline)) int count_lines(const char *text, int length) {
    int count = 0;
    for (int i = 0; i < length; i++) count += text[i] == '\n';
    return count;
}

TEST(loops) {
    static uint8_t a[3001], b[3001], c[3001];
    static int numbers[1000];
    state = 7;
    for (int i = 0; i < COUNT(a); i++) a[i] = (uint8_t)next(), b[i] = (uint8_t)next();
    for (int i = 0; i < COUNT(numbers); i++) numbers[i] = (int)next();
    uint64_t hash = 0;
    for (int length = 0; length < 200; length++) {
        int start = length % 13;
        hash = hash * 31 + (uint64_t)sum_bytes(a + start, length);
        hash = hash * 31 + (uint64_t)dot((int16_t *)(a + start * 2), (int16_t *)(b + 4), length);
        blend(c, a + start, b, length);
        hash = mix(hash, c, length);
        hash = hash * 31 + (uint64_t)largest(numbers + start, length + 1);
        gray(c, a + start, length);
        hash = mix(hash, c, length);
        hash = hash * 31 + (uint64_t)count_lines((char *)a + start, length * 10);
    }
    say("%016" PRIx64, hash);
}

static void say_bytes(const char *what, const void *data) {
    const uint8_t *bytes = data;
    char text[40] = "";
    for (int i = 0; i < 16; i++) snprintf(text + i * 2, 3, "%02x", bytes[i]);
    say("%s %s", what, text);
}

#define SAY(what, vector) do { __typeof__(vector) shown = (vector); say_bytes(what, &shown); } while (0)

#if defined __aarch64__
static uint8x16_t load(const char *text) {
    return vld1q_u8((const uint8_t *)text);
}

TEST(special_instructions) {
    uint8x16_t a = load("The quick brown "), b = load("fox jumps over t");
    // How strlen and memchr find a byte.
    uint8x8_t narrow = vshrn_n_u16(vreinterpretq_u16_u8(vceqq_u8(a, vdupq_n_u8('q'))), 4);
    say("narrow %016" PRIx64, vget_lane_u64(vreinterpret_u64_u8(narrow), 0));
    say("across %u %u %u %u", vmaxvq_u8(a), vminvq_u8(a), vaddvq_u8(a), vaddlvq_u8(a));
    uint8x16x2_t two = {{a, b}};
    SAY("table 1", vqtbl1q_u8(a, vandq_u8(b, vdupq_n_u8(31))));
    SAY("table 2", vqtbl2q_u8(two, vandq_u8(b, vdupq_n_u8(47))));
    SAY("extend with", vqtbx1q_u8(b, a, vandq_u8(b, vdupq_n_u8(31))));
    SAY("saturate", vqaddq_u8(a, b));
    SAY("saturate minus", vqsubq_u8(a, b));
    SAY("average", vrhaddq_u8(a, b));
    SAY("absolute difference", vabdq_u8(a, b));
    SAY("reverse", vrev64q_u8(a));
    SAY("count bits", vcntq_u8(a));
    SAY("select", vbslq_u8(vcgtq_u8(a, b), a, b));
    SAY("insert shifted", vsliq_n_u8(a, b, 3));
    uint16x8_t wide = vmull_u8(vget_low_u8(a), vget_high_u8(b));
    say_bytes("wide product", &wide);
    wide = vmlal_high_u8(wide, a, b);
    say_bytes("wide sum", &wide);
    SAY("pairs", vpaddq_u8(a, b));
    SAY("narrow saturated", vcombine_u8(vqmovn_u16(vshrq_n_u16(wide, 7)), vqrshrn_n_u16(wide, 8)));
    uint8x16x3_t three = vld3q_u8((const uint8_t *)"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    say_bytes("every third", &three.val[1]);
    uint8_t out[32];
    vst2q_u8(out, two);
    say_bytes("woven", out);
}

#pragma GCC push_options
#pragma GCC target("arch=armv8-a+crypto+crc")
// A CPU may leave these out. Then the libraries do it in another way, which is slower.
static bool cannot(unsigned long feature) {
    if (getauxval(AT_HWCAP) & feature) return false;
    say("this CPU cannot do it");
    return true;
}

TEST(aes) {
    if (cannot(HWCAP_AES)) return;
    uint8x16_t a = load("The quick brown "), b = load("fox jumps over t");
    SAY("aese", vaeseq_u8(a, b));
    SAY("aesd", vaesdq_u8(a, b));
    SAY("aesmc", vaesmcq_u8(a));
    SAY("aesimc", vaesimcq_u8(a));
}

TEST(pmull) {
    if (cannot(HWCAP_PMULL)) return;
    poly128_t product = vmull_p64(0x123456789abcdef1, 0xfedcba9876543211);
    say_bytes("pmull", &product);
}

TEST(sha256) {
    if (cannot(HWCAP_SHA2)) return;
    uint32x4_t x = vreinterpretq_u32_u8(load("The quick brown ")), y = vreinterpretq_u32_u8(load("fox jumps over t"));
    uint32x4_t z = vdupq_n_u32(0x12345678);
    SAY("sha256h", vsha256hq_u32(x, y, z));
    SAY("sha256h2", vsha256h2q_u32(x, y, z));
    SAY("sha256su0", vsha256su0q_u32(x, y));
    SAY("sha256su1", vsha256su1q_u32(x, y, z));
}

TEST(sha1) {
    if (cannot(HWCAP_SHA1)) return;
    uint32x4_t x = vreinterpretq_u32_u8(load("The quick brown ")), y = vreinterpretq_u32_u8(load("fox jumps over t"));
    SAY("sha1c", vsha1cq_u32(x, 5, y));
    SAY("sha1p", vsha1pq_u32(x, 5, y));
    SAY("sha1su0", vsha1su0q_u32(x, y, x));
    say("sha1h %08x", vsha1h_u32(0x12345678));
}

TEST(crc32) {
    if (cannot(HWCAP_CRC32)) return;
    uint32_t crc = 0xffffffff;
    crc = __builtin_aarch64_crc32x(crc, 0x0123456789abcdef);
    crc = __builtin_aarch64_crc32w(crc, 0xdeadbeef);
    crc = __builtin_aarch64_crc32b(crc, 'x');
    uint32_t castagnoli = __builtin_aarch64_crc32cx(0, 0x0123456789abcdef);
    castagnoli = __builtin_aarch64_crc32ch(castagnoli, 0x1234);
    say("crc32 %08x, crc32c %08x", crc, castagnoli);
}
#pragma GCC pop_options
#else
static __m128i load(const char *text) {
    return _mm_loadu_si128((const __m128i *)text);
}

TEST(special_instructions) {
    __m128i a = load("The quick brown "), b = load("fox jumps over t");
    say("mask %04x", _mm_movemask_epi8(_mm_cmpeq_epi8(a, _mm_set1_epi8('q'))));
    SAY("saturate", _mm_adds_epu8(a, b));
    SAY("saturate minus", _mm_subs_epu8(a, b));
    SAY("average", _mm_avg_epu8(a, b));
    SAY("sum of differences", _mm_sad_epu8(a, b));
    SAY("low half", _mm_unpacklo_epi8(a, b));
    SAY("high half", _mm_unpackhi_epi16(a, b));
    SAY("shuffle", _mm_shuffle_epi32(a, _MM_SHUFFLE(0, 3, 1, 2)));
    SAY("shuffle low", _mm_shufflelo_epi16(a, _MM_SHUFFLE(0, 3, 1, 2)));
    SAY("multiply and add", _mm_madd_epi16(a, b));
    SAY("high product", _mm_mulhi_epu16(a, b));
    SAY("wide product", _mm_mul_epu32(a, b));
    SAY("narrow", _mm_packus_epi16(_mm_srli_epi16(a, 7), _mm_srai_epi16(b, 6)));
    SAY("shift bytes", _mm_srli_si128(a, 5));
    SAY("shift by register", _mm_sll_epi32(a, _mm_cvtsi32_si128(7)));
    SAY("smallest", _mm_min_epu8(a, b));
    say("extract %d", _mm_extract_epi16(a, 3));
    __m128d d = _mm_shuffle_pd(_mm_set_pd(1.5, 2.5), _mm_set_pd(3.5, 4.5), 1);
    say("%g %g %d", _mm_cvtsd_f64(d), _mm_cvtsd_f64(_mm_unpackhi_pd(d, d)), _mm_cvttsd_si32(d));
    say("compare %d %d", _mm_comilt_sd(d, _mm_set_sd(9)), _mm_ucomigt_sd(d, d));
}

#define WITH(features) __attribute__((target(features), noinline))

WITH("ssse3,sse4.1,sse4.2") static void newer(void) {
    __m128i a = load("The quick brown "), b = load("fox jumps over t");
    SAY("pshufb", _mm_shuffle_epi8(a, b));
    SAY("palignr", _mm_alignr_epi8(a, b, 5));
    SAY("pmaddubsw", _mm_maddubs_epi16(a, b));
    SAY("pmulld", _mm_mullo_epi32(a, b));
    SAY("pblendvb", _mm_blendv_epi8(a, b, _mm_slli_epi16(b, 3)));
    SAY("pmovzxbw", _mm_cvtepu8_epi16(a));
    say("ptest %d %d", _mm_testz_si128(a, b), _mm_testc_si128(a, a));
    say("pcmpistri %d", _mm_cmpistri(load("aeiou\0\0\0\0\0\0\0\0\0\0\0"), a, 0));
    say("crc32c %08" PRIx64, (uint64_t)_mm_crc32_u64(0, 0x0123456789abcdef));
    say("roundsd %g", _mm_cvtsd_f64(_mm_floor_sd(_mm_set_sd(0), _mm_set_sd(-1.5))));
}

WITH("aes,pclmul") static void use_aes(void) {
    __m128i a = load("The quick brown "), b = load("fox jumps over t");
    SAY("aesenc", _mm_aesenc_si128(a, b));
    SAY("aesdeclast", _mm_aesdeclast_si128(a, b));
    SAY("aeskeygenassist", _mm_aeskeygenassist_si128(a, 1));
    SAY("pclmulqdq", _mm_clmulepi64_si128(a, b, 0x10));
}

TEST(newer_instructions) {
    // A CPU may leave these out. Then the libraries do it in another way.
    __builtin_cpu_init();
    if (__builtin_cpu_supports("sse4.2")) newer();
    else say("no sse4.2");
}

TEST(encryption) {
    __builtin_cpu_init();
    if (__builtin_cpu_supports("aes") && __builtin_cpu_supports("pclmul")) use_aes();
    else say("no aes");
}
#endif
