// Asks for a call that the kernel does not have, so it must not start.
#include "rt.h"

__attribute__((import_module("wosix_1"), import_name("unknown_call"))) int unknown_call(void);

int main(int, char **) { return unknown_call(); }
