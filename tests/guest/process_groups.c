// Process groups and sessions, orphans, daemons and process 1.
// wrong in qemu: names_in_proc
#include "test.h"
#include <sys/prctl.h>

enum { NOBODY = 99999999 };

// Sends a process number to somebody else.
static void tell(Gate to, pid_t number) { MUST(write(to.give, &number, sizeof number)); }
static pid_t hear(Gate from) {
    pid_t number = 0;
    MUST(read(from.wait, &number, sizeof number));
    return number;
}

TEST(groups) {
    Gate go = gate();
    pid_t first = FORK(await(go)), second = FORK(await(go));
    say("a child starts in the group of its parent: %d", getpgid(first) == getpgrp());
    SHOW(setpgid(first, first));
    say("the first one leads a group: %d", getpgid(first) == first);
    SHOW(setpgid(second, first));
    say("the second one is in it: %d", getpgid(second) == first);
    SHOW(setpgid(first, getpgrp()));
    SHOW(setpgid(second, getpgrp()));
    say("both are back: %d", getpgid(first) == getpgrp() && getpgid(second) == getpgrp());
    give(go);
    give(go);
    say("%s", outcome(first));
    say("%s", outcome(second));
    pid_t child = FORK(
        SHOW(setpgid(0, 0));
        say("a child can also do it for itself: %d", getpgrp() == getpid());
        pid_t grandchild = FORK(say("the grandchild is in the same group: %d", getpgrp() == getppid()));
        say("%s", outcome(grandchild));
    );
    say("%s", outcome(child));
    close_gate(go);
}

ROLE(wait) {
    Gate go = {atoi(argv[0]), -1}, ready = {-1, atoi(argv[1])};
    give(ready);
    await(go);
    return 0;
}

static pid_t start_role_wait(Gate go, Gate ready) {
    char numbers[2][12];
    snprintf(numbers[0], sizeof numbers[0], "%d", go.wait);
    snprintf(numbers[1], sizeof numbers[1], "%d", ready.give);
    pid_t child = FORK(
        fcntl(go.wait, F_SETFD, 0);
        fcntl(ready.give, F_SETFD, 0);
        execl(self, self, "@wait", numbers[0], numbers[1], NULL);
        _exit(99);
    );
    await(ready);
    return child;
}

TEST(group_errors) {
    Gate go = gate(), ready = gate();
    pid_t child = FORK(await(go));
    pid_t other = FORK(await(go));
    pid_t leader = FORK(
        setsid();
        give(ready);
        await(go);
    );
    await(ready);
    pid_t executed = start_role_wait(go, ready);
    SHOW(setpgid(child, -1));
    SHOW(setpgid(NOBODY, 0));
    SHOW(getpgid(NOBODY));
    say("a group that does not exist: %s", result(setpgid(child, NOBODY)));
    say("a process that leads no group: %s", result(setpgid(child, other)));
    say("a child that has called exec: %s", result(setpgid(executed, executed)));
    say("a child in another session: %s", result(setpgid(leader, leader)));
    say("joining a group in another session: %s", result(setpgid(child, leader)));
    say("the parent of this one: %s", outcome(FORK(SHOW(setpgid(getppid(), 0)))));
    for (int i = 0; i < 4; i++) give(go);
    for (int i = 0; i < 4; i++) MUST(wait(NULL));
    close_gate(go);
    close_gate(ready);
}

TEST(waiting_for_a_group) {
    Gate go = gate(), ready = gate();
    pid_t first = FORK(give(ready); await(go); _exit(1));
    pid_t second = FORK(await(ready); _exit(2));
    MUST(setpgid(first, first));
    int status;
    pid_t ended = waitpid(0, &status, 0);
    say("own group: the second one %d, %s", ended == second, describe(status));
    ended = waitpid(0, &status, 0);
    say("own group again: %s", result(ended));
    ended = waitpid(-first, &status, WNOHANG);
    say("the other group: %s", result(ended));
    give(go);
    ended = waitpid(-first, &status, 0);
    say("the other group: the first one %d, %s", ended == first, describe(status));
    ended = waitpid(-first, &status, 0);
    say("the other group again: %s", result(ended));
    close_gate(go);
    close_gate(ready);
}

// In a pipeline, the first program leads the group and often ends first.
TEST(leader_has_ended) {
    Gate go = gate();
    pid_t leader = FORK(setpgid(0, 0); await(go));
    setpgid(leader, leader);
    pid_t member = FORK(await(go));
    MUST(setpgid(member, leader));
    pid_t late = FORK(await(go));
    kill(leader, SIGKILL);
    siginfo_t info;
    MUST(waitid(P_PID, leader, &info, WEXITED | WNOWAIT));
    say("nobody has waited for the leader: %s", result(setpgid(late, leader)));
    say("%s", outcome(leader));
    MUST(setpgid(late, getpgrp()));
    say("somebody has waited for it: %s", result(setpgid(late, leader)));
    say("signals still reach the group: %s", result(kill(-leader, SIGTERM)));
    say("%s", outcome(member));
    say("%s", outcome(late));
    say("now it is empty: %s", result(kill(-leader, SIGTERM)));
    close_gate(go);
}

TEST(sessions) {
    Gate ready = gate(), go = gate();
    pid_t child = FORK(
        say("a child starts in the session of its parent: %d", getsid(0) == getsid(getppid()));
        say("setsid returns the own number: %d", setsid() == getpid());
        say("it leads a session %d and a group %d", getsid(0) == getpid(), getpgrp() == getpid());
        say("a leader cannot do it again: %s", result(setsid()));
        pid_t grandchild = FORK(say("the grandchild is in the session %d and the group %d",
            getsid(0) == getppid(), getpgrp() == getppid()));
        outcome(grandchild);
        give(ready);
        await(go);
    );
    await(ready);
    say("the parent sees it too: session %d, group %d", getsid(child) == child, getpgid(child) == child);
    give(go);
    say("%s", outcome(child));
    child = FORK(
        setpgid(0, 0);
        say("somebody who leads a group: %s", result(setsid()));
    );
    say("%s", outcome(child));
    SHOW(getsid(NOBODY));
    close_gate(ready);
    close_gate(go);
}

TEST(groups_in_proc) {
    Gate go = gate(), ready = gate();
    pid_t child = FORK(setsid(); give(ready); await(go));
    await(ready);
    char path[64], state;
    int parent = 0, group = 0, session = 0;
    snprintf(path, sizeof path, "/proc/%d/stat", child);
    const char *text = strrchr(read_file(path), ')');
    int found = text ? sscanf(text, ") %c %d %d %d", &state, &parent, &group, &session) : 0;
    say("%d values: parent %d, group %d, session %d", found, parent == getpid(), group == child, session == child);
    give(go);
    say("%s", outcome(child));
    close_gate(go);
    close_gate(ready);
}

// The program is process 1 in its container. Its child ends, and it gets the grandchildren.
TEST(orphan) {
    Gate number = gate(), end = gate(), go = gate();
    pid_t child = FORK(
        pid_t own = getpid();
        FORK(
            say("its parent is the one who started it: %d", getppid() == own);
            tell(number, getpid());
            await(go);
            say("now its parent is process %d", getppid());
            _exit(3);
        );
        await(end);
    );
    pid_t grandchild = hear(number);
    give(end);
    say("%s", outcome(child));
    give(go);
    say("this program is process %d and waits for the grandchild: %s", getpid(), outcome(grandchild));
    close_gate(number);
    close_gate(end);
    close_gate(go);
}

TEST(orphans_of_a_killed_process) {
    Gate number = gate(), go = gate();
    pid_t child = FORK(
        for (int i = 0; i < 3; i++) tell(number, FORK(await(go); _exit(getppid() == 1 ? 10 + i : 1)));
        // This one ends at once, and nobody waits for it.
        tell(number, FORK(_exit(13)));
        await(go);
    );
    pid_t orphans[4];
    for (int i = 0; i < 4; i++) orphans[i] = hear(number);
    MUST(kill(child, SIGKILL));
    say("%s", outcome(child));
    for (int i = 0; i < 3; i++) give(go);
    for (int i = 0; i < 4; i++) say("%s", outcome(orphans[i]));
    SHOW(wait(NULL));
    close_gate(number);
    close_gate(go);
}

// Service managers and `docker run --init` use this.
TEST(subreaper) {
    Gate go = gate();
    pid_t manager = FORK(
        SHOW(prctl(PR_SET_CHILD_SUBREAPER, 1));
        int is = 0;
        SHOW(prctl(PR_GET_CHILD_SUBREAPER, &is));
        say("this process is one: %d", is);
        pid_t own = getpid();
        pid_t child = FORK(
            prctl(PR_GET_CHILD_SUBREAPER, &is);
            say("its child is one: %d", is);
            FORK(
                await(go);
                say("the parent of the orphan is process 1: %d, the manager: %d", getppid() == 1, getppid() == own);
                _exit(5);
            );
        );
        say("%s", outcome(child));
        give(go);
        int status = 0;
        MUST(wait(&status));
        say("the manager waits for the orphan: %s", describe(status));
    );
    say("%s", outcome(manager));
    close_gate(go);
}

static volatile sig_atomic_t got;
static void remember(int number) { got = number; }

// A process wants a signal when its parent ends.
static void orphan_with_signal(int number, void (*handler)(int)) {
    Gate ready = gate(), end = gate(), go = gate();
    pid_t child = FORK(
        FORK(
            signal(number, handler);
            MUST(prctl(PR_SET_PDEATHSIG, number));
            tell(ready, getpid());
            await(go);
            say("it got %s", signal_name(got));
        );
        await(end);
    );
    pid_t grandchild = hear(ready);
    give(end);
    outcome(child);
    give(go);
    say("the orphan: %s", outcome(grandchild));
    close_gate(ready);
    close_gate(end);
    close_gate(go);
}

TEST(parent_death_signal) {
    pid_t child = FORK(
        SHOW(prctl(PR_SET_PDEATHSIG, SIGTERM));
        int is = -1;
        SHOW(prctl(PR_GET_PDEATHSIG, &is));
        say("it is %s", signal_name(is));
        outcome(FORK(
            prctl(PR_GET_PDEATHSIG, &is);
            say("a child does not inherit it: %s", signal_name(is));
        ));
    );
    say("%s", outcome(child));
    orphan_with_signal(SIGTERM, SIG_DFL);
    orphan_with_signal(SIGUSR1, remember);
}

TEST(daemon) {
    Gate number = gate(), go = gate();
    pid_t starter = getpid();
    // The way that many servers go to the background.
    pid_t child = FORK(
        MUST(setsid());
        pid_t session = getpid();
        if (MUST(fork())) _exit(0);
        await(go);
        MUST(chdir("/"));
        umask(0);
        int nothing = MUST(open("/dev/null", O_RDWR));
        int out = MUST(dup(1));
        for (int i = 0; i < 3; i++) MUST(dup2(nothing, i));
        SHOW(write(1, "lost", 4));
        MUST(dup2(out, 1));
        SOON(getppid() != session);
        say("daemon: parent is process %d, the session is that of the child %d, it leads nothing %d",
            getppid(), getsid(0) == session, getpgrp() == session && getpid() != session);
        tell(number, getpid());
        _exit(7);
    );
    say("the child ends at once: %s", outcome(child));
    give(go);
    pid_t daemon = hear(number);
    if (starter == 1) say("the daemon: %s", outcome(daemon));
    close_gate(number);
    close_gate(go);
}

TEST(daemon_function) {
    Gate number = gate(), go = gate();
    pid_t child = FORK(
        pid_t old_session = getsid(0);
        // Changes the folder and keeps standard output.
        MUST(daemon(0, 1));
        await(go);
        char folder[PATH_MAX];
        say("in %s, in another session %d", getcwd(folder, sizeof folder), getsid(0) != old_session);
        tell(number, getpid());
        _exit(8);
    );
    say("%s", outcome(child));
    give(go);
    pid_t daemon = hear(number), ended;
    int status;
    // Some C libraries have one more process between the two.
    while ((ended = wait(&status)) != -1) if (ended == daemon) say("the daemon: %s", describe(status));
    close_gate(number);
    close_gate(go);
}

TEST(names) {
    char before[16] = "", name[16] = "";
    MUST(prctl(PR_GET_NAME, before));
    say("at first, it is the file name: %d", !strncmp(before, strrchr(self, '/') + 1, 15));
    SHOW(prctl(PR_SET_NAME, "a name with more than 15 characters"));
    MUST(prctl(PR_GET_NAME, name));
    say("<%s>", name);
    pid_t child = FORK(
        MUST(prctl(PR_GET_NAME, name));
        say("a child inherits it: <%s>", name);
        prctl(PR_SET_NAME, "child");
    );
    say("%s", outcome(child));
    MUST(prctl(PR_GET_NAME, name));
    say("<%s>", name);
    prctl(PR_SET_NAME, before);
}

TEST(names_in_proc) {
    char before[16] = "", name[16] = "";
    MUST(prctl(PR_GET_NAME, before));
    MUST(prctl(PR_SET_NAME, "x) y"));
    say("%.4s", read_file("/proc/self/comm"));
    const char *text = strchr(read_file("/proc/self/stat"), '(');
    say("%.8s", text ? text : "?");
    write_file("/proc/self/comm", "written");
    MUST(prctl(PR_GET_NAME, name));
    say("%s", name);
    prctl(PR_SET_NAME, before);
}

static void say_signal(int number) { say("got %s", signal_name(number)); }

// Why `docker stop` takes ten seconds for some containers: nothing happens to process 1
// if it has no handler.
TEST(process_1) {
    if (getpid() != 1) {
        say("This test only makes sense as process 1.");
        return;
    }
    int signals[] = {SIGTERM, SIGKILL, SIGSTOP};
    for (int i = 0; i < COUNT(signals); i++) {
        pid_t child = FORK(say("%s from a child: %s", signal_name(signals[i]), result(kill(1, signals[i]))));
        say("%s", outcome(child));
    }
    say("SIGTERM from itself: %s", result(kill(1, SIGTERM)));
    signal(SIGTERM, say_signal);
    pid_t child = FORK(MUST(kill(1, SIGTERM)));
    say("with a handler: %s", outcome(child));
    signal(SIGTERM, SIG_DFL);
}
