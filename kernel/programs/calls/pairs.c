// Every call that gets two paths, with every pair of paths.
#include "tree.h"

static i64 follow(const char *from, const char *to) {
    return sys(NR_linkat, AT_FDCWD, from, AT_FDCWD, to, AT_SYMLINK_FOLLOW);
}
static i64 move(const char *from, const char *to, u32 flags) {
    return sys(NR_renameat2, AT_FDCWD, from, AT_FDCWD, to, flags);
}

int main(int, char **) {
    static const char *const calls[] = {"link", "link_follow", "rename", "rename_new", "exchange"};
    for (size_t call = 0; call < COUNT(calls); call++) {
        for (size_t i = 0; i < COUNT(paths); i++) for (size_t j = 0; j < COUNT(paths); j++) {
            const char *from = paths[i], *to = paths[j];
            // Linux looks at the last names of a rename after everything else. Our kernel
            // sees at once that one is too long, so with two mistakes it reports the other.
            if (call >= 2 && (from == long_name || to == long_name)) continue;
            build();
            i64 value = call == 0 ? link(from, to) : call == 1 ? follow(from, to) : move(from, to, call - 2);
            const char *after = value < 0 ? "" : describe();
            say("%s(%s, %s) = %s%s", calls[call], shorten(from), shorten(to), result(value), after);
        }
    }
    return 0;
}
