// Starting scripts, and finding programs in PATH.
// wrong in qemu: deep_nesting
#include "test.h"

// Runs a call of exec in a child, which says why if it fails.
#define TRY(call) do { \
    pid_t tried = FORK(call; say("%s: %s", #call, error_name(errno)); _exit(77)); \
    say("%s", outcome(tried)); } while (0)

static void write_script(const char *path, const char *text) {
    write_file(path, text);
    chmod(path, 0755);
}

TEST(shell_script) {
    write_script("script", "#!/bin/sh\necho \"$0 with $# arguments: $1, $2\"\nexit 3\n");
    TRY(execl("./script", "this name gets lost", "first", "the second", NULL));
    TRY(execl("script", "x", NULL));
    char path[PATH_MAX];
    say("%s", outcome(FORK(execl(realpath("script", path), "x", "1", "2", "3", NULL))));
    unlink("script");
}

// printf repeats its text for each argument, so this shows what the interpreter gets.
TEST(interpreter_arguments) {
    write_script("script", "#!/usr/bin/printf <%s>\\n\n");
    TRY(execl("./script", "x", "first", "", "a b", NULL));
    write_script("script", "#! \t /usr/bin/printf  more words are one argument: <%s>\\n \t \n");
    TRY(execl("./script", "x", "first", NULL));
    write_script("script", "#!/bin/echo");
    TRY(execl("./script", "x", "no end of the line", NULL));
    unlink("script");
}

TEST(script_that_starts_a_script) {
    write_script("inner", "#!/usr/bin/printf <%s>\\n\n");
    write_script("outer", "#!./inner argument\n");
    TRY(execl("./outer", "x", "first", NULL));
    unlink("outer");
    unlink("inner");
}

TEST(deep_nesting) {
    write_script("script0", "#!/bin/echo\n");
    for (int i = 1; i < 8; i++) {
        char name[20], text[20];
        snprintf(name, sizeof name, "script%d", i);
        snprintf(text, sizeof text, "#!./script%d\n", i - 1);
        write_script(name, text);
    }
    TRY(execl("./script3", "x", NULL));
    TRY(execl("./script4", "x", NULL));
    TRY(execl("./script5", "x", NULL));
    for (int i = 0; i < 8; i++) {
        char name[20];
        snprintf(name, sizeof name, "script%d", i);
        unlink(name);
    }
}

TEST(bad_interpreters) {
    write_script("script", "#!/missing/program\n");
    TRY(execl("./script", "x", NULL));
    // Written on Windows: the name of the interpreter ends with \r.
    write_script("script", "#!/bin/sh\r\necho\r\n");
    TRY(execl("./script", "x", NULL));
    write_file("text", "text");
    write_script("script", "#!./text\n");
    TRY(execl("./script", "x", NULL));
    write_script("script", "#!/tmp\n");
    TRY(execl("./script", "x", NULL));
    write_script("script", "#!\necho\n");
    TRY(execl("./script", "x", NULL));
    write_script("script", "#!/bin/sh\n");
    chmod("script", 0644);
    TRY(execl("./script", "x", NULL));
    unlink("script");
    unlink("text");
}

// The kernel refuses it, and then shells run it themselves.
TEST(without_interpreter) {
    write_script("script", "echo \"$0 with $# arguments\"\nexit 4\n");
    TRY(execl("./script", "x", NULL));
    say("%s", describe(system("./script first second")));
    say("%s", describe(system("PATH=/nowhere:$PWD; script first")));
    write_script("script", "");
    TRY(execl("./script", "x", NULL));
    say("an empty one: %s", describe(system("./script")));
    unlink("script");
}

ROLE(names) {
    char file[PATH_MAX] = "";
    MUST(readlink("/proc/self/exe", file, sizeof file - 1));
    say("  exe is this program: %d", !strcmp(strrchr(file, '/'), "/exec_scripts"));
    const char *comm = read_file("/proc/self/comm");
    say("  comm: %.*s", (int)strcspn(comm, "\n"), comm);
    for (int i = 0; i < argc; i++) say("  <%s>", argv[i]);
    return 0;
}

TEST(names_in_proc) {
    char text[PATH_MAX + 20];
    snprintf(text, sizeof text, "#!%s @names\n", self);
    write_script("a-script", text);
    TRY(execl("./a-script", "x", "first", NULL));
    unlink("a-script");
}

TEST(through_a_file_descriptor) {
    write_script("script", "#!/usr/bin/printf %.8s\\n\n");
    char *arguments[] = {"x", NULL};
    int fd = MUST(open("script", O_RDONLY));
    TRY(fexecve(fd, arguments, environ));
    // The interpreter could not open it.
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    TRY(fexecve(fd, arguments, environ));
    close(fd);
    unlink("script");
}

TEST(busy_script) {
    write_script("script", "#!/bin/echo\n");
    int fd = MUST(open("script", O_WRONLY));
    TRY(execl("./script", "x", NULL));
    close(fd);
    TRY(execl("./script", "x", NULL));
    unlink("script");
}

TEST(path) {
    char *before = strdup(getenv("PATH")), *arguments[] = {"program", "argument", NULL};
    const char *folders[] = {"one", "two", "three"};
    for (int i = 0; i < 3; i++) mkdir(folders[i], 0755);
    write_script("two/program", "#!/bin/echo\n");
    write_script("three/program", "#!/bin/echo\n");
    setenv("PATH", "missing:one:two:three", 1);
    TRY(execvp("program", arguments));
    // Goes on after a file that it must not run.
    write_file("one/program", "#!/bin/echo\n");
    TRY(execvp("program", arguments));
    mkdir("one/folder", 0755);
    TRY(execvp("folder", arguments));
    TRY(execvp("nothing", arguments));
    setenv("PATH", "one", 1);
    TRY(execvp("program", arguments));
    TRY(execvp("./three/program", arguments));
    TRY(execvp("", arguments));
    // An empty part means the current folder.
    rename("three/program", "program");
    setenv("PATH", "one::two", 1);
    TRY(execvp("program", arguments));
    TRY(execlp("program", "x", "with execlp", NULL));
    setenv("PATH", before, 1);
    free(before);
    for (int i = 0; i < 4; i++) unlink((const char *[]){"program", "one/program", "two/program", "one/folder"}[i]);
    rmdir("one/folder");
    for (int i = 0; i < 3; i++) rmdir(folders[i]);
}

TEST(programs_of_the_image) {
    TRY(execlp("sh", "sh", "-c", "echo $0; exec echo one more", NULL));
    TRY(execlp("env", "env", "-i", "A=1", "/usr/bin/env", NULL));
    TRY(execlp("sh", "sh", "-c", "for i in 1 2 3; do sh -c \"exit $i\"; echo $?; done; nothing-like-that 2>/dev/null; echo $?; /tmp 2>/dev/null; echo $?", NULL));
}
