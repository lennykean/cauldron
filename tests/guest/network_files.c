// What programs read about the network in /proc/net, /proc/sys/net and /sys/class/net.
// This container has no network, so there is only `lo`.
#include "loopback.h"
#include <sys/un.h>

// The first line of a file without spaces at its end.
static char *first_line(const char *path) {
    char *text = (char *)read_file(path);
    size_t length = strcspn(text, "\n");
    while (length > 0 && text[length - 1] == ' ') length--;
    text[length] = 0;
    return text;
}

// Finds the row about a socket in /proc/net/tcp or one of its relatives. Returns its state, or -1.
static int state_of(int fd) {
    struct stat about;
    MUST(fstat(fd, &about));
    for (char *line = strtok((char *)read_file("/proc/net/tcp"), "\n"); line; line = strtok(NULL, "\n")) {
        unsigned state;
        unsigned long inode;
        if (sscanf(line, " %*d: %*s %*s %x %*s %*s %*s %*u %*d %lu", &state, &inode) == 2 && inode == about.st_ino) return state;
    }
    return -1;
}

// Prints the row about a socket from /proc/net/tcp and its relatives, with P for its port.
static void show_row(const char *what, const char *path, int fd) {
    struct stat about;
    MUST(fstat(fd, &about));
    Address own = own_address(fd);
    char *text = (char *)read_file(path), port[8];
    snprintf(port, sizeof port, ":%04X", port_of(&own));
    for (char *line = strtok(text, "\n"); line; line = strtok(NULL, "\n")) {
        char here[50], there[50];
        unsigned state, unsent, unread, uid;
        unsigned long inode;
        if (sscanf(line, " %*d: %49s %49s %x %x:%x %*s %*s %u %*d %lu", here, there, &state, &unsent, &unread, &uid, &inode) != 7) continue;
        if (inode != about.st_ino) continue;
        char *own_port = strstr(here, port);
        if (own_port) strcpy(own_port, ":P");
        strcpy(strchr(there, ':'), strcmp(strchr(there, ':'), ":0000") ? ":P" : ":0");
        say("%s: %s %s, state %02X, %u bytes to send, %u to read, user %u", what, here, there, state, unsent, unread, uid);
        return;
    }
    say("%s: not in %s", what, path);
}

TEST(internet_sockets) {
    // netstat, lsof and health checks read these.
    say("%s", first_line("/proc/net/tcp"));
    Connection c = connection();
    int server = listener("127.0.0.1");
    MUST(write(c.client, "hello", 5));
    wait_for(c.server, POLLIN);
    int unsent = 0;
    SOON(ioctl(c.client, TIOCOUTQ, &unsent) == 0 && unsent == 0);
    show_row("listener", "/proc/net/tcp", server);
    show_row("client", "/proc/net/tcp", c.client);
    show_row("server", "/proc/net/tcp", c.server);
    close_connection(c);
    close(server);
    server = listener("::1");
    show_row("IPv6", "/proc/net/tcp6", server);
    close(server);
    server = listener("::");
    show_row("both", "/proc/net/tcp6", server);
    close(server);
    server = bound("127.0.0.1", SOCK_DGRAM, 0);
    say("%s", first_line("/proc/net/udp"));
    show_row("UDP", "/proc/net/udp", server);
    close(server);
}

// What `netstat` shows while connections begin and end.
TEST(states) {
    int server = listener("127.0.0.1"), waiting[3];
    Address place = own_address(server);
    for (int i = 0; i < 3; i++) waiting[i] = connected_to(place);
    show_row("listener with 3 that wait", "/proc/net/tcp", server);
    int first = MUST(accept(server, NULL, NULL));
    show_row("listener with 2 that wait", "/proc/net/tcp", server);
    close(first);
    for (int i = 0; i < 3; i++) close(waiting[i]);
    close(server);

    Connection c = connection();
    enum { FIN_WAIT2 = 5, CLOSE_WAIT = 8 };
    MUST(shutdown(c.client, SHUT_WR));
    say("has nothing more to say: %d", SOON(state_of(c.client) == FIN_WAIT2));
    say("has heard that: %d", SOON(state_of(c.server) == CLOSE_WAIT));
    MUST(write(c.server, "last words", 10));
    wait_for(c.client, POLLIN);
    show_row("still listens", "/proc/net/tcp", c.client);
    close_connection(c);

    int only_bound = bound("127.0.0.1", SOCK_STREAM, 0), fresh = MUST(socket(AF_INET, SOCK_STREAM, 0));
    show_row("only bound", "/proc/net/tcp", only_bound);
    show_row("new", "/proc/net/tcp", fresh);
    close(only_bound);
    close(fresh);
}

// Prints the row about a socket from /proc/net/unix.
static void show_unix_row(const char *what, int fd) {
    struct stat about;
    MUST(fstat(fd, &about));
    for (char *line = strtok((char *)read_file("/proc/net/unix"), "\n"); line; line = strtok(NULL, "\n")) {
        unsigned protocol, flags, type, state;
        unsigned long inode;
        char path[120] = "";
        if (sscanf(line, "%*[^:]: %*x %x %x %x %x %lu %119s", &protocol, &flags, &type, &state, &inode, path) < 5) continue;
        if (inode != about.st_ino) continue;
        say("%s: protocol %u, flags %#x, type %u, state %u, path %s", what, protocol, flags, type, state, *path ? path : "(none)");
        return;
    }
    say("%s: not in /proc/net/unix", what);
}

TEST(unix_sockets) {
    say("%s", first_line("/proc/net/unix"));
    int listening = MUST(socket(AF_UNIX, SOCK_STREAM, 0)), abstract = MUST(socket(AF_UNIX, SOCK_DGRAM, 0)), pair[2];
    struct sockaddr_un name = {AF_UNIX, "network_files"};
    MUST(bind(listening, (void *)&name, sizeof name));
    MUST(listen(listening, 1));
    MUST(bind(abstract, (void *)&(struct sockaddr_un){AF_UNIX, "\0abstract"}, sizeof(sa_family_t) + 9));
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, pair));
    show_unix_row("listener", listening);
    show_unix_row("abstract", abstract);
    show_unix_row("one of a pair", pair[0]);
    close(listening);
    close(abstract);
    close(pair[0]);
    close(pair[1]);
    unlink("network_files");
}

TEST(interfaces) {
    char text[4096], to[20] = "";
    MUST(readlink("/proc/net", to, sizeof to - 1));
    say("/proc/net leads to %s", to);
    snprintf(text, sizeof text, "%s", read_file("/proc/net/dev"));
    char *lines[8] = {"", ""};
    int count = 0;
    for (char *line = strtok(text, "\n"); line && count < COUNT(lines); line = strtok(NULL, "\n")) lines[count++] = line;
    say("%s\n%s", lines[0], lines[1]);
    for (int i = 2; i < count; i++) {
        int numbers = 0;
        char *name = strtok(lines[i], " :");
        while (strtok(NULL, " ")) numbers++;
        say("%s with %d numbers", name, numbers);
    }
    // The start script of the nginx image looks whether this file exists.
    say("/proc/net/if_inet6: %s", first_line("/proc/net/if_inet6"));
    say("/proc/net/route: %s", first_line("/proc/net/route"));
    say("/proc/net/arp: %s", first_line("/proc/net/arp"));
}

TEST(interfaces_in_sys) {
    DIR *folder = opendir("/sys/class/net");
    for (struct dirent *at; folder && (at = readdir(folder));) if (at->d_name[0] != '.') say("%s", at->d_name);
    if (folder) closedir(folder);
    static const char *files[] = {"address", "flags", "ifindex", "mtu", "operstate", "type"};
    for (int i = 0; i < COUNT(files); i++) {
        char path[60];
        snprintf(path, sizeof path, "/sys/class/net/lo/%s", files[i]);
        say("%s: %s", files[i], first_line(path));
    }
}

TEST(settings) {
    static const char *names[] = {
        "core/somaxconn", "ipv4/ip_local_port_range", "ipv4/ip_unprivileged_port_start", "ipv4/ping_group_range",
        "ipv4/tcp_keepalive_time", "ipv4/tcp_fin_timeout", "ipv6/bindv6only", "ipv6/conf/all/disable_ipv6",
    };
    for (int i = 0; i < COUNT(names); i++) {
        char path[80];
        snprintf(path, sizeof path, "/proc/sys/net/%s", names[i]);
        say("%s: %s", names[i], first_line(path));
    }
    SHOW(open("/proc/sys/net/core/somaxconn", O_WRONLY));
}
