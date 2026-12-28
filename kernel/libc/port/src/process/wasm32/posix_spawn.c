/* posix_spawn is one wosix call. On Linux, it is a clone, a list of calls and an
 * exec, and it has to look in every directory of PATH from inside the child. */

#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
#include "../fdop.h"
#include "libc.h"
#include "program.h"

#define FDOP_TCSETPGRP 6

/* The file actions have the same numbers here and in wosix. */
_Static_assert(FDOP_CLOSE == WOSIX_SPAWN_CLOSE, "");
_Static_assert(FDOP_DUP2 == WOSIX_SPAWN_DUP, "");
_Static_assert(FDOP_OPEN == WOSIX_SPAWN_OPEN, "");
_Static_assert(FDOP_CHDIR == WOSIX_SPAWN_CHDIR, "");
_Static_assert(FDOP_FCHDIR == WOSIX_SPAWN_FCHDIR, "");
_Static_assert(FDOP_TCSETPGRP == WOSIX_SPAWN_FOREGROUND, "");
/* And so do the flags. */
_Static_assert(POSIX_SPAWN_SETPGROUP == WOSIX_SPAWN_SETPGROUP, "");
_Static_assert(POSIX_SPAWN_SETSIGDEF == WOSIX_SPAWN_SETSIGDEF, "");
_Static_assert(POSIX_SPAWN_SETSIGMASK == WOSIX_SPAWN_SETSIGMASK, "");
_Static_assert(POSIX_SPAWN_SETSID == WOSIX_SPAWN_SETSID, "");

static int spawn(struct wosix_spawn_options *options, const char *path)
{
	options->path = (struct wosix_string){ path, strlen(path) };
	return wosix_spawn(options, sizeof *options);
}

/* Looks for a program in the directories of PATH, as execvp does. */
static int spawn_from_path(struct wosix_spawn_options *options, const char *file)
{
	const char *path = getenv("PATH");
	if (!*file) return -ENOENT;
	if (strchr(file, '/')) return spawn(options, file);
	if (!path) path = "/usr/local/bin:/bin:/usr/bin";
	size_t len = strlen(file);
	if (len > NAME_MAX) return -ENAMETOOLONG;
	int result = -ENOENT;
	for (;;) {
		const char *end = strchrnul(path, ':');
		char name[PATH_MAX + NAME_MAX + 2];
		size_t at = end - path;
		if (at < PATH_MAX) {
			memcpy(name, path, at);
			if (at) name[at++] = '/';
			memcpy(name + at, file, len + 1);
			int pid = spawn(options, name);
			if (pid == -EACCES) result = pid;
			else if (pid != -ENOENT && pid != -ENOTDIR) return pid;
		}
		if (!*end) return result;
		path = end + 1;
	}
}

int posix_spawn(pid_t *restrict res, const char *restrict path,
	const posix_spawn_file_actions_t *fa,
	const posix_spawnattr_t *restrict attr,
	char *const argv[restrict], char *const envp[restrict])
{
	const posix_spawnattr_t none = { 0 };
	if (!attr) attr = &none;
	WOSIX_OPTIONS(options, path, argv, envp);

	/* The list begins with the last action. */
	struct fdop *op = fa ? fa->__actions : 0;
	unsigned count = 0;
	for (struct fdop *at = op; at; at = at->next) count++;
	struct wosix_spawn_action actions[count + 1];
	for (unsigned i = count; op; op = op->next) {
		int has_path = op->cmd == FDOP_OPEN || op->cmd == FDOP_CHDIR;
		actions[--i] = (struct wosix_spawn_action){
			.kind = op->cmd,
			.fd = op->fd,
			.source = op->cmd == FDOP_DUP2 ? op->srcfd : 0,
			.flags = op->cmd == FDOP_OPEN ? op->oflag : 0,
			.mode = op->cmd == FDOP_OPEN ? op->mode : 0,
			.path = { has_path ? op->path : 0, has_path ? strlen(op->path) : 0 },
		};
	}
	options.actions = actions;
	options.actions_count = count;
	/* The new process has the caller's user, and there is no scheduling. */
	options.flags = attr->__flags & (POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF
		| POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSID);
	options.group = attr->__pgrp;
	memcpy(&options.default_signals, &attr->__def, sizeof options.default_signals);
	memcpy(&options.blocked_signals, &attr->__mask, sizeof options.blocked_signals);

	/* posix_spawnp sets __fn. */
	int pid = attr->__fn ? spawn_from_path(&options, path) : spawn(&options, path);
	if (pid < 0) return -pid;
	if (res) *res = pid;
	return 0;
}
