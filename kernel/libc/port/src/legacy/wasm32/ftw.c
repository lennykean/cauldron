/* musl calls the function with one argument too many, which wasm does not allow. */

#include <ftw.h>

static int (*callback)(const char *, const struct stat *, int);

static int call(const char *path, const struct stat *st, int type, struct FTW *ftw)
{
	return callback(path, st, type);
}

int ftw(const char *path, int (*fn)(const char *, const struct stat *, int), int fd_limit)
{
	int (*before)(const char *, const struct stat *, int) = callback;
	callback = fn;
	int result = nftw(path, call, fd_limit, FTW_PHYS);
	callback = before;
	return result;
}
