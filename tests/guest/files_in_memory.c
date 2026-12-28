// The tests of files.c once more, in /dev/shm. That is another file system, which only keeps
// files in memory. The C library makes no difference here.
// only: static
// wrong in qemu: running_program
#define PLACE "/dev/shm"
#include "files.c"
