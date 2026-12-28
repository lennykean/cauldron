// Floating point numbers: arithmetic, conversions, text, and the functions of the C library.
// flags: -ffp-contract=off -frounding-math
#include "test.h"
#include <fenv.h>
#include <float.h>
#include <math.h>

static uint64_t bits(double value) {
    uint64_t number;
    memcpy(&number, &value, sizeof number);
    return number;
}

static uint32_t float_bits(float value) {
    uint32_t number;
    memcpy(&number, &value, sizeof number);
    return number;
}

static double from_bits(uint64_t number) {
    double value;
    memcpy(&value, &number, sizeof value);
    return value;
}

static uint64_t mix(uint64_t hash, uint64_t value) {
    return (hash ^ value) * 0x100000001b3ULL;
}

// Not a number can have several forms, and which one comes out depends on the CPU.
static uint64_t mix_double(uint64_t hash, double value) {
    return mix(hash, isnan(value) ? 0x7ff8 : bits(value));
}

static const double values[] = {
    0.0, -0.0, 1.0, -1.0, 0.5, 1.5, 2.5, -2.5, 3.0, 0.1, 1e10, -1e10, 1e300, 1e-300, 1e-310, 5e-324, DBL_MAX, DBL_MIN,
    INFINITY, -INFINITY, NAN, 2147483647.0, 2147483648.0, 4294967296.0, 9007199254740993.0, 9223372036854775807.0, 1.0 / 3,
};

static uint64_t state = 1234567;

static double next(void) {
    state = state * 6364136223846793005ULL + 1442695040888963407ULL;
    return (double)(int64_t)(state >> 11) / (double)(1LL << 40) - 4096;
}

TEST(arithmetic) {
    uint64_t hash = 0;
    for (int i = 0; i < COUNT(values); i++) {
        for (int j = 0; j < COUNT(values); j++) {
            volatile double a = values[i], b = values[j];
            hash = mix_double(hash, a + b), hash = mix_double(hash, a - b);
            hash = mix_double(hash, a * b), hash = mix_double(hash, a / b);
            hash = mix(hash, (a < b) | (a <= b) << 1 | (a == b) << 2 | (a != b) << 3 | (a > b) << 4 | (a >= b) << 5);
            hash = mix(hash, isunordered(a, b));
        }
    }
    say("special values %016" PRIx64, hash);
    state = 1234567;
    hash = 0;
    double sum = 0;
    for (int i = 0; i < 100000; i++) {
        double a = next(), b = next();
        sum += a * b;
        hash = mix_double(hash, a / b), hash = mix_double(hash, sqrt(fabs(a)));
    }
    say("random values %016" PRIx64 ", sum %.17g", hash, sum);
}

TEST(single_precision) {
    uint64_t hash = 0;
    for (int i = 0; i < COUNT(values); i++) {
        for (int j = 0; j < COUNT(values); j++) {
            volatile float a = (float)values[i], b = (float)values[j];
            float results[] = {a + b, a - b, a * b, a / b, sqrtf(fabsf(a))};
            for (int k = 0; k < 5; k++) hash = mix(hash, isnan(results[k]) ? 1 : float_bits(results[k]));
        }
    }
    say("%016" PRIx64, hash);
    volatile float a = 16777216.0f, b = 1.0f;
    say("%.9g %.9g", (double)(a + b), (double)(0.1f + 0.2f));
}

TEST(fused_multiply) {
    volatile double a = 1.0 + DBL_EPSILON, b = 1.0 - DBL_EPSILON, c = -1.0;
    say("%a %a", fma(a, b, c), a * b + c);
    volatile float x = 1.0f + FLT_EPSILON, y = 1.0f - FLT_EPSILON, z = -1.0f;
    say("%a", (double)fmaf(x, y, z));
}

TEST(rounding) {
    static const double some[] = {0.4, 0.5, 0.6, 1.5, 2.5, -0.5, -1.5, -2.5, -0.4, 1e15 + 0.5, 4503599627370497.5};
    for (int i = 0; i < COUNT(some); i++) {
        volatile double v = some[i];
        say("%.17g: floor %.17g ceil %.17g trunc %.17g round %.17g rint %.17g lround %ld lrint %ld", v, floor(v), ceil(v), trunc(v),
            round(v), rint(v), lround(v), lrint(v));
    }
}

TEST(rounding_modes) {
    static const struct { int mode; const char *name; } modes[] = {
        {FE_TONEAREST, "nearest"}, {FE_UPWARD, "up"}, {FE_DOWNWARD, "down"}, {FE_TOWARDZERO, "zero"},
    };
    for (int i = 0; i < COUNT(modes); i++) {
        fesetround(modes[i].mode);
        volatile double one = 1, three = 3, v = 2.5, minus_v = -2.5;
        volatile float f = (float)(one / three);
        double third = one / three, minus = -one / three;
        double whole = rint(v), negative = rint(minus_v);
        int same = fegetround() == modes[i].mode;
        fesetround(FE_TONEAREST);
        say("%s: %a %a %a, %g %g, %d", modes[i].name, third, minus, (double)f, whole, negative, same);
    }
}

TEST(exception_flags) {
    volatile double zero = 0, one = 1, large = DBL_MAX, small = DBL_MIN, three = 3, sink;
    feclearexcept(FE_ALL_EXCEPT);
    sink = one / three;
    say("1/3: inexact %d", !!fetestexcept(FE_INEXACT));
    feclearexcept(FE_ALL_EXCEPT);
    sink = one / zero;
    say("1/0: divide by zero %d, invalid %d", !!fetestexcept(FE_DIVBYZERO), !!fetestexcept(FE_INVALID));
    feclearexcept(FE_ALL_EXCEPT);
    sink = zero / zero;
    say("0/0: divide by zero %d, invalid %d", !!fetestexcept(FE_DIVBYZERO), !!fetestexcept(FE_INVALID));
    feclearexcept(FE_ALL_EXCEPT);
    sink = large * large;
    say("overflow %d", !!fetestexcept(FE_OVERFLOW));
    feclearexcept(FE_ALL_EXCEPT);
    sink = small * small;
    say("underflow %d", !!fetestexcept(FE_UNDERFLOW));
    feclearexcept(FE_ALL_EXCEPT);
    sink = sqrt(-one);
    say("sqrt(-1): invalid %d, not a number %d", !!fetestexcept(FE_INVALID), isnan(sink));
}

TEST(conversions) {
    for (int i = 0; i < COUNT(values); i++) {
        volatile double v = values[i];
        // Only what the language defines. The rest depends on the CPU.
        if (!(fabs(v) < 9e18)) continue;
        int64_t whole = (int64_t)v;
        double back = (double)whole;
        float narrow = (float)v;
        say("%g: %" PRId64 " %g %a", v, whole, back, (double)narrow);
        if (fabs(v) < 2147483647.0) say("  %d", (int)v);
        if (v >= 0) say("  %" PRIu64, (uint64_t)v);
    }
    volatile uint64_t largest = UINT64_MAX;
    volatile int64_t smallest = INT64_MIN;
    volatile uint32_t word = 0xffffffff;
    say("%.17g %.17g %.17g %.17g", (double)largest, (double)smallest, (double)word, (double)(float)largest);
    volatile double top = 18446744073709549568.0;
    say("%" PRIu64, (uint64_t)top);
}

TEST(minimum_maximum) {
    volatile double nan = NAN, one = 1, zero = 0, minus = -0.0;
    say("%g %g %g", fmin(nan, one), fmax(one, nan), fmax(minus, -one));
    say("%d %d", isnan(nan + one), signbit(minus) != 0);
    say("%g %g %g", copysign(3, minus), fdim(5, 3), fmod(-7.5, 2));
    say("%g %g", remainder(7.5, 2), zero * -one);
}

TEST(as_text) {
    static const double some[] = {0, -0.0, 1, 0.1, 1.0 / 3, 123456789, 1e21, 1.5e-7, 1e100, DBL_MAX, 5e-324, INFINITY, -INFINITY};
    for (int i = 0; i < COUNT(some); i++) {
        say("%f|%e|%g|%.17g|%a|%.0f|%10.3f|%-10.2e|%+g", some[i], some[i], some[i], some[i], some[i], some[i], some[i], some[i], some[i]);
    }
    say("%g", fabs((double)NAN));
}

TEST(from_text) {
    static const char *some[] = {"0", "-0", "1", "0.1", "1e10", "1e-10", "123456789012345678901234567890", "1.7976931348623157e308",
        "1.7976931348623159e308", "4.9e-324", "2.4e-324", "0x1.8p3", "inf", "9007199254740993", "3.14159265358979323846", "1e5x", ".5"};
    for (int i = 0; i < COUNT(some); i++) {
        char *end;
        double value = strtod(some[i], &end);
        say("%s: %016" PRIx64 " %.17g, rest <%s>", some[i], bits(value), value, end);
    }
    say("%.9g %a", (double)strtof("0.1", NULL), (double)strtof("16777217", NULL));
    // Text that is exact comes back as the same number.
    state = 99;
    int wrong = 0;
    for (int i = 0; i < 3000; i++) {
        state = state * 6364136223846793005ULL + 1442695040888963407ULL;
        double value = from_bits(state ^ state >> 31);
        if (!isfinite(value)) continue;
        char text[64];
        snprintf(text, sizeof text, "%.17g", value);
        wrong += bits(strtod(text, NULL)) != bits(value);
    }
    say("%d wrong", wrong);
}

TEST(functions) {
    // Rounded, because the last digits depend on the C library.
#define F(call) say("%s = %.13g", #call, call)
    volatile double x = 0.7, y = 2.3;
    F(sin(x)); F(cos(x)); F(tan(x)); F(asin(x)); F(acos(x)); F(atan(x)); F(atan2(x, -y));
    F(sinh(x)); F(cosh(x)); F(tanh(x)); F(exp(y)); F(exp2(y)); F(expm1(x)); F(log(y)); F(log2(y)); F(log10(y)); F(log1p(x));
    F(pow(y, x)); F(pow(-2, 3)); F(cbrt(y)); F(hypot(3, 4)); F(erf(x)); F(tgamma(y)); F(lgamma(y));
    F(sin(1e6)); F(cos(1e15)); F(sqrt(y));
    int exponent;
    double part = frexp(1234.5, &exponent), whole;
    say("%.17g %d %.17g %d", part, exponent, ldexp(0.75, -1070), ilogb(1e10));
    part = modf(-3.75, &whole);
    say("%g %g %g", part, whole, nextafter(1, 2) - 1);
}

TEST(long_double) {
    volatile long double a = 1.0L / 3, b = 1e4000L, c = 123456789.125L;
    say("%d bytes, %d bits", (int)sizeof a, LDBL_MANT_DIG);
    say("%.18Lg %.18Lg %.18Lg", a + 1, a * c, c / 7);
    say("%Lg %Lg", b * 10, sqrtl(b));
    say("%d %d %d", a < c, (int)c, (int)(int64_t)(a * 1e10L));
    say("%.15g", (double)(strtold("3.14159265358979323846264338327950288", NULL) * 2));
    long double sum = 0;
    for (int i = 1; i < 2000; i++) sum += 1.0L / ((long double)i * i);
    say("%.15Lg", sum);
}

typedef struct { double x, y, z, vx, vy, vz, mass; } Body;

static double energy(const Body *bodies, int count) {
    double e = 0;
    for (int i = 0; i < count; i++) {
        const Body *b = &bodies[i];
        e += 0.5 * b->mass * (b->vx * b->vx + b->vy * b->vy + b->vz * b->vz);
        for (int j = i + 1; j < count; j++) {
            double dx = b->x - bodies[j].x, dy = b->y - bodies[j].y, dz = b->z - bodies[j].z;
            e -= b->mass * bodies[j].mass / sqrt(dx * dx + dy * dy + dz * dz);
        }
    }
    return e;
}

TEST(planets) {
    Body bodies[] = {
        {0, 0, 0, 0, 0, 0, 39.47841760435743},
        {4.84143144246472090, -1.16032004402742839, -0.103622044471123109, 0.606326392995832, 2.81198684491626, -0.02521836165988763, 0.03769367487038949},
        {8.34336671824457987, 4.12479856412430479, -0.403523417114321, -1.01077434617879, 1.82566237123041, 0.008415761376584154, 0.011286326131968767},
    };
    say("%.6f", energy(bodies, COUNT(bodies)));
    for (int step = 0; step < 50000; step++) {
        for (int i = 0; i < COUNT(bodies); i++) {
            for (int j = i + 1; j < COUNT(bodies); j++) {
                double dx = bodies[i].x - bodies[j].x, dy = bodies[i].y - bodies[j].y, dz = bodies[i].z - bodies[j].z;
                double d2 = dx * dx + dy * dy + dz * dz, by = 0.001 / (d2 * sqrt(d2));
                bodies[i].vx -= dx * bodies[j].mass * by, bodies[j].vx += dx * bodies[i].mass * by;
                bodies[i].vy -= dy * bodies[j].mass * by, bodies[j].vy += dy * bodies[i].mass * by;
                bodies[i].vz -= dz * bodies[j].mass * by, bodies[j].vz += dz * bodies[i].mass * by;
            }
        }
        for (int i = 0; i < COUNT(bodies); i++) {
            bodies[i].x += 0.001 * bodies[i].vx, bodies[i].y += 0.001 * bodies[i].vy, bodies[i].z += 0.001 * bodies[i].vz;
        }
    }
    say("%.6f", energy(bodies, COUNT(bodies)));
}
