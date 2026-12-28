/* Turns the arguments of execve into those of wosix. */

#include <string.h>
#include "wosix.h"

static inline unsigned wosix_count(char *const *list)
{
	unsigned count = 0;
	while (list && list[count]) count++;
	return count;
}

static inline void wosix_strings(struct wosix_string *to, char *const *list, unsigned count)
{
	for (unsigned i = 0; i < count; i++) to[i] = (struct wosix_string){ list[i], strlen(list[i]) };
}

/* Declares `options` for a program. The arrays last as long as the function, and
 * so may not be in one that is called in a loop with other files. */
#define WOSIX_OPTIONS(options, file, argv, envp) \
	unsigned argc = wosix_count(argv), envc = wosix_count(envp); \
	struct wosix_string strings[argc + envc + 1]; \
	wosix_strings(strings, argv, argc); \
	wosix_strings(strings + argc, envp, envc); \
	struct wosix_spawn_options options = { \
		.path = { file, strlen(file) }, \
		.args = strings, .args_count = argc, \
		.env = strings + argc, .env_count = envc, \
	}
