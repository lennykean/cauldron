// Files that are mapped with MAP_SHARED: random calls that change files, and stores in what is
// mapped from them. Two processes with the same files take turns.
//   mapped [SEED [ROUNDS]]
#include "linux.h"

enum { NR_munmap = 215, NR_mremap = 216, NR_mmap = 222, NR_msync = 227 };
enum { PAGE = 4096, READ = 1, WRITE = 2, MOST_PAGES = 12 };
enum { MFD_ALLOW_SEALING = 2, F_SEAL_SEAL = 1, F_SEAL_SHRINK = 2, F_SEAL_GROW = 4, F_SEAL_WRITE = 8, F_SEAL_FUTURE_WRITE = 16 };

static u32 seed;
static u32 next_random(u32 limit) {
    seed = seed * 1103515245 + 12345;
    return (seed >> 16) % limit;
}

// --- Mapping ---------------------------------------------------------------------------------
//
// With our kernel, the emulator does a part of this work. It is missing here, because these
// programs are wasm. They cannot use addresses in shared memory themselves, but calls can.

static i32 ends[2];

#ifdef __wasm__
__attribute__((import_module("linux_1"), import_name("shared_map")))
i32 shared_map(i32 fd, i64 offset, u32 length, u32 protection);
__attribute__((import_module("linux_1"), import_name("shared_unmap"))) i32 shared_unmap(u32 address, u32 length);

static i64 map(i64 fd, i64 offset, u32 length, u32 protection) {
    i32 address = shared_map((i32)fd, offset, length, protection);
    return address < 0 && address >= -4095 ? address : (i64)(u32)address;
}
static i64 unmap(i64 address, u32 length) { return shared_unmap((u32)address, length); }
static i64 remap(i64 address, u32 old, u32 new) { return sys(NR_mremap, address, old, new, 0, 0); }

static void load(void *to, i64 address, u32 size) {
    MUST(write(ends[1], (void *)(size_t)address, size));
    MUST(read(ends[0], to, size));
}
static void store(i64 address, const void *from, u32 size) {
    MUST(write(ends[1], from, size));
    MUST(read(ends[0], (void *)(size_t)address, size));
}
#else
static i64 map(i64 fd, i64 offset, u32 length, u32 protection) {
    return sys(NR_mmap, 0, length, protection, fd == -1 ? 0x21 : 1, fd, offset);
}
static i64 unmap(i64 address, u32 length) { return sys(NR_munmap, address, length); }
static i64 remap(i64 address, u32 old, u32 new) { return sys(NR_mremap, address, old, new, 1, 0); }

static void load(void *to, i64 address, u32 size) { memcpy(to, (void *)address, size); }
static void store(i64 address, const void *from, u32 size) { memcpy((void *)address, from, size); }
#endif

// --- Files and mappings ------------------------------------------------------------------------

typedef struct {
    const char *name;
    /// To read and write, and to only read.
    i64 fd, reader;
} File;

static File files[3] = {{.name = "a"}, {.name = "b"}, {.name = "c"}};

typedef struct {
    i64 address;
    /// 0 if it is free.
    int count;
    int first;
    bool can_write;
    bool is_there[MOST_PAGES * 2];
    /// Null if the file was replaced by another one.
    File *file;
    i64 last_size;
} Mapping;

static Mapping mappings[16];

static i64 size_of(i64 fd) {
    Stat st;
    MUST(fstat(fd, &st));
    return st.size;
}

static u8 buffer[PAGE * 8];

static u32 sum(const u8 *data, u32 size) {
    u32 result = size;
    for (u32 i = 0; i < size; i++) result = (result ^ data[i]) * 16777619;
    return result;
}

/// The range of the file that a mapping shows at this page, without what is behind the end of
/// the file. Linux sends SIGBUS there, and we do not.
static bool is_visible(const Mapping *mapping, int page) {
    i64 size = mapping->file ? size_of(mapping->file->fd) : mapping->last_size;
    return mapping->is_there[page] && (i64)(mapping->first + page) * PAGE < size;
}

/// Compares the files, and everything that is mapped.
static void look_at_all(void) {
    char text[400];
    size_t at = 0;
    for (size_t i = 0; i < COUNT(files); i++) {
        i64 size = size_of(files[i].fd);
        u32 all = 0;
        for (i64 position = 0; position < size;) {
            i64 length = MUST(sys(NR_pread64, files[i].fd, buffer, sizeof buffer, position));
            all = all * 31 + sum(buffer, length);
            position += length;
            if (length <= 0) break;
        }
        at += format(text + at, sizeof text - at, " %s: %lld %x", files[i].name, size, all);
    }
    for (size_t i = 0; i < COUNT(mappings); i++) {
        u32 all = 0;
        for (int page = 0; page < mappings[i].count; page++) {
            if (!is_visible(&mappings[i], page)) continue;
            load(buffer, mappings[i].address + page * PAGE, PAGE);
            all = all * 31 + sum(buffer, PAGE);
        }
        if (mappings[i].count) at += format(text + at, sizeof text - at, " %d:%x", (int)i, all);
    }
    say("  %s", text);
}

// --- Random calls ----------------------------------------------------------------------------------

static File *some_file(void) { return &files[next_random(COUNT(files))]; }

/// Often at the edge of a page.
static i64 some_position(void) {
    i64 position = next_random(MOST_PAGES) * PAGE;
    return next_random(3) == 0 ? position : position + next_random(PAGE);
}

static u32 some_length(void) {
    switch (next_random(4)) {
        case 0: return PAGE * (1 + next_random(3));
        case 1: return 1 + next_random(16);
        default: return 1 + next_random(PAGE * 2);
    }
}

static void fill(u32 size) {
    for (u32 i = 0; i < size; i++) buffer[i] = 'a' + next_random(26);
}

/// Something that is mapped, or null.
static Mapping *some_mapping(void) {
    Mapping *mapping = &mappings[next_random(COUNT(mappings))];
    return mapping->count ? mapping : 0;
}

/// Finds a range in a mapping where a store does not end the program. Null if there is none.
static Mapping *some_place(bool to_write, int *page, u32 *length) {
    Mapping *mapping = some_mapping();
    if (!mapping || (to_write && !mapping->can_write)) return 0;
    *page = next_random(mapping->count);
    i64 size = mapping->file ? size_of(mapping->file->fd) : mapping->last_size;
    i64 left = size - (i64)(mapping->first + *page) * PAGE, room = 0;
    for (int i = *page; i < mapping->count && mapping->is_there[i]; i++) room += PAGE;
    i64 most = left < room ? left : room;
    if (*length > most) *length = most < 0 ? 0 : most;
    return *length ? mapping : 0;
}

static void map_some(void) {
    size_t free = 0;
    while (free < COUNT(mappings) && mappings[free].count) free++;
    if (free == COUNT(mappings)) return;
    File *file = some_file();
    Mapping new = {.file = file, .first = next_random(MOST_PAGES), .count = 1 + next_random(6)};
    bool is_reader = next_random(4) == 0, wants_to_write = next_random(3) != 0;
    new.address = map(is_reader ? file->reader : file->fd, (i64)new.first * PAGE, new.count * PAGE - next_random(2) * 100,
        wants_to_write ? READ | WRITE : READ);
    say("map %s %d+%d%s%s: %s", file->name, new.first, new.count, is_reader ? " reader" : "",
        wants_to_write ? " to write" : "", new.address < 0 ? error_name(-new.address) : "yes");
    if (new.address < 0) return;
    new.can_write = wants_to_write;
    for (int i = 0; i < new.count; i++) new.is_there[i] = true;
    mappings[free] = new;
}

/// Removes some pages, or all of them.
static void unmap_some(void) {
    Mapping *mapping = some_mapping();
    if (!mapping) return;
    int first = 0, count = mapping->count;
    if (next_random(2) == 0) {
        first = next_random(count);
        count = 1 + next_random(count - first);
    }
    say("unmap %d: %d+%d", (int)(mapping - mappings), first, count);
    for (int page = first; page < first + count; page++) {
        if (mapping->is_there[page]) MUST(unmap(mapping->address + page * PAGE, PAGE));
        mapping->is_there[page] = false;
    }
    bool is_any_left = false;
    for (int page = 0; page < mapping->count; page++) is_any_left |= mapping->is_there[page];
    if (!is_any_left) mapping->count = 0;
}

static void grow_some(void) {
    Mapping *mapping = some_mapping();
    if (!mapping || !mapping->file) return;
    for (int page = 0; page < mapping->count; page++) if (!mapping->is_there[page]) return;
    int count = mapping->count + next_random(3);
    if (count > MOST_PAGES) return;
    i64 address = remap(mapping->address, mapping->count * PAGE, count * PAGE);
    say("grow %d to %d: %s", (int)(mapping - mappings), count, address < 0 ? error_name(-address) : "yes");
    if (address < 0) return;
    mapping->address = address;
    for (int page = mapping->count; page < count; page++) mapping->is_there[page] = true;
    mapping->count = count;
}

static void sync_some(void) {
    int page;
    u32 length = some_length(), flags = next_random(2) ? 4 : 1;
    Mapping *mapping = some_place(false, &page, &length);
    if (!mapping) return;
    say("sync %d: %d, %u bytes: %s", (int)(mapping - mappings), page, length,
        result(sys(NR_msync, mapping->address + page * PAGE, length, flags)));
}

static void store_some(void) {
    int page;
    u32 length = some_length();
    Mapping *mapping = some_place(true, &page, &length);
    if (!mapping) return;
    u32 skip = next_random(length < PAGE ? length : PAGE);
    fill(length - skip);
    store(mapping->address + page * PAGE + skip, buffer, length - skip);
    say("store %d: %d, %u bytes at %u", (int)(mapping - mappings), page, length - skip, skip);
}

static void load_some(void) {
    int page;
    u32 length = some_length();
    Mapping *mapping = some_place(false, &page, &length);
    if (!mapping) return;
    load(buffer, mapping->address + page * PAGE, length);
    say("load %d: %d, %u bytes: %x", (int)(mapping - mappings), page, length, sum(buffer, length));
}

static void write_some(void) {
    File *file = some_file();
    i64 position = some_position();
    u32 length = some_length();
    fill(length);
    say("write %s at %lld, %u bytes: %s", file->name, position, length,
        result(sys(NR_pwrite64, file->fd, buffer, length, position)));
}

static void read_some(void) {
    File *file = some_file();
    i64 position = some_position();
    i64 length = sys(NR_pread64, next_random(2) ? file->reader : file->fd, buffer, some_length(), position);
    say("read %s at %lld: %s, %x", file->name, position, result(length), length < 0 ? 0 : sum(buffer, length));
}

/// The call reads or writes the memory of a mapping of another file.
static void move_some(void) {
    int page;
    u32 length = some_length();
    bool from_file = next_random(2);
    Mapping *mapping = some_place(from_file, &page, &length);
    File *file = some_file();
    if (!mapping || mapping->file == file) return;
    i64 position = some_position();
    say("%s %s at %lld, %d: %d, %u bytes: %s", from_file ? "read from" : "write to", file->name, position,
        (int)(mapping - mappings), page, length,
        result(sys(from_file ? NR_pread64 : NR_pwrite64, file->fd, mapping->address + page * PAGE, length, position)));
}

/// From one file to another one, without the program in between.
static void copy_some(void) {
    File *from = &files[next_random(2)], *to = from == files ? &files[1] : &files[0];
    i64 position = some_position(), target = some_position();
    u32 length = some_length();
    i64 copied;
    if (next_random(2)) {
        copied = sys(NR_copy_file_range, from->fd, &position, to->fd, &target, length, 0);
    } else {
        MUST(lseek(to->fd, target, SEEK_SET));
        copied = sys(NR_sendfile, to->fd, from->fd, &position, length);
    }
    say("copy %s to %s: %s, now at %lld", from->name, to->name, result(copied), position);
}

static void resize_some(void) {
    File *file = some_file();
    i64 size = some_position();
    say("resize %s to %lld: %s", file->name, size, result(sys(NR_ftruncate, file->fd, size)));
}

static void allocate_some(void) {
    File *file = some_file();
    static const u32 modes[] = {0, 1, 3, 3};
    u32 mode = modes[next_random(COUNT(modes))], length = some_length();
    i64 position = some_position();
    say("allocate %s, %u at %lld, %u bytes: %s", file->name, mode, position, length,
        result(sys(NR_fallocate, file->fd, mode, position, length)));
}

static void open_file(File *file) {
    file->fd = MUST(open(file->name, O_RDWR | O_CREAT, 0644));
    file->reader = MUST(open(file->name, O_RDONLY, 0));
}

/// What is mapped of the old file stays.
static void replace_some(void) {
    File *file = some_file();
    i64 size = size_of(file->fd);
    for (size_t i = 0; i < COUNT(mappings); i++) {
        if (mappings[i].count && mappings[i].file == file) mappings[i].file = 0, mappings[i].last_size = size;
    }
    say("replace %s", file->name);
    unlink(file->name);
    close(file->fd);
    close(file->reader);
    open_file(file);
}

static void step(bool can_replace) {
    u32 what = next_random(100);
    if (what < 12) map_some();
    else if (what < 21) unmap_some();
    else if (what < 25) grow_some();
    else if (what < 30) sync_some();
    else if (what < 50) store_some();
    else if (what < 57) load_some();
    else if (what < 70) write_some();
    else if (what < 77) read_some();
    else if (what < 84) move_some();
    else if (what < 88) copy_some();
    else if (what < 94) resize_some();
    else if (what < 98) allocate_some();
    else if (can_replace) replace_some();
    if (next_random(4) == 0) look_at_all();
}

// --- Two processes -----------------------------------------------------------------------------------

/// The ends of two pipes that have the same numbers in both processes.
enum { FROM_PARENT = 20, TO_CHILD, FROM_CHILD, TO_PARENT, FIRST_FILE = 24 };

static void take_turns(i32 from, i32 to, u32 rounds, bool begins) {
    char turn = 't';
    for (u32 i = 0; i < rounds; i++) {
        if (i > 0 || !begins) MUST(read(from, &turn, 1));
        for (int j = 0; j < 5; j++) step(false);
        MUST(write(to, &turn, 1));
    }
    if (begins) MUST(read(from, &turn, 1));
}

static void child(u32 rounds) {
    for (size_t i = 0; i < COUNT(files); i++) {
        files[i].fd = FIRST_FILE + 2 * i;
        files[i].reader = FIRST_FILE + 2 * i + 1;
    }
    take_turns(FROM_PARENT, TO_PARENT, rounds, false);
    // It ends with its mappings, so what it has stored has to get to the files now.
}

static void with_child(u32 rounds) {
    i32 there[2], back[2];
    MUST(pipe2(there, 0));
    MUST(pipe2(back, 0));
    i64 numbers[] = {there[0], there[1], back[0], back[1]};
    for (int i = 0; i < 4; i++) MUST(sys(NR_dup3, numbers[i], FROM_PARENT + i, 0));
    for (size_t i = 0; i < COUNT(files); i++) {
        MUST(sys(NR_dup3, files[i].fd, FIRST_FILE + 2 * i, 0));
        MUST(sys(NR_dup3, files[i].reader, FIRST_FILE + 2 * i + 1, 0));
    }
    char arguments[2][16];
    format(arguments[0], 16, "child%u", next_random(10000));
    format(arguments[1], 16, "%u", rounds);
    i64 pid = MUST(run(arguments[0], arguments[1]));
    take_turns(FROM_CHILD, TO_CHILD, rounds, true);
    say("child: %s", outcome(pid));
    for (int i = FROM_PARENT; i < FIRST_FILE + 6; i++) close(i);
    for (int i = 0; i < 4; i++) close(numbers[i]);
    look_at_all();
}

static void unmap_all(void) {
    for (size_t i = 0; i < COUNT(mappings); i++) {
        for (int page = 0; page < mappings[i].count; page++) {
            if (mappings[i].is_there[page]) MUST(unmap(mappings[i].address + page * PAGE, PAGE));
        }
        mappings[i].count = 0;
    }
}

// --- What does not work --------------------------------------------------------------------------------

#define SHOW_MAP(...) ({ i64 mapped = map(__VA_ARGS__); \
    say("map(%s): %s", #__VA_ARGS__, mapped < 0 ? error_name(-mapped) : "yes"); mapped; })

static void errors(void) {
    i64 fd = MUST(open("e", O_RDWR | O_CREAT, 0644)), writer = MUST(open("e", O_WRONLY, 0));
    i64 path = MUST(open("e", O_PATH, 0)), folder = MUST(open(".", O_RDONLY, 0));
    i64 null = MUST(open("/dev/null", O_RDWR, 0)), zero = MUST(open("/dev/zero", O_RDWR, 0));
    SHOW_MAP(fd, 0, 0, READ);
    SHOW_MAP(fd, 1, PAGE, READ);
    SHOW_MAP(fd, 100, PAGE, READ);
    SHOW_MAP(77, 0, PAGE, READ);
    SHOW_MAP(writer, 0, PAGE, READ);
    SHOW_MAP(writer, 0, PAGE, WRITE);
    SHOW_MAP(path, 0, PAGE, READ);
    SHOW_MAP(folder, 0, PAGE, READ);
    SHOW_MAP(null, 0, PAGE, READ);
    SHOW_MAP(ends[0], 0, PAGE, READ);
    SHOW_MAP(ends[1], 0, PAGE, READ);
    i64 address = SHOW_MAP(zero, 0, PAGE, READ | WRITE);
    store(address, "zero", 5);
    load(buffer, address, 5);
    say("%s", buffer);
    MUST(unmap(address, PAGE));
    address = SHOW_MAP(zero, 0, PAGE, READ);
    load(buffer, address, 5);
    say("another one: %d", buffer[0]);
    MUST(unmap(address, PAGE));
    // The end of a file is not the end of the mapping.
    SHOW_MAP(fd, 0x7ffffffff000, PAGE, READ);
    for (i64 i = fd; i <= zero; i++) close(i);
}

static void seals(void) {
    i64 fd = SHOW(sys(NR_memfd_create, "sealed", MFD_ALLOW_SEALING));
    MUST(sys(NR_ftruncate, fd, 2 * PAGE));
    i64 address = MUST(map(fd, 0, PAGE, READ | WRITE));
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK | F_SEAL_GROW));
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE));
    MUST(unmap(address, PAGE));
    // The program could make this one writable at any time.
    address = MUST(map(fd, 0, PAGE, READ));
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE));
    MUST(unmap(address, PAGE));
    address = MUST(map(fd, 0, PAGE, READ | WRITE));
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_FUTURE_WRITE));
    store(address, "after the seal", 15);
    SHOW(sys(NR_pwrite64, fd, "a", 1, 0));
    SHOW(sys(NR_pread64, fd, buffer, 100, 0));
    say("%s", buffer);
    MUST(unmap(address, PAGE));
    SHOW(sys(NR_pread64, fd, buffer, 100, 0));
    say("%s", buffer);
    SHOW_MAP(fd, 0, PAGE, READ | WRITE);
    address = SHOW_MAP(fd, 0, PAGE, READ);
    SHOW(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE));
    SHOW(fcntl(fd, F_GET_SEALS, 0));
    MUST(unmap(address, PAGE));
    close(fd);
}

int main(int argc, char **argv) {
    MUST(pipe2(ends, O_CLOEXEC));
    if (argc > 2 && starts_with(argv[1], "child")) {
        seed = parse(argv[1] + 5);
        child(parse(argv[2]));
        return 0;
    }
    seed = argc > 1 ? parse(argv[1]) : 1;
    u32 rounds = argc > 2 ? parse(argv[2]) : 3000;
    errors();
    seals();
    for (size_t i = 0; i < COUNT(files); i++) open_file(&files[i]);
    for (u32 i = 0; i < rounds; i++) step(true);
    look_at_all();
    with_child(rounds / 20);
    unmap_all();
    look_at_all();
    return 0;
}
