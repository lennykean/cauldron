// What each kind of load and store of arm64 leaves behind when its address does not exist: a
// handler can read all registers, repair one of them, and have the instruction run again.
// only: arm64
#include "test.h"
#include <ucontext.h>

// Every instruction uses x1 as the address, and x2 as an index if it has one.
#define FORMS(F) \
    F("ldr x0, [x1]") F("ldr w0, [x1, #4]") F("ldrh w0, [x1, #2]") F("ldrb w0, [x1, #1]") \
    F("ldrsb x0, [x1, #1]") F("ldrsh w0, [x1, #2]") F("ldrsw x0, [x1, #4]") \
    F("str x0, [x1, #8]") F("str w0, [x1, #4]") F("strh w0, [x1, #2]") F("strb w0, [x1, #1]") \
    F("ldr x0, [x1, #32760]") F("ldur x0, [x1, #-3]") F("stur x0, [x1, #255]") F("ldtr x0, [x1, #8]") \
    F("ldr x0, [x1], #8") F("ldr x0, [x1, #8]!") F("str x0, [x1], #-8") F("str x0, [x1, #-8]!") \
    F("ldr x0, [x1, x2]") F("ldr x0, [x1, x2, lsl #3]") F("ldr w0, [x1, w2, uxtw #2]") \
    F("strb w0, [x1, w2, sxtw]") F("ldr x1, [x1, #8]") F("ldr x2, [x1, x2]") \
    F("ldp x3, x4, [x1]") F("ldp w3, w4, [x1, #8]") F("ldpsw x3, x4, [x1, #8]") F("stp x3, x4, [x1, #-16]") \
    F("ldp x3, x4, [x1], #16") F("ldp x3, x4, [x1, #16]!") F("stp x3, x4, [x1], #16") F("stp x3, x4, [x1, #-16]!") \
    F("ldp x1, x3, [x1]") F("ldp x3, x1, [x1]") F("ldnp x3, x4, [x1, #32]") \
    F("ldar x0, [x1]") F("stlr x0, [x1]") F("ldarb w0, [x1]") F("stlrh w0, [x1]") \
    F("ldxr x0, [x1]") F("ldaxr w0, [x1]") F("ldxp x3, x4, [x1]") F("ldaxp w3, w4, [x1]") \
    F("ldadd x3, x4, [x1]") F("ldclrb w3, w4, [x1]") F("swpal x3, x4, [x1]") F("cas x3, x4, [x1]") \
    F("casp x4, x5, x6, x7, [x1]") F("casab w3, w4, [x1]") F("ldapr x0, [x1]") \
    F("ldr q0, [x1, #16]") F("ldr d0, [x1, #8]") F("ldr s0, [x1], #4") F("ldr h0, [x1, x2]") F("ldr b0, [x1, #1]") \
    F("str q0, [x1, #16]!") F("ldp q0, q1, [x1, #32]") F("stp d0, d1, [x1], #16") F("ldp s0, s1, [x1, #-8]") \
    F("ld1 {v0.16b}, [x1]") F("ld1 {v0.16b-v3.16b}, [x1], #64") F("ld2 {v0.4s, v1.4s}, [x1], x2") \
    F("ld3 {v0.8b-v2.8b}, [x1]") F("st4 {v0.2d-v3.2d}, [x1]") F("ld1 {v0.s}[1], [x1], #4") F("st1 {v0.b}[7], [x1]") \
    F("ld1r {v0.4h}, [x1]") F("ld4r {v0.2d-v3.2d}, [x1], #32") \
    F("dc zva, x1") F("prfm pldl1keep, [x1]") F("br x1") F("blr x1") F("ret x1") \
    F("ldr x0, [sp, #16]") F("str x0, [sp, #-16]!") F("ldp x3, x4, [sp], #16")

// They are in the program, each with a breakpoint behind it.
#define CODE(text) text "\n brk #2\n"
#define NAME(text) text,
__asm__(".arch armv8.4-a\n .pushsection .text\n .balign 4\n forms:\n" FORMS(CODE) " .popsection");
// Without this, the compiler would look for them in a table, where the linker confuses labels.
#pragma GCC visibility push(hidden)
extern const uint32_t forms[], loop[], loop_load[];
#pragma GCC visibility pop
static const char *const names[] = { FORMS(NAME) };

typedef unsigned __int128 Vectors[32];

static mcontext_t home, before, after;
static Vectors vectors_before, vectors_after;
static siginfo_t caught;
static enum { ENTER, RUN, IDLE } state = IDLE;
static uint64_t repaired;
static int broken = 1;

// Where the frame has the vector registers: in the record with this number.
static Vectors *vectors_in(mcontext_t *frame) {
    uint32_t *record = (uint32_t *)frame->__reserved;
    while (record[0] != 0x46508001) {
        if (record[1] == 0) return NULL;
        record += record[1] / 4;
    }
    return (Vectors *)(record + 4);
}

// The first signal comes from `enter`. Returning from its handler loads all registers, and
// then the instruction runs. Its signal brings everything back.
static void handler(int, siginfo_t *info, void *context) {
    mcontext_t *now = &((ucontext_t *)context)->uc_mcontext;
    if (state == ENTER) {
        home = *now;
        memcpy(now->regs, before.regs, sizeof now->regs);
        now->sp = before.sp;
        now->pc = before.pc;
        now->pstate = before.pstate;
        memcpy(*vectors_in(now), vectors_before, sizeof vectors_before);
        state = RUN;
    } else if (repaired) {
        // The same instruction again, now with an address that exists.
        now->regs[broken] = repaired;
        repaired = 0;
    } else {
        after = *now;
        memcpy(vectors_after, *vectors_in(now), sizeof vectors_after);
        caught = *info;
        *now = home;
        now->pc += 4;
        state = IDLE;
    }
}

static void enter(void) {
    state = ENTER;
    __asm__ volatile("brk #1" ::: "memory");
}

static void start(void) {
    static char stack[65536];
    MUST(sigaltstack(&(stack_t){.ss_sp = stack, .ss_size = sizeof stack}, NULL));
    struct sigaction action = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO | SA_ONSTACK};
    int signals[] = {SIGSEGV, SIGBUS, SIGTRAP, SIGILL};
    for (int i = 0; i < COUNT(signals); i++) MUST(sigaction(signals[i], &action, NULL));
}

static void stop(void) {
    int signals[] = {SIGSEGV, SIGBUS, SIGTRAP, SIGILL};
    for (int i = 0; i < COUNT(signals); i++) signal(signals[i], SIG_DFL);
    MUST(sigaltstack(&(stack_t){.ss_flags = SS_DISABLE}, NULL));
}

static void prepare(int form, uint64_t address, uint64_t index) {
    for (int i = 0; i < 31; i++) before.regs[i] = 0x1111111111111111 * (i % 15 + 1) + i;
    for (int i = 0; i < 32; i++) vectors_before[i] = (unsigned __int128)0xa0a1a2a3a4a5a6a7 << 64 | (0xb0b1b2b3b4b5b6b7 + i);
    before.regs[1] = address;
    before.regs[2] = index;
    before.sp = address;
    before.pc = (uint64_t)&forms[2 * form];
    before.pstate = 0x60000000;
}

// Says what the signal was, and what is different from before.
static void report(const char *name, uint64_t base) {
    char changes[200] = "";
    int length = 0;
    for (int i = 0; i < 31 && length < 150; i++) {
        if (after.regs[i] == before.regs[i]) continue;
        // `blr` has already set the link register.
        int64_t from_code = after.regs[i] - before.pc;
        if (from_code == 4) length += sprintf(changes + length, ", x%d = pc + 4", i);
        else length += sprintf(changes + length, ", x%d changed", i);
    }
    for (int i = 0; i < 32 && length < 150; i++) {
        if (vectors_after[i] != vectors_before[i]) length += sprintf(changes + length, ", v%d changed", i);
    }
    if (after.sp != before.sp) length += sprintf(changes + length, ", sp changed");
    if ((after.pstate ^ before.pstate) >> 28) length += sprintf(changes + length, ", flags changed");
    int64_t distance = after.pc - before.pc;
    if (after.pc == base) length += sprintf(changes + length, ", pc is the address");
    else if (distance != 0) length += sprintf(changes + length, ", pc %+ld", (long)distance);
    if (caught.si_signo == SIGTRAP) say("%s: no signal%s", name, changes);
    else say("%s: %s, code %d, address %+ld%s", name, signal_name(caught.si_signo), caught.si_code, (long)((uint64_t)caught.si_addr - base), changes);
}

static void try_all(uint64_t address) {
    start();
    for (int form = 0; form < COUNT(names); form++) {
        prepare(form, address, 0x40);
        enter();
        report(names[form], address);
    }
    stop();
}

TEST(null_page) { try_all(0x8000); }
TEST(far_away) { try_all(0x123456789000); }

// Linux ignores the top byte of an address, and does not report it either.
TEST(top_byte) {
    start();
    const uint64_t address = 0xab00000000001000;
    for (int form = 0; form < 4; form++) {
        prepare(form, address, 0);
        enter();
        report(names[form], address & 0x00ffffffffffffff);
    }
    stop();
}

TEST(negative_addresses) {
    start();
    for (int form = 0; form < 4; form++) {
        prepare(form, (uint64_t)-4096, 0);
        enter();
        report(names[form], (uint64_t)-4096);
    }
    stop();
}

TEST(run_again) {
    static uint64_t memory[64] __attribute__((aligned(64)));
    start();
    for (int form = 0; form < COUNT(names); form++) {
        // Jumps and the stack pointer do not use x1 as an address of memory.
        const char *name = names[form];
        if (strstr(name, "[sp") || strchr("br", name[0]) || strstr(name, "prfm") || strstr(name, "32760")) continue;
        for (int i = 0; i < 64; i++) memory[i] = 0x0101010101010101 * (i + 1);
        prepare(form, 0x8000, 0x10);
        repaired = (uint64_t)&memory[24];
        enter();
        before.regs[1] = (uint64_t)&memory[24];
        // Everything that the instruction has changed, as one number for each place.
        char text[600];
        int length = sprintf(text, "%s:", name);
        for (int i = 0; i < 31; i++) {
            if (after.regs[i] == before.regs[i]) continue;
            int64_t moved = after.regs[i] - before.regs[1];
            if (i == 1 && moved > -512 && moved < 512) length += sprintf(text + length, " x1 %+ld", (long)moved);
            else length += sprintf(text + length, " x%d=%lx", i, (unsigned long)after.regs[i]);
        }
        for (int i = 0; i < 32; i++) {
            if (vectors_after[i] == vectors_before[i]) continue;
            length += sprintf(text + length, " v%d=%lx:%lx", i, (unsigned long)(vectors_after[i] >> 64), (unsigned long)vectors_after[i]);
        }
        for (int i = 0; i < 64 && length < 500; i++) {
            if (memory[i] != 0x0101010101010101 * (uint64_t)(i + 1)) length += sprintf(text + length, " [%d]=%lx", i - 24, (unsigned long)memory[i]);
        }
        say("%s", text);
    }
    stop();
}

// Atomic accesses that cross a multiple of 16 fail on every arm64 CPU.
TEST(not_aligned) {
    static char memory[256] __attribute__((aligned(64)));
    const char *atomic[] = {"ldar x", "stlr x", "ldxr x", "ldxp x", "ldadd x", "swpal x", "cas x", "casp x", "ldapr x"};
    start();
    for (int form = 0; form < COUNT(names); form++) {
        for (int i = 0; i < COUNT(atomic); i++) {
            if (strncmp(names[form], atomic[i], strlen(atomic[i])) != 0) continue;
            prepare(form, (uint64_t)memory + 12, 0);
            enter();
            report(names[form], (uint64_t)memory + 12);
        }
    }
    stop();
}

// Code has to be at a multiple of 4.
TEST(odd_code) {
    start();
    for (int form = 0; form < COUNT(names); form++) {
        if (strcmp(names[form], "br x1") != 0 && strcmp(names[form], "ret x1") != 0) continue;
        prepare(form, (uint64_t)forms + 2, 0);
        enter();
        report(names[form], (uint64_t)forms + 2);
    }
    stop();
}

// A loop over a list of pointers, with an access in a function that it calls. Something
// changes before and after every step, so it is visible if a step is missing or runs twice.
__asm__(".pushsection .text\n .balign 4\n"
    "loop:\n"
    " ldr x3, [x1, x9, lsl #3]\n"
    " add x10, x10, x10, lsl #4\n"
    " ldr x12, [x5]\n add x12, x12, #1\n str x12, [x5]\n"
    " add v1.2d, v1.2d, v2.2d\n"
    " bl 1f\n"
    " eor x14, x14, x13\n"
    " ldr x12, [x5, #8]\n add x12, x12, #1\n str x12, [x5, #8]\n"
    " add x9, x9, #1\n"
    " cmp x9, x2\n"
    " b.ne loop\n"
    " brk #2\n"
    "1: add x15, x15, #1\n"
    "loop_load: ldr x13, [x3, #16]\n"
    " add x15, x15, #2\n"
    " ret\n"
    ".popsection");

enum { ROUNDS = 100000 };
static uint64_t *pointers[ROUNDS], counters[2];

static void show_loop(const char *when) {
    const uint64_t *x = (const uint64_t *)after.regs;
    if (caught.si_signo == SIGTRAP) say("%s: arrived at the end, after round %lu", when, (unsigned long)x[9]);
    else say("%s: %s, address %#lx, pc %+ld, round %lu", when, signal_name(caught.si_signo), (unsigned long)caught.si_addr, (long)(after.pc - (uint64_t)loop_load), (unsigned long)x[9]);
    say("  x10=%lx x12=%lu x13=%lu x14=%lx x15=%lu", (unsigned long)x[10], (unsigned long)x[12], (unsigned long)x[13], (unsigned long)x[14], (unsigned long)x[15]);
    say("  the link register is right: %d, flags %lx, v1=%lx", x[30] == (uint64_t)&loop[7], (unsigned long)(after.pstate >> 28), (unsigned long)vectors_after[1]);
    say("  counters: %lu %lu", (unsigned long)counters[0], (unsigned long)counters[1]);
}

// An emulator has translated the loop long before its last round. Go, Java and .NET find out
// from the registers and the address of the instruction what they have to do.
TEST(after_many_rounds) {
    static uint64_t object[3];
    object[2] = 77;
    for (int i = 0; i < ROUNDS; i++) pointers[i] = object;
    start();
    for (int is_repaired = 0; is_repaired < 2; is_repaired++) {
        prepare(0, (uint64_t)pointers, ROUNDS);
        before.pc = (uint64_t)loop;
        before.regs[5] = (uint64_t)counters;
        for (int i = 9; i < 16; i++) before.regs[i] = 0;
        before.regs[10] = 1;
        memset(counters, 0, sizeof counters);
        object[2] = 77;
        pointers[ROUNDS - 1] = NULL;
        broken = 3;
        repaired = is_repaired ? (uint64_t)object : 0;
        enter();
        show_loop(is_repaired ? "repaired" : "broken");
    }
    broken = 1;
    stop();
}
