// A small shell with job control, on a terminal that the test controls: it types commands
// and keys, and shows what appears on the screen. The shell works like bash: each job is a
// process group, and the shell gives the terminal to the one in the foreground.
// The terminal does not show what is typed.
#include "terminal.h"

static Gate question;

// ---- The programs that the shell can start

static void cat(void) {
    char line[100];
    ssize_t got;
    say("cat is ready");
    while ((got = read(0, line, sizeof line)) > 0) say("cat got %s", quote(line, got));
    if (got == -1) say("cat: %s", error_name(errno));
}

// Reads one line, without saying anything before.
static void reader(void) {
    char line[100];
    ssize_t got = read(0, line, sizeof line);
    say("reader got %s", quote(line, got));
}

// Sends what it reads to the next program, in capital letters.
static void upper(void) {
    char line[100];
    ssize_t got;
    MUST(write(1, "READY\n", 6));
    while ((got = read(0, line, sizeof line)) > 0) {
        for (ssize_t i = 0; i < got; i++) if (line[i] >= 'a' && line[i] <= 'z') line[i] -= 32;
        MUST(write(1, line, got));
    }
}

static void flood(void) {
    while (write(1, "flood\n", 6) == 6) {}
}

// Reads one line and ends, like `head -1`.
static void first(void) {
    char line[6];
    ssize_t got = read(0, line, sizeof line);
    say("first got %s", quote(line, got));
}

// Works until the test asks for the result.
static void worker(void) {
    say("worker is ready");
    await(question);
    say("worker is done");
    _exit(7);
}

// Uses single keys, and stops itself in the way of vim and less: first it puts back the settings.
static void editor(void) {
    struct termios before;
    MUST(tcgetattr(0, &before));
    make_raw(0);
    say("editor is ready");
    for (char key; read(0, &key, 1) == 1 && key != 'q';) {
        if (key != 26) {
            say("key %s", quote(&key, 1));
            continue;
        }
        MUST(tcsetattr(0, TCSADRAIN, &before));
        MUST(kill(0, SIGTSTP));
        make_raw(0);
        say("editor is back");
    }
    MUST(tcsetattr(0, TCSADRAIN, &before));
}

// Leaves the terminal in raw mode.
static void mess(void) {
    make_raw(0);
}

// Tells what it gets when the shell is gone.
static void survivor(void) {
    on(SIGHUP, count_signal);
    on(SIGCONT, count_signal);
    say("survivor is ready");
    while (!seen[SIGHUP] || !seen[SIGCONT]) sleep_ms(1);
    MUST(dup2(outside, 1));
    say("survivor: SIGHUP %d, SIGCONT %d", seen[SIGHUP], seen[SIGCONT]);
}

static void shell(void);

static const struct { const char *name; void (*work)(void); } programs[] = {
    {"cat", cat}, {"reader", reader}, {"upper", upper}, {"flood", flood}, {"first", first},
    {"worker", worker}, {"editor", editor}, {"mess", mess}, {"survivor", survivor}, {"shell", shell},
};

ROLE(program) {
    for (int i = 0; i < COUNT(programs); i++) if (!strcmp(argv[0], programs[i].name)) programs[i].work();
    return 0;
}

// ---- The shell

typedef struct { int count; pid_t pids[3]; const char *names[3]; } Job;
static Job jobs[5];
static int job_count;
static struct termios own_settings;
static const int shell_signals[] = {SIGINT, SIGQUIT, SIGTSTP, SIGTTIN, SIGTTOU};

static pid_t start(int program, pid_t group, int in, int out, int unused, bool front, bool exec) {
    pid_t pid = MUST(fork());
    // Both do this, because nobody knows who is first.
    setpgid(pid, group ? group : pid);
    if (front) tcsetpgrp(0, group ? group : pid ? pid : getpid());
    if (pid) return pid;
    for (int i = 0; i < COUNT(shell_signals); i++) on(shell_signals[i], SIG_DFL);
    dup2(in, 0);
    dup2(out, 1);
    if (in > 2) close(in);
    if (out > 2) close(out);
    if (unused != -1) close(unused);
    job_count = 0;
    if (exec) execl(self, "program", "@program", programs[program].name, NULL);
    programs[program].work();
    _exit(0);
}

// Waits until all processes of a job have stopped or ended. Then the shell takes the terminal back.
static void wait_for(Job *job) {
    bool stopped = false;
    for (int i = 0; i < job->count; i++) {
        int status = 0;
        if (job->pids[i] == 0) continue;
        MUST(waitpid(job->pids[i], &status, WUNTRACED));
        MUST(tcsetpgrp(0, getpgrp()));
        say("%s: %s", job->names[i], describe(status));
        if (WIFSTOPPED(status)) stopped = true;
        else job->pids[i] = 0;
    }
    MUST(tcsetattr(0, TCSADRAIN, &own_settings));
    if (!stopped) job_count--;
}

// Runs `program | program &`.
static void run(char *line, bool exec) {
    char *end = strstr(line, " &");
    if (end) *end = 0;
    Job *job = &jobs[job_count++];
    *job = (Job){};
    int in = 0;
    for (char *name = strtok(line, " |"); name; name = strtok(NULL, " |")) {
        int index = 0, ends[2] = {-1, 1};
        while (strcmp(programs[index].name, name)) index++;
        bool more = name[strlen(name) + 1] == '|';
        if (more) MUST(pipe(ends));
        job->names[job->count] = programs[index].name;
        job->pids[job->count] = start(index, job->pids[0], in, ends[1], ends[0], !end, exec);
        job->count++;
        if (in) close(in);
        if (more) close(ends[1]);
        in = ends[0];
    }
    if (!end) wait_for(job);
}

// Continues the last job.
static void go_on(bool front) {
    Job *job = &jobs[job_count - 1];
    pid_t group = getpgid(job->pids[0] ? job->pids[0] : job->pids[1]);
    if (front) MUST(tcsetpgrp(0, group));
    // From here on, keys reach the job.
    if (front) say("%s goes on", job->names[0]);
    MUST(kill(-group, SIGCONT));
    if (front) wait_for(job);
}

// Waits until something happens to any job, wherever it runs.
static void news(void) {
    int status = 0;
    pid_t pid = MUST(waitpid(-1, &status, WUNTRACED | WCONTINUED));
    for (int i = 0; i < job_count; i++) {
        for (int j = 0; j < jobs[i].count; j++) {
            if (jobs[i].pids[j] == pid) say("%s: %s", jobs[i].names[j], describe(status));
        }
    }
}

static void shell(void) {
    for (int i = 0; i < COUNT(shell_signals); i++) on(shell_signals[i], SIG_IGN);
    quiet();
    MUST(tcgetattr(0, &own_settings));
    for (;;) {
        char line[100] = "";
        MUST(write(1, "$ ", 2));
        ssize_t got = read(0, line, sizeof line);
        if (got == -1) say("shell: %s", error_name(errno));
        if (got <= 0) break;
        line[got - 1] = 0;
        say("%s", line);
        if (!strcmp(line, "exit")) break;
        else if (!strcmp(line, "fg")) go_on(true);
        else if (!strcmp(line, "bg")) go_on(false);
        else if (!strcmp(line, "news")) news();
        else if (!strncmp(line, "exec ", 5)) run(line + 5, true);
        else run(line, false);
    }
}

// ---- The tests

// Types a command when the shell is ready for it.
static void command(const char *text) {
    expect("$ ");
    press(text);
    press("\n");
    if (!strcmp(text, "fg")) expect(" goes on\r\n");
}

TEST(one_command_after_another) {
    begin(shell);
    command("cat");
    expect("cat is ready\r\n");
    press("one\n");
    press("two\n");
    expect("cat got \"two\\n\"\r\n");
    press("\x04");
    command("reader");
    press("three\n");
    command("exit");
    finish();
}

TEST(started_with_exec) {
    begin(shell);
    command("exec cat");
    expect("cat is ready\r\n");
    press("one\n");
    expect("cat got \"one\\n\"\r\n");
    press("\x03");
    command("exec reader");
    press("two\n");
    command("exit");
    finish();
}

TEST(end_of_file_ends_the_shell) {
    begin(shell);
    command("reader");
    press("\x04");
    expect("$ ");
    press("\x04");
    finish();
}

TEST(interrupt) {
    // The shell goes on.
    begin(shell);
    command("cat");
    expect("cat is ready\r\n");
    press("\x03");
    expect("$ ");
    press("\x03\x1a\x1c");
    press("cat\n");
    expect("cat is ready\r\n");
    press("\x1c");
    command("exit");
    finish();
}

TEST(stop_and_continue) {
    begin(shell);
    command("cat");
    expect("cat is ready\r\n");
    press("\x1a");
    command("fg");
    // It repeats the read that was interrupted.
    press("one\n");
    expect("cat got \"one\\n\"\r\n");
    press("\x1a");
    command("fg");
    press("\x03");
    command("exit");
    finish();
}

TEST(continue_in_background) {
    question = gate();
    begin(shell);
    command("worker");
    expect("worker is ready\r\n");
    press("\x1a");
    command("bg");
    command("news");
    expect("$ ");
    give(question);
    expect("worker is done\r\n");
    press("news\n");
    command("exit");
    finish();
    close_gate(question);
}

TEST(two_jobs) {
    begin(shell);
    command("cat");
    expect("cat is ready\r\n");
    press("\x1a");
    command("reader");
    press("for the reader\n");
    command("fg");
    press("for cat\n");
    expect("cat got \"for cat\\n\"\r\n");
    press("\x04");
    command("exit");
    finish();
}

TEST(background_job_reads) {
    begin(shell);
    command("reader &");
    command("news");
    command("fg");
    press("one\n");
    command("exit");
    finish();
}

TEST(pipeline) {
    begin(shell);
    command("upper | cat");
    expect("cat got \"READY\\n\"\r\n");
    press("one\n");
    expect("cat got \"ONE\\n\"\r\n");
    press("\x04");
    command("exit");
    finish();
}

TEST(pipeline_with_signals) {
    begin(shell);
    command("upper | cat");
    expect("cat got \"READY\\n\"\r\n");
    press("\x1a");
    command("fg");
    press("one\n");
    expect("cat got \"ONE\\n\"\r\n");
    press("\x03");
    command("exit");
    finish();
}

TEST(pipeline_that_nobody_reads) {
    begin(shell);
    command("flood | first");
    command("exit");
    finish();
}

TEST(program_with_a_full_screen) {
    begin(shell);
    command("editor");
    expect("editor is ready\n");
    press("a\x03" "b");
    expect("key \"b\"\n");
    press("\x1a");
    // The shell reads lines again.
    command("reader");
    press("line\n");
    command("fg");
    expect("editor is back\n");
    press("c");
    expect("key \"c\"\n");
    press("q");
    command("exit");
    finish();
}

TEST(settings_after_a_mess) {
    begin(shell);
    command("mess");
    command("reader");
    press("lin\x7fne\n");
    command("exit");
    finish();
}

TEST(shell_in_a_shell) {
    begin(shell);
    command("shell");
    command("cat");
    expect("cat is ready\r\n");
    // This only stops the program in the inner shell.
    press("\x1a");
    command("fg");
    press("\x03");
    command("exit");
    command("reader");
    press("one\n");
    command("exit");
    finish();
}

TEST(shell_ends_before_a_stopped_job) {
    // Nobody could continue it any more. So the kernel sends SIGHUP, and then SIGCONT.
    begin(shell);
    command("survivor");
    expect("survivor is ready\r\n");
    press("\x1a");
    command("exit");
    finish();
    // The job has a new parent. That is this test, if it is process 1.
    while (waitpid(-1, NULL, 0) > 0) {}
}

TEST(signals_about_children) {
    // Shells learn from SIGCHLD that they should call waitpid.
    sigset_t set, before;
    sigemptyset(&set);
    sigaddset(&set, SIGCHLD);
    MUST(sigprocmask(SIG_BLOCK, &set, &before));
    pid_t child = fork();
    if (child == 0) for (;;) pause();
    const int signals[] = {SIGSTOP, SIGCONT, SIGTERM};
    for (int i = 0; i < COUNT(signals); i++) {
        siginfo_t info = {};
        int status = 0;
        MUST(kill(child, signals[i]));
        do MUST(sigwaitinfo(&set, &info));
        while (info.si_pid != child);
        const char *code = info.si_code == CLD_STOPPED ? "CLD_STOPPED" : info.si_code == CLD_CONTINUED ? "CLD_CONTINUED"
            : info.si_code == CLD_KILLED ? "CLD_KILLED" : "another code";
        say("%s %s", code, signal_name(info.si_status));
        pid_t changed = waitpid(child, &status, WNOHANG | WUNTRACED | WCONTINUED);
        say("waitpid: %s, %s", changed == child ? "the child" : "nothing", describe(status));
    }
    MUST(sigprocmask(SIG_SETMASK, &before, NULL));
}
