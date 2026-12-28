// Files with holes, fallocate, sizes and blocks, and a file system that is full.
#include "linux.h"

static char page[4096];
static i64 fd;

static void layout(const char *what) {
    Stat st;
    MUST(fstat(fd, &st));
    char text[600];
    size_t at = format(text, sizeof text, "%s: size %lld, %lld blocks:", what, st.size, st.blocks);
    for (i64 position = 0; position < st.size;) {
        i64 data = lseek(fd, position, SEEK_DATA);
        if (data < 0) break;
        i64 hole = lseek(fd, data, SEEK_HOLE);
        at += format(text + at, sizeof text - at, " %lld-%lld", data, hole);
        if (hole <= position || at > sizeof text - 60) break;
        position = hole;
    }
    say("%s", text);
}

/// The first byte of each page: '.' for 0.
static void bytes(int pages) {
    char text[100];
    int at = 0;
    for (int i = 0; i < pages; i++) {
        u8 byte = '#';
        sys(NR_pread64, fd, &byte, 1, i * 4096ll);
        text[at++] = byte ? byte : '.';
    }
    text[at] = 0;
    say("  %s", text);
}

/// A file with a single page needs no tables.
static void one_page(void) {
    fd = MUST(open("one", O_RDWR | O_CREAT, 0644));
    MUST(write(fd, "one", 3));
    MUST(sys(NR_ftruncate, fd, 3 * 4096));
    MUST(sys(NR_ftruncate, fd, 2 * 4096 - 100));
    MUST(sys(NR_fallocate, fd, 3, 4096, 4096));
    layout("one page, larger and smaller again");
    say("%s", read_file("one"));
    MUST(sys(NR_ftruncate, fd, 2));
    say("%s", read_file("one"));
    close(fd);
}

int main(int, char **) {
    one_page();
    memset(page, 'a', sizeof page);
    fd = MUST(open("f", O_RDWR | O_CREAT, 0644));
    layout("empty");
    SHOW(lseek(fd, 0, SEEK_DATA));
    SHOW(lseek(fd, 0, SEEK_HOLE));
    MUST(sys(NR_ftruncate, fd, 100000));
    layout("grown");
    SHOW(lseek(fd, 0, SEEK_DATA));
    SHOW(lseek(fd, 0, SEEK_HOLE));
    SHOW(lseek(fd, 99999, SEEK_HOLE));
    SHOW(lseek(fd, 100000, SEEK_HOLE));
    SHOW(lseek(fd, -1, SEEK_HOLE));
    for (int i = 2; i < 20; i += 5) MUST(sys(NR_pwrite64, fd, page, 4096, i * 4096ll));
    layout("pages 2 7 12 17");
    MUST(sys(NR_pwrite64, fd, page, 1, 4096 * 9 + 5));
    layout("one byte in page 9");
    SHOW(lseek(fd, 4096 * 9 + 100, SEEK_DATA));
    SHOW(lseek(fd, 4096 * 9 + 100, SEEK_HOLE));
    SHOW(lseek(fd, 4096 * 3 + 100, SEEK_HOLE));
    MUST(sys(NR_ftruncate, fd, 4096 * 12 + 100));
    layout("cut in page 12");
    MUST(sys(NR_ftruncate, fd, 4096 * 14));
    layout("grown again");
    bytes(14);
    u8 byte = 0;
    MUST(sys(NR_pread64, fd, &byte, 1, 4096 * 12 + 99));
    say("before the cut: %d", byte);
    MUST(sys(NR_pread64, fd, &byte, 1, 4096 * 12 + 100));
    say("after the cut: %d", byte);

    say("-- a single page");
    i64 other_file = fd;
    static const i64 ends_of_page[] = {4, 0, 1, 10, 4095, 4096, 4097, 8192};
    for (size_t i = 0; i < COUNT(ends_of_page); i++) {
        fd = MUST(open("small", O_RDWR | O_CREAT | O_TRUNC, 0644));
        MUST(write(fd, "0123456789", 10));
        SHOW(sys(NR_ftruncate, fd, ends_of_page[i]));
        SHOW(sys(NR_ftruncate, fd, 12));
        layout("grown");
        char text[13] = {};
        SHOW(sys(NR_pread64, fd, text, 12, 0));
        for (int j = 0; j < 12; j++) text[j] = text[j] ? text[j] : '.';
        say("  %s", text);
        SHOW(sys(NR_fallocate, fd, 3, 4096, 4096));
        SHOW(sys(NR_fallocate, fd, 3, 2, 3));
        layout("punched");
        SHOW(sys(NR_pread64, fd, text, 12, 0));
        for (int j = 0; j < 12; j++) text[j] = text[j] ? text[j] : '.';
        say("  %s", text);
        close(fd);
    }
    unlink("small");
    fd = other_file;

    say("-- fallocate");
    SHOW(sys(NR_fallocate, fd, 0, 0, 4096 * 3));
    layout("allocated 0-3");
    SHOW(sys(NR_fallocate, fd, 1, 4096 * 13, 4096 * 4));
    layout("allocated 13-17, same size");
    SHOW(sys(NR_fallocate, fd, 0, 4096 * 20, 10));
    layout("allocated 10 bytes in page 20");
    SHOW(sys(NR_fallocate, fd, 3, 4096 * 2 + 10, 4096 * 3));
    layout("punched");
    bytes(8);
    SHOW(sys(NR_fallocate, fd, 3, 4096 * 7 + 10, 100));
    layout("punched inside a page");
    MUST(sys(NR_pread64, fd, &byte, 1, 4096 * 7 + 9));
    u8 other = 1, last = 0;
    MUST(sys(NR_pread64, fd, &other, 1, 4096 * 7 + 10));
    MUST(sys(NR_pread64, fd, &last, 1, 4096 * 7 + 110));
    say("%d %d %d", byte, other, last);
    SHOW(sys(NR_fallocate, fd, 2, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 3, 1 << 20, 4096));
    layout("punched behind the end");
    SHOW(sys(NR_fallocate, fd, 0x10, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 0x11, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 8, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 0x20, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 0x40, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 0x100, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 0, 0, 0));
    SHOW(sys(NR_fallocate, fd, 0, -1, 10));
    SHOW(sys(NR_fallocate, fd, 0, 10, -1));
    SHOW(sys(NR_fallocate, fd, 0, 0x7ffffffffffff000, 8192));
    SHOW(sys(NR_fallocate, 99, 0, 0, 1));
    i64 reader = MUST(open("f", O_RDONLY, 0)), folder = MUST(open(".", O_RDONLY, 0));
    SHOW(sys(NR_fallocate, reader, 0, 0, 1));
    SHOW(sys(NR_fallocate, folder, 0, 0, 1));
    i32 ends[2];
    MUST(pipe2(ends, 0));
    SHOW(sys(NR_fallocate, ends[1], 0, 0, 1));
    SHOW(sys(NR_fallocate, ends[0], 0, 0, 1));

    say("-- far away");
    SHOW(sys(NR_ftruncate, fd, 0));
    SHOW(sys(NR_pwrite64, fd, "x", 1, 1ll << 40));
    layout("1 TB");
    SHOW(sys(NR_ftruncate, fd, 0x7fffffffffffffff));
    Stat st;
    SHOW(fstat(fd, &st));
    say("%lld", st.size);
    SHOW(sys(NR_pwrite64, fd, "xy", 2, 0x7ffffffffffffffe));
    SHOW(sys(NR_pwrite64, fd, "xy", 2, 0x7ffffffffffff000));
    SHOW(sys(NR_ftruncate, fd, 0));
    layout("empty again");

    say("-- full");
    Statfs before, fs;
    MUST(sys(NR_statfs, ".", &before));
    say("%lld %lld %lld %lld %lld %lld", before.type, before.bsize, before.blocks, before.bfree, before.bavail, before.frsize);
    i64 total = 0, count;
    static char large[65536];
    memset(large, 'b', sizeof large);
    lseek(fd, 0, SEEK_SET);
    while ((count = write(fd, large, 60000)) > 0) total += count;
    say("wrote %lld, then %s", total, result(count));
    layout("full");
    MUST(sys(NR_statfs, ".", &fs));
    say("%lld free", fs.bfree);
    SHOW(write(fd, "x", 1));
    i64 empty = SHOW(open("empty", O_RDWR | O_CREAT, 0600));
    SHOW(write(empty, "x", 1));
    SHOW(sys(NR_ftruncate, empty, 1 << 30));
    SHOW(sys(NR_fallocate, empty, 0, 0, 4096));
    SHOW(sys(NR_fallocate, fd, 3, 0, 8192));
    SHOW(sys(NR_fallocate, empty, 0, 0, 4096 * 3));
    MUST(sys(NR_statfs, ".", &fs));
    say("%lld free", fs.bfree);
    SHOW(sys(NR_fallocate, empty, 0, 0, 4096 * 2));
    SHOW(unlink("f"));
    MUST(sys(NR_statfs, ".", &fs));
    say("%lld free while the file is open", fs.bfree);
    SHOW(close(fd));
    SHOW(close(reader));
    MUST(sys(NR_statfs, ".", &fs));
    say("%lld free, %lld files less than before", fs.bfree, before.ffree - fs.ffree);
    // Writing nothing changes no size.
    fd = MUST(open("g", O_RDWR | O_CREAT, 0600));
    SHOW(sys(NR_pwrite64, fd, "x", 0, 5000));
    layout("nothing written");
    return 0;
}
