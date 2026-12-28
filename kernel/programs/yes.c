// Prints its arguments, over and over.
#include "rt.h"

int main(int argc, char **argv) {
    static char text[8192];
    size_t size = 0;
    while (size < 4096) {
        for (int i = 1; i < argc; i++) {
            for (const char *at = argv[i]; *at && size < sizeof text - 1; at++) text[size++] = *at;
            text[size++] = i + 1 < argc ? ' ' : '\n';
        }
        if (argc < 2) text[size++] = 'y', text[size++] = '\n';
    }
    for (;;) write_all(1, text, size);
}
