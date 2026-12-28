// Names of machines, services and addresses: getaddrinfo with /etc/hosts and with a name
// server that runs in the test itself, getnameinfo, and the name of this machine.
// limit: 60
#include "loopback.h"
#include <netdb.h>
#include <sys/utsname.h>

static const char *name_error(int error) {
    static char text[24];
    switch (error) {
        case 0: return "0";
#define E(name) case name: return #name
        E(EAI_NONAME); E(EAI_AGAIN); E(EAI_FAIL); E(EAI_SERVICE); E(EAI_FAMILY); E(EAI_SOCKTYPE); E(EAI_BADFLAGS);
        E(EAI_MEMORY); E(EAI_OVERFLOW); E(EAI_NODATA); E(EAI_ADDRFAMILY);
#undef E
        case EAI_SYSTEM: return error_name(errno);
    }
    snprintf(text, sizeof text, "error %d", error);
    return text;
}

// Looks a name up, and prints what comes back in one line.
static void look_up(const char *name, const char *service, int family, int type, int flags) {
    struct addrinfo wanted = {.ai_family = family, .ai_socktype = type, .ai_flags = flags}, *found = NULL;
    int error = getaddrinfo(name, service, &wanted, &found);
    char text[2000];
    int length = snprintf(text, sizeof text, "%s %s:", name ? name : "(none)", service ? service : "(none)");
    if (error) length += snprintf(text + length, sizeof text - length, " %s", name_error(error));
    for (struct addrinfo *at = error ? NULL : found; at; at = at->ai_next) {
        Address to = {0};
        memcpy(&to, at->ai_addr, at->ai_addrlen);
        CHECK(at->ai_family == to.any.sa_family && at->ai_addrlen == address_size(&to));
        length += snprintf(text + length, sizeof text - length, " %s", address_text(&to));
        if (service) length += snprintf(text + length, sizeof text - length, " port %d", port_of(&to));
        if (!type) length += snprintf(text + length, sizeof text - length, " type %d protocol %d", at->ai_socktype, at->ai_protocol);
        if (flags & AI_CANONNAME && at->ai_canonname) length += snprintf(text + length, sizeof text - length, " (%s)", at->ai_canonname);
        if (at->ai_next) length += snprintf(text + length, sizeof text - length, ",");
    }
    if (!error) freeaddrinfo(found);
    say("%s", text);
}

TEST(numbers) {
    look_up("127.0.0.1", "80", AF_UNSPEC, SOCK_STREAM, 0);
    look_up("::1", "443", AF_UNSPEC, SOCK_STREAM, 0);
    look_up("192.0.2.7", NULL, AF_INET, SOCK_DGRAM, AI_NUMERICHOST);
    look_up("127.1", NULL, AF_UNSPEC, SOCK_STREAM, 0);
    look_up("localhost", NULL, AF_UNSPEC, SOCK_STREAM, AI_NUMERICHOST);
    look_up("::1", NULL, AF_INET, SOCK_STREAM, AI_NUMERICHOST);
}

TEST(this_machine) {
    // Without a name: for connecting, and for listening.
    look_up(NULL, "80", AF_INET, SOCK_STREAM, 0);
    look_up(NULL, "80", AF_INET6, SOCK_STREAM, 0);
    look_up(NULL, "80", AF_INET, SOCK_STREAM, AI_PASSIVE);
    look_up(NULL, "80", AF_INET6, SOCK_STREAM, AI_PASSIVE);
    look_up(NULL, "80", AF_UNSPEC, SOCK_STREAM, AI_PASSIVE);
    look_up(NULL, NULL, AF_INET, SOCK_STREAM, 0);
}

TEST(localhost) {
    // These come from /etc/hosts.
    look_up("localhost", "80", AF_INET, SOCK_STREAM, 0);
    look_up("localhost", "80", AF_INET6, SOCK_STREAM, 0);
    look_up("localhost", "80", AF_UNSPEC, SOCK_STREAM, 0);
    look_up("ip6-localhost", NULL, AF_INET6, SOCK_STREAM, 0);
    look_up("localhost", NULL, AF_INET, SOCK_STREAM, AI_CANONNAME);
    struct hostent *host = gethostbyname("localhost");
    say("gethostbyname: %s", host ? inet_ntoa(*(struct in_addr *)host->h_addr_list[0]) : "nothing");
}

TEST(kinds_of_sockets) {
    // Without a type, there is an answer for each one.
    look_up("127.0.0.1", "53", AF_INET, 0, 0);
}

TEST(only_what_there_is) {
    // Nearly every client asks like this. There is no address here but the loopback one.
    look_up("localhost", "80", AF_UNSPEC, SOCK_STREAM, AI_ADDRCONFIG);
    look_up("127.0.0.1", "80", AF_UNSPEC, SOCK_STREAM, AI_ADDRCONFIG);
}

TEST(services) {
    // These come from /etc/services.
    look_up("127.0.0.1", "http", AF_INET, SOCK_STREAM, 0);
    look_up("127.0.0.1", "https", AF_INET, SOCK_STREAM, 0);
    look_up("127.0.0.1", "domain", AF_INET, SOCK_DGRAM, 0);
    look_up("127.0.0.1", "nonsense", AF_INET, SOCK_STREAM, 0);
    look_up("127.0.0.1", "http", AF_INET, SOCK_STREAM, AI_NUMERICSERV);
    struct servent *service = getservbyname("ssh", "tcp");
    say("ssh: %d", service ? ntohs(service->s_port) : -1);
    struct protoent *protocol = getprotobyname("udp");
    say("udp: %d", protocol ? protocol->p_proto : -1);
}

TEST(names_of_addresses) {
    static const struct { const char *address; int port, flags; } all[] = {
        {"127.0.0.1", 80, 0}, {"127.0.0.1", 80, NI_NUMERICHOST | NI_NUMERICSERV}, {"::1", 443, NI_NUMERICHOST},
        {"192.0.2.7", 9, NI_NUMERICHOST | NI_DGRAM},
    };
    for (int i = 0; i < COUNT(all); i++) {
        Address of = address(all[i].address, all[i].port);
        char host[100] = "", service[40] = "";
        int error = getnameinfo(&of.any, address_size(&of), host, sizeof host, service, sizeof service, all[i].flags);
        say("%s port %d: %s, %s, %s", all[i].address, all[i].port, name_error(error), host, service);
    }
}

TEST(host_name) {
    char name[100] = "";
    struct utsname system;
    SHOW(gethostname(name, sizeof name));
    MUST(uname(&system));
    say("%s, %s, domain %s", name, system.nodename, system.domainname);
    say("/etc/hostname: %s", strtok((char *)read_file("/etc/hostname"), "\n"));
    say("/proc/sys/kernel/hostname: %s", strtok((char *)read_file("/proc/sys/kernel/hostname"), "\n"));
    // A container may not change it.
    SHOW(sethostname("other", 5));
    SHOW(setdomainname("other", 5));
}

// A small name server on 127.0.0.1, port 53. It knows these names:
//   web.test      two IPv4 addresses and an IPv6 address
//   v4.test       only an IPv4 address
//   alias.test    another name for web.test
//   db.corp.test  corp.test is in the search list
//   large.test    40 addresses, which only fit in an answer over TCP
//   lost.test     the first question for it is lost
//   broken.test   the server fails
// and the name of 10.1.2.3. Nothing else exists.

typedef struct { unsigned char data[4096]; int length; int answers; } Packet;

static void put(Packet *packet, const void *data, int length) {
    memcpy(packet->data + packet->length, data, length);
    packet->length += length;
}

static void put_name(Packet *packet, const char *name) {
    while (*name) {
        int length = strcspn(name, ".");
        put(packet, &(unsigned char){length}, 1);
        put(packet, name, length);
        name += length + (name[length] == '.');
    }
    put(packet, "", 1);
}

static void put_record(Packet *packet, const char *name, int type, const void *data, int length) {
    put_name(packet, name);
    put(packet, (unsigned char[]){0, type, 0, 1, 0, 0, 0, 60, 0, length}, 10);
    put(packet, data, length);
    packet->answers++;
}

static void put_address(Packet *packet, const char *name, const char *text) {
    Address to = address(text, 0);
    if (to.any.sa_family == AF_INET6) put_record(packet, name, 28, &to.v6.sin6_addr, 16);
    else put_record(packet, name, 1, &to.v4.sin_addr, 4);
}

// Turns a question into its answer. Returns false if there is none.
static bool answer_question(Packet *packet, bool tcp) {
    char name[256] = "";
    unsigned char *at = packet->data + 12;
    while (*at) {
        if (*name) strcat(name, ".");
        strncat(name, (char *)at + 1, *at);
        at += *at + 1;
    }
    int type = at[1] << 8 | at[2], code = 0;
    bool v4 = type == 1, v6 = type == 28;
    packet->length = at + 5 - packet->data;
    packet->answers = 0;
    const char *known = !strcmp(name, "alias.test") ? "web.test" : name;
    if (known != name) put_record(packet, name, 5, "\3web\4test", 10);
    if (!strcmp(known, "web.test")) {
        if (v4) put_address(packet, known, "10.1.2.3"), put_address(packet, known, "10.1.2.4");
        if (v6) put_address(packet, known, "2001:db8::5");
    } else if (!strcmp(name, "v4.test") || !strcmp(name, "db.corp.test")) {
        if (v4) put_address(packet, name, "10.9.9.9");
    } else if (!strcmp(name, "large.test")) {
        if (v4 && !tcp) packet->data[2] |= 2;
        for (int i = 1; v4 && tcp && i <= 40; i++) {
            char text[20];
            snprintf(text, sizeof text, "10.7.0.%d", i);
            put_address(packet, name, text);
        }
    } else if (!strcmp(name, "lost.test")) {
        static bool asked;
        if (!asked) return asked = true, false;
        if (v4) put_address(packet, name, "10.5.5.5");
    } else if (!strcmp(name, "3.2.1.10.in-addr.arpa")) {
        if (type == 12) put_record(packet, name, 12, "\3web\4test", 10);
    } else {
        code = !strcmp(name, "broken.test") ? 2 : 3;
    }
    packet->data[2] |= 0x80;
    packet->data[3] = 0x80 | code;
    memcpy(packet->data + 4, (unsigned char[]){0, 1, 0, packet->answers, 0, 0, 0, 0}, 8);
    return true;
}

static void serve_names(int udp, int tcp) {
    for (;;) {
        struct pollfd both[] = {{udp, POLLIN, 0}, {tcp, POLLIN, 0}};
        MUST(poll(both, 2, -1));
        Packet packet;
        if (both[0].revents) {
            Address from;
            socklen_t size = sizeof from;
            packet.length = recvfrom(udp, packet.data, sizeof packet.data, 0, &from.any, &size);
            if (packet.length > 12 && answer_question(&packet, false)) sendto(udp, packet.data, packet.length, 0, &from.any, size);
        }
        if (both[1].revents) {
            int fd = MUST(accept(tcp, NULL, NULL));
            unsigned char length[2];
            while (recv(fd, length, 2, MSG_WAITALL) == 2) {
                packet.length = recv(fd, packet.data, length[0] << 8 | length[1], MSG_WAITALL);
                answer_question(&packet, true);
                send(fd, (unsigned char[]){packet.length >> 8, packet.length}, 2, MSG_NOSIGNAL | MSG_MORE);
                send(fd, packet.data, packet.length, MSG_NOSIGNAL);
            }
            close(fd);
        }
    }
}

static char *old_settings;

// Starts the server, and makes it the one that the C library asks.
static pid_t start_server(const char *settings) {
    old_settings = strdup(read_file("/etc/resolv.conf"));
    int udp = bound("127.0.0.1", SOCK_DGRAM, 53), tcp = bound("127.0.0.1", SOCK_STREAM, 53);
    MUST(listen(tcp, 5));
    pid_t server = MUST(fork());
    if (server == 0) serve_names(udp, tcp);
    close(udp);
    close(tcp);
    write_file("/etc/resolv.conf", settings);
    return server;
}

static void stop_server(pid_t server) {
    kill(server, SIGKILL);
    outcome(server);
    write_file("/etc/resolv.conf", old_settings);
    free(old_settings);
}

static const char *settings = "nameserver 127.0.0.1\nsearch corp.test\noptions timeout:3 attempts:3\n";

TEST(name_server) {
    pid_t server = start_server(settings);
    look_up("web.test", "80", AF_INET, SOCK_STREAM, 0);
    look_up("web.test", "80", AF_INET6, SOCK_STREAM, 0);
    // Asks for both kinds of addresses at once.
    look_up("v4.test", "80", AF_UNSPEC, SOCK_STREAM, 0);
    look_up("v4.test", "80", AF_INET6, SOCK_STREAM, 0);
    look_up("alias.test", NULL, AF_INET, SOCK_STREAM, AI_CANONNAME);
    look_up("db", NULL, AF_INET, SOCK_STREAM, 0);
    look_up("missing.test", NULL, AF_UNSPEC, SOCK_STREAM, 0);
    // The file comes first.
    look_up("localhost", NULL, AF_INET, SOCK_STREAM, 0);
    stop_server(server);
}

TEST(question_is_lost) {
    pid_t server = start_server("nameserver 127.0.0.1\noptions timeout:2 attempts:2\n");
    look_up("lost.test", NULL, AF_INET, SOCK_STREAM, 0);
    stop_server(server);
}

TEST(broken_server) {
    pid_t server = start_server("nameserver 127.0.0.1\noptions timeout:1 attempts:2\n");
    look_up("broken.test", NULL, AF_INET, SOCK_STREAM, 0);
    stop_server(server);
}

TEST(answer_over_tcp) {
    pid_t server = start_server(settings);
    struct addrinfo wanted = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *found;
    int count = 0, error = getaddrinfo("large.test", NULL, &wanted, &found);
    for (struct addrinfo *at = error ? NULL : found; at; at = at->ai_next) count++;
    if (!error) freeaddrinfo(found);
    say("%s, %d addresses", name_error(error), count);
    stop_server(server);
}

TEST(name_from_the_server) {
    pid_t server = start_server(settings);
    char host[100] = "";
    Address known = address("10.1.2.3", 0), unknown = address("10.1.2.99", 0);
    say("%s", name_error(getnameinfo(&known.any, sizeof known.v4, host, sizeof host, NULL, 0, 0)));
    say("%s", host);
    say("%s", name_error(getnameinfo(&unknown.any, sizeof unknown.v4, host, sizeof host, NULL, 0, 0)));
    say("%s", host);
    say("%s", name_error(getnameinfo(&unknown.any, sizeof unknown.v4, host, sizeof host, NULL, 0, NI_NAMEREQD)));
    stop_server(server);
}

TEST(second_server) {
    // Nobody listens at the first address.
    pid_t server = start_server("nameserver 127.0.0.9\nnameserver 127.0.0.1\noptions timeout:3 attempts:3\n");
    look_up("web.test", NULL, AF_INET, SOCK_STREAM, 0);
    stop_server(server);
}

TEST(no_server) {
    // There is no network that leads to the first one, and nobody listens at the second one.
    old_settings = strdup(read_file("/etc/resolv.conf"));
    write_file("/etc/resolv.conf", "nameserver 192.0.2.53\nnameserver 127.0.0.9\noptions timeout:1 attempts:1\n");
    look_up("web.test", NULL, AF_INET, SOCK_STREAM, 0);
    look_up("web.test", NULL, AF_UNSPEC, SOCK_STREAM, AI_ADDRCONFIG);
    write_file("/etc/resolv.conf", old_settings);
    free(old_settings);
}
