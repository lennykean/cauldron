"""A web server and its clients, all in this process."""
import http.client
import http.server
import json
import os
import tempfile
import threading
import urllib.error
import urllib.request

os.chdir(tempfile.mkdtemp())
with open("index.html", "w") as file:
    file.write("<h1>hello</h1>\n")
with open("large", "wb") as file:
    file.write(bytes(range(256)) * 8000)


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        answer = json.dumps({"path": self.path, "sum": sum(body)}).encode()
        self.send_response(201)
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        self.wfile.write(answer)

    def log_message(self, format, *args):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever).start()
address = f"http://127.0.0.1:{server.server_port}"

with urllib.request.urlopen(address) as answer:
    print(answer.status, answer.headers["Content-type"], answer.read())
with urllib.request.urlopen(f"{address}/large") as answer:
    print(answer.read() == bytes(range(256)) * 8000)
request = urllib.request.Request(f"{address}/add", json.dumps([1, 2, 3]).encode(), {"Content-Type": "application/json"})
with urllib.request.urlopen(request) as answer:
    print(answer.status, answer.read())
try:
    urllib.request.urlopen(f"{address}/missing")
except urllib.error.HTTPError as error:
    print(error.code, error.reason)

connection = http.client.HTTPConnection("127.0.0.1", server.server_port)
for _ in range(20):
    connection.request("GET", "/index.html")
    answer = connection.getresponse()
    body = answer.read()
print(answer.status, body, answer.version)
connection.close()

results = []
threads = [threading.Thread(target=lambda: results.append(urllib.request.urlopen(address).status)) for _ in range(10)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
print(results)
server.shutdown()
server.server_close()
try:
    urllib.request.urlopen(address)
except urllib.error.URLError as error:
    print(error.reason)
