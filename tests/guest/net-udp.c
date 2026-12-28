// UDP on loopback, and the small protocols next to it: errors that come back, who gets
// a packet, multicast, control messages, and ping.
#include "net.h"
#include <netinet/ip_icmp.h>
#include <netinet/icmp6.h>
#include <netinet/udp.h>

// A bound socket. `name` is what its port is called.
static int bound(const char *address, const char *name) {
    Address at = ip(address, 0);
    int fd = MUST(socket(at.any.sa_family, SOCK_DGRAM | SOCK_CLOEXEC, 0));
    MUST(bind(fd, &at.any, size_of(&at)));
    at = own_address(fd);
    name_port(port_of(&at), name);
    return fd;
}

// The address of a port that nobody uses, and that the kernel does not choose by itself.
static Address closed_port(const char *address) {
    return ip(address, 1);
}

static const char *transmit_to(int fd, const char *data, const Address *to) {
    return result(sendto(fd, data, strlen(data), MSG_DONTWAIT | MSG_NOSIGNAL, &to->any, size_of(to)));
}

// Receives a packet, and says from whom.
static const char *receive_from(int fd) {
    char data[256];
    Address from;
    memset(&from, 0, sizeof from);
    socklen_t size = sizeof from;
    ssize_t got = recvfrom(fd, data, sizeof data, MSG_DONTWAIT, &from.any, &size);
    if (got == -1) return error_name(errno);
    char *text = next_text();
    snprintf(text, 320, "%s from %s", quoted(data, got), text_of(&from, size));
    return text;
}

// --- Sending and receiving -------------------------------------------------------------------------

TEST(without_connect) {
    int server = bound("127.0.0.1", "server");
    int client = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    say("names: %s, %s", own_name(client), peer_name(client));
    say("poll: %s", ready(client));
    Address to = own_address(server);
    say("send: %s", transmit_to(client, "hello", &to));
    // Sending gives it a port on every address.
    say("names: %s, %s", own_name(client), peer_name(client));
    Address from = own_address(client);
    name_port(port_of(&from), "client");
    settle();
    say("poll: %s", ready(server));
    say("receive: %s", receive_from(server));
    say("receive: %s", receive_from(server));
    to = ip("127.0.0.1", port_of(&from));
    say("send back: %s", transmit_to(server, "back", &to));
    settle();
    say("receive: %s", receive_from(client));
    close(client);
    close(server);
}

TEST(connected) {
    int server = bound("127.0.0.1", "server"), stranger = bound("127.0.0.1", "stranger");
    int client = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address to = own_address(server);
    SHOW(connect(client, &to.any, size_of(&to)));
    Address from = own_address(client);
    name_port(port_of(&from), "client");
    say("names: %s, %s", own_name(client), peer_name(client));
    say("send: %s", transmit(client, "one"));
    settle();
    say("receive: %s", receive_from(server));
    // Packets from others are not for this socket any more.
    say("the stranger sends: %s", transmit_to(stranger, "not for you", &from));
    say("the server sends: %s", transmit_to(server, "two", &from));
    settle();
    say("receive: %s", receive_from(client));
    say("receive: %s", receive_from(client));
    // It may still send to others.
    to = own_address(stranger);
    say("send to the stranger: %s", transmit_to(client, "three", &to));
    settle();
    say("receive: %s", receive_from(stranger));
    close(client);
    close(server);
    close(stranger);
}

TEST(packets_from_before_connect) {
    int server = bound("127.0.0.1", "server"), stranger = bound("127.0.0.1", "stranger");
    int client = bound("127.0.0.1", "client");
    Address to = own_address(client);
    transmit_to(stranger, "early", &to);
    settle();
    Address peer = own_address(server);
    SHOW(connect(client, &peer.any, size_of(&peer)));
    say("receive: %s", receive_from(client));
    close(client);
    close(server);
    close(stranger);
}

TEST(connect_again) {
    int first = bound("127.0.0.1", "first"), second = bound("127.0.0.2", "second");
    int client = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address to = own_address(first);
    SHOW(connect(client, &to.any, size_of(&to)));
    Address own = own_address(client);
    name_port(port_of(&own), "client");
    to = own_address(second);
    SHOW(connect(client, &to.any, size_of(&to)));
    say("names: %s, %s", own_name(client), peer_name(client));
    say("send: %s", transmit(client, "x"));
    settle();
    say("first: %s", receive_from(first));
    say("second: %s", receive_from(second));
    Address none;
    memset(&none, 0, sizeof none);
    none.any.sa_family = AF_UNSPEC;
    SHOW(connect(client, &none.any, 16));
    // The port was not chosen with bind, so it goes away as well.
    say("names: %s, %s", own_name(client), peer_name(client));
    say("send: %s", transmit(client, "x"));
    close(client);

    // Bound to a port that the kernel chose: only the address stays.
    client = bound("127.0.0.1", "client");
    own = own_address(client);
    MUST(connect(client, &to.any, size_of(&to)));
    SHOW(connect(client, &none.any, 16));
    say("names: %s, %s", own_name(client), peer_name(client));
    close(client);
    // Bound to a port that the program chose: all of it stays.
    client = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    MUST(bind(client, &own.any, 16));
    MUST(connect(client, &to.any, size_of(&to)));
    SHOW(connect(client, &none.any, 16));
    say("names: %s, %s", own_name(client), peer_name(client));
    close(client);
    close(first);
    close(second);
}

TEST(destinations) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    say("no destination: %s", transmit(fd, "x"));
    Address to = ip("127.0.0.1", 0);
    say("port 0: %s", transmit_to(fd, "x", &to));
    SHOW(connect(fd, &to.any, 16));
    to = ip("::1", 9);
    say("IPv6: %s", transmit_to(fd, "x", &to));
    to = ip("127.0.0.1", 9);
    SHOW(sendto(fd, "x", 1, 0, &to.any, 15));
    SHOW(sendto(fd, "x", 1, 0, &to.any, 0));
    to.any.sa_family = AF_UNIX;
    SHOW(sendto(fd, "x", 1, 0, &to.any, 16));
    // Old programs do not set the family.
    to.any.sa_family = AF_UNSPEC;
    SHOW(sendto(fd, "x", 1, 0, &to.any, 16));
    to = ip("192.0.2.1", 9);
    say("no way there: %s", transmit_to(fd, "x", &to));
    SHOW(connect(fd, &to.any, 16));
    to = ip("255.255.255.255", 9);
    say("broadcast: %s", transmit_to(fd, "x", &to));
    SHOW(connect(fd, &to.any, 16));
    close(fd);
    fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    MUST(set_option(fd, SOL_SOCKET, SO_BROADCAST, 1));
    say("broadcast without a network: %s", transmit_to(fd, "x", &to));
    close(fd);
    fd = MUST(socket(AF_INET6, SOCK_DGRAM, 0));
    to = ip("2001:db8::1", 9);
    say("no way there with IPv6: %s", transmit_to(fd, "x", &to));
    close(fd);
}

TEST(send_to_any_address) {
    int server = bound("0.0.0.0", "server");
    int client = bound("0.0.0.0", "client");
    Address to = own_address(server);
    say("send: %s", transmit_to(client, "x", &to));
    settle();
    say("receive: %s", receive_from(server));
    close(client);
    close(server);
    server = bound("::", "server");
    client = bound("::", "client");
    to = own_address(server);
    say("send: %s", transmit_to(client, "x", &to));
    settle();
    say("receive: %s", receive_from(server));
    close(client);
    close(server);
}

TEST(send_to_itself) {
    int fd = bound("127.0.0.1", "own");
    Address own = own_address(fd);
    SHOW(connect(fd, &own.any, size_of(&own)));
    say("send: %s", transmit(fd, "me"));
    settle();
    say("receive: %s", receive_from(fd));
    close(fd);
}

TEST(empty_packets) {
    int server = bound("127.0.0.1", "server"), client = bound("127.0.0.1", "client");
    Address to = own_address(server);
    SHOW(sendto(client, "", 0, 0, &to.any, 16));
    SHOW(sendto(client, NULL, 0, 0, &to.any, 16));
    settle();
    say("poll: %s", ready(server));
    int size = -1;
    MUST(ioctl(server, FIONREAD, &size));
    say("FIONREAD: %d", size);
    say("receive: %s", receive_from(server));
    char data[4];
    SHOW(read(server, data, 4));
    say("poll: %s", ready(server));
    MUST(connect(client, &to.any, 16));
    // An empty write sends a packet, too.
    SHOW(write(client, "", 0));
    settle();
    say("poll: %s", ready(server));
    close(client);
    close(server);
}

TEST(cut_off) {
    int server = bound("127.0.0.1", "server"), client = bound("127.0.0.1", "client");
    Address to = own_address(server);
    MUST(connect(client, &to.any, 16));
    for (int i = 0; i < 5; i++) MUST(send(client, "abcdef", 6, 0));
    settle();
    int size = -1;
    // Only counts the next packet.
    MUST(ioctl(server, FIONREAD, &size));
    say("FIONREAD: %d", size);
    char data[3];
    SHOW(recv(server, data, 3, 0));
    SHOW(recv(server, data, 3, MSG_TRUNC));
    SHOW(recv(server, NULL, 0, MSG_PEEK | MSG_TRUNC));
    struct iovec part = {data, 3};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1};
    SHOW(recvmsg(server, &message, 0));
    say("cut off: %s", message.msg_flags & MSG_TRUNC ? "yes" : "no");
    SHOW(recv(server, data, 0, 0));
    say("receive: %s", receive_from(server));
    say("receive: %s", receive_from(server));
    close(client);
    close(server);
}

TEST(peek) {
    int server = bound("127.0.0.1", "server"), client = bound("127.0.0.1", "client");
    Address to = own_address(server);
    transmit_to(client, "one", &to);
    transmit_to(client, "two", &to);
    settle();
    say("peek: %s", receive_part(server, 10, MSG_PEEK));
    say("peek: %s", receive_part(server, 2, MSG_PEEK));
    say("receive: %s", receive_from(server));
    say("receive: %s", receive_from(server));
    say("peek: %s", receive_part(server, 10, MSG_PEEK));
    close(client);
    close(server);
}

TEST(largest_packet) {
    static char data[70000], got[70000];
    memset(data, 'u', sizeof data);
    int server = bound("127.0.0.1", "server"), client = bound("127.0.0.1", "client");
    Address to = own_address(server);
    SHOW(sendto(client, data, 65507, 0, &to.any, 16));
    SHOW(sendto(client, data, 65508, 0, &to.any, 16));
    SHOW(sendto(client, data, 70000, 0, &to.any, 16));
    settle();
    SHOW(recv(server, got, sizeof got, MSG_DONTWAIT));
    say("the same: %s", memcmp(data, got, 65507) ? "no" : "yes");
    SHOW(recv(server, got, sizeof got, MSG_DONTWAIT));
    close(client);
    close(server);
    server = bound("::1", "server"), client = bound("::1", "client");
    to = own_address(server);
    SHOW(sendto(client, data, 65527, 0, &to.any, 28));
    SHOW(sendto(client, data, 65528, 0, &to.any, 28));
    settle();
    SHOW(recv(server, got, sizeof got, MSG_DONTWAIT));
    close(client);
    close(server);
}

TEST(lost_packets) {
    // A full receiver loses packets, and the sender does not notice.
    int server = bound("127.0.0.1", "server"), client = bound("127.0.0.1", "client");
    MUST(set_option(server, SOL_SOCKET, SO_RCVBUF, 5000));
    Address to = own_address(server);
    MUST(connect(client, &to.any, 16));
    static char data[1000];
    int sent = 0, got = 0;
    for (int i = 0; i < 100; i++) sent += send(client, data, sizeof data, 0) == sizeof data;
    settle();
    while (recv(server, data, sizeof data, MSG_DONTWAIT) > 0) got++;
    say("sent %d, received between 2 and 50: %s", sent, got >= 2 && got <= 50 ? "yes" : "no");
    say("SO_ERROR: %s", pending_error(client));
    say("poll of the client: %s", ready(client));
    close(client);
    close(server);
}

TEST(vectors) {
    int server = bound("127.0.0.1", "server"), client = bound("127.0.0.1", "client");
    Address to = own_address(server);
    struct iovec from[] = {{(char *)"one", 3}, {(char *)"", 0}, {(char *)"three", 5}};
    struct msghdr message = {.msg_iov = from, .msg_iovlen = 3, .msg_name = &to, .msg_namelen = 16};
    SHOW(sendmsg(client, &message, 0));
    message.msg_iovlen = 0;
    SHOW(sendmsg(client, &message, 0));
    settle();
    char a[2], b[2], c[10];
    struct iovec parts[] = {{a, sizeof a}, {b, sizeof b}, {c, sizeof c}};
    Address name;
    memset(&name, 0, sizeof name);
    message = (struct msghdr){.msg_iov = parts, .msg_iovlen = 3, .msg_name = &name, .msg_namelen = sizeof name};
    ssize_t got = recvmsg(server, &message, 0);
    say("recvmsg: %s, parts %s %s %s", result(got), quoted(a, 2), quoted(b, 2), quoted(c, got - 4));
    say("from %s, size %u, flags %#x", text_of(&name, message.msg_namelen), message.msg_namelen, message.msg_flags);
    say("receive: %s", receive_from(server));
    close(client);
    close(server);
}

TEST(several_packets) {
    int server = bound("127.0.0.1", "server"), client = bound("127.0.0.1", "client");
    Address to = own_address(server);
    MUST(connect(client, &to.any, 16));
    struct iovec parts[] = {{(char *)"ab", 2}, {(char *)"", 0}, {(char *)"cdefgh", 6}};
    struct mmsghdr out[3];
    memset(out, 0, sizeof out);
    for (int i = 0; i < 3; i++) out[i].msg_hdr = (struct msghdr){.msg_iov = &parts[i], .msg_iovlen = 1};
    SHOW(sendmmsg(client, out, 3, 0));
    say("lengths %u %u %u", out[0].msg_len, out[1].msg_len, out[2].msg_len);
    settle();
    char data[5][4];
    struct iovec into[5];
    struct mmsghdr in[5];
    memset(in, 0, sizeof in);
    for (int i = 0; i < 5; i++) {
        into[i] = (struct iovec){data[i], 4};
        in[i].msg_hdr = (struct msghdr){.msg_iov = &into[i], .msg_iovlen = 1};
    }
    SHOW(recvmmsg(server, in, 5, MSG_WAITFORONE, NULL));
    say("lengths %u %u %u", in[0].msg_len, in[1].msg_len, in[2].msg_len);
    say("cut off: %d %d %d", !!(in[0].msg_hdr.msg_flags & MSG_TRUNC), !!(in[1].msg_hdr.msg_flags & MSG_TRUNC),
        !!(in[2].msg_hdr.msg_flags & MSG_TRUNC));
    MUST(send(client, "x", 1, 0));
    settle();
    // The time is only looked at after a packet has come.
    struct timespec timeout = {0, 0};
    SHOW(recvmmsg(server, in, 5, 0, &timeout));
    timeout = (struct timespec){0, 2000000000};
    SHOW(recvmmsg(server, in, 5, MSG_DONTWAIT, &timeout));
    SHOW(recvmmsg(server, in, 5, MSG_DONTWAIT, NULL));
    // An error after the first packet waits for the next call.
    out[1].msg_hdr.msg_iov = &(struct iovec){(char *)16, 3};
    SHOW(sendmmsg(client, out, 3, 0));
    SHOW(sendmmsg(client, out + 1, 2, 0));
    close(client);
    close(server);
}

// --- Errors that come back ----------------------------------------------------------------------------

TEST(refused) {
    Address to = closed_port("127.0.0.1");
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    SHOW(connect(fd, &to.any, 16));
    say("send: %s", transmit(fd, "x"));
    settle();
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    say("send: %s", transmit(fd, "x"));
    settle();
    say("send: %s", transmit(fd, "x"));
    say("send: %s", transmit(fd, "x"));
    settle();
    say("SO_ERROR: %s", pending_error(fd));
    say("SO_ERROR: %s", pending_error(fd));
    say("receive: %s", receive(fd));
    close(fd);
}

TEST(refused_with_ipv6) {
    Address to = closed_port("::1");
    int fd = MUST(socket(AF_INET6, SOCK_DGRAM, 0));
    SHOW(connect(fd, &to.any, 28));
    say("send: %s", transmit(fd, "x"));
    settle();
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    close(fd);
}

TEST(refused_without_connect) {
    Address to = closed_port("127.0.0.1");
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    say("send: %s", transmit_to(fd, "x", &to));
    settle();
    say("poll: %s", ready(fd));
    say("SO_ERROR: %s", pending_error(fd));
    say("send: %s", transmit_to(fd, "x", &to));
    close(fd);
}

TEST(error_and_data) {
    // The error comes before packets that are already there.
    int server = bound("127.0.0.1", "server");
    Address to = own_address(server);
    int fd = bound("127.0.0.1", "client");
    MUST(connect(fd, &to.any, 16));
    Address own = own_address(fd);
    transmit_to(server, "data", &own);
    close(server);
    say("send: %s", transmit(fd, "x"));
    settle();
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    say("receive: %s", receive(fd));
    close(fd);
}

TEST(error_queue) {
    Address to = closed_port("127.0.0.1");
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    MUST(set_option(fd, IPPROTO_IP, IP_RECVERR, 1));
    say("send: %s", transmit_to(fd, "lost", &to));
    settle();
    // Now even a socket without a peer hears of it.
    say("poll: %s", ready(fd));
    char data[64], control[512];
    Address name;
    memset(&name, 0, sizeof name);
    struct iovec part = {data, sizeof data};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_name = &name, .msg_namelen = sizeof name,
        .msg_control = control, .msg_controllen = sizeof control};
    ssize_t got = recvmsg(fd, &message, MSG_ERRQUEUE);
    say("recvmsg: %s to %s, from the error queue: %s", quoted(data, got), text_of(&name, message.msg_namelen),
        message.msg_flags & MSG_ERRQUEUE ? "yes" : "no");
    for (struct cmsghdr *header = got == -1 ? NULL : CMSG_FIRSTHDR(&message); header; header = CMSG_NXTHDR(&message, header)) {
        // struct sock_extended_err: errno, origin, type, code
        uint32_t error;
        memcpy(&error, CMSG_DATA(header), 4);
        const unsigned char *bytes = CMSG_DATA(header);
        say("level %d, type %d: %s, origin %d, type %d, code %d", header->cmsg_level, header->cmsg_type,
            error_name(error), bytes[4], bytes[5], bytes[6]);
    }
    SHOW(recvmsg(fd, &message, MSG_ERRQUEUE));
    say("poll: %s", ready(fd));
    say("SO_ERROR: %s", pending_error(fd));
    close(fd);
}

// --- Binding ------------------------------------------------------------------------------------------------

// Whether a second socket can have the same port. A: SO_REUSEADDR, P: SO_REUSEPORT,
// 6: IPV6_V6ONLY.
static int open_as(const char *how, int *port) {
    char address[64], options[8] = "";
    sscanf(how, "%63s %7s", address, options);
    Address at = ip(address, *port);
    int fd = MUST(socket(at.any.sa_family, SOCK_DGRAM, 0));
    if (strchr(options, 'A')) MUST(set_option(fd, SOL_SOCKET, SO_REUSEADDR, 1));
    if (strchr(options, 'P')) MUST(set_option(fd, SOL_SOCKET, SO_REUSEPORT, 1));
    if (strchr(options, '6')) MUST(set_option(fd, IPPROTO_IPV6, IPV6_V6ONLY, 1));
    if (bind(fd, &at.any, size_of(&at)) == 0) {
        at = own_address(fd);
        *port = port_of(&at);
        return fd;
    }
    int error = errno;
    close(fd);
    errno = error;
    return -1;
}

TEST(bind_conflicts) {
    static const char *cases[][2] = {
        {"127.0.0.1", "127.0.0.1"},
        {"127.0.0.1 A", "127.0.0.1"},
        {"127.0.0.1", "127.0.0.1 A"},
        {"127.0.0.1 A", "127.0.0.1 A"},
        {"127.0.0.1 P", "127.0.0.1 P"},
        {"127.0.0.1 P", "127.0.0.1"},
        {"127.0.0.1 A", "127.0.0.1 P"},
        {"127.0.0.1", "127.0.0.2"},
        {"127.0.0.1", "0.0.0.0"},
        {"0.0.0.0", "127.0.0.1"},
        {"0.0.0.0 A", "127.0.0.1 A"},
        {"0.0.0.0 P", "127.0.0.1 P"},
        {"::", "0.0.0.0"},
        {":: A", "0.0.0.0 A"},
        {":: 6", "0.0.0.0"},
        {"0.0.0.0", ":: 6"},
        {"0.0.0.0", "::"},
        {"127.0.0.1", "::"},
        {"::1", "127.0.0.1"},
        {"::1", "::"},
        {"::ffff:127.0.0.1", "127.0.0.1"},
        {"::ffff:127.0.0.1", "::1"},
    };
    for (int i = 0; i < COUNT(cases); i++) {
        int port = 0;
        int first = MUST(open_as(cases[i][0], &port));
        int second = open_as(cases[i][1], &port);
        say("%-20s %-14s %s", cases[i][0], cases[i][1], second == -1 ? error_name(errno) : "works");
        if (second != -1) close(second);
        close(first);
    }
}

TEST(who_gets_it) {
    static const char *cases[][2] = {
        {"0.0.0.0 A", "127.0.0.1 A"},
        {"127.0.0.1 A", "0.0.0.0 A"},
        {"127.0.0.1 A", "127.0.0.1 A"},
        {":: A", "0.0.0.0 A"},
        {"0.0.0.0 A", ":: A"},
        {"0.0.0.0 A", "0.0.0.0 A"},
    };
    for (int i = 0; i < COUNT(cases); i++) {
        int port = 0;
        int first = MUST(open_as(cases[i][0], &port)), second = MUST(open_as(cases[i][1], &port));
        int client = MUST(socket(AF_INET, SOCK_DGRAM, 0));
        Address to = ip("127.0.0.1", port);
        transmit_to(client, "x", &to);
        settle();
        say("%s and %s: %s", cases[i][0], cases[i][1],
            ready(first)[0] == 'I' ? "the first" : ready(second)[0] == 'I' ? "the second" : "nobody");
        close(client);
        close(first);
        close(second);
    }
    // A connected socket goes first.
    int port = 0;
    int first = MUST(open_as("127.0.0.1 A", &port)), second = MUST(open_as("127.0.0.1 A", &port));
    int client = bound("127.0.0.1", "client");
    Address peer = own_address(client), to = ip("127.0.0.1", port);
    MUST(connect(first, &peer.any, 16));
    transmit_to(client, "x", &to);
    settle();
    say("connected and later one: %s", ready(first)[0] == 'I' ? "the connected one" : "the later one");
    close(client);
    close(first);
    close(second);
}

TEST(reuse_port_shares_the_work) {
    int port = 0, servers[3], counts[3] = {0};
    for (int i = 0; i < 3; i++) servers[i] = MUST(open_as("127.0.0.1 P", &port));
    Address to = ip("127.0.0.1", port);
    // The same sender always gets the same server.
    int faithful = 0;
    for (int i = 0; i < 150; i++) {
        int client = MUST(socket(AF_INET, SOCK_DGRAM, 0));
        MUST(connect(client, &to.any, 16));
        MUST(send(client, "a", 1, 0));
        MUST(send(client, "b", 1, 0));
        close(client);
    }
    settle();
    int total = 0;
    for (int i = 0; i < 3; i++) {
        while (recv(servers[i], (char[4]){0}, 4, MSG_DONTWAIT) == 1) counts[i]++, total++;
        faithful += counts[i] % 2 == 0;
        close(servers[i]);
    }
    say("%d received, each has some: %s", total, counts[0] > 20 && counts[1] > 20 && counts[2] > 20 ? "yes" : "no");
    say("both packets of each sender go to the same server: %s", faithful == 3 ? "yes" : "no");
}

TEST(bind_errors) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address at = ip("192.0.2.1", 0);
    SHOW(bind(fd, &at.any, 16));
    at = ip("127.0.0.1", 0);
    SHOW(bind(fd, &at.any, 16));
    SHOW(bind(fd, &at.any, 16));
    close(fd);
    // A port of TCP and one of UDP have nothing to do with each other.
    int stream = MUST(socket(AF_INET, SOCK_STREAM, 0));
    at = ip("127.0.0.1", 0);
    MUST(bind(stream, &at.any, 16));
    at = own_address(stream);
    fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    SHOW(bind(fd, &at.any, 16));
    close(fd);
    close(stream);
    fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    at = ip("224.0.0.251", 0);
    SHOW(bind(fd, &at.any, 16));
    say("own name: %s", own_name(fd));
    close(fd);
    fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    at = ip("255.255.255.255", 0);
    SHOW(bind(fd, &at.any, 16));
    SHOW(listen(fd, 1));
    close(fd);
}

TEST(both_families) {
    int server = bound("::", "server");
    Address own = own_address(server);
    int client = bound("127.0.0.1", "client");
    Address to = ip("127.0.0.1", port_of(&own));
    say("send with IPv4: %s", transmit_to(client, "four", &to));
    settle();
    say("receive: %s", receive_from(server));
    Address back = own_address(client);
    back = ip("::ffff:127.0.0.1", port_of(&back));
    say("send back: %s", transmit_to(server, "back", &back));
    settle();
    say("receive: %s", receive_from(client));
    // Unlike TCP, an IPv6 socket also takes a plain IPv4 address.
    Address plain = own_address(client);
    say("to a plain IPv4 address: %s", transmit_to(server, "plain", &plain));
    settle();
    say("receive: %s", receive_from(client));
    SHOW(connect(server, &plain.any, 16));
    say("names: %s, %s", own_name(server), peer_name(server));
    SHOW(connect(server, &back.any, 28));
    say("names: %s, %s", own_name(server), peer_name(server));
    close(server);
    server = bound("::1", "server");
    say("from an address that is only IPv6: %s", transmit_to(server, "x", &plain));
    SHOW(connect(server, &plain.any, 16));
    close(client);
    close(server);
}

// --- Shutdown and time ------------------------------------------------------------------------------------------

TEST(shut_down) {
    int server = bound("127.0.0.1", "server");
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    // It is an error, and works all the same.
    SHOW(shutdown(fd, SHUT_RD));
    say("receive: %s", receive(fd));
    close(fd);
    fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    Address to = own_address(server);
    MUST(connect(fd, &to.any, 16));
    SHOW(shutdown(fd, SHUT_WR));
    say("poll: %s", ready(fd));
    say("send: %s", transmit(fd, "x"));
    SHOW(shutdown(fd, SHUT_RD));
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    SHOW(shutdown(fd, 5));
    close(fd);
    close(server);
}

TEST(timeouts) {
    int fd = bound("127.0.0.1", "own");
    struct timeval timeout = {0, 40000};
    MUST(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout));
    char byte;
    int64_t begin = now_ms();
    SHOW(recv(fd, &byte, 1, 0));
    say("waited: %s", now_ms() - begin >= 30 ? "yes" : "no");
    close(fd);
}

ROLE(send_later) {
    Address to = own_address(KEPT);
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    sleep_ms(60);
    MUST(sendto(fd, "late", 4, 0, &to.any, 16));
    return 0;
}

TEST(wait_for_another_process) {
    int fd = bound("127.0.0.1", "own");
    int64_t begin = now_ms();
    pid_t child = start("send_later", fd, NULL, NULL);
    char data[8];
    ssize_t got = recv(fd, data, sizeof data, 0);
    say("receive: %s, waited: %s", quoted(data, got), now_ms() - begin > 30 ? "yes" : "no");
    say("%s", outcome(child));
    close(fd);
}

ROLE(shut_down_later) {
    sleep_ms(60);
    shutdown(KEPT, SHUT_RDWR);
    return 0;
}

TEST(woken_by_a_shutdown) {
    // This is how some programs end a thread that waits for packets.
    int fd = bound("127.0.0.1", "own");
    int64_t begin = now_ms();
    pid_t child = start("shut_down_later", fd, NULL, NULL);
    char data[8];
    SHOW(recv(fd, data, sizeof data, 0));
    say("waited: %s", now_ms() - begin > 30 ? "yes" : "no");
    say("%s", outcome(child));
    close(fd);
}

// --- Control messages ----------------------------------------------------------------------------------------------

static void show_control(struct msghdr *message) {
    for (struct cmsghdr *header = CMSG_FIRSTHDR(message); header; header = CMSG_NXTHDR(message, header)) {
        char text[INET6_ADDRSTRLEN], other[INET6_ADDRSTRLEN];
        const unsigned char *data = CMSG_DATA(header);
        long size = header->cmsg_len - CMSG_LEN(0);
        int number = 0;
        memcpy(&number, data, size < 4 ? size : 4);
        if (header->cmsg_level == IPPROTO_IP && header->cmsg_type == IP_PKTINFO) {
            struct in_pktinfo info;
            memcpy(&info, data, sizeof info);
            say("IP_PKTINFO: interface %d, address %s, header %s", info.ipi_ifindex,
                inet_ntop(AF_INET, &info.ipi_spec_dst, text, sizeof text), inet_ntop(AF_INET, &info.ipi_addr, other, sizeof other));
        } else if (header->cmsg_level == IPPROTO_IPV6 && header->cmsg_type == IPV6_PKTINFO) {
            struct in6_pktinfo info;
            memcpy(&info, data, sizeof info);
            say("IPV6_PKTINFO: interface %d, address %s", (int)info.ipi6_ifindex, inet_ntop(AF_INET6, &info.ipi6_addr, text, sizeof text));
        } else if (header->cmsg_level == SOL_SOCKET && (header->cmsg_type == SO_TIMESTAMP || header->cmsg_type == SO_TIMESTAMPNS)) {
            struct timespec now;
            long seconds;
            clock_gettime(CLOCK_REALTIME, &now);
            memcpy(&seconds, data, sizeof seconds);
            say("time: %ld bytes, plausible: %s", size, seconds >= now.tv_sec - 5 && seconds <= now.tv_sec ? "yes" : "no");
        } else {
            say("level %d, type %d, %ld bytes: %d", header->cmsg_level, header->cmsg_type, size, number);
        }
    }
}

static void show_message(int fd) {
    char data[64];
    union { char room[512]; struct cmsghdr align; } control;
    memset(&control, 0, sizeof control);
    struct iovec part = {data, sizeof data};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_control = control.room, .msg_controllen = sizeof control.room};
    ssize_t got = recvmsg(fd, &message, MSG_DONTWAIT);
    say("recvmsg: %s", quoted(data, got));
    if (got >= 0) show_control(&message);
}

TEST(control_messages) {
    int server = bound("0.0.0.0", "server"), client = bound("127.0.0.1", "client");
    MUST(set_option(client, IPPROTO_IP, IP_TOS, 0x20));
    MUST(set_option(client, IPPROTO_IP, IP_TTL, 33));
    Address to = own_address(server);
    to = ip("127.0.0.5", port_of(&to));
    static const struct { const char *text; int level, name; } options[] = {
        {"IP_PKTINFO", IPPROTO_IP, IP_PKTINFO},
        {"IP_RECVTTL", IPPROTO_IP, IP_RECVTTL},
        {"IP_RECVTOS", IPPROTO_IP, IP_RECVTOS},
        {"SO_TIMESTAMP", SOL_SOCKET, SO_TIMESTAMP},
        {"SO_TIMESTAMPNS", SOL_SOCKET, SO_TIMESTAMPNS},
    };
    for (int i = 0; i < COUNT(options); i++) {
        MUST(set_option(server, options[i].level, options[i].name, 1));
        transmit_to(client, options[i].text, &to);
        settle();
        show_message(server);
        MUST(set_option(server, options[i].level, options[i].name, 0));
    }
    say("all at once:");
    for (int i = 0; i < 3; i++) MUST(set_option(server, options[i].level, options[i].name, 1));
    transmit_to(client, "x", &to);
    settle();
    show_message(server);
    close(client);
    close(server);
}

TEST(control_messages_with_ipv6) {
    int server = bound("::", "server"), client = bound("::1", "client");
    MUST(set_option(server, IPPROTO_IPV6, IPV6_RECVPKTINFO, 1));
    MUST(set_option(server, IPPROTO_IPV6, IPV6_RECVHOPLIMIT, 1));
    MUST(set_option(server, IPPROTO_IPV6, IPV6_RECVTCLASS, 1));
    Address to = own_address(server);
    int port = port_of(&to);
    to = ip("::1", port);
    transmit_to(client, "six", &to);
    settle();
    show_message(server);
    close(client);
    client = bound("127.0.0.1", "client");
    to = ip("127.0.0.1", port);
    transmit_to(client, "four", &to);
    settle();
    show_message(server);
    close(client);
    close(server);
}

TEST(choose_the_sender_address) {
    // A server that listens on every address answers from the right one this way.
    int server = bound("0.0.0.0", "server"), client = bound("127.0.0.1", "client");
    Address to = own_address(client);
    union { char room[CMSG_SPACE(sizeof(struct in_pktinfo))]; struct cmsghdr align; } control;
    memset(&control, 0, sizeof control);
    struct iovec part = {(char *)"x", 1};
    struct msghdr message = {.msg_iov = &part, .msg_iovlen = 1, .msg_name = &to, .msg_namelen = 16,
        .msg_control = control.room, .msg_controllen = sizeof control.room};
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    header->cmsg_level = IPPROTO_IP;
    header->cmsg_type = IP_PKTINFO;
    header->cmsg_len = CMSG_LEN(sizeof(struct in_pktinfo));
    struct in_pktinfo info = {.ipi_spec_dst = {inet_addr("127.0.0.77")}};
    memcpy(CMSG_DATA(header), &info, sizeof info);
    SHOW(sendmsg(server, &message, 0));
    settle();
    say("receive: %s", receive_from(client));
    info.ipi_spec_dst.s_addr = inet_addr("192.0.2.9");
    memcpy(CMSG_DATA(header), &info, sizeof info);
    SHOW(sendmsg(server, &message, 0));
    header->cmsg_type = 99;
    SHOW(sendmsg(server, &message, 0));
    close(client);
    close(server);
}

// --- Multicast ------------------------------------------------------------------------------------------------------

TEST(multicast) {
    int server = bound("0.0.0.0", "server");
    Address own = own_address(server);
    struct ip_mreq group = {{inet_addr("239.1.2.3")}, {inet_addr("127.0.0.1")}};
    SHOW(setsockopt(server, IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group));
    SHOW(setsockopt(server, IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group));
    int client = bound("127.0.0.1", "client");
    struct in_addr interface = {inet_addr("127.0.0.1")};
    SHOW(setsockopt(client, IPPROTO_IP, IP_MULTICAST_IF, &interface, sizeof interface));
    Address to = ip("239.1.2.3", port_of(&own));
    say("send: %s", transmit_to(client, "to the group", &to));
    settle();
    say("receive: %s", receive_from(server));
    // On loopback, this option changes nothing.
    MUST(set_option(client, IPPROTO_IP, IP_MULTICAST_LOOP, 0));
    say("send without a loop: %s", transmit_to(client, "x", &to));
    settle();
    say("receive: %s", receive_from(server));
    SHOW(setsockopt(server, IPPROTO_IP, IP_DROP_MEMBERSHIP, &group, sizeof group));
    SHOW(setsockopt(server, IPPROTO_IP, IP_DROP_MEMBERSHIP, &group, sizeof group));
    group.imr_multiaddr.s_addr = inet_addr("10.0.0.1");
    SHOW(setsockopt(server, IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group));
    group.imr_multiaddr.s_addr = inet_addr("239.1.2.3");
    group.imr_interface.s_addr = inet_addr("192.0.2.1");
    SHOW(setsockopt(server, IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group));
    group.imr_interface.s_addr = 0;
    say("without a route: %s", result(setsockopt(server, IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group)));
    close(client);
    close(server);
}

TEST(multicast_with_ipv6) {
    int server = bound("::", "server");
    Address own = own_address(server);
    struct ipv6_mreq group = {.ipv6mr_interface = 1};
    inet_pton(AF_INET6, "ff02::1234", &group.ipv6mr_multiaddr);
    SHOW(setsockopt(server, IPPROTO_IPV6, IPV6_JOIN_GROUP, &group, sizeof group));
    int client = bound("::1", "client");
    MUST(set_option(client, IPPROTO_IPV6, IPV6_MULTICAST_IF, 1));
    Address to = ip("ff02::1234", port_of(&own));
    say("send: %s", transmit_to(client, "to the group", &to));
    settle();
    say("receive: %s", receive_from(server));
    SHOW(setsockopt(server, IPPROTO_IPV6, IPV6_LEAVE_GROUP, &group, sizeof group));
    group.ipv6mr_interface = 77;
    SHOW(setsockopt(server, IPPROTO_IPV6, IPV6_JOIN_GROUP, &group, sizeof group));
    close(client);
    close(server);
}

// --- Ping -------------------------------------------------------------------------------------------------------------

typedef struct {
    struct { uint8_t type, code; uint16_t checksum, id, sequence; } header;
    char data[8];
} Echo;

static uint16_t checksum(const void *data, int size) {
    uint32_t sum = 0;
    const uint16_t *words = data;
    for (int i = 0; i < size / 2; i++) sum += words[i];
    while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
    return ~sum;
}

TEST(ping) {
    // An ordinary user can do this. The kernel sets the id and the checksum.
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP));
    Address to = ip("127.0.0.1", 0);
    Echo echo = {{8, 0, 0, 0x1234, htons(1)}, "payload"};
    SHOW(sendto(fd, &echo, sizeof echo, 0, &to.any, 16));
    Address own = own_address(fd);
    say("its port is the id: %s", port_of(&own) ? "yes" : "no");
    settle();
    say("poll: %s", ready(fd));
    Echo answer;
    memset(&answer, 0, sizeof answer);
    Address from;
    socklen_t size = sizeof from;
    ssize_t got = recvfrom(fd, &answer, sizeof answer, MSG_DONTWAIT, &from.any, &size);
    say("receive: %s bytes from %s", result(got), text_of(&from, size));
    say("type %d, code %d, sequence %d, data %s", answer.header.type, answer.header.code, ntohs(answer.header.sequence), answer.data);
    say("own id: %s", ntohs(answer.header.id) == port_of(&own) ? "yes" : "no");
    say("the checksum is right: %s", checksum(&answer, sizeof answer) == 0 ? "yes" : "no");
    echo.header.type = 0;
    SHOW(sendto(fd, &echo, sizeof echo, 0, &to.any, 16));
    echo.header.type = 8;
    SHOW(sendto(fd, &echo, 4, 0, &to.any, 16));
    to = ip("192.0.2.1", 0);
    SHOW(sendto(fd, &echo, sizeof echo, 0, &to.any, 16));
    close(fd);
    SHOW(socket(AF_INET, SOCK_STREAM, IPPROTO_ICMP));
}

TEST(ping_with_ipv6) {
    int fd = MUST(socket(AF_INET6, SOCK_DGRAM, IPPROTO_ICMPV6));
    Address to = ip("::1", 0);
    Echo echo = {{128, 0, 0, 0, htons(5)}, "payload"};
    SHOW(sendto(fd, &echo, sizeof echo, 0, &to.any, 28));
    settle();
    Echo answer;
    memset(&answer, 0, sizeof answer);
    Address from;
    socklen_t size = sizeof from;
    ssize_t got = recvfrom(fd, &answer, sizeof answer, MSG_DONTWAIT, &from.any, &size);
    say("receive: %s bytes from %s", result(got), text_of(&from, size));
    say("type %d, sequence %d, data %s", answer.header.type, ntohs(answer.header.sequence), answer.data);
    close(fd);
}

TEST(ping_as_root) {
    // The ping of busybox does it like this. It gets the IP header as well.
    int fd = MUST(socket(AF_INET, SOCK_RAW, IPPROTO_ICMP));
    Address to = ip("127.0.0.1", 0);
    Echo echo = {{8, 0, 0, 0x4321, htons(1)}, "payload"};
    echo.header.checksum = checksum(&echo, sizeof echo);
    SHOW(sendto(fd, &echo, sizeof echo, 0, &to.any, 16));
    settle();
    // On loopback, it also sees its own question.
    for (int i = 0; i < 3; i++) {
        unsigned char packet[128];
        memset(packet, 0, sizeof packet);
        Address from;
        socklen_t size = sizeof from;
        ssize_t got = recvfrom(fd, packet, sizeof packet, MSG_DONTWAIT, &from.any, &size);
        if (got == -1) {
            say("receive: %s", error_name(errno));
            continue;
        }
        Echo answer;
        memcpy(&answer, packet + (packet[0] & 15) * 4, sizeof answer);
        say("receive: %ld bytes from %s, version %d, header %d, ttl %d, protocol %d", (long)got, text_of(&from, size),
            packet[0] >> 4, (packet[0] & 15) * 4, packet[8], packet[9]);
        say("type %d, id %#x, data %s", answer.header.type, answer.header.id, answer.data);
    }
    close(fd);
}
