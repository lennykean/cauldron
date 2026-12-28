// A program that cannot be moved, and that ends beyond 256 MB, but below 1 GB.
// flags: -no-pie -Wl,-Ttext-segment=0x3c000000
#define SIZE 2
#include "far_addresses.h"
