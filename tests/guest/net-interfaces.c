// What programs learn about network interfaces: getifaddrs, the netlink messages behind
// it and behind `ip addr`, and the older ioctls. The container of this test only has lo.
// wrong in qemu: netlink_errors
#include "netlink.h"
#include <ifaddrs.h>
#include <sys/mman.h>

// --- getifaddrs ----------------------------------------------------------------------------------------

TEST(list_of_addresses) {
    struct ifaddrs *all;
    MUST(getifaddrs(&all));
    for (struct ifaddrs *one = all; one; one = one->ifa_next) {
        int family = one->ifa_addr ? one->ifa_addr->sa_family : -1;
        if (family == 17) {
            // The hardware: struct sockaddr_ll
            struct { uint16_t family, protocol; int32_t index; uint16_t type; uint8_t packet, size, address[8]; } hardware;
            memcpy(&hardware, one->ifa_addr, sizeof hardware);
            say("%s: %s, hardware: index %d, type %d, %d bytes: %02x:%02x:%02x:%02x:%02x:%02x", one->ifa_name, flag_names(one->ifa_flags),
                hardware.index, hardware.type, hardware.size, hardware.address[0], hardware.address[1], hardware.address[2],
                hardware.address[3], hardware.address[4], hardware.address[5]);
        } else {
            say("%s: %s, address %s, mask %s", one->ifa_name, flag_names(one->ifa_flags), address_text(one->ifa_addr), address_text(one->ifa_netmask));
            if (family == AF_INET6) say("scope %u", ((struct sockaddr_in6 *)one->ifa_addr)->sin6_scope_id);
        }
    }
    freeifaddrs(all);
}

TEST(names_and_numbers) {
    char name[IF_NAMESIZE];
    say("lo is number %u", if_nametoindex("lo"));
    // Not in one call: on amd64, the last argument is evaluated first.
    unsigned missing = if_nametoindex("nonsense");
    say("nonsense is number %u, %s", missing, error_name(errno));
    say("number 1 is %s", if_indextoname(1, name) ?: error_name(errno));
    say("number 999 is %s", if_indextoname(999, name) ?: error_name(errno));
    struct if_nameindex *all = if_nameindex();
    for (struct if_nameindex *one = all; one && one->if_index; one++) say("%u %s", one->if_index, one->if_name);
    if_freenameindex(all);
}

// --- Netlink ----------------------------------------------------------------------------------------------

TEST(netlink_socket) {
    int fd = MUST(socket(NETLINK, SOCK_RAW | SOCK_CLOEXEC, 0));
    struct NetlinkName name;
    socklen_t size = sizeof name;
    MUST(getsockname(fd, (struct sockaddr *)&name, &size));
    say("new: family %d, size %u, port %u", name.family, size, name.port);
    name = (struct NetlinkName){.family = NETLINK};
    SHOW(bind(fd, (struct sockaddr *)&name, sizeof name));
    MUST(getsockname(fd, (struct sockaddr *)&name, &size));
    say("the port is the process: %s", name.port == (uint32_t)getpid() ? "yes" : "no");
    int other = MUST(socket(NETLINK, SOCK_RAW | SOCK_CLOEXEC, 0));
    name = (struct NetlinkName){.family = NETLINK};
    SHOW(bind(other, (struct sockaddr *)&name, sizeof name));
    MUST(getsockname(other, (struct sockaddr *)&name, &size));
    say("a second one has another port: %s", name.port != (uint32_t)getpid() && name.port != 0 ? "yes" : "no");
    say("poll: %s", ready(fd));
    say("receive: %s", receive(fd));
    say("SO_TYPE %d, SO_DOMAIN %d, SO_PROTOCOL %d", option(fd, SOL_SOCKET, SO_TYPE), option(fd, SOL_SOCKET, SO_DOMAIN), option(fd, SOL_SOCKET, SO_PROTOCOL));
    close(other);
    close(fd);
}

TEST(links) {
    int fd = open_netlink();
    struct Link body = {0};
    MUST(ask(fd, GET_LINK, DUMP, &body, sizeof body, 0, NULL, 0));
    say("poll: %s", ready(fd));
    show_answers(fd);
    say("poll: %s", ready(fd));
    // Go and musl only send the family, in one byte or four.
    uint8_t family[4] = {0};
    say("one byte: %s", result(ask(fd, GET_LINK, DUMP, family, 1, 0, NULL, 0)));
    show_answers(fd);
    close(fd);
}

TEST(one_link) {
    int fd = open_netlink();
    struct Link body = {.index = 1};
    MUST(ask(fd, GET_LINK, 0, &body, sizeof body, 0, NULL, 0));
    show_answers(fd);
    say("receive: %s", receive(fd));
    say("by name:");
    body.index = 0;
    MUST(ask(fd, GET_LINK, 0, &body, sizeof body, 3, "lo", 3));
    show_answers(fd);
    say("receive: %s", receive(fd));
    say("missing:");
    body.index = 999;
    MUST(ask(fd, GET_LINK, 0, &body, sizeof body, 0, NULL, 0));
    show_answers(fd);
    body.index = 0;
    MUST(ask(fd, GET_LINK, 0, &body, sizeof body, 3, "nonsense", 9));
    show_answers(fd);
    close(fd);
}

TEST(addresses) {
    static const int families[] = {AF_UNSPEC, AF_INET, AF_INET6};
    int fd = open_netlink();
    for (int i = 0; i < COUNT(families); i++) {
        say("family %d", families[i]);
        struct Addr body = {.family = families[i]};
        MUST(ask(fd, GET_ADDR, DUMP, &body, sizeof body, 0, NULL, 0));
        show_answers(fd);
    }
    close(fd);
}

TEST(routes) {
    // Without a network there are none, except for those that Linux keeps for itself.
    int fd = open_netlink();
    struct Route body = {.family = AF_INET};
    MUST(ask(fd, GET_ROUTE, DUMP, &body, sizeof body, 0, NULL, 0));
    show_answers(fd);
    close(fd);
}

TEST(route_to_an_address) {
    // ip route get 127.0.0.1
    int fd = open_netlink();
    struct Route body = {.family = AF_INET, .to_prefix = 32};
    uint32_t to = inet_addr("127.0.0.1");
    MUST(ask(fd, GET_ROUTE, 0, &body, sizeof body, 1, &to, 4));
    show_answers(fd);
    receive(fd);
    to = inet_addr("192.0.2.1");
    MUST(ask(fd, GET_ROUTE, 0, &body, sizeof body, 1, &to, 4));
    show_answers(fd);
    close(fd);
}

TEST(length_of_an_answer) {
    // `ip` asks how long the next answer is, and then reads it into a buffer of that size.
    int fd = open_netlink();
    struct Link body = {0};
    MUST(ask(fd, GET_LINK, DUMP, &body, sizeof body, 0, NULL, 0));
    char all[4096];
    ssize_t length = recv(fd, NULL, 0, MSG_PEEK | MSG_TRUNC | MSG_DONTWAIT);
    // Go only has room for this much.
    say("it fits into 4096 bytes: %s", length > 0 && length <= (ssize_t)sizeof all ? "yes" : "no");
    say("the length was right: %s", recv(fd, all, sizeof all, MSG_DONTWAIT) == length ? "yes" : "no");
    close(fd);
}

TEST(watch_for_changes) {
    // `ip monitor` and dnsmasq want to know when links and IPv4 addresses change.
    int fd = MUST(socket(NETLINK, SOCK_RAW | SOCK_CLOEXEC, 0));
    struct NetlinkName name = {.family = NETLINK, .groups = 1 | 0x10};
    SHOW(bind(fd, (struct sockaddr *)&name, sizeof name));
    say("poll: %s", ready(fd));
    close(fd);
}

TEST(netlink_errors) {
    int fd = open_netlink();
    struct Link body = {.index = 1};
    say("a change:");
    MUST(ask(fd, NEW_LINK, ACK, &body, sizeof body, 0, NULL, 0));
    show_answers(fd);
    say("a type that does not exist:");
    MUST(ask(fd, 250, ACK, &body, sizeof body, 0, NULL, 0));
    show_answers(fd);
    say("a new address:");
    struct Addr address = {.family = AF_INET, .prefix = 24, .index = 1};
    uint32_t number = inet_addr("10.9.8.7");
    MUST(ask(fd, NEW_ADDR, ACK, &address, sizeof address, 2, &number, 4));
    show_answers(fd);
    // Shorter than a header: nobody answers.
    SHOW(send(fd, "short", 5, 0));
    say("receive: %s", receive(fd));
    struct NetlinkName wrong = {.family = AF_INET};
    SHOW(bind(fd, (struct sockaddr *)&wrong, sizeof wrong));
    SHOW(listen(fd, 1));
    close(fd);
}

// --- ioctl -------------------------------------------------------------------------------------------------

static const char *ask_about(int fd, unsigned long what, const char *name, struct ifreq *answer) {
    memset(answer, 0, sizeof *answer);
    strcpy(answer->ifr_name, name);
    return result(ioctl(fd, what, answer));
}

TEST(facts_about_lo) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    struct ifreq answer;
    say("SIOCGIFFLAGS: %s", ask_about(fd, SIOCGIFFLAGS, "lo", &answer));
    say("%s", flag_names((unsigned short)answer.ifr_flags));
    say("SIOCGIFINDEX: %s", ask_about(fd, SIOCGIFINDEX, "lo", &answer));
    say("%d", answer.ifr_ifindex);
    say("SIOCGIFADDR: %s", ask_about(fd, SIOCGIFADDR, "lo", &answer));
    say("%s, family %d", address_text(&answer.ifr_addr), answer.ifr_addr.sa_family);
    say("SIOCGIFNETMASK: %s", ask_about(fd, SIOCGIFNETMASK, "lo", &answer));
    say("%s", address_text(&answer.ifr_netmask));
    say("SIOCGIFBRDADDR: %s", ask_about(fd, SIOCGIFBRDADDR, "lo", &answer));
    say("%s", address_text(&answer.ifr_broadaddr));
    say("SIOCGIFDSTADDR: %s", ask_about(fd, SIOCGIFDSTADDR, "lo", &answer));
    say("%s", address_text(&answer.ifr_dstaddr));
    say("SIOCGIFMTU: %s", ask_about(fd, SIOCGIFMTU, "lo", &answer));
    say("%d", answer.ifr_mtu);
    say("SIOCGIFHWADDR: %s", ask_about(fd, SIOCGIFHWADDR, "lo", &answer));
    say("type %d, begins with %d %d", answer.ifr_hwaddr.sa_family, answer.ifr_hwaddr.sa_data[0], answer.ifr_hwaddr.sa_data[1]);
    say("SIOCGIFMETRIC: %s", ask_about(fd, SIOCGIFMETRIC, "lo", &answer));
    say("%d", answer.ifr_metric);
    say("SIOCGIFTXQLEN: %s", ask_about(fd, 0x8942, "lo", &answer));
    say("%d", answer.ifr_ifindex);
    memset(&answer, 0, sizeof answer);
    answer.ifr_ifindex = 1;
    SHOW(ioctl(fd, SIOCGIFNAME, &answer));
    say("%s", answer.ifr_name);
    answer.ifr_ifindex = 999;
    SHOW(ioctl(fd, SIOCGIFNAME, &answer));
    close(fd);
}

TEST(facts_that_do_not_exist) {
    static const struct { const char *name; unsigned long number; } asks[] = {
        {"SIOCGIFFLAGS", SIOCGIFFLAGS}, {"SIOCGIFADDR", SIOCGIFADDR}, {"SIOCGIFINDEX", SIOCGIFINDEX}, {"SIOCGIFHWADDR", SIOCGIFHWADDR},
        {"SIOCSIFFLAGS", SIOCSIFFLAGS}, {"SIOCSIFADDR", SIOCSIFADDR},
    };
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    struct ifreq answer;
    for (int i = 0; i < COUNT(asks); i++) say("%s of nonsense: %s", asks[i].name, ask_about(fd, asks[i].number, "nonsense", &answer));
    // Nobody may change lo here.
    say("SIOCSIFFLAGS of lo: %s", ask_about(fd, SIOCSIFFLAGS, "lo", &answer));
    say("SIOCSIFADDR of lo: %s", ask_about(fd, SIOCSIFADDR, "lo", &answer));
    close(fd);
}

TEST(with_other_sockets) {
    static const struct { const char *name; int family, type; } kinds[] = {
        {"TCP", AF_INET, SOCK_STREAM}, {"UDP with IPv6", AF_INET6, SOCK_DGRAM}, {"Unix", AF_UNIX, SOCK_DGRAM}, {"netlink", NETLINK, SOCK_RAW},
    };
    for (int i = 0; i < COUNT(kinds); i++) {
        int fd = MUST(socket(kinds[i].family, kinds[i].type, 0));
        struct ifreq answer;
        const char *index = ask_about(fd, SIOCGIFINDEX, "lo", &answer);
        say("%s: index %s, address %s", kinds[i].name, index, ask_about(fd, SIOCGIFADDR, "lo", &answer));
        close(fd);
    }
}

// Java and others have memory above 4 GB, and their buffers can be there.
TEST(buffers_above_4_gb) {
    int flags = MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE;
    char *far = MUST(mmap((void *)(32ul << 32), 1 << 16, PROT_READ | PROT_WRITE, flags, -1, 0));
    struct ifconf *list = (void *)far;
    struct ifreq *all = (void *)(far + 4096), *one = (void *)(far + 8192);
    int *number = (void *)(far + 12288), ends[2];
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    *list = (struct ifconf){.ifc_len = 10 * sizeof *all, .ifc_req = all};
    SHOW(ioctl(fd, SIOCGIFCONF, list));
    for (int i = 0; i < list->ifc_len / (int)sizeof *all; i++) say("%s %s", all[i].ifr_name, address_text(&all[i].ifr_addr));
    strcpy(one->ifr_name, "lo");
    SHOW(ioctl(fd, SIOCGIFINDEX, one));
    MUST(socketpair(AF_UNIX, SOCK_STREAM, 0, ends));
    MUST(write(ends[0], "hello", 5));
    SHOW(ioctl(ends[1], FIONREAD, number));
    say("%d bytes wait", *number);
    munmap(far, 1 << 16);
    list = &(struct ifconf){.ifc_len = 100, .ifc_req = all};
    SHOW(ioctl(fd, SIOCGIFCONF, list));
    close(fd);
    close(ends[0]);
    close(ends[1]);
}

TEST(list_with_an_ioctl) {
    int fd = MUST(socket(AF_INET, SOCK_DGRAM, 0));
    struct ifconf list = {0};
    // Without a buffer, it says how much room it needs.
    SHOW(ioctl(fd, SIOCGIFCONF, &list));
    say("%d bytes, one takes %zu", list.ifc_len, sizeof(struct ifreq));
    struct ifreq all[10];
    list = (struct ifconf){.ifc_len = sizeof all, .ifc_req = all};
    SHOW(ioctl(fd, SIOCGIFCONF, &list));
    for (int i = 0; i < list.ifc_len / (int)sizeof all[0]; i++) say("%s %s", all[i].ifr_name, address_text(&all[i].ifr_addr));
    // What does not fit is left out.
    list = (struct ifconf){.ifc_len = sizeof all[0] - 1, .ifc_req = all};
    SHOW(ioctl(fd, SIOCGIFCONF, &list));
    say("%d bytes", list.ifc_len);
    close(fd);
}
