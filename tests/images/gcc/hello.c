#include <stdio.h>

int main(int argc, char **argv) {
    printf("hello from C, with %d arguments\n", argc - 1);
    return argc > 2 ? 3 : 0;
}
