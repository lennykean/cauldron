// Which addresses and ports TCP sockets can have, in IPv4 and IPv6.
#include "loopback.h"

static void show_ends(const char *what, int fd) {
    Address own = own_address(fd), peer = peer_address(fd);
    say("%s: family %d, own %s, peer %s", what, own.any.sa_family == AF_INET6 ? 6 : 4, address_text(&own), address_text(&peer));
}

static int accept_one(int server) {
    return MUST(accept4(server, NULL, NULL, SOCK_CLOEXEC));
}

static int own_port(int fd) {
    Address own = own_address(fd);
    return port_of(&own);
}

// Tries to bind, and to listen if that works.
static const char *try_to_listen(const char *text, int port, int option_name) {
    static char result_text[60];
    Address to = address(text, port);
    int fd = MUST(socket(to.any.sa_family, SOCK_STREAM | SOCK_CLOEXEC, 0));
    if (option_name) MUST(set_option(fd, SOL_SOCKET, option_name, 1));
    int failed = bind(fd, &to.any, address_size(&to));
    if (failed) snprintf(result_text, sizeof result_text, "bind %s", error_name(errno));
    else snprintf(result_text, sizeof result_text, "bind 0, listen %s", result(listen(fd, 5)));
    close(fd);
    return result_text;
}

TEST(ipv6) {
    int server = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    Address any = address("::1", 0);
    SHOW(bind(server, &any.any, sizeof any.v6));
    MUST(listen(server, 5));
    Address here = own_address(server);
    int client = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    SHOW(connect(client, &here.any, sizeof here.v6));
    Address from = {0};
    socklen_t size = sizeof from;
    int accepted = MUST(accept(server, &from.any, &size));
    say("from %s, %u bytes, scope %u, flow %u", address_text(&from), size, from.v6.sin6_scope_id, from.v6.sin6_flowinfo);
    say("the client's own address: %d", same_address(from, own_address(client)));
    show_ends("client", client);
    show_ends("accepted", accepted);
    MUST(write(client, "hello", 5));
    say("read %s", read_text(accepted));
    close(client);
    say("read %s", read_text(accepted));
    close(accepted);
    close(server);
}

TEST(both_families) {
    // One IPv6 socket for everything is what most servers use.
    int server = listener("::");
    say("IPV6_V6ONLY %d", option(server, IPPROTO_IPV6, IPV6_V6ONLY));
    int port = own_port(server);
    int over_v4 = connected_to(address("127.0.0.1", port)), accepted = accept_one(server);
    show_ends("client", over_v4);
    show_ends("accepted", accepted);
    MUST(write(over_v4, "over IPv4", 9));
    say("read %s", read_text(accepted));
    close(over_v4);
    close(accepted);
    int over_v6 = connected_to(address("::1", port));
    accepted = accept_one(server);
    show_ends("client", over_v6);
    show_ends("accepted", accepted);
    close(over_v6);
    close(accepted);
    // The port is taken for IPv4 too.
    say("0.0.0.0: %s", try_to_listen("0.0.0.0", port, 0));
    say("127.0.0.1: %s", try_to_listen("127.0.0.1", port, 0));
    close(server);
}

TEST(only_ipv6) {
    // nginx uses a socket for each family.
    int server = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    SHOW(set_option(server, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    Address any = address("::", 0);
    MUST(bind(server, &any.any, sizeof any.v6));
    SHOW(set_option(server, IPPROTO_IPV6, IPV6_V6ONLY, 0));
    MUST(listen(server, 5));
    Address here = own_address(server), v4 = address("127.0.0.1", port_of(&here));
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &v4.any, sizeof v4.v4));
    close(fd);
    say("0.0.0.0: %s", try_to_listen("0.0.0.0", port_of(&here), 0));
    close(server);
}

TEST(ipv4_through_ipv6) {
    // An IPv6 socket can talk to an IPv4 address.
    int server = listener("127.0.0.1");
    Address here = own_address(server);
    int fd = connected_to(address("::ffff:127.0.0.1", port_of(&here)));
    int accepted = accept_one(server);
    show_ends("client", fd);
    show_ends("accepted", accepted);
    close(fd);
    close(accepted);
    // But not to an address that nobody listens on.
    fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    Address v6 = address("::1", port_of(&here));
    SHOW(connect(fd, &v6.any, sizeof v6.v6));
    close(fd);
    close(server);
}

TEST(any_address) {
    int server = listener("0.0.0.0");
    int port = own_port(server);
    // The whole network 127.0.0.0/8 is this machine, and 0.0.0.0 means "here".
    static const char *ways[] = {"127.0.0.1", "127.0.0.2", "127.1.2.3", "0.0.0.0"};
    for (int i = 0; i < COUNT(ways); i++) {
        int fd = connected_to(address(ways[i], port)), accepted = accept_one(server);
        show_ends(ways[i], accepted);
        close(fd);
        close(accepted);
    }
    close(server);
    server = listener("::");
    port = own_port(server);
    int fd = connected_to(address("::", port)), accepted = accept_one(server);
    show_ends("::", accepted);
    close(fd);
    close(accepted);
    close(server);
}

TEST(one_address) {
    int server = listener("127.0.0.2");
    Address elsewhere = address("127.0.0.1", own_port(server));
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(connect(fd, &elsewhere.any, sizeof elsewhere.v4));
    close(fd);
    // So somebody else can have the same port on another address.
    say("127.0.0.1: %s", try_to_listen("127.0.0.1", port_of(&elsewhere), 0));
    say("127.0.0.2: %s", try_to_listen("127.0.0.2", port_of(&elsewhere), 0));
    say("0.0.0.0: %s", try_to_listen("0.0.0.0", port_of(&elsewhere), 0));
    close(server);
}

TEST(address_of_the_client) {
    // A client can choose its address, too.
    int server = listener("127.0.0.1");
    Address there = own_address(server), from = address("127.0.0.5", 0);
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    SHOW(bind(fd, &from.any, sizeof from.v4));
    SHOW(connect(fd, &there.any, sizeof there.v4));
    int accepted = accept_one(server);
    show_ends("accepted", accepted);
    close(fd);
    close(accepted);
    close(server);
}

TEST(bind_errors) {
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    Address other = address("192.0.2.1", 0), v6 = address("::1", 0), here = address("127.0.0.1", 0);
    SHOW(bind(fd, &other.any, sizeof other.v4));
    SHOW(bind(fd, &v6.any, sizeof v6.v6));
    SHOW(bind(fd, &here.any, 8));
    SHOW(bind(fd, &here.any, sizeof here.v4));
    SHOW(bind(fd, &here.any, sizeof here.v4));
    close(fd);
    SHOW(bind(fd, &here.any, sizeof here.v4));
    SHOW(bind(0, &here.any, sizeof here.v4));
    fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    other = address("2001:db8::1", 0);
    SHOW(bind(fd, &other.any, sizeof other.v6));
    SHOW(bind(fd, &here.any, sizeof here.v4));
    close(fd);
}

TEST(connect_errors) {
    // This container has no network, only the loopback interface.
    int fd = MUST(socket(AF_INET, SOCK_STREAM, 0));
    Address other = address("192.0.2.1", 80), v6 = address("::1", 80);
    SHOW(connect(fd, &other.any, sizeof other.v4));
    SHOW(connect(fd, &v6.any, sizeof v6.v6));
    SHOW(connect(fd, &other.any, 8));
    close(fd);
    fd = MUST(socket(AF_INET6, SOCK_STREAM, 0));
    other = address("2001:db8::1", 80);
    SHOW(connect(fd, &other.any, sizeof other.v6));
    close(fd);
    Connection c = connection();
    Address there = peer_address(c.client);
    SHOW(connect(c.client, &there.any, sizeof there.v4));
    close_connection(c);
}

TEST(low_ports) {
    // In a container, everybody may use the ports below 1024.
    say("root: %s", try_to_listen("0.0.0.0", 80, 0));
    pid_t child = MUST(fork());
    if (child == 0) {
        MUST(setgid(1000));
        MUST(setuid(1000));
        say("user %d: %s", getuid(), try_to_listen("0.0.0.0", 80, 0));
        _exit(0);
    }
    say("%s", outcome(child));
}

TEST(free_ports) {
    int fds[50], ports[50], in_range = 0, twice = 0;
    for (int i = 0; i < COUNT(fds); i++) {
        fds[i] = listener("127.0.0.1");
        ports[i] = own_port(fds[i]);
        in_range += ports[i] >= 32768 && ports[i] <= 60999;
        for (int j = 0; j < i; j++) twice += ports[i] == ports[j];
    }
    say("%d ports, %d of them from 32768 to 60999, %d given out twice", COUNT(fds), in_range, twice);
    for (int i = 0; i < COUNT(fds); i++) close(fds[i]);
}

TEST(address_in_use) {
    int server = MUST(socket(AF_INET, SOCK_STREAM, 0));
    MUST(set_option(server, SOL_SOCKET, SO_REUSEADDR, 1));
    Address here = address("127.0.0.1", 0);
    MUST(bind(server, &here.any, sizeof here.v4));
    int port = own_port(server);
    // If both have SO_REUSEADDR, both can bind it, but only one can listen.
    say("bound: %s", try_to_listen("127.0.0.1", port, 0));
    say("bound, SO_REUSEADDR: %s", try_to_listen("127.0.0.1", port, SO_REUSEADDR));
    MUST(listen(server, 5));
    say("listening: %s", try_to_listen("127.0.0.1", port, 0));
    say("listening, SO_REUSEADDR: %s", try_to_listen("127.0.0.1", port, SO_REUSEADDR));
    close(server);
    say("closed: %s", try_to_listen("127.0.0.1", port, 0));
}

TEST(restart_of_a_server) {
    // The side that closes first remembers the connection for a minute.
    int server = MUST(socket(AF_INET, SOCK_STREAM, 0));
    MUST(set_option(server, SOL_SOCKET, SO_REUSEADDR, 1));
    Address here = address("127.0.0.1", 0);
    MUST(bind(server, &here.any, sizeof here.v4));
    MUST(listen(server, 5));
    here = own_address(server);
    int client = connected_to(here), accepted = accept_one(server);
    close(accepted);
    say("the client reads %s", read_text(client));
    close(client);
    close(server);
    say("without SO_REUSEADDR: %s", try_to_listen("127.0.0.1", port_of(&here), 0));
    say("with it: %s", try_to_listen("127.0.0.1", port_of(&here), SO_REUSEADDR));

    // A connection that is still open does not get in the way either.
    server = MUST(socket(AF_INET, SOCK_STREAM, 0));
    MUST(set_option(server, SOL_SOCKET, SO_REUSEADDR, 1));
    here = address("127.0.0.1", 0);
    MUST(bind(server, &here.any, sizeof here.v4));
    MUST(listen(server, 5));
    here = own_address(server);
    client = connected_to(here);
    accepted = accept_one(server);
    close(server);
    say("connected, without: %s", try_to_listen("127.0.0.1", port_of(&here), 0));
    say("connected, with: %s", try_to_listen("127.0.0.1", port_of(&here), SO_REUSEADDR));
    MUST(write(client, "still here", 10));
    say("read %s", read_text(accepted));
    close(client);
    close(accepted);
}

// Accepts everybody who is there, and returns how many that were.
static int accept_all(int server) {
    int count = 0;
    for (int fd; (fd = accept(server, NULL, NULL)) != -1; count++) close(fd);
    return count;
}

TEST(shared_port) {
    // With SO_REUSEPORT, each process of a server can have a listener of its own.
    int servers[2];
    Address here = address("127.0.0.1", 0);
    for (int i = 0; i < 2; i++) {
        servers[i] = MUST(socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0));
        MUST(set_option(servers[i], SOL_SOCKET, SO_REUSEPORT, 1));
        say("bind = %s", result(bind(servers[i], &here.any, sizeof here.v4)));
        MUST(listen(servers[i], 128));
        here = own_address(servers[i]);
    }
    say("without the option: %s", try_to_listen("127.0.0.1", port_of(&here), 0));
    int accepted[2] = {0};
    for (int i = 0; i < 64; i++) close(connected_to(here));
    SOON((accepted[0] += accept_all(servers[0]), accepted[1] += accept_all(servers[1]), accepted[0] + accepted[1] == 64));
    say("%d connections, both got some: %d", accepted[0] + accepted[1], accepted[0] > 0 && accepted[1] > 0);
    // When one of them is gone, the other one gets everything.
    close(servers[0]);
    int rest = 0;
    for (int i = 0; i < 8; i++) close(connected_to(here));
    SOON((rest += accept_all(servers[1]), rest == 8));
    say("%d connections for the one that is left", rest);
    close(servers[1]);
}
