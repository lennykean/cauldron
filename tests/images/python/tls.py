"""TLS over the loopback device, with a certificate that is only for this test."""
import http.server
import socket
import ssl
import threading
import urllib.request

print(ssl.OPENSSL_VERSION.split()[0], ssl.HAS_TLSv1_3, len(ssl.create_default_context().get_ca_certs()) > 50)

context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("tls-cert.pem", "tls-key.pem")
listener = socket.create_server(("127.0.0.1", 0))
data = bytes(range(256)) * 2000


def serve():
    connection, _ = listener.accept()
    with context.wrap_socket(connection, server_side=True) as secure:
        print("server got", secure.recv(100))
        secure.sendall(data)


thread = threading.Thread(target=serve)
thread.start()
trusting = ssl.create_default_context(cafile="tls-cert.pem")
with socket.create_connection(listener.getsockname()) as plain:
    with trusting.wrap_socket(plain, server_hostname="localhost") as secure:
        print(secure.version(), secure.cipher()[0], secure.getpeercert()["subjectAltName"])
        secure.sendall(b"hello")
        print(b"".join(iter(lambda: secure.recv(16384), b"")) == data)
thread.join()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"over https")

    def log_message(self, format, *args):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server.handle_error = lambda *_: None
server.socket = context.wrap_socket(server.socket, server_side=True)
threading.Thread(target=server.serve_forever).start()
address = f"https://localhost:{server.server_port}/"
print(urllib.request.urlopen(address, context=trusting).read())
try:
    urllib.request.urlopen(address)
except urllib.error.URLError as error:
    print(error.reason.verify_message)
server.shutdown()
