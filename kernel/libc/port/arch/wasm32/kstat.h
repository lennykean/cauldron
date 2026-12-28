/* The same layout as `struct wosix_stat`. */
struct kstat {
	unsigned long long st_dev;
	unsigned long long st_ino;
	unsigned st_mode;
	unsigned st_nlink;
	unsigned st_uid;
	unsigned st_gid;
	unsigned long long st_rdev;
	long long st_size;
	long long st_blocks;
	unsigned st_blksize;
	unsigned __pad;
	long long st_atime_sec;
	long long st_atime_nsec;
	long long st_mtime_sec;
	long long st_mtime_nsec;
	long long st_ctime_sec;
	long long st_ctime_nsec;
};
