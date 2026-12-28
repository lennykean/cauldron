extern hidden uintptr_t __wosix_thread;

static inline uintptr_t __get_tp()
{
	return __wosix_thread;
}

#define MC_PC __none[0]
