// Options of UDP sockets: what comes with a message, errors, shared ports, broadcast and multicast.
// Ordinary messages are in udp.
//
// QEMU does not know IP_MULTICAST_ALL.
// wrong in qemu: groups_of_others
#include "udp.h"
#include <linux/errqueue.h>

// Receives one message, and shows everything that comes with it.
static void receive_all(int fd, int flags) {
    char bytes[100], control[512], line[400];
    Address from = {};
    struct iovec to = {bytes, sizeof bytes};
    struct msghdr message = {
        .msg_name = &from, .msg_namelen = sizeof from, .msg_iov = &to, .msg_iovlen = 1,
        .msg_control = control, .msg_controllen = sizeof control,
    };
    ssize_t got = recvmsg(fd, &message, flags);
    if (got == -1) {
        say("%s", error_name(errno));
        return;
    }
    int length = snprintf(line, sizeof line, "\"%.*s\" from %s", (int)got, bytes, host_of(&from));
    for (struct cmsghdr *header = CMSG_FIRSTHDR(&message); header; header = CMSG_NXTHDR(&message, header)) {
        void *data = CMSG_DATA(header);
        int bytes_of_data = header->cmsg_len - CMSG_LEN(0), number = 0;
        memcpy(&number, data, bytes_of_data < 4 ? bytes_of_data : 4);
        char *to = line + length;
        size_t room = sizeof line - length;
        if (header->cmsg_level == IPPROTO_IP && header->cmsg_type == IP_PKTINFO) {
            struct in_pktinfo info;
            memcpy(&info, data, sizeof info);
            Address address = {.v4 = {.sin_family = AF_INET, .sin_addr = info.ipi_addr}};
            Address local = {.v4 = {.sin_family = AF_INET, .sin_addr = info.ipi_spec_dst}};
            length += snprintf(to, room, ", to %s on interface %d, local address %s", host_of(&address), info.ipi_ifindex, host_of(&local));
        } else if (header->cmsg_level == IPPROTO_IPV6 && header->cmsg_type == IPV6_PKTINFO) {
            struct in6_pktinfo info;
            memcpy(&info, data, sizeof info);
            Address address = {.v6 = {.sin6_family = AF_INET6, .sin6_addr = info.ipi6_addr}};
            length += snprintf(to, room, ", to %s on interface %d", host_of(&address), info.ipi6_ifindex);
        } else if (header->cmsg_level == IPPROTO_IP && header->cmsg_type == IP_TTL) {
            length += snprintf(to, room, ", IP_TTL %d (%d bytes)", number, bytes_of_data);
        } else if (header->cmsg_level == IPPROTO_IP && header->cmsg_type == IP_TOS) {
            length += snprintf(to, room, ", IP_TOS %#x (%d bytes)", number, bytes_of_data);
        } else if (header->cmsg_level == IPPROTO_IPV6 && header->cmsg_type == IPV6_HOPLIMIT) {
            length += snprintf(to, room, ", IPV6_HOPLIMIT %d (%d bytes)", number, bytes_of_data);
        } else if (header->cmsg_level == IPPROTO_IPV6 && header->cmsg_type == IPV6_TCLASS) {
            length += snprintf(to, room, ", IPV6_TCLASS %#x (%d bytes)", number, bytes_of_data);
        } else if (header->cmsg_level == IPPROTO_IP && header->cmsg_type == IP_RECVERR) {
            struct sock_extended_err error;
            memcpy(&error, data, sizeof error);
            Address offender = {};
            memcpy(&offender, (char *)data + sizeof error, sizeof offender.v4);
            length += snprintf(to, room, ", %s, origin %d, type %d, code %d, from %s", error_name(error.ee_errno),
                error.ee_origin, error.ee_type, error.ee_code, host_of(&offender));
        } else {
            length += snprintf(to, room, ", level %d type %d", header->cmsg_level, header->cmsg_type);
        }
    }
    if (message.msg_flags & MSG_ERRQUEUE) snprintf(line + length, sizeof line - length, ", MSG_ERRQUEUE");
    say("%s", line);
}

static void try_option(int fd, int level, int name, const char *text, int value) {
    int before = option(fd, level, name);
    const char *set = result(set_option(fd, level, name, value));
    say("%s: %d at first, setting %d: %s, then %d", text, before, value, set, option(fd, level, name));
}
#define TRY(fd, level, name, value) try_option(fd, level, name, #name, value)

TEST(options) {
    int fd = udp_socket("127.0.0.1");
    TRY(fd, SOL_SOCKET, SO_BROADCAST, 1);
    TRY(fd, SOL_SOCKET, SO_REUSEADDR, 1);
    TRY(fd, SOL_SOCKET, SO_REUSEPORT, 1);
    TRY(fd, IPPROTO_IP, IP_TTL, 10);
    TRY(fd, IPPROTO_IP, IP_TTL, 0);
    TRY(fd, IPPROTO_IP, IP_TOS, 0x10);
    TRY(fd, IPPROTO_IP, IP_MTU_DISCOVER, IP_PMTUDISC_DO);
    TRY(fd, IPPROTO_IP, IP_PKTINFO, 1);
    TRY(fd, IPPROTO_IP, IP_RECVERR, 1);
    TRY(fd, IPPROTO_IP, IP_MULTICAST_TTL, 3);
    TRY(fd, IPPROTO_IP, IP_MULTICAST_LOOP, 0);
    say("an option for IPv6: %s", result(set_option(fd, IPPROTO_IPV6, IPV6_V6ONLY, 1)));
    say("an option for TCP: %s", result(set_option(fd, IPPROTO_TCP, 1, 1)));
    // Many programs pass one byte for these.
    unsigned char byte = 5;
    SHOW(setsockopt(fd, IPPROTO_IP, IP_MULTICAST_TTL, &byte, 1));
    SHOW(option(fd, IPPROTO_IP, IP_MULTICAST_TTL));
    close(fd);
}

TEST(options_for_ipv6) {
    int fd = udp_socket("::1");
    TRY(fd, IPPROTO_IPV6, IPV6_V6ONLY, 1);
    TRY(fd, IPPROTO_IPV6, IPV6_UNICAST_HOPS, 10);
    TRY(fd, IPPROTO_IPV6, IPV6_UNICAST_HOPS, -1);
    TRY(fd, IPPROTO_IPV6, IPV6_TCLASS, 0x10);
    TRY(fd, IPPROTO_IPV6, IPV6_MTU_DISCOVER, IPV6_PMTUDISC_DO);
    TRY(fd, IPPROTO_IPV6, IPV6_RECVPKTINFO, 1);
    TRY(fd, IPPROTO_IPV6, IPV6_MULTICAST_HOPS, 3);
    TRY(fd, IPPROTO_IPV6, IPV6_MULTICAST_LOOP, 0);
    // A socket for both families takes the options for IPv4 as well.
    TRY(fd, IPPROTO_IP, IP_TOS, 0x10);
    TRY(fd, IPPROTO_IP, IP_PKTINFO, 1);
    close(fd);
}

TEST(destination) {
    // A name server on all addresses has to know which one was asked, and answer from there.
    int server = bound("0.0.0.0"), client = udp_socket("127.0.0.1");
    Address at = own_address(server);
    int port = port_of(&at);
    MUST(set_option(server, IPPROTO_IP, IP_PKTINFO, 1));
    MUST(send_to(client, "one", address("127.0.0.1", port)));
    receive_all(server, 0);
    MUST(send_to(client, "two", address("127.0.0.2", port)));
    receive_all(server, 0);
    struct { struct cmsghdr header; struct in_pktinfo info; } control = {
        .header = {.cmsg_len = CMSG_LEN(sizeof(struct in_pktinfo)), .cmsg_level = IPPROTO_IP, .cmsg_type = IP_PKTINFO},
    };
    inet_pton(AF_INET, "127.0.0.2", &control.info.ipi_spec_dst);
    Address to = own_address(client);
    inet_pton(AF_INET, "127.0.0.1", &to.v4.sin_addr);
    struct iovec data = {"answer", 6};
    struct msghdr message = {
        .msg_name = &to, .msg_namelen = sizeof to.v4, .msg_iov = &data, .msg_iovlen = 1,
        .msg_control = &control, .msg_controllen = CMSG_SPACE(sizeof(struct in_pktinfo)),
    };
    SHOW(sendmsg(server, &message, 0));
    receive_all(client, 0);
    close(client);
    close(server);
}

TEST(destination_for_ipv6) {
    int server = bound("::"), new = udp_socket("::1"), old = udp_socket("127.0.0.1");
    Address at = own_address(server);
    int port = port_of(&at);
    MUST(set_option(server, IPPROTO_IPV6, IPV6_RECVPKTINFO, 1));
    MUST(send_to(new, "IPv6", address("::1", port)));
    receive_all(server, 0);
    MUST(send_to(old, "IPv4", address("127.0.0.2", port)));
    receive_all(server, 0);
    close(old);
    close(new);
    close(server);
}

TEST(hops_and_classes) {
    int server = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    MUST(connect_to(client, own_address(server)));
    MUST(set_option(server, IPPROTO_IP, IP_RECVTTL, 1));
    MUST(set_option(server, IPPROTO_IP, IP_RECVTOS, 1));
    MUST(write(client, "plain", 5));
    receive_all(server, 0);
    MUST(set_option(client, IPPROTO_IP, IP_TTL, 10));
    MUST(set_option(client, IPPROTO_IP, IP_TOS, 2));
    MUST(write(client, "set", 3));
    receive_all(server, 0);
    close(client);
    close(server);
    server = bound("::1"), client = udp_socket("::1");
    MUST(connect_to(client, own_address(server)));
    MUST(set_option(server, IPPROTO_IPV6, IPV6_RECVHOPLIMIT, 1));
    MUST(set_option(server, IPPROTO_IPV6, IPV6_RECVTCLASS, 1));
    MUST(set_option(client, IPPROTO_IPV6, IPV6_TCLASS, 2));
    MUST(write(client, "IPv6", 4));
    receive_all(server, 0);
    close(client);
    close(server);
}

TEST(time_of_arrival) {
    int server = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    MUST(connect_to(client, own_address(server)));
    SHOW(set_option(server, SOL_SOCKET, SO_TIMESTAMP, 1));
    struct timeval before, stamp = {}, after;
    gettimeofday(&before, NULL);
    MUST(write(client, "x", 1));
    char byte;
    _Alignas(struct cmsghdr) char control[100];
    struct iovec to = {&byte, 1};
    struct msghdr message = {.msg_iov = &to, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control};
    MUST(recvmsg(server, &message, 0));
    gettimeofday(&after, NULL);
    struct cmsghdr *header = CMSG_FIRSTHDR(&message);
    if (header && header->cmsg_level == SOL_SOCKET && header->cmsg_type == SCM_TIMESTAMP) {
        memcpy(&stamp, CMSG_DATA(header), sizeof stamp);
        say("between sending and receiving: %d", !timercmp(&stamp, &before, <) && !timercmp(&stamp, &after, >));
    }
    close(client);
    close(server);
}

TEST(error_queue) {
    // How a program learns about errors without a connection, for example traceroute.
    int gone = bound("127.0.0.1"), client = udp_socket("127.0.0.1");
    Address nobody = own_address(gone);
    close(gone);
    receive_all(client, MSG_ERRQUEUE);
    MUST(set_option(client, IPPROTO_IP, IP_RECVERR, 1));
    SHOW(send_to(client, "lost", nobody));
    say("poll: %s", soon(client, 0));
    say("%s", receive(client, NULL, MSG_DONTWAIT));
    receive_all(client, MSG_ERRQUEUE);
    say("poll: %s", state(client));
    receive_all(client, MSG_ERRQUEUE);
    close(client);
}

static const char *bind_with(int option, bool first, bool second) {
    int one = udp_socket("127.0.0.1"), other = udp_socket("127.0.0.1");
    MUST(set_option(one, SOL_SOCKET, option, first));
    MUST(set_option(other, SOL_SOCKET, option, second));
    MUST(bind_to(one, "127.0.0.1", 0));
    Address at = own_address(one);
    const char *text = result(bind_to(other, "127.0.0.1", port_of(&at)));
    close(one);
    close(other);
    return text;
}

TEST(shared_port) {
    say("SO_REUSEADDR on both: %s", bind_with(SO_REUSEADDR, true, true));
    say("only on the first: %s", bind_with(SO_REUSEADDR, true, false));
    say("only on the second: %s", bind_with(SO_REUSEADDR, false, true));
    say("SO_REUSEPORT on both: %s", bind_with(SO_REUSEPORT, true, true));
    say("only on the first: %s", bind_with(SO_REUSEPORT, true, false));
    say("only on the second: %s", bind_with(SO_REUSEPORT, false, true));
    // Several workers can share the messages of one port. Those of one client stay together.
    int workers[2], port = 0;
    for (int i = 0; i < 2; i++) {
        workers[i] = udp_socket("127.0.0.1");
        MUST(set_option(workers[i], SOL_SOCKET, SO_REUSEPORT, 1));
        MUST(bind_to(workers[i], "127.0.0.1", port));
        Address at = own_address(workers[i]);
        port = port_of(&at);
    }
    int received[2] = {};
    bool together = true;
    for (int i = 0; i < 64; i++) {
        int client = udp_socket("127.0.0.1");
        MUST(send_to(client, "a", address("127.0.0.1", port)));
        MUST(send_to(client, "b", address("127.0.0.1", port)));
        close(client);
        int worker[2];
        for (int j = 0; j < 2; j++) {
            struct pollfd both[] = {{workers[0], POLLIN, 0}, {workers[1], POLLIN, 0}};
            MUST(poll(both, 2, 5000));
            worker[j] = both[0].revents ? 0 : 1;
            char byte;
            received[worker[j]] += recv(workers[worker[j]], &byte, 1, MSG_DONTWAIT) == 1;
        }
        together &= worker[0] == worker[1];
    }
    say("received %d, both have some: %d, those of a client together: %d", received[0] + received[1], received[0] && received[1], together);
    close(workers[0]);
    close(workers[1]);
}

TEST(broadcast) {
    int server = bound("0.0.0.0"), client = udp_socket("127.0.0.1");
    Address at = own_address(server);
    int port = port_of(&at);
    // A program has to say first that it wants this.
    SHOW(send_to(client, "to all", address("127.255.255.255", port)));
    SHOW(connect_to(client, address("127.255.255.255", port)));
    SHOW(set_option(client, SOL_SOCKET, SO_BROADCAST, 1));
    SHOW(send_to(client, "to all", address("127.255.255.255", port)));
    Address from = {};
    say("%s", receive(server, &from, 0));
    say("from %s", host_of(&from));
    say("without a network: %s", result(send_to(client, "x", address("255.255.255.255", port))));
    close(client);
    close(server);
}

static struct ip_mreq mdns_on_loopback(void) {
    struct ip_mreq group = {};
    inet_pton(AF_INET, "224.0.0.251", &group.imr_multiaddr);
    inet_pton(AF_INET, "127.0.0.1", &group.imr_interface);
    return group;
}

TEST(multicast) {
    // Two members of a group on one port, as for mDNS. For IPv6, this needs a network.
    int members[2], port = 0;
    struct ip_mreq group = mdns_on_loopback();
    for (int i = 0; i < 2; i++) {
        members[i] = udp_socket("127.0.0.1");
        MUST(set_option(members[i], SOL_SOCKET, SO_REUSEADDR, 1));
        MUST(bind_to(members[i], "0.0.0.0", port));
        Address at = own_address(members[i]);
        port = port_of(&at);
        SHOW(setsockopt(members[i], IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group));
    }
    say("again: %s", result(setsockopt(members[0], IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group)));
    int sender = udp_socket("127.0.0.1");
    SHOW(setsockopt(sender, IPPROTO_IP, IP_MULTICAST_IF, &group.imr_interface, sizeof group.imr_interface));
    SHOW(send_to(sender, "to the group", address("224.0.0.251", port)));
    for (int i = 0; i < 2; i++) say("%s", receive(members[i], NULL, 0));
    SHOW(setsockopt(members[0], IPPROTO_IP, IP_DROP_MEMBERSHIP, &group, sizeof group));
    say("again: %s", result(setsockopt(members[0], IPPROTO_IP, IP_DROP_MEMBERSHIP, &group, sizeof group)));
    struct ip_mreq wrong = group;
    inet_pton(AF_INET, "127.0.0.1", &wrong.imr_multiaddr);
    say("not a group: %s", result(setsockopt(members[0], IPPROTO_IP, IP_ADD_MEMBERSHIP, &wrong, sizeof wrong)));
    close(sender);
    close(members[0]);
    close(members[1]);
}

TEST(groups_of_others) {
    // A socket gets the messages for all groups that any socket has joined, unless it says that it does not want them.
    int member = bound("0.0.0.0"), other = udp_socket("127.0.0.1"), sender = udp_socket("127.0.0.1");
    struct ip_mreq group = mdns_on_loopback();
    Address to = own_address(member);
    to.v4.sin_addr = group.imr_multiaddr;
    MUST(setsockopt(sender, IPPROTO_IP, IP_MULTICAST_IF, &group.imr_interface, sizeof group.imr_interface));
    SHOW(send_to(sender, "nobody has joined", to));
    say("%s", receive(member, NULL, MSG_DONTWAIT));
    MUST(setsockopt(other, IPPROTO_IP, IP_ADD_MEMBERSHIP, &group, sizeof group));
    SHOW(send_to(sender, "somebody has", to));
    say("%s", receive(member, NULL, 0));
    SHOW(set_option(member, IPPROTO_IP, IP_MULTICAST_ALL, 0));
    SHOW(send_to(sender, "not for this one", to));
    say("%s", receive(member, NULL, MSG_DONTWAIT));
    close(sender);
    close(other);
    close(member);
}
