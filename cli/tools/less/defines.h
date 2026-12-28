/* Configuration for GNU less 710 on wosix (musl libc, minimal termcap.c). */
#define SECURE_COMPILE          0
#define SECURE                  SECURE_COMPILE
#define SHELL_ESCAPE            (!SECURE)
#define EXAMINE                 (!SECURE)
#define TAB_COMPLETE_FILENAME   (!SECURE)
#define CMD_HISTORY             1
#define HILITE_SEARCH           1
#define EDITOR                  (!SECURE)
#define EDIT_PGM                "vi"
#define TAGS                    (!SECURE)
#define USERFILE                (!SECURE)
#define GLOB                    (!SECURE)
#define PIPEC                   (!SECURE && HAVE_POPEN)
#define LOGFILE                 (!SECURE)
#define OSC8_LINK               1
#define GNU_OPTIONS             1
#define ONLY_RETURN             0
#define LESSKEYFILE             ".less"
#define LESSKEYFILE_SYS         SYSDIR "/sysless"
#define DEF_LESSKEYINFILE       ".lesskey"
#define LESSKEYINFILE_SYS       SYSDIR "/syslesskey"
#define LESSHISTFILE            ".lesshst"

#define MSDOS_COMPILER          0
#define PATHNAME_SEP            "/"
#define TGETENT_OK              1
#define HAVE_ANSI_PROTOS        1
#define HAVE_PERROR             1
#define HAVE_TIME               1
#define HAVE_SHELL              1
#define DEF_METACHARS           "; *?\t\n'\"()<>[]|&^`#\\$%=~{},"
#define DEF_METAESCAPE          "\\"
#define HAVE_DUP                1
#define HAVE_MEMCPY             1
#define HAVE_STRCHR             1
#define HAVE_STRSTR             1
#define HAVE_LESSKEYSRC         1

#define CMDBUF_SIZE             2048
#define UNGOT_SIZE              200
#define LINEBUF_SIZE            1024
#define OUTBUF_SIZE             1024
#define PROMPT_SIZE             2048
#define TERMBUF_SIZE            2048
#define TERMSBUF_SIZE           1024
#define TAGLINE_SIZE            512
#define TABSTOP_MAX             32
#define LINENUM_POOL            200

#define HAVE_CONST              1
#define HAVE_CTYPE_H            1
#define HAVE_ERRNO              1
#define HAVE_ERRNO_H            1
#define HAVE_FCHMOD             1
#define HAVE_FCNTL_H            1
#define HAVE_FILENO             1
#define HAVE_FSYNC              1
#define HAVE_INTTYPES_H         1
#define HAVE_LIMITS_H           1
#define HAVE_LOCALE             1
#define HAVE_NANOSLEEP          1
#define HAVE_POLL               1
#define HAVE_POPEN              1
#define HAVE_POSIX_REGCOMP      1
#define HAVE_REALPATH           1
#define HAVE_SETTABLE_ERRNO     1
#define HAVE_SIGEMPTYSET        1
#define HAVE_SIGPROCMASK        1
#define HAVE_SIGSETJMP          1
#define HAVE_SIGSET_T           1
#define HAVE_SNPRINTF           1
#define HAVE_STAT               1
#define HAVE_STAT_INO           1
#define HAVE_STDINT_H           1
#define HAVE_STDIO_H            1
#define HAVE_STDLIB_H           1
#define HAVE_STRERROR           1
#define HAVE_STRINGS_H          1
#define HAVE_STRING_H           1
#define HAVE_STRSIGNAL          1
#define HAVE_SYSTEM             1
#define HAVE_SYS_IOCTL_H        1
#define HAVE_SYS_STAT_H         1
#define HAVE_SYS_TYPES_H        1
#define HAVE_SYS_WAIT_H         1
#define HAVE_TERMCAP_H          1
#define HAVE_TERMIOS_FUNCS      1
#define HAVE_TERMIOS_H          1
#define HAVE_TIME_H             1
#define HAVE_TIME_T             1
#define HAVE_TTYNAME            1
#define HAVE_UNISTD_H           1
#define HAVE_UPPER_LOWER        1
#define HAVE_USLEEP             1
#define HAVE_VOID               1
#define RETSIGTYPE              void
#define STDC_HEADERS            1

#define PACKAGE_NAME            "less"
#define PACKAGE_VERSION         "710"
#define PACKAGE_STRING          "less 710"
#define PACKAGE_TARNAME         "less"
#define PACKAGE_BUGREPORT       ""
#define PACKAGE_URL             ""
