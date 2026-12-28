// The first things that a program sees: its arguments, environment, and the values that
// the kernel puts on the stack.
// QEMU removes variables that are there twice, or have no value.
// wrong in qemu: exec_arguments
#include "test.h"
#include <sys/auxv.h>
#include <sys/utsname.h>

static int initialized = 42;
static int zeroed[5000];
static _Thread_local int in_thread = 7;
static const char *constructed = "no";

__attribute__((constructor)) static void construct(void) {
    constructed = "yes";
}

TEST(output) {
    say("hello from the guest");
    MUST(write(2, "", 0));
}

TEST(data) {
    int sum = 0;
    for (int i = 0; i < COUNT(zeroed); i++) sum += zeroed[i];
    say("initialized %d, zeroed %d, in the thread %d, constructor ran: %s", initialized, sum, in_thread, constructed);
}

TEST(auxiliary_values) {
    say("page size %lu", getauxval(AT_PAGESZ));
    say("user %lu %lu, group %lu %lu, secure %lu", getauxval(AT_UID), getauxval(AT_EUID), getauxval(AT_GID),
        getauxval(AT_EGID), getauxval(AT_SECURE));
    say("clock ticks %lu", getauxval(AT_CLKTCK));
    const unsigned char *random = (const unsigned char *)getauxval(AT_RANDOM);
    int different = 0;
    for (int i = 1; random && i < 16; i++) different += random[i] != random[0];
    say("random bytes: %s", !random ? "none" : different > 5 ? "yes" : "always the same");
    const char *file = (const char *)getauxval(AT_EXECFN);
    say("file name: %s", file && strrchr(file, '/') && !strcmp(strrchr(file, '/'), "/hello") ? "yes" : "wrong");
    say("program headers: %s, %lu bytes each", getauxval(AT_PHDR) && getauxval(AT_PHNUM) ? "yes" : "none", getauxval(AT_PHENT));
    say("entry: %s", getauxval(AT_ENTRY) ? "yes" : "none");
    const char *platform = (const char *)getauxval(AT_PLATFORM);
    say("platform %s", platform ? platform : "none");
}

TEST(stack) {
    // The arguments and the environment are above everything else, and the stack is aligned.
    char here;
    say("environment above the stack: %d", (char *)environ > &here);
    say("aligned: %d", (uintptr_t)__builtin_frame_address(0) % 16 == 0);
    // Uses more than what is there at the start.
    volatile char large[1 << 20];
    for (size_t i = 0; i < sizeof large; i += 4096) large[i] = 1;
    int sum = 0;
    for (size_t i = 0; i < sizeof large; i += 4096) sum += large[i];
    say("used %d pages of it", sum);
}

ROLE(show) {
    say("%d arguments", argc);
    for (int i = 0; i < argc; i++) say("  <%s>", argv[i]);
    int variables = 0;
    for (char **at = environ; *at; at++) variables++;
    say("%d variables", variables);
    for (char **at = environ; *at; at++) say("  <%s>", *at);
    return 5;
}

TEST(exec_arguments) {
    // Without fork, this is the end of the program. So it runs in a child.
    pid_t child = fork();
    if (child == 0) {
        char *arguments[] = {"any name", "@show", "one", "", "with space", "\xc3\xa4\n", NULL};
        char *variables[] = {"A=1", "EMPTY=", "NOTHING", "A=2", NULL};
        execve(self, arguments, variables);
        _exit(99);
    }
    say("%s", outcome(child));
}

TEST(system_name) {
    struct utsname name;
    SHOW(uname(&name));
    say("%s, %s", name.sysname, name.machine);
}

TEST(exit_code) {
    pid_t child = fork();
    if (child == 0) exit(300);
    say("%s", outcome(child));
    child = fork();
    if (child == 0) abort();
    say("%s", outcome(child));
}
