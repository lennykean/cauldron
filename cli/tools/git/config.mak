# What git's Makefile has to know about wosix, and what we leave out. build.sh copies this into
# git's sources.
prefix = /opt/cauldron
# System settings are where every distribution has them, because people and images put them there.
sysconfdir = /etc

# Alpine has these, for musl.
NO_REGEX = YesPlease
NO_SYS_POLL_H = 1
ICONV_OMITS_BOM = Yes
# For `git grep -P`. build.sh says where it is.
USE_LIBPCRE = YesPlease
# Translations and scripts need languages that we do not have.
NO_GETTEXT = YesPlease
NO_PERL = YesPlease
NO_PYTHON = YesPlease
NO_TCLTK = YesPlease
# Only for pushing to a server that has nothing but WebDAV.
NO_EXPAT = YesPlease
# git has its own SHA-1, and libcurl brings its own TLS.
NO_OPENSSL = YesPlease
NO_RUST = YesPlease

# Threads and shared memory. git reads files instead.
NO_PTHREADS = YesPlease
NO_MMAP = YesPlease

HAVE_ALLOCA_H = YesPlease
HAVE_PATHS_H = YesPlease
HAVE_DEV_TTY = YesPlease
HAVE_CLOCK_GETTIME = YesPlease
HAVE_CLOCK_MONOTONIC = YesPlease
HAVE_GETDELIM = YesPlease
FREAD_READS_DIRECTORIES = UnfortunatelyYes
CSPRNG_METHOD = getrandom
PROCFS_EXECUTABLE_PATH = /proc/self/exe

# One program, and relative links to it.
INSTALL_SYMLINKS = 1
COMPUTE_HEADER_DEPENDENCIES = no
CFLAGS = -O2
