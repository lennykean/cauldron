// Linux calls with a known value in every register, to see which ones are different afterwards.
#pragma once
#include "test.h"

// For arm64, x0 to x30 and then the flags. For x86-64, the order of machine code: rax, rcx, rdx,
// rbx, (rsp), rbp, rsi, rdi, r8 to r15, and the flags in the last place.
struct Registers {
    uint64_t general[32];
    __uint128_t vector[32];
};

// Loads all registers, makes the call, and stores all registers.
void call_with(struct Registers *registers);

#ifdef __aarch64__
enum { VECTORS = 32, NUMBER = 8, FIRST_ARGUMENT = 0, SECOND_ARGUMENT = 1, FLAGS = 0x60000000 };
__asm__(".text\n.global call_with\n.type call_with, %function\ncall_with:\n"
    "sub sp, sp, #192\n"
    "stp x29, x30, [sp]\n stp x19, x20, [sp, #16]\n stp x21, x22, [sp, #32]\n stp x23, x24, [sp, #48]\n"
    "stp x25, x26, [sp, #64]\n stp x27, x28, [sp, #80]\n"
    "stp d8, d9, [sp, #96]\n stp d10, d11, [sp, #112]\n stp d12, d13, [sp, #128]\n stp d14, d15, [sp, #144]\n"
    "str x0, [sp, #160]\n"
    "add x1, x0, #256\n"
    "ldp q0, q1, [x1], #32\n ldp q2, q3, [x1], #32\n ldp q4, q5, [x1], #32\n ldp q6, q7, [x1], #32\n"
    "ldp q8, q9, [x1], #32\n ldp q10, q11, [x1], #32\n ldp q12, q13, [x1], #32\n ldp q14, q15, [x1], #32\n"
    "ldp q16, q17, [x1], #32\n ldp q18, q19, [x1], #32\n ldp q20, q21, [x1], #32\n ldp q22, q23, [x1], #32\n"
    "ldp q24, q25, [x1], #32\n ldp q26, q27, [x1], #32\n ldp q28, q29, [x1], #32\n ldp q30, q31, [x1], #32\n"
    "ldr x1, [x0, #248]\n msr nzcv, x1\n"
    "ldp x2, x3, [x0, #16]\n ldp x4, x5, [x0, #32]\n ldp x6, x7, [x0, #48]\n ldp x8, x9, [x0, #64]\n"
    "ldp x10, x11, [x0, #80]\n ldp x12, x13, [x0, #96]\n ldp x14, x15, [x0, #112]\n ldp x16, x17, [x0, #128]\n"
    "ldp x18, x19, [x0, #144]\n ldp x20, x21, [x0, #160]\n ldp x22, x23, [x0, #176]\n ldp x24, x25, [x0, #192]\n"
    "ldp x26, x27, [x0, #208]\n ldp x28, x29, [x0, #224]\n ldr x30, [x0, #240]\n"
    "ldp x0, x1, [x0]\n"
    "svc #0\n"
    "stp x0, x1, [sp, #168]\n"
    "ldr x0, [sp, #160]\n"
    "mrs x1, nzcv\n str x1, [x0, #248]\n"
    "ldr x1, [sp, #168]\n str x1, [x0]\n ldr x1, [sp, #176]\n str x1, [x0, #8]\n"
    "stp x2, x3, [x0, #16]\n stp x4, x5, [x0, #32]\n stp x6, x7, [x0, #48]\n stp x8, x9, [x0, #64]\n"
    "stp x10, x11, [x0, #80]\n stp x12, x13, [x0, #96]\n stp x14, x15, [x0, #112]\n stp x16, x17, [x0, #128]\n"
    "stp x18, x19, [x0, #144]\n stp x20, x21, [x0, #160]\n stp x22, x23, [x0, #176]\n stp x24, x25, [x0, #192]\n"
    "stp x26, x27, [x0, #208]\n stp x28, x29, [x0, #224]\n str x30, [x0, #240]\n"
    "add x1, x0, #256\n"
    "stp q0, q1, [x1], #32\n stp q2, q3, [x1], #32\n stp q4, q5, [x1], #32\n stp q6, q7, [x1], #32\n"
    "stp q8, q9, [x1], #32\n stp q10, q11, [x1], #32\n stp q12, q13, [x1], #32\n stp q14, q15, [x1], #32\n"
    "stp q16, q17, [x1], #32\n stp q18, q19, [x1], #32\n stp q20, q21, [x1], #32\n stp q22, q23, [x1], #32\n"
    "stp q24, q25, [x1], #32\n stp q26, q27, [x1], #32\n stp q28, q29, [x1], #32\n stp q30, q31, [x1], #32\n"
    "ldp d8, d9, [sp, #96]\n ldp d10, d11, [sp, #112]\n ldp d12, d13, [sp, #128]\n ldp d14, d15, [sp, #144]\n"
    "ldp x19, x20, [sp, #16]\n ldp x21, x22, [sp, #32]\n ldp x23, x24, [sp, #48]\n"
    "ldp x25, x26, [sp, #64]\n ldp x27, x28, [sp, #80]\n ldp x29, x30, [sp]\n"
    "add sp, sp, #192\n"
    "ret\n");

// The result is in x0.
static bool may_change(int number) { return number == 0; }

// Destroys everything that a function can destroy, and also what it has to put back.
UNUSED static void destroy_registers(void) {
#define X(number) "mov x" #number ", #-1\n"
#define V(number) "movi v" #number ".16b, #255\n"
    __asm__ volatile(X(0) X(1) X(2) X(3) X(4) X(5) X(6) X(7) X(8) X(9) X(10) X(11) X(12) X(13) X(14) X(15) X(16) X(17)
        X(18) X(19) X(20) X(21) X(22) X(23) X(24) X(25) X(26) X(27) X(28) X(30)
        V(0) V(1) V(2) V(3) V(4) V(5) V(6) V(7) V(8) V(9) V(10) V(11) V(12) V(13) V(14) V(15) V(16) V(17) V(18) V(19)
        V(20) V(21) V(22) V(23) V(24) V(25) V(26) V(27) V(28) V(29) V(30) V(31) "cmp x0, x0\n"
        ::: "x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x9", "x10", "x11", "x12", "x13", "x14", "x15", "x16",
        "x17", "x18", "x19", "x20", "x21", "x22", "x23", "x24", "x25", "x26", "x27", "x28", "x30", "cc",
        "v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9", "v10", "v11", "v12", "v13", "v14", "v15", "v16",
        "v17", "v18", "v19", "v20", "v21", "v22", "v23", "v24", "v25", "v26", "v27", "v28", "v29", "v30", "v31");
#undef X
#undef V
}
#else
enum { VECTORS = 16, NUMBER = 0, FIRST_ARGUMENT = 7, SECOND_ARGUMENT = 6, FLAGS = 0xa87 };
__asm__(".text\n.globl call_with\n.type call_with, @function\ncall_with:\n"
    "push %rbx\n push %rbp\n push %r12\n push %r13\n push %r14\n push %r15\n push %rdi\n"
    "movups 256(%rdi), %xmm0\n movups 272(%rdi), %xmm1\n movups 288(%rdi), %xmm2\n movups 304(%rdi), %xmm3\n"
    "movups 320(%rdi), %xmm4\n movups 336(%rdi), %xmm5\n movups 352(%rdi), %xmm6\n movups 368(%rdi), %xmm7\n"
    "movups 384(%rdi), %xmm8\n movups 400(%rdi), %xmm9\n movups 416(%rdi), %xmm10\n movups 432(%rdi), %xmm11\n"
    "movups 448(%rdi), %xmm12\n movups 464(%rdi), %xmm13\n movups 480(%rdi), %xmm14\n movups 496(%rdi), %xmm15\n"
    "pushq 248(%rdi)\n popfq\n"
    "mov (%rdi), %rax\n mov 16(%rdi), %rdx\n mov 24(%rdi), %rbx\n mov 40(%rdi), %rbp\n mov 48(%rdi), %rsi\n"
    "mov 64(%rdi), %r8\n mov 72(%rdi), %r9\n mov 80(%rdi), %r10\n mov 96(%rdi), %r12\n mov 104(%rdi), %r13\n"
    "mov 112(%rdi), %r14\n mov 120(%rdi), %r15\n mov 56(%rdi), %rdi\n"
    "syscall\n"
    "mov (%rsp), %rcx\n"
    "pushfq\n popq 248(%rcx)\n"
    "mov %rax, (%rcx)\n mov %rdx, 16(%rcx)\n mov %rbx, 24(%rcx)\n mov %rbp, 40(%rcx)\n mov %rsi, 48(%rcx)\n"
    "mov %rdi, 56(%rcx)\n mov %r8, 64(%rcx)\n mov %r9, 72(%rcx)\n mov %r10, 80(%rcx)\n mov %r12, 96(%rcx)\n"
    "mov %r13, 104(%rcx)\n mov %r14, 112(%rcx)\n mov %r15, 120(%rcx)\n"
    "movups %xmm0, 256(%rcx)\n movups %xmm1, 272(%rcx)\n movups %xmm2, 288(%rcx)\n movups %xmm3, 304(%rcx)\n"
    "movups %xmm4, 320(%rcx)\n movups %xmm5, 336(%rcx)\n movups %xmm6, 352(%rcx)\n movups %xmm7, 368(%rcx)\n"
    "movups %xmm8, 384(%rcx)\n movups %xmm9, 400(%rcx)\n movups %xmm10, 416(%rcx)\n movups %xmm11, 432(%rcx)\n"
    "movups %xmm12, 448(%rcx)\n movups %xmm13, 464(%rcx)\n movups %xmm14, 480(%rcx)\n movups %xmm15, 496(%rcx)\n"
    "pop %rdi\n pop %r15\n pop %r14\n pop %r13\n pop %r12\n pop %rbp\n pop %rbx\n"
    "ret\n");

// The result is in rax. A call always loses rcx and r11, which are not even stored here.
static bool may_change(int number) { return number == 0; }

UNUSED static void destroy_registers(void) {
#define X(number) "pcmpeqd %%xmm" #number ", %%xmm" #number "\n"
    __asm__ volatile("mov $-1, %%rax\n mov %%rax, %%rbx\n mov %%rax, %%rcx\n mov %%rax, %%rdx\n mov %%rax, %%rsi\n"
        "mov %%rax, %%rdi\n mov %%rax, %%r8\n mov %%rax, %%r9\n mov %%rax, %%r10\n mov %%rax, %%r11\n"
        "mov %%rax, %%r12\n mov %%rax, %%r13\n mov %%rax, %%r14\n mov %%rax, %%r15\n"
        X(0) X(1) X(2) X(3) X(4) X(5) X(6) X(7) X(8) X(9) X(10) X(11) X(12) X(13) X(14) X(15) "xor %%eax, %%eax\n"
        ::: "rax", "rbx", "rcx", "rdx", "rsi", "rdi", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15", "cc",
        "xmm0", "xmm1", "xmm2", "xmm3", "xmm4", "xmm5", "xmm6", "xmm7", "xmm8", "xmm9", "xmm10", "xmm11", "xmm12",
        "xmm13", "xmm14", "xmm15");
#undef X
}
#endif

static struct Registers registers_before;

// Makes a call with two arguments. Returns its result, and how many registers have changed.
UNUSED static long call_and_compare(long number, long first, long second, int *changed_general, int *changed_vector) {
    struct Registers *before = &registers_before, after;
    for (int i = 0; i < 32; i++) {
        before->general[i] = (i + 1) * 0x9E3779B97F4A7C15;
        before->vector[i] = (__uint128_t)((i + 100) * 0xD6E8FEB86659FD93) << 64 | (i + 200) * 0xCA5A826395121157;
    }
    before->general[NUMBER] = number;
    before->general[FIRST_ARGUMENT] = first;
    before->general[SECOND_ARGUMENT] = second;
    before->general[31] = FLAGS;
    after = *before;
    call_with(&after);
    *changed_general = *changed_vector = 0;
    for (int i = 0; i < 32; i++) *changed_general += !may_change(i) && before->general[i] != after.general[i];
    for (int i = 0; i < VECTORS; i++) *changed_vector += before->vector[i] != after.vector[i];
    return after.general[0];
}
