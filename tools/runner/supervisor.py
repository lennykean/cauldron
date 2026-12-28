"""Keep one Linux receiver running through short interruptions to its SSH connection.

Start may create a job. Once the caller sees the pack offset it must use attach,
including when it lost the link halfway through the upload. The job has one
private local socket. Its pack and output files have no directory entries.
"""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time


LEASE = 180
LOG_LIMIT = 100_000_000
CHUNK = 65536
HEARTBEAT = struct.Struct("!Q")
FRESH_NS = 15_000_000_000
REQUEST = struct.Struct("!c32s32sQQ")


def frame(code, data=b""):
    return struct.pack("!cI", code, len(data)) + data


class Job:
    def __init__(self, args, files):
        self.args = args
        self.size = int(args[5])
        self.pack = files.enter_context(tempfile.TemporaryFile(dir=".", buffering=0))
        self.log = files.enter_context(tempfile.TemporaryFile(dir=".", buffering=0))
        self.results = files.enter_context(tempfile.TemporaryFile(dir=".", buffering=0))
        self.last_contact = time.monotonic()
        self.child = None
        self.status = None
        self.peer = None
        self.output = b""
        self.sent = 0
        self.next_pulse = 0

    def read(self, data):
        if self.pack.tell() < self.size:
            part = data[:self.size - self.pack.tell()]
            if self.pack.write(part) != len(part):
                raise OSError("Could not save the Git pack")
            self.last_contact = time.monotonic()
            data = data[len(part):]
        if not data:
            return

        # SSH may flush old replies long after the caller died. Renew only
        # from a challenge sent on this link, using the runner's clock throughout.
        self.partial += data
        end = len(self.partial) // HEARTBEAT.size * HEARTBEAT.size
        latest = 0
        now = time.monotonic_ns()
        for sent, in HEARTBEAT.iter_unpack(self.partial[:end]):
            if sent not in self.issued:
                raise ValueError("Expected a caller heartbeat")
            self.issued.remove(sent)
            if now - sent <= FRESH_NS:
                latest = max(sent, latest)
        self.partial = self.partial[end:]
        if not latest:
            return
        contact = latest / 1_000_000_000
        if self.child is not None:
            self.last_contact = max(self.last_contact, contact)
        else:
            self.last_contact = contact
            # No command until the entire pack and a heartbeat have arrived.
            # The guard now hears from this supervisor, independent of SSH.
            self.child = subprocess.Popen([sys.executable, "-B", "-c", *self.args],
                                          stdin=subprocess.PIPE, stdout=self.results,
                                          stderr=subprocess.PIPE)
            os.set_blocking(self.child.stdin.fileno(), False)

    def supply(self):
        if self.child.stdin.closed:
            return
        now = time.monotonic()
        if self.sent < self.size:
            data = os.pread(self.pack.fileno(), CHUNK, self.sent)
        elif now >= self.next_pulse:
            data = b"."
            self.next_pulse = now + 0.4
        else:
            return
        try:
            self.sent += os.write(self.child.stdin.fileno(), data)
        except BlockingIOError:
            return  # Git is still unpacking the previous chunk.
        except BrokenPipeError:
            self.child.stdin.close()

    def drain(self):
        # Keep draining after the cap. A blocked log must never stall the guard.
        data = os.read(self.child.stderr.fileno(), CHUNK)
        if not data:
            self.child.stderr.close()
            return
        left = LOG_LIMIT - self.log.tell()
        if not left:
            return
        notice = b"\nLog size limit reached. Remaining output omitted.\n"
        if len(data) >= left - len(notice):
            data = data[:left - len(notice)] + notice
        if self.log.write(data) != len(data):
            raise OSError("Could not save the job log")

    def resume(self, logged, received):
        self.logged, self.received = logged, received
        self.output = frame(b"P", str(self.pack.tell()).encode())
        self.ending = False
        self.partial = b""
        self.issued = set()
        self.next_reply = 0

    def prepare(self):
        if self.output or self.ending:
            return
        now = time.monotonic()
        if now >= self.next_reply:
            sent = time.monotonic_ns()
            self.issued = {at for at in self.issued if sent - at <= LEASE * 1_000_000_000}
            self.issued.add(sent)
            self.output = frame(b"H", HEARTBEAT.pack(sent))
            self.next_reply = now + 0.4
            return
        data = os.pread(self.log.fileno(), CHUNK, self.logged)
        if data:
            self.output = frame(b"L", data)
            self.logged += len(data)
            return
        data = os.pread(self.results.fileno(), CHUNK, self.received)
        if data:
            self.output = frame(b"R", data)
            self.received += len(data)
        elif self.status is not None:
            self.output = frame(b"D", bytes([self.status]))
            self.ending = True

    def stop(self):
        if self.child and self.child.poll() is None:
            # The receiver stops the guard before removing the checkout. A
            # slow disk must not turn a second stop into a false confirmation.
            self.child.terminate()
            self.child.communicate()


def accept(listener, owner, digest, job):
    peer, _ = listener.accept()
    try:
        peer.settimeout(0.2)
        header = b""
        while len(header) < REQUEST.size:
            part = peer.recv(REQUEST.size - len(header))
            if not part:
                raise ConnectionError("Incomplete job request")
            header += part
        action, supplied, saved, logged, received = REQUEST.unpack(header)
        if supplied != owner:
            raise ValueError("Wrong job owner")
        if action in (b"s", b"f"):
            if action == b"f" and job.status is None:
                raise ValueError("The job is still running")
            return peer, True
        if action != b"a" or digest != saved:
            raise ValueError("The job's request has changed")
        if logged > job.log.tell() or received > job.results.tell():
            raise ValueError("Output offset exceeds the saved bytes")
        peer.sendall(b"\0")
        peer.setblocking(False)
        job.resume(logged, received)
        job.peer = peer
        return peer, False
    except (OSError, ValueError, struct.error) as error:
        try:
            peer.sendall(b"\1" + str(error).encode())
        except OSError:
            pass  # The new link was cut. Keep serving the original client.
        peer.close()
        return None, False


def serve(listener, owner, digest, job):
    client = None
    while time.monotonic() - job.last_contact < LEASE:
        readers = [listener]
        writers = []
        child = job.child
        if child and job.status is None:
            if not child.stderr.closed:
                readers.append(child.stderr)
            elif child.poll() is not None:
                job.status = child.returncode if child.returncode >= 0 else 128 - child.returncode
                child.stdin.close()
            if not child.stdin.closed and (job.sent < job.size or time.monotonic() >= job.next_pulse):
                writers.append(child.stdin)
        if client:
            readers.append(client)
            job.prepare()
            if job.output:
                writers.append(client)
        ready, writable, _ = select.select(readers, writers, [], 0.1)
        if time.monotonic() - job.last_contact >= LEASE:
            return None
        if child and child.stderr in ready:
            job.drain()
        if child and child.stdin in writable:
            job.supply()
        if listener in ready:
            peer, end = accept(listener, owner, digest, job)
            if peer:
                if client:
                    client.close()
                if end:
                    return peer
                client = peer
            continue
        if client:
            try:
                if client in ready:
                    data = client.recv(CHUNK)
                    if not data:
                        client.close()
                        client = None
                        continue
                    job.read(data)
                if client in writable:
                    job.output = job.output[client.send(job.output):]
                    if not job.output and job.ending:
                        client.close()
                        client = None
            except BlockingIOError:
                continue
            except (BrokenPipeError, ConnectionResetError):
                client.close()
                client = None
    return None


def supervise(address, owner, digest, args):
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(address)
    listener.listen()
    if os.fork():
        listener.close()
        return
    reply = job = None
    try:
        os.setsid()
        with open(os.devnull, "r+b", buffering=0) as sink:
            for fd in (0, 1, 2):
                os.dup2(sink.fileno(), fd)

        def interrupted(number, frame):
            raise InterruptedError("The supervisor was stopped")

        signal.signal(signal.SIGTERM, interrupted)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        try:
            with ExitStack() as files:
                job = Job(args, files)
                files.callback(job.stop)
                reply = serve(listener, owner, digest, job)
        finally:
            os.unlink(address)
        if reply:
            reply.sendall(b"\0")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        # Subprocess exceptions can contain all the source sent to the runner.
        if isinstance(error, subprocess.SubprocessError):
            error = "The receiver could not finish"
        try:
            if reply:
                reply.sendall(b"\1" + str(error).encode())
            elif job and job.peer and job.peer.fileno() >= 0:
                # Finish any half-sent frame. No valid result can follow an
                # upload or spool error, even if a few output bytes arrived.
                job.peer.settimeout(0.2)
                reason = frame(b"L", f"Runner: {error}\n".encode()[:CHUNK])
                job.peer.sendall(job.output + reason + frame(b"D", bytes([125])))
        finally:
            os._exit(125)
    os._exit(0)


def forward(peer):
    try:
        while data := os.read(0, CHUNK):
            peer.sendall(data)
        peer.shutdown(socket.SHUT_WR)
    except OSError:
        pass  # Output or an explicit stop can close the socket first.


def main(action, identity, owner, *args):
    if any(not re.fullmatch(r"[a-f0-9]{32}", value) for value in (identity, owner)):
        raise ValueError("Invalid job ID or owner")
    os.umask(0o077)
    work = Path.home() / "cauldron-runner/.work"
    if action == "start":
        work.mkdir(exist_ok=True)
    try:
        os.chdir(work)  # The socket name limit includes the directory prefix.
    except FileNotFoundError:
        if action in ("stop", "finish") and not args:
            print("Job already gone", file=sys.stderr)
            return
        raise
    address = "job-" + identity
    owner = owner.encode()
    digest = b""
    logged = received = 0
    if action in ("start", "attach"):
        logged, received, *args = args
        if (len(args) < 11 or args[1] != "--status" or args[3] != identity or int(args[5]) < 1
                or not logged.isdigit() or not received.isdigit()):
            raise ValueError("Invalid receiver or offsets")
        digest = hashlib.sha256(json.dumps(args).encode()).digest()
        if action == "start" and not os.path.exists(address):
            supervise(address, owner, digest, args)
        mode = b"a"
    elif action in ("stop", "finish") and not args:
        mode = action[:1].encode()
    else:
        raise ValueError("Expected start, attach, stop or finish")
    with socket.socket(socket.AF_UNIX) as peer:
        try:
            peer.connect(address)
            peer.sendall(REQUEST.pack(mode, owner, digest, int(logged), int(received)))
            flag = peer.recv(1)
        except (FileNotFoundError, ConnectionError):
            if os.path.exists(address):
                raise
            flag = b""
        # A second stop can be queued on the socket while its owner is
        # cleaning up. No reply counts only after that owner removed the name.
        if not flag and not os.path.exists(address):
            if mode != b"a":
                print("Job already gone", file=sys.stderr)
                return
            raise OSError("Job is gone or its lease has expired")
        if flag != b"\0":
            raise ValueError(peer.recv(CHUNK).decode() or "No reply from job")
        if mode == b"a":
            threading.Thread(target=forward, args=(peer,), daemon=True).start()
            while data := peer.recv(CHUNK):
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, ValueError, struct.error) as error:
        print("Runner:", error, file=sys.stderr)
        sys.exit(125)
