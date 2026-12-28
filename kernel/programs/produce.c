// Writes a predictable stream of bytes: produce <bytes> <bytes per write>
#include "rt.h"

int main(int argc, char **argv) {
    long long left = argc > 1 ? to_number(argv[1]) : 1000;
    size_t step = argc > 2 ? to_number(argv[2]) : 1000;
    unsigned char *buffer = take(step);
    unsigned state = 1;
    while (left > 0) {
        size_t count = (long long)step < left ? step : (size_t)left;
        for (size_t i = 0; i < count; i++) {
            state = state * 1103515245 + 12345;
            buffer[i] = state >> 16;
        }
        write_all(1, buffer, count);
        left -= count;
    }
    return 0;
}
