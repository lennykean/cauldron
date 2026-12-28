// libc
// Runs command lines. Either one that it gets, or those that the user types:
//
//   launch -c 'ls -l /bin | grep sh | wc -l'
//   launch -q file -c 'ls'    the same, without the terminal: there is no input,
//                             and the output and errors go to a file
//   launch
//
// This is not a shell, because a shell needs fork. It knows quotes and
// backslashes, | < > >> 2> 2>&1 ; && || and & at the end, and it can do `cd` and
// `exit`. It has no variables and no patterns.
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

enum { MAX_WORDS = 256, MAX_PROCESSES = 16 };

extern char **environ;

// --- Reading a command line --------------------------------------------------

// A word, or an operator like | or &&. Operators cannot be quoted.
struct token {
    char *text;
    bool is_operator;
};

static bool is_operator_character(char c) { return c && strchr("|<>;&", c); }

// Splits a line into tokens. The text of the words goes to `out`, which needs as
// much room as twice the line. Returns the number of tokens, or -1.
static int split(const char *line, char *out, struct token *tokens) {
    int count = 0;
    for (;;) {
        while (*line == ' ' || *line == '\t' || *line == '\n') line++;
        if (!*line) break;
        if (count == MAX_WORDS - 1) return -1;
        struct token *token = &tokens[count++];
        *token = (struct token){out, false};
        static const char *const operators[] = {"2>&1", "2>", "&&", "||", ">>", ">", "<", "|", ";", "&"};
        for (size_t i = 0; i < sizeof operators / sizeof *operators; i++) {
            size_t len = strlen(operators[i]);
            if (strncmp(line, operators[i], len)) continue;
            token->is_operator = true;
            memcpy(out, operators[i], len);
            out += len;
            line += len;
            break;
        }
        char quote = 0;
        while (!token->is_operator && *line) {
            char c = *line;
            if (!quote && (c == ' ' || c == '\t' || c == '\n' || is_operator_character(c))) break;
            line++;
            if (c == '\\' && quote != '\'' && *line && (!quote || strchr("\\\"$`", *line))) {
                *out++ = *line++;
            } else if (quote ? c == quote : c == '\'' || c == '"') {
                quote = quote ? 0 : c;
            } else {
                *out++ = c;
            }
        }
        if (quote) return -1;
        *out++ = 0;
    }
    tokens[count] = (struct token){0};
    return count;
}

static bool is(const struct token *token, const char *operator) {
    return token->is_operator && !strcmp(token->text, operator);
}

// Do && || ; or & end the pipeline here?
static bool ends_pipeline(const struct token *token) {
    return !token->text || is(token, "&&") || is(token, "||") || is(token, ";") || is(token, "&");
}

// --- Running programs ----------------------------------------------------------

static bool is_interactive;

// Starts one program of a pipeline. `at` moves to the token behind it.
static pid_t start(struct token **at, int in, int out, bool in_background) {
    char *argv[MAX_WORDS];
    int argc = 0;
    posix_spawn_file_actions_t files;
    posix_spawn_file_actions_init(&files);
    // Pipes are closed in the new program, because they have O_CLOEXEC.
    posix_spawn_file_actions_adddup2(&files, in, 0);
    posix_spawn_file_actions_adddup2(&files, out, 1);
    for (; !ends_pipeline(*at) && !is(*at, "|"); ++*at) {
        if (!(*at)->is_operator) {
            argv[argc++] = (*at)->text;
        } else if (is(*at, "2>&1")) {
            posix_spawn_file_actions_adddup2(&files, 1, 2);
        } else {
            const char *operator = (*at)->text;
            const char *name = (*at)[1].text;
            if (!name || (*at)[1].is_operator) return -EINVAL;
            int flags = *operator == '<' ? O_RDONLY
                : O_WRONLY | O_CREAT | (strcmp(operator, ">>") ? O_TRUNC : O_APPEND);
            int fd = *operator == '<' ? 0 : *operator == '2' ? 2 : 1;
            posix_spawn_file_actions_addopen(&files, fd, name, flags, 0666);
            ++*at;
        }
    }
    argv[argc] = nullptr;
    if (!argc) return -EINVAL;

    posix_spawnattr_t options;
    posix_spawnattr_init(&options);
    // A program in the background gets its own process group, out of reach of
    // Ctrl-C.
    if (in_background) posix_spawnattr_setflags(&options, POSIX_SPAWN_SETPGROUP);
    pid_t pid;
    int error = posix_spawnp(&pid, argv[0], &files, &options, argv, environ);
    posix_spawn_file_actions_destroy(&files);
    if (!error) return pid;
    fprintf(stderr, "%s: %s\n", argv[0], error == ENOENT ? "not found" : strerror(error));
    return -error;
}

static void report(pid_t pid, int status) {
    if (!is_interactive || !status) return;
    // The terminal has shown ^C or something like it, without a new line.
    if (WIFSIGNALED(status)) printf("\n[%d ended by signal %d]\n", pid, WTERMSIG(status));
    else printf("[%d ended with status %d]\n", pid, WEXITSTATUS(status));
}

// Runs programs that are connected by pipes. Returns the status of the last one.
static int run_pipeline(struct token **at) {
    struct token *end = *at;
    while (!ends_pipeline(end)) end++;
    bool in_background = is(end, "&");

    pid_t pids[MAX_PROCESSES];
    int started = 0, status = 0;
    pid_t last = 0;
    for (int in = 0; !ends_pipeline(*at) && started < MAX_PROCESSES;) {
        struct token *next = *at;
        while (!ends_pipeline(next) && !is(next, "|")) next++;
        bool has_next = is(next, "|");
        int pipe_ends[2] = {0, 1};
        if (has_next && pipe2(pipe_ends, O_CLOEXEC)) return 1;
        last = start(at, in, pipe_ends[1], in_background);
        if (last > 0) pids[started++] = last;
        else status = last == -ENOENT ? 127 : 126;
        if (in) close(in);
        if (has_next) close(pipe_ends[1]);
        in = pipe_ends[0];
        *at = next + has_next;
    }
    if (in_background) return 0;
    // Process 1 also gets the children of programs that ended before them. It has
    // to collect those as well, or they fill up the process table.
    while (started > 0) {
        int ended_status;
        pid_t ended = waitpid(-1, &ended_status, 0);
        if (ended < 0) break;
        report(ended, ended_status);
        if (ended == last) {
            status = WIFSIGNALED(ended_status) ? 128 + WTERMSIG(ended_status) : WEXITSTATUS(ended_status);
        }
        for (int i = 0; i < started; i++) {
            if (pids[i] == ended) pids[i] = pids[--started];
        }
    }
    return status;
}

static int run(const char *line) {
    static int status;
    struct token tokens[MAX_WORDS];
    char *text = malloc(2 * strlen(line) + 2);
    int count = split(line, text, tokens);
    if (count < 0) {
        fprintf(stderr, "launch: cannot read this line\n");
        free(text);
        return status = 2;
    }
    struct token *at = tokens;
    while (at->text) {
        const char *name = at->text;
        if (!strcmp(name, "exit") && !at->is_operator) {
            exit(ends_pipeline(at + 1) ? status : atoi(at[1].text));
        } else if (!strcmp(name, "cd") && !at->is_operator && !ends_pipeline(at + 1)) {
            status = chdir(at[1].text) ? 1 : 0;
            if (status) fprintf(stderr, "cd: %s: %s\n", at[1].text, strerror(errno));
            at += 2;
        } else {
            status = run_pipeline(&at);
        }
        // Skip what && and || say not to run.
        while (at->text) {
            bool runs = is(at, "&&") ? !status : is(at, "||") ? status : true;
            if (!ends_pipeline(at)) {
                fprintf(stderr, "launch: cannot read this line\n");
                free(text);
                return status = 2;
            }
            at++;
            if (runs) break;
            while (!ends_pipeline(at)) at++;
        }
    }
    free(text);
    return status;
}

int main(int argc, char **argv) {
    setvbuf(stdout, nullptr, _IONBF, 0);
    for (int option; (option = getopt(argc, argv, "q:c:")) != -1;) {
        if (option == 'c') return run(optarg);
        int in = open("/dev/null", O_RDONLY);
        int out = open(optarg, O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (option != 'q' || in < 0 || out < 0) return 2;
        dup2(in, 0);
        dup2(out, 1);
        dup2(out, 2);
        close(in);
        close(out);
    }
    is_interactive = true;
    static char line[4096];
    for (;;) {
        int status, pid;
        while ((pid = waitpid(-1, &status, WNOHANG)) > 0) report(pid, status);
        printf("$ ");
        ssize_t count = read(0, line, sizeof line - 1);
        if (count <= 0) return 0;
        line[count] = 0;
        run(line);
    }
}
