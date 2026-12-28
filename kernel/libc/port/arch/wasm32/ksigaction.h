#include <features.h>

/* The same layout as `struct wosix_sigaction`. */
struct k_sigaction {
	void (*handler)(int);
	unsigned long flags;
	unsigned mask[2];
};
