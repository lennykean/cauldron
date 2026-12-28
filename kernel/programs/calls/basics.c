// Open files: positions, sizes, flags and numbers.
#include "linux.h"

int main(int argc, char **argv) {
    char text[64] = {0};
    Stat st;
    if (argc > 1) say("%s", argv[1]);

    say("-- positions");
    i64 fd = SHOW(open("f", O_CREAT | O_RDWR | O_TRUNC, 0644));
    SHOW(write(fd, "0123456789", 10));
    SHOW(lseek(fd, 0, SEEK_CUR));
    SHOW(lseek(fd, -3, SEEK_END));
    SHOW(read(fd, text, 10));
    say("%s", text);
    SHOW(fstat(fd, &st));
    say("%o %u %u %u size %lld", st.mode, st.nlink, st.uid, st.gid, st.size);
    SHOW(unlink("f"));
    return 0;
}
