// A program that cannot be moved, and that ends beyond 1 GB.
// flags: -no-pie -Wl,-Ttext-segment=0x42000000
#define SIZE 2
#include "far_addresses.h"
