"""Sockets on the loopback device and in the file system."""
import errno
import os
import select
import socket
import socketserver
import struct
import tempfile
import threading

server = socket.create_server(("127.0.0.1", 0))
port = server.getsockname()[1]
print(server.getsockname()[0], port > 1023, server.family.name, server.type.name)
client = socket.create_connection(("127.0.0.1", port))
connection, address = server.accept()
print(address == client.getsockname(), connection.getpeername() == client.getsockname())
client.sendall(b"hello")
print(connection.recv(100))
client.shutdown(socket.SHUT_WR)
print(connection.recv(100), connection.send(b"still open"), client.recv(100))
connection.close()
print(client.recv(1))
client.close()

try:
    socket.create_connection(("127.0.0.1", 1), timeout=60)
except ConnectionRefusedError as error:
    print(error.strerror)
try:
    socket.create_server(("127.0.0.1", port), reuse_port=False).close()
except OSError as error:
    print(errno.errorcode[error.errno])

server.settimeout(0.05)
try:
    server.accept()
except TimeoutError:
    print("TimeoutError")
server.setblocking(False)
try:
    server.accept()
except BlockingIOError as error:
    print(error.strerror)
server.close()

# A file descriptor travels to another process through a Unix socket. This comes before the first
# thread: Python warns if one still exists in the kernel, which can be the case after join().
path = os.path.join(tempfile.mkdtemp(), "socket")
server = socket.socket(socket.AF_UNIX)
server.bind(path)
server.listen()
if os.fork() == 0:
    client = socket.socket(socket.AF_UNIX)
    client.connect(path)
    with tempfile.TemporaryFile() as file:
        file.write(b"from the file of another process")
        file.seek(0)
        socket.send_fds(client, [b"take this"], [file.fileno()])
    os._exit(0)
connection, _ = server.accept()
credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
print(struct.unpack("3i", credentials)[1:])
message, descriptors, _, _ = socket.recv_fds(connection, 100, 1)
print(message, os.read(descriptors[0], 100))
os.wait()

# More data than the buffers hold, in both directions at once.
left, right = socket.socketpair()
data = os.urandom(3_000_000)


def echo():
    while chunk := right.recv(65536):
        right.sendall(chunk)
    right.shutdown(socket.SHUT_WR)


def send():
    left.sendall(data)
    left.shutdown(socket.SHUT_WR)


threads = [threading.Thread(target=echo), threading.Thread(target=send)]
for thread in threads:
    thread.start()
received = b"".join(iter(lambda: left.recv(65536), b""))
for thread in threads:
    thread.join()
print(received == data)

one, two = (socket.socket(socket.AF_INET, socket.SOCK_DGRAM) for _ in range(2))
two.bind(("127.0.0.1", 0))
one.sendto(b"first", two.getsockname())
one.sendto(b"second packet", two.getsockname())
print(two.recvfrom(100)[0], two.recv(6), two.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_DGRAM)

poller = select.epoll()
left, right = socket.socketpair()
poller.register(left, select.EPOLLIN | select.EPOLLET)
print(poller.poll(0))
right.send(b"x")
print([(fd == left.fileno(), event) for fd, event in poller.poll(60)], poller.poll(0))
right.close()
print([event for _, event in poller.poll(60)])
print(select.select([left], [], [], 0)[0] == [left])
poll = select.poll()
poll.register(left)
print([event for _, event in poll.poll(0)])


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        for line in self.rfile:
            self.wfile.write(line[::-1].strip() + b"\n")


with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler) as tcp:
    threading.Thread(target=tcp.serve_forever).start()
    connections = [socket.create_connection(tcp.server_address) for _ in range(5)]
    for i, connection in enumerate(connections):
        connection.sendall(b"line %d\n" % i)
    print([connection.recv(100) for connection in connections])
    for connection in connections:
        connection.close()
    tcp.shutdown()

print(socket.gethostbyname("localhost"), socket.getservbyname("https"), socket.inet_aton("1.2.3.4"))
print({info[4][0] for info in socket.getaddrinfo("localhost", 80, socket.AF_INET)})
