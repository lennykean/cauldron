// Nobody can write to a program while it runs, or run one that somebody writes to: ETXTBSY.
// Package managers put a new file in its place, and `cp -f` deletes the old one first.
// wrong in qemu: running after_the_end two_at_once open_for_writing scripts itself
#include "tools.h"

ROLE(sleeper) {
    (void)argv;
    say("runs");
    char byte;
    read(0, &byte, 1);
    return 0;
}

static void copy(const char *from, const char *to) {
    char command[300];
    snprintf(command, sizeof command, "cp %s %s && chmod 755 %s", from, to, to);
    MUST(system(command));
}

static int run(const char *path, int *end) {
    int ends[2];
    MUST(pipe2(ends, O_CLOEXEC));
    pid_t child = fork();
    if (child == 0) {
        dup2(ends[0], 0);
        execl(path, path, "@sleeper", NULL);
        say("execl(%s): %s", path, error_name(errno));
        _exit(1);
    }
    close(ends[0]);
    *end = ends[1];
    return child;
}

static int finish(int child, int end) {
    int status;
    close(end);
    waitpid(child, &status, 0);
    return status;
}

static void attempts(const char *path) {
    SHOW(opens(path, O_RDONLY));
    SHOW(opens(path, O_WRONLY));
    SHOW(opens(path, O_RDWR));
    SHOW(opens(path, O_RDWR | O_CREAT));
    SHOW(opens(path, O_RDWR | O_CREAT | O_EXCL));
    SHOW(opens(path, O_RDONLY | O_TRUNC));
    SHOW(opens(path, O_WRONLY | O_TRUNC));
    SHOW(opens(path, 3));
    SHOW(opens(path, O_PATH));
    SHOW(truncate(path, 5));
    SHOW(truncate(path, size_of(path)));
    SHOW(chmod(path, 0755));
    SHOW(utimensat(AT_FDCWD, path, NULL, 0));
    SHOW(access(path, W_OK));
}

TEST(running) {
    copy(self, "tool");
    int end, child = run("./tool", &end);
    usleep(300000);
    attempts("tool");
    // The usual way around it.
    SHOW(link("tool", "second"));
    SHOW(opens("second", O_WRONLY));
    SHOW(rename("tool", "third"));
    SHOW(opens("third", O_WRONLY));
    SHOW(unlink("third"));
    SHOW(unlink("second"));
    copy(self, "tool");
    SHOW(opens("tool", O_WRONLY));
    say("status %d", finish(child, end));
    SHOW(unlink("tool"));
}

TEST(after_the_end) {
    copy(self, "tool");
    int end, child = run("./tool", &end);
    usleep(300000);
    SHOW(opens("tool", O_WRONLY));
    say("status %d", finish(child, end));
    SHOW(opens("tool", O_WRONLY));
    SHOW(unlink("tool"));
}

TEST(two_at_once) {
    copy(self, "tool");
    int ends[2], children[2];
    for (int i = 0; i < 2; i++) children[i] = run("./tool", &ends[i]), usleep(300000);
    SHOW(opens("tool", O_WRONLY));
    say("status %d", finish(children[0], ends[0]));
    SHOW(opens("tool", O_WRONLY));
    say("status %d", finish(children[1], ends[1]));
    SHOW(opens("tool", O_WRONLY));
    unlink("tool");
}

TEST(open_for_writing) {
    copy(self, "tool");
    int status;
    pid_t child = fork();
    if (child == 0) {
        int fd = open("tool", O_WRONLY);
        execl("./tool", "./tool", "@nothing", NULL);
        say("execl while it is open here: %s", error_name(errno));
        close(fd);
        _exit(0);
    }
    waitpid(child, &status, 0);
    int fd = MUST(open("tool", O_RDWR));
    child = fork();
    if (child == 0) {
        execl("./tool", "./tool", "@nothing", NULL);
        say("execl while it is open in the parent: %s", error_name(errno));
        _exit(0);
    }
    waitpid(child, &status, 0);
    close(fd);
    // Reading is no problem.
    int end;
    fd = MUST(open("tool", O_RDONLY));
    child = run("./tool", &end);
    usleep(300000);
    say("status %d", finish(child, end));
    close(fd);
    unlink("tool");
}

TEST(scripts) {
    write_file("script", "#!/bin/sh\necho the script runs\n");
    MUST(chmod("script", 0755));
    int fd = MUST(open("script", O_WRONLY)), status;
    pid_t child = fork();
    if (child == 0) {
        execl("./script", "./script", NULL);
        say("execl: %s", error_name(errno));
        _exit(0);
    }
    waitpid(child, &status, 0);
    close(fd);
    write_file("script", "#!/bin/sh\necho 'echo changed while it runs' > script && echo so it is\n");
    SHOW(system("./script"));
    unlink("script");
}

TEST(itself) {
    SHOW(opens(self, O_WRONLY));
    SHOW(opens("/proc/self/exe", O_WRONLY));
    SHOW(opens("/proc/self/exe", O_RDONLY));
}
