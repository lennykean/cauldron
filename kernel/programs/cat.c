// Copies its input to its output.
#include "rt.h"

int main(int, char **) {
    static char buffer[65536];
    int count;
    while ((count = wosix_read(0, buffer, sizeof buffer)) > 0) write_all(1, buffer, count);
    return count < 0;
}
