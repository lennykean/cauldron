// A container that does not run as root, as with `docker run --user 1000` or USER in a Dockerfile.
// user: 1000
#include "users.h"
#include <netinet/in.h>

TEST(identity) {
    show_ids();
    // Docker finds these in the image's /etc/group.
    say("groups %s", groups());
    say("HOME %s", getenv("HOME"));
}

TEST(no_capabilities) {
    show_capabilities();
    say("bounding set has chown: %d", prctl(PR_CAPBSET_READ, CAP_CHOWN));
    SHOW(setuid(0));
    SHOW(setuid(1000));
    SHOW(setgid(2000));
    SHOW(setgid(1000));
}

TEST(own_files) {
    write_file("file", "mine");
    say("%s", read_file("file"));
    SHOW(chmod("file", 0600));
    SHOW(chown("file", -1, 2000));
    SHOW(chown("file", 0, -1));
    struct stat st;
    MUST(stat("file", &st));
    say("%o %d:%d", st.st_mode, st.st_uid, st.st_gid);
    unlink("file");
}

TEST(files_of_the_image) {
    SHOW(opens("/etc/passwd", O_RDONLY));
    SHOW(opens("/etc/passwd", O_WRONLY));
    SHOW(opens("/etc/shadow", O_RDONLY));
    SHOW(mkdir("/data", 0755));
    SHOW(opens("/home/user/new", O_WRONLY | O_CREAT));
    SHOW(unlink("/home/user/new"));
    SHOW(opens("/etc/hosts", O_RDONLY));
    SHOW(opens("/etc/hosts", O_WRONLY));
    SHOW(opens("/etc/resolv.conf", O_RDONLY));
}

// Docker gives the container's user the three standard files, so that this works.
TEST(standard_files) {
    SHOW(opens("/dev/stdin", O_RDONLY));
    SHOW(opens("/dev/stdout", O_WRONLY));
    SHOW(opens("/dev/stderr", O_WRONLY));
    SHOW(opens("/dev/null", O_RDWR));
    struct stat st;
    MUST(fstat(1, &st));
    say("owner of the output %d", st.st_uid);
}

TEST(own_process) {
    SHOW(opens("/proc/self/environ", O_RDONLY));
    SHOW(opens("/proc/self/maps", O_RDONLY));
    struct stat st;
    MUST(stat("/proc/self", &st));
    say("owner %d:%d", st.st_uid, st.st_gid);
}

// Docker lets everybody use these ports, with net.ipv4.ip_unprivileged_port_start.
TEST(low_port) {
    struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(80), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(bind(fd, (struct sockaddr *)&address, sizeof address));
    SHOW(listen(fd, 5));
    close(fd);
    SHOW(socket(AF_INET, SOCK_RAW, IPPROTO_ICMP));
}

ROLE(who) {
    show_ids();
    show_capabilities();
    return 0;
}

TEST(after_exec) {
    pid_t child = CHILD(execl(self, "who", "@who", NULL));
    say("%s", outcome(child));
}
