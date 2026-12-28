/* Minimal termcap for xterm-compatible terminals, so GNU less needs no terminal database. */
#include <stdio.h>
#include <string.h>

int tgetent(char *bp, const char *name)
{
	(void)bp;
	if (name != NULL && strcmp(name, "dumb") == 0)
		return 0;
	return 1;
}

int tgetflag(const char *id)
{
	if (id == NULL)
		return 0;
	return strcmp(id, "am") == 0 || strcmp(id, "xn") == 0 || strcmp(id, "bs") == 0;
}

int tgetnum(const char *id)
{
	if (id == NULL)
		return -1;
	if (strcmp(id, "co") == 0)
		return 80;
	if (strcmp(id, "li") == 0)
		return 24;
	if (strcmp(id, "sg") == 0)
		return 0;
	return -1;
}

char *tgetstr(const char *id, char **area)
{
	static const struct { const char *id; const char *seq; } caps[] = {
		{ "ti", "\x1b[?1049h" },
		{ "te", "\x1b[?1049l" },
		{ "cl", "\x1b[H\x1b[2J" },
		{ "ho", "\x1b[H" },
		{ "ce", "\x1b[K" },
		{ "cd", "\x1b[J" },
		{ "cm", "\x1b[%i%d;%dH" },
		{ "sr", "\x1bM" },
		{ "al", "\x1b[L" },
		{ "cr", "\r" },
		{ "bc", "\b" },
		{ "so", "\x1b[7m" },
		{ "se", "\x1b[27m" },
		{ "us", "\x1b[4m" },
		{ "ue", "\x1b[24m" },
		{ "md", "\x1b[1m" },
		{ "mb", "\x1b[5m" },
		{ "me", "\x1b[m" },
		{ "ks", "\x1b[?1h\x1b=" },
		{ "ke", "\x1b[?1l\x1b>" },
		{ "ku", "\x1bOA" },
		{ "kd", "\x1bOB" },
		{ "kr", "\x1bOC" },
		{ "kl", "\x1bOD" },
		{ "kh", "\x1bOH" },
		{ "@7", "\x1bOF" },
		{ "kP", "\x1b[5~" },
		{ "kN", "\x1b[6~" },
		{ "kI", "\x1b[2~" },
		{ "kD", "\x1b[3~" },
		{ "k1", "\x1bOP" },
		{ "kb", "\x7f" },
	};
	if (id == NULL)
		return NULL;
	for (size_t i = 0; i < sizeof(caps) / sizeof(caps[0]); i++) {
		if (strcmp(id, caps[i].id) == 0) {
			if (area == NULL || *area == NULL)
				return (char *)caps[i].seq;
			char *out = *area;
			size_t len = strlen(caps[i].seq) + 1;
			memcpy(out, caps[i].seq, len);
			*area += len;
			return out;
		}
	}
	return NULL;
}

char *tgoto(const char *cap, int col, int row)
{
	static char buf[32];
	(void)cap;
	snprintf(buf, sizeof(buf), "\x1b[%d;%dH", row + 1, col + 1);
	return buf;
}

int tputs(const char *str, int affcnt, int (*putc_fn)(int))
{
	(void)affcnt;
	if (str == NULL)
		return 0;
	while (*str != '\0')
		putc_fn((unsigned char)*str++);
	return 0;
}
