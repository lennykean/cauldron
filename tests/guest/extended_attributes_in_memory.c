// The tests of extended_attributes.c once more, in /dev/shm. That is another file system, which only keeps
// files in memory. The C library makes no difference here.
// only: static
#define PLACE "/dev/shm"
#include "extended_attributes.c"
