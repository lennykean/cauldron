// The few wosix calls that the demos use, with simplified arguments. The real
// header will be generated from the wosix definition file.
#pragma once
#define WOSIX(name) __attribute__((import_module("wosix_1"), import_name(#name)))

WOSIX(fork) int fork(void);
WOSIX(wait) int wait(int *status);
WOSIX(getpid) int getpid(void);
WOSIX(sigaction) int on_signal(int signal, void (*handler)(int));

#define SIGINT 2
#define SIGUSR1 10
