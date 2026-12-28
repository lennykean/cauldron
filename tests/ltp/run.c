// The first process of a container: starts a test, and waits until it ends.
//   run PROGRAM [ARGUMENT...]
// LTP does not work without it, because its library must not be process 1.
#include <errno.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 2) return 125;
    pid_t test = fork();
    if (test < 0) {
        perror("fork");
        return 125;
    }
    if (test == 0) {
        // One stream, so that everything is in the right order. And a process group for the
        // test alone, because some of them send a signal to their whole group.
        dup2(1, 2);
        setpgid(0, 0);
        execvp(argv[1], argv + 1);
        perror(argv[1]);
        _exit(127);
    }
    for (;;) {
        int status;
        pid_t pid = wait(&status);
        if (pid < 0 && errno == EINTR) continue;
        if (pid < 0) {
            perror("wait");
            return 125;
        }
        if (pid == test) return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status);
    }
}
