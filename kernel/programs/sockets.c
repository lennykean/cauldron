// libc
// build: -Wno-sign-compare
//
// Sockets through the C library, as a wosix program sees them.
//   sockets             checks what one or two processes can do with each other
//   sockets ask PATH    connects to a Unix socket, sends a request of HTTP and prints the answer
//   sockets give PATH   passes on files of its container to `take`, and ends
//   sockets take PATH   uses them when its input says that the other container is gone
//   sockets guard       a container that has nothing to do with these two
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <poll.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define check(condition) \
  do { \
    if (!(condition)) { \
      printf("failed at line %d: %s (%s)\n", __LINE__, #condition, strerror(errno)); \
      exit(1); \
    } \
  } while (0)

static struct sockaddr_un unix_address(const char *path) {
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  check(strlen(path) < sizeof address.sun_path);
  strcpy(address.sun_path, path);
  return address;
}

static int connect_to(const char *path) {
  struct sockaddr_un address = unix_address(path);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  check(fd >= 0);
  check(connect(fd, (struct sockaddr *)&address, sizeof address) == 0);
  return fd;
}

static int ask(const char *path) {
  int fd = connect_to(path);
  static const char request[] = "GET /_ping HTTP/1.1\r\nHost: docker\r\nConnection: close\r\n\r\n";
  check(send(fd, request, sizeof request - 1, MSG_NOSIGNAL) == sizeof request - 1);
  char buffer[1000];
  ssize_t count;
  while ((count = read(fd, buffer, sizeof buffer)) > 0) fwrite(buffer, 1, count, stdout);
  check(count == 0);
  return 0;
}

// The other process: it says hello, and returns everything in capitals.
static int client(const char *path) {
  int fd = connect_to(path);
  check(write(fd, "hello", 5) == 5);
  char buffer[100];
  ssize_t count = recv(fd, buffer, sizeof buffer, 0);
  check(count > 0);
  for (ssize_t i = 0; i < count; i++) buffer[i] -= 'a' - 'A';
  check(send(fd, buffer, count, 0) == count);
  // Until the server closes the connection.
  check(read(fd, buffer, 1) == 0);
  return 0;
}

static void two_processes(char *self) {
  static const char path[] = "/tmp/sockets.sock";
  struct sockaddr_un address = unix_address(path);
  int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  check(listener >= 0);
  mkdir("/tmp", 0777);
  check(bind(listener, (struct sockaddr *)&address, sizeof address) == 0);
  struct stat status;
  check(stat(path, &status) == 0 && S_ISSOCK(status.st_mode));
  check(listen(listener, 5) == 0);

  extern char **environ;
  pid_t pid;
  check((errno = posix_spawn(&pid, self, nullptr, nullptr, (char *[]){self, "client", (char *)path, nullptr}, environ)) == 0);
  int fd = accept4(listener, nullptr, nullptr, SOCK_CLOEXEC);
  check(fd >= 0);
  check(fcntl(fd, F_GETFD) == FD_CLOEXEC);
  int32_t who[3];
  socklen_t len = sizeof who;
  check(getsockopt(fd, SOL_SOCKET, SO_PEERCRED, who, &len) == 0 && len == sizeof who);
  check(who[0] == pid && who[1] == 0 && who[2] == 0);
  char buffer[100] = "";
  check(read(fd, buffer, sizeof buffer) == 5 && !memcmp(buffer, "hello", 5));
  check(write(fd, "wosix", 5) == 5);
  check(recv(fd, buffer, 5, MSG_WAITALL) == 5 && !memcmp(buffer, "WOSIX", 5));
  close(fd);
  int result;
  check(waitpid(pid, &result, 0) == pid && result == 0);
  check(unlink(path) == 0);
  close(listener);
  puts("two processes, over a path");
}

static void files_in_messages(void) {
  int pair[2], ends[2];
  check(socketpair(AF_UNIX, SOCK_SEQPACKET, 0, pair) == 0);
  check(pipe(ends) == 0);
  union {
    struct cmsghdr header;
    char space[CMSG_SPACE(sizeof(int))];
  } control = {};
  struct iovec pieces[] = {{"a ", 2}, {"pipe", 4}};
  struct msghdr message = {.msg_iov = pieces, .msg_iovlen = 2, .msg_control = &control, .msg_controllen = sizeof control};
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  *header = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int)), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
  memcpy(CMSG_DATA(header), &ends[1], sizeof(int));
  check(sendmsg(pair[0], &message, 0) == 6);
  close(ends[1]);

  memset(&control, 0, sizeof control);
  char first[3], second[10];
  message.msg_iov = (struct iovec[]){{first, 3}, {second, 10}};
  check(recvmsg(pair[1], &message, MSG_CMSG_CLOEXEC) == 6);
  check(!memcmp(first, "a p", 3) && !memcmp(second, "ipe", 3) && message.msg_flags == MSG_CMSG_CLOEXEC);
  header = CMSG_FIRSTHDR(&message);
  check(header && header->cmsg_type == SCM_RIGHTS && header->cmsg_len == CMSG_LEN(sizeof(int)));
  check(CMSG_NXTHDR(&message, header) == nullptr);
  int fd;
  memcpy(&fd, CMSG_DATA(header), sizeof fd);
  check(fcntl(fd, F_GETFD) == FD_CLOEXEC);
  check(write(fd, "through", 7) == 7);
  close(fd);
  check(read(ends[0], second, 10) == 7 && !memcmp(second, "through", 7));
  check(read(ends[0], second, 10) == 0);
  close(ends[0]), close(pair[0]), close(pair[1]);
  puts("an open file in a message");
}

static void internet(int family) {
  struct addrinfo hints = {.ai_family = family, .ai_socktype = SOCK_STREAM, .ai_flags = AI_PASSIVE | AI_NUMERICHOST}, *found;
  check(getaddrinfo(family == AF_INET ? "127.0.0.1" : "::1", "0", &hints, &found) == 0);
  int listener = socket(found->ai_family, found->ai_socktype | SOCK_NONBLOCK, found->ai_protocol);
  check(listener >= 0);
  check(setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &(int){1}, sizeof(int)) == 0);
  check(bind(listener, found->ai_addr, found->ai_addrlen) == 0);
  freeaddrinfo(found);
  check(listen(listener, 1) == 0);
  struct sockaddr_storage address;
  socklen_t len = sizeof address;
  check(getsockname(listener, (struct sockaddr *)&address, &len) == 0);
  check(len == (family == AF_INET ? sizeof(struct sockaddr_in) : sizeof(struct sockaddr_in6)));
  check(accept(listener, nullptr, nullptr) == -1 && errno == EAGAIN);

  int fd = socket(family, SOCK_STREAM, 0);
  check(connect(fd, (struct sockaddr *)&address, len) == 0);
  struct pollfd ready = {.fd = listener, .events = POLLIN};
  check(poll(&ready, 1, 1000) == 1 && ready.revents == POLLIN);
  struct sockaddr_storage peer, own;
  socklen_t peer_len = sizeof peer, own_len = sizeof own;
  int server = accept(listener, (struct sockaddr *)&peer, &peer_len);
  check(server >= 0);
  check(getsockname(fd, (struct sockaddr *)&own, &own_len) == 0);
  check(peer_len == own_len && !memcmp(&peer, &own, own_len));
  check(getpeername(fd, (struct sockaddr *)&own, &own_len) == 0);
  check(own_len == len && !memcmp(&address, &own, len));

  // A time limit. The C library has 64-bit times and 32-bit pointers.
  struct timeval limit = {.tv_usec = 50'000}, set;
  socklen_t set_len = sizeof set;
  check(setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit) == 0);
  check(getsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &set, &set_len) == 0);
  check(set_len == sizeof set && set.tv_sec == 0 && set.tv_usec == 50'000);
  struct timespec start, end;
  char buffer[100];
  clock_gettime(CLOCK_MONOTONIC, &start);
  check(recv(fd, buffer, 1, 0) == -1 && errno == EAGAIN);
  clock_gettime(CLOCK_MONOTONIC, &end);
  long ms = (end.tv_sec - start.tv_sec) * 1000 + (end.tv_nsec - start.tv_nsec) / 1'000'000;
  check(ms >= 49 && ms < 2000);

  check(write(server, "one two", 7) == 7);
  check(shutdown(server, SHUT_WR) == 0);
  check(recv(fd, buffer, 3, MSG_PEEK) == 3 && !memcmp(buffer, "one", 3));
  check(read(fd, buffer, sizeof buffer) == 7 && read(fd, buffer, sizeof buffer) == 0);
  check(write(fd, "back", 4) == 4 && read(server, buffer, sizeof buffer) == 4);
  close(fd), close(server), close(listener);

  // Nobody waits there any more.
  fd = socket(family, SOCK_STREAM, 0);
  check(connect(fd, (struct sockaddr *)&address, len) == -1 && errno == ECONNREFUSED);
  close(fd);
  puts(family == AF_INET ? "TCP over IPv4" : "TCP over IPv6");
}

static void packets(void) {
  int first = socket(AF_INET, SOCK_DGRAM, 0), second = socket(AF_INET, SOCK_DGRAM, 0);
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)}, from;
  socklen_t len = sizeof address;
  check(bind(first, (struct sockaddr *)&address, sizeof address) == 0);
  check(getsockname(first, (struct sockaddr *)&address, &len) == 0);
  check(sendto(second, "packet", 6, 0, (struct sockaddr *)&address, sizeof address) == 6);
  char buffer[100];
  len = sizeof from;
  check(recvfrom(first, buffer, 3, MSG_TRUNC, (struct sockaddr *)&from, &len) == 6);
  check(len == sizeof from && from.sin_addr.s_addr == htonl(INADDR_LOOPBACK) && from.sin_port);
  check(connect(first, (struct sockaddr *)&from, len) == 0 && send(first, "", 0, 0) == 0);
  check(recv(second, buffer, sizeof buffer, 0) == 0);
  close(first), close(second);
  puts("UDP");
}

// --- Files that outlive their container -------------------------------------------------

enum { PORT = 4321 };
/// What `give` passes on: its `/`, its `/proc`, the master of a terminal, and a socket that it has
/// not used yet.
enum { ROOT, PROCESSES, TERMINAL, SOCKET, FILES };

static void write_name(const char *name) {
  int fd = open("/name", O_CREAT | O_WRONLY | O_TRUNC, 0644);
  check(fd >= 0 && write(fd, name, strlen(name)) == (ssize_t)strlen(name));
  close(fd);
}

/// Sends the files, or receives them.
static void pass_files(int socket, int *files, bool sends) {
  union {
    struct cmsghdr header;
    char space[CMSG_SPACE(sizeof(int) * FILES)];
  } control = {};
  char byte = 0;
  struct msghdr message = {.msg_iov = &(struct iovec){&byte, 1}, .msg_iovlen = 1, .msg_control = &control, .msg_controllen = sizeof control};
  if (sends) {
    control.header = (struct cmsghdr){.cmsg_len = CMSG_LEN(sizeof(int) * FILES), .cmsg_level = SOL_SOCKET, .cmsg_type = SCM_RIGHTS};
    memcpy(CMSG_DATA(&control.header), files, sizeof(int) * FILES);
    check(sendmsg(socket, &message, 0) == 1);
  } else {
    check(recvmsg(socket, &message, 0) == 1);
    check(control.header.cmsg_len == CMSG_LEN(sizeof(int) * FILES));
    memcpy(files, CMSG_DATA(&control.header), sizeof(int) * FILES);
  }
}

static int give(const char *path) {
  write_name("giver");
  check(symlink("/name", "/link") == 0);
  int files[FILES] = {
    open("/", O_RDONLY | O_DIRECTORY), open("/proc", O_RDONLY | O_DIRECTORY), open("/dev/ptmx", O_RDWR | O_NOCTTY),
    socket(AF_INET, SOCK_STREAM, 0),
  };
  for (int i = 0; i < FILES; i++) check(files[i] >= 0);
  struct sockaddr_un address = unix_address(path);
  int listener = socket(AF_UNIX, SOCK_STREAM, 0);
  check(listener >= 0 && bind(listener, (struct sockaddr *)&address, sizeof address) == 0 && listen(listener, 1) == 0);
  puts("ready");
  fflush(stdout);
  int fd = accept(listener, nullptr, nullptr);
  check(fd >= 0);
  pass_files(fd, files, true);
  char end;
  check(read(fd, &end, 1) == 0);
  return 0;
}

static void wait_for_input(const char *text) {
  puts(text);
  fflush(stdout);
  char byte;
  check(read(0, &byte, 1) == 1);
}

static int take(const char *path, bool writes) {
  write_name("taker");
  int files[FILES];
  int socket = connect_to(path);
  pass_files(socket, files, false);
  close(socket);
  wait_for_input("taken");

  // The files are still there, but nothing around them.
  if (writes) {
    int note = openat(files[ROOT], "note", O_CREAT | O_RDWR | O_TRUNC, 0644);
    check(note >= 0);
    check(write(note, "after remove", 12) == 12);
    char back[16] = "";
    check(pread(note, back, sizeof back, 0) == 12 && !memcmp(back, "after remove", 12));
    close(note);
  }
  DIR *directory = fdopendir(dup(files[ROOT]));
  check(directory);
  bool has_name = false;
  for (struct dirent *entry; (entry = readdir(directory)); ) has_name |= !strcmp(entry->d_name, "name");
  check(has_name);
  closedir(directory);
  struct stat own, above;
  check(fstat(files[ROOT], &own) == 0 && fstatat(files[ROOT], "..", &above, 0) == 0);
  check(own.st_dev == above.st_dev && own.st_ino == above.st_ino);
  char text[100], link[32];
  snprintf(link, sizeof link, "/proc/self/fd/%d", files[ROOT]);
  check(readlink(link, text, sizeof text) > 0);
  check(fchdir(files[ROOT]) == 0 && !getcwd(text, sizeof text) && errno == ENOENT);
  check(stat("name", &own) == 0);
  // The terminal shows what somebody types.
  check(write(files[TERMINAL], "x", 1) == 1 && read(files[TERMINAL], text, sizeof text) == 1 && text[0] == 'x');
  wait_for_input("used");

  // Now another container is where the first one was. An absolute link leads to the own `/`.
  int fd = openat(files[ROOT], "link", O_RDONLY);
  ssize_t count = read(fd, text, sizeof text);
  check(count > 0);
  printf("the link leads to the %.*s\n", (int)count, text);
  check(chdir("/") == 0);
  bool sees_processes = faccessat(files[PROCESSES], "1/cmdline", F_OK, 0) == 0;
  printf("%s processes\n", sees_processes ? "sees" : "no");
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  bool is_connected = connect(files[SOCKET], (struct sockaddr *)&address, sizeof address) == 0;
  printf("%s\n", is_connected ? "connected" : strerror(errno));
  return 0;
}

static int guard(void) {
  write_name("stranger");
  struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  int listener = socket(AF_INET, SOCK_STREAM, 0);
  check(listener >= 0 && bind(listener, (struct sockaddr *)&address, sizeof address) == 0 && listen(listener, 1) == 0);
  wait_for_input("ready");
  return 0;
}

int main(int count, char **arguments) {
  if (count == 3 && !strcmp(arguments[1], "client")) return client(arguments[2]);
  if (count == 3 && !strcmp(arguments[1], "ask")) return ask(arguments[2]);
  if (count == 3 && !strcmp(arguments[1], "give")) return give(arguments[2]);
  if (count == 3 && !strcmp(arguments[1], "take")) return take(arguments[2], false);
  if (count == 3 && !strcmp(arguments[1], "take-write")) return take(arguments[2], true);
  if (count == 2 && !strcmp(arguments[1], "guard")) return guard();
  setbuf(stdout, nullptr);
  two_processes(arguments[0]);
  files_in_messages();
  internet(AF_INET);
  internet(AF_INET6);
  packets();
  int fd = open("/dev/null", O_RDWR);
  check(listen(fd, 1) == -1 && errno == ENOTSOCK);
  check(socket(AF_APPLETALK, SOCK_STREAM, 0) == -1 && errno == EAFNOSUPPORT);
  puts("all checks passed");
}
