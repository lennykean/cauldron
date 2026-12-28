// Who a program is: its users and groups, and how one that root has started becomes somebody else.
#include "users.h"
#include <pthread.h>

TEST(identity) {
    show_ids();
    SHOW(getuid());
    SHOW(geteuid());
    SHOW(getgid());
    SHOW(getegid());
    // Docker takes these from the image's /etc/group, after the main one.
    say("groups %s", groups());
    say("HOME %s", getenv("HOME"));
}

TEST(setuid) {
    IN_CHILD(
        SHOW(setuid(1000));
        show_ids();
        // There is no way back.
        SHOW(setuid(0));
        SHOW(seteuid(0));
        SHOW(setuid(1001));
        SHOW(setuid(1000));
        say("groups %s", groups());
    );
    show_ids();
}

// For a while, a program can be somebody else.
TEST(seteuid) {
    IN_CHILD(
        SHOW(seteuid(1000));
        show_ids();
        SHOW(seteuid(1001));
        SHOW(seteuid(0));
        show_ids();
        SHOW(seteuid(1000));
        // It is not root now, so this only changes the effective user.
        SHOW(setuid(0));
        show_ids();
        // But this changes all three.
        SHOW(setuid(1000));
        show_ids();
    );
}

TEST(setreuid) {
    IN_CHILD(
        SHOW(setreuid(1000, 0));
        show_ids();
        SHOW(setreuid(0, 1000));
        show_ids();
        SHOW(setreuid(1000, 0));
        SHOW(setreuid(1000, 1000));
        show_ids();
        SHOW(setreuid(0, -1));
        SHOW(setreuid(-1, 0));
        SHOW(setreuid(-1, -1));
    );
}

TEST(setresuid) {
    IN_CHILD(
        SHOW(setresuid(1000, 1001, 1002));
        show_ids();
        // Everybody may change the order.
        SHOW(setresuid(1002, 1000, 1001));
        show_ids();
        SHOW(seteuid(1001));
        show_ids();
        SHOW(setresuid(-1, -1, 1003));
        SHOW(setresuid(-1, 0, -1));
        SHOW(setresuid(1002, 1002, 1002));
        show_ids();
    );
}

TEST(setgid) {
    IN_CHILD(
        SHOW(setgid(2000));
        show_ids();
        SHOW(setegid(1000));
        show_ids();
        SHOW(setregid(5, 6));
        show_ids();
        SHOW(setresgid(7, 8, 9));
        show_ids();
        // Only the user makes it root, not the group.
        SHOW(setgid(0));
        SHOW(setresgid(7, 8, 9));
        SHOW(setuid(1000));
        SHOW(setgid(7));
        show_ids();
        SHOW(setegid(9));
        SHOW(setgid(1000));
        SHOW(setresgid(-1, -1, 0));
    );
}

TEST(setgroups) {
    static gid_t many[65537];
    volatile int negative = -1;
    IN_CHILD(
        gid_t some[] = {3000, 10, 2000};
        gid_t room[2];
        SHOW(setgroups(3, some));
        say("groups %s", groups());
        SHOW(getgroups(0, NULL));
        SHOW(getgroups(2, room));
        SHOW(getgroups(negative, room));
        SHOW(setgroups(65537, many));
        SHOW(setgroups(0, NULL));
        say("groups %s", groups());
    );
}

TEST(only_root_can_set_groups) {
    IN_CHILD(
        gid_t one = 2000;
        SHOW(setuid(1000));
        SHOW(setgroups(1, &one));
        SHOW(setgroups(0, NULL));
        SHOW(setgid(1000));
        show_ids();
    );
}

TEST(names) {
    struct passwd *user = getpwnam("user");
    say("%s: %d %d %s %s", user->pw_name, user->pw_uid, user->pw_gid, user->pw_dir, user->pw_shell);
    say("0 is %s", getpwuid(0)->pw_name);
    say("group 2000 is %s", getgrgid(2000)->gr_name);
    say("group %s has %s", getgrnam("more")->gr_name, getgrnam("more")->gr_mem[0]);
    errno = 0;
    say("nobody has this name: %d, %s", getpwnam("missing") == NULL, error_name(errno));
    gid_t list[10];
    int count = COUNT(list);
    SHOW(getgrouplist("user", 1000, list, &count));
    for (int i = 0; i < count; i++) say("  %d", list[i]);
    IN_CHILD(
        SHOW(initgroups("user", 1000));
        say("groups %s", groups());
    );
}

// What a program finds that somebody else has started.
ROLE(who) {
    show_ids();
    say("groups %s", groups());
    show_capabilities();
    say("secure %lu", getauxval(AT_SECURE));
    return 0;
}

// The sequence of su, gosu and su-exec.
TEST(become_somebody) {
    IN_CHILD(
        struct passwd *user = getpwnam("user");
        SHOW(initgroups("user", 1000));
        SHOW(setgid(user->pw_gid));
        SHOW(setuid(user->pw_uid));
        // A careful program makes sure that it cannot go back.
        SHOW(setuid(0));
        SHOW(setgid(0));
        execl(self, "who", "@who", NULL);
        say("exec: %s", error_name(errno));
    );
}

TEST(after_fork_and_exec) {
    IN_CHILD(
        gid_t one = 2000;
        MUST(setgroups(1, &one));
        MUST(setresgid(1, 2, 3));
        MUST(setresuid(1000, 1001, 1002));
        IN_CHILD(show_ids());
        // exec makes the saved users and groups the same as the effective ones.
        execl(self, "who", "@who", NULL);
        say("exec: %s", error_name(errno));
    );
}

static void run_as(uid_t user, gid_t group, const char *program) {
    IN_CHILD(
        become(user, group, 0);
        execl(program, "who", "@who", NULL);
        say("exec: %s", error_name(errno));
    );
}

// Such as su, sudo and passwd.
TEST(setuid_root) {
    copy_program("tool", 0, 0, 04755);
    run_as(1000, 1000, "./tool");
    unlink("tool");
}

TEST(setuid_somebody) {
    copy_program("tool", 1001, 1001, 04755);
    say("as user 1000:");
    run_as(1000, 1000, "./tool");
    say("as root:");
    run_as(0, 0, "./tool");
    unlink("tool");
}

TEST(setgid_program) {
    copy_program("tool", 0, 2000, 02755);
    run_as(1000, 1000, "./tool");
    unlink("tool");
}

ROLE(on_and_off) {
    show_ids();
    SHOW(opens("/etc/shadow", O_RDONLY));
    SHOW(seteuid(getuid()));
    SHOW(opens("/etc/shadow", O_RDONLY));
    SHOW(seteuid(0));
    SHOW(opens("/etc/shadow", O_RDONLY));
    SHOW(setuid(getuid()));
    show_ids();
    SHOW(seteuid(0));
    return 0;
}

// A program with special rights should only use them when it has to.
TEST(temporary_rights) {
    copy_program("tool", 0, 0, 04755);
    IN_CHILD(
        become(1000, 1000, 0);
        execl("./tool", "tool", "@on_and_off", NULL);
        say("exec: %s", error_name(errno));
    );
    unlink("tool");
}

TEST(signals_to_others) {
    Gate end = gate();
    pid_t theirs = CHILD(become(1001, 1001, 0); await(end)), mine = CHILD(become(1000, 1000, 0); close(end.give); await(end));
    IN_CHILD(
        become(1000, 1000, 0);
        // The other two may still be root, which looks the same as somebody else.
        say("mine: %d", SOON(kill(mine, 0) == 0));
        SHOW(kill(theirs, 0));
        SHOW(kill(theirs, SIGTERM));
        SHOW(kill(getppid(), 0));
        SHOW(kill(999999, 0));
    );
    SHOW(kill(theirs, 0));
    MUST(kill(theirs, SIGKILL));
    MUST(kill(mine, SIGKILL));
    outcome(theirs);
    outcome(mine);
    close_gate(end);
}

static Gate changed, checked;

static void *look(UNUSED void *none) {
    await(changed);
    say("the other thread: user %d, group %d", geteuid(), getegid());
    give(checked);
    return NULL;
}

// The C library changes all threads, one after the other.
TEST(all_threads) {
    IN_CHILD(
        pthread_t thread;
        changed = gate();
        checked = gate();
        MUST(-pthread_create(&thread, NULL, look, NULL));
        MUST(setgid(1000));
        MUST(setuid(1000));
        give(changed);
        await(checked);
        pthread_join(thread, NULL);
        show_ids();
    );
}
