"""Break real local pipes to the supervisor. Use the receiver's isolated Git fixtures."""
from contextlib import ExitStack
import io
from pathlib import Path
import select
import struct
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

import results
import supervisor
import test_receive


SOURCE = Path(__file__).with_name("supervisor.py").read_text()
OWNER = "5" * 32
COMMAND = """
from pathlib import Path
import sys, time
with (Path.home()/'starts').open('a') as log:
    print('once', file=log)
print('hello', flush=True)
time.sleep(0.3)
print('goodbye',flush=True)
Path('.work/answer.log').write_bytes(bytes(range(256))*1024)
sys.exit(255)
"""


class Supervisor(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        test_receive.ReceiveTests.setUpClass()
        cls.addClassCleanup(test_receive.ReceiveTests.doClassCleanups)

    def setUp(self):
        self.case = case = test_receive.ReceiveTests()
        case.setUp()
        self.addCleanup(case.doCleanups)
        self.addCleanup(self.control, "stop")
        self.pack = case.pack
        self.request = case.args(command=COMMAND)[3:]
        self.request.insert(1, "--status")
        self.log = b""
        self.output = b""
        self.source = SOURCE

    def launch(self, action, *args, owner=OWNER):
        return [sys.executable, "-B", "-c", self.source, action, test_receive.ID, owner, *args]

    def control(self, action, *args, owner=OWNER, code=0):
        done = subprocess.run(self.launch(action, *args, owner=owner), env=self.case.env,
                              input=b"", capture_output=True, timeout=10)
        self.assertEqual(code, done.returncode, done.stderr)
        return done.stderr

    def open(self, action="attach"):
        args = [str(len(self.log)), str(len(self.output)), *self.request]
        self.link = child = subprocess.Popen(self.launch(action, *args), stdin=subprocess.PIPE,
                                             stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                             env=self.case.env, bufsize=0)
        self.addCleanup(self.close, child)
        kind, offset = self.read()
        self.assertEqual(kind, b"P")
        kind, self.pulse = self.read()
        self.assertEqual((kind, len(self.pulse)), (b"H", 8))
        return int(offset)

    def close(self, child):
        if child.poll() is None:
            child.kill()
        child.wait(timeout=3)
        for stream in child.stdin, child.stdout, child.stderr:
            stream.close()

    def take(self, length):
        data = b""
        while len(data) < length:
            self.assertTrue(select.select([self.link.stdout], [], [], 5)[0], "No frame")
            chunk = self.link.stdout.read(length - len(data))
            if not chunk:
                self.fail(f"Lost the server: {self.link.stderr.read()}")
            data += chunk
        return data

    def read(self):
        kind, size = struct.unpack("!cI", self.take(5))
        self.assertLessEqual(size, 65536)
        return kind, self.take(size)

    def consume(self):
        kind, data = self.read()
        if kind == b"L":
            self.log += data
        elif kind == b"R":
            self.output += data
        elif kind == b"D":
            self.assertEqual(self.link.wait(timeout=3), 0)
            return data
        else:
            self.assertEqual((kind, len(data)), (b"H", 8))
            self.send(data)

    def test_disconnect_and_resume(self):
        self.assertEqual(self.open("start"), 0)
        self.send(self.pack[:130])
        self.link.stdin.close()
        self.assertEqual(self.link.wait(timeout=3), 0)
        self.close(self.link)
        offset = self.open()
        self.assertEqual(offset, 130)
        self.send(self.pack[offset:] + self.pulse)
        while b"hello" not in self.log:
            self.assertIsNone(self.consume())
        self.close(self.link)
        time.sleep(.5)
        self.assertEqual(self.open(), len(self.pack))
        self.send(self.pulse)
        while not self.output:
            self.assertIsNone(self.consume())
        self.close(self.link)
        self.assertEqual(self.open(), len(self.pack))
        self.send(self.pulse)
        self.assertEqual(self.done(), b"\0")
        self.assertEqual(self.log.count(b"hello"), 1)
        self.assertEqual(self.log.count(b"goodbye"), 1)
        self.assertEqual((self.case.home / "starts").read_text(), "once\n")
        stream = io.BytesIO(self.output)
        folder = self.case.home / "saved"
        self.assertEqual(results.receive(folder, stream, ["answer.log"]), ["answer.log"])
        self.assertEqual((folder / "answer.log").read_bytes(), bytes(range(256))*1024)
        self.assertEqual(stream.read(), b"\xff")
        self.control("finish")
        self.case.clean()


    def test_wrong_owner_and_early_finish(self):
        self.open("start")
        self.assertIn(b"owner", self.control("stop", owner="d"*32, code=125))
        self.assertIn(b"still running", self.control("finish", code=125))
        self.assertIn(b"offset", self.control("attach", "1", "0", *self.request, code=125))
        self.assertIn(b"offset", self.control("attach", "0", "1", *self.request, code=125))
        self.assertIn(b"changed", self.control("attach", "0", "0", *self.request, "changed", code=125))
        self.control("stop")
        self.assertIn(b"already gone", self.control("stop"))
        self.assertIn(b"expired", self.control("attach", "0", "0", *self.request, code=125))
        self.assertFalse((self.case.home / "starts").exists())
        self.case.clean()

    def test_same_request_takes_over_from_stalled_client(self):
        self.assertEqual(self.open("start"), 0)
        self.send(self.pack + self.pulse)
        while b"hello" not in self.log:
            self.assertIsNone(self.consume())
        previous = self.link
        self.assertEqual(self.open(), len(self.pack))
        self.assertEqual(previous.wait(timeout=3), 0)
        self.send(self.pulse)
        self.assertEqual(self.done(), b"\0")
        self.assertEqual((self.case.home / "starts").read_text(), "once\n")
        self.assertEqual(self.open(), len(self.pack))
        self.send(self.pulse)
        self.assertEqual(self.done(), b"\0")
        self.control("finish")
        self.case.clean()

    def test_setup_error_reports_the_step_without_claiming_results(self):
        self.request[6] = "5000"
        self.open("start")
        self.send(self.pack + self.pulse)
        self.assertEqual(self.done(), bytes([126]))
        self.assertIn(b"Not enough free memory", self.log)
        self.assertFalse(self.output)
        self.control("finish")
        self.case.clean()

    def test_log_cap_keeps_draining_without_a_reader(self):
        self.source = SOURCE.replace("LOG_LIMIT = 100_000_000", "LOG_LIMIT = 2048")
        self.request[-2] = "print('X' * 500000)\n" + COMMAND
        self.open("start")
        self.send(self.pack + self.pulse)
        self.assertEqual(self.done(), b"\0")
        self.assertEqual(len(self.log), 2048)
        self.assertIn(b"Log size limit", self.log)
        self.assertEqual(self.output[-1:], b"\xff")
        self.control("finish")
        self.case.clean()

    def test_finished_output_expires(self):
        self.source = SOURCE.replace("LEASE = 180", "LEASE = 1")
        self.open("start")
        self.send(self.pack + self.pulse)
        # Continue caller pulses during checkout and collection. The simulated
        # second of silence starts only once the job has finished.
        self.assertEqual(self.done(), b"\0")
        self.wait_for_removal()
        self.assertIn(b"expired", self.control("attach", "0", "0", *self.request, code=125))
        self.case.clean()

    def test_partial_upload_expires_without_a_start(self):
        self.source = SOURCE.replace("LEASE = 180", "LEASE = 1")
        self.open("start")
        self.send(self.pack[:-1])
        self.wait_for_removal()
        self.assertFalse((self.case.home / "starts").exists())
        self.case.clean()

    def test_unread_output_is_not_a_heartbeat(self):
        self.source = SOURCE.replace("LEASE = 180", "LEASE = 1")
        self.request[-2] = COMMAND.replace("time.sleep(0.3)", "print('a' * 2000000)")
        self.open("start")
        self.send(self.pack + self.pulse)
        while b"hello" not in self.log:
            self.assertIsNone(self.consume())
        self.wait_for_removal()
        self.assertEqual((self.case.home / "starts").read_text(), "once\n")
        self.case.clean()

    def test_late_buffered_heartbeat_cannot_start_or_renew_a_job(self):
        with ExitStack() as files, patch.object(supervisor, "time") as clock:
            clock.monotonic.return_value = 100
            clock.monotonic_ns.return_value = 100_000_000_000
            job = supervisor.Job(self.request, files)
            job.resume(0, 0)
            job.output = b""
            job.prepare()
            echo = job.output[5:]
            job.read(self.pack)
            clock.monotonic.return_value = 130
            clock.monotonic_ns.return_value = 130_000_000_000
            job.read(echo)
            self.assertIsNone(job.child)
            self.assertEqual(job.last_contact, 100)

            job.child = object()
            job.output = b""
            job.prepare()
            echo = job.output[5:]
            clock.monotonic.return_value = 136
            clock.monotonic_ns.return_value = 136_000_000_000
            job.read(echo[:3])
            self.assertEqual(job.last_contact, 100)
            job.read(echo[3:])
            self.assertEqual(job.last_contact, 130)
            with self.assertRaisesRegex(ValueError, "heartbeat"):
                job.read(echo)

    def test_heartbeat_belongs_to_only_one_connection(self):
        self.open("start")
        first = self.pulse
        self.close(self.link)
        self.open()
        self.send(self.pack + first)
        self.assertEqual(self.done(), bytes([125]))
        self.assertIn(b"Expected a caller heartbeat", self.log)
        self.assertFalse((self.case.home / "starts").exists())

    def test_upload_in_progress_keeps_the_lease_without_starting_the_job(self):
        self.source = SOURCE.replace("LEASE = 180", "LEASE = 1")
        self.open("start")
        for offset in range(6):
            self.send(self.pack[offset:offset + 1])
            time.sleep(.25)
        self.assertFalse((self.case.home / "starts").exists())
        # Reply with the latest challenge only once the whole pack is uploaded.
        while select.select([self.link.stdout], [], [], .05)[0]:
            kind, self.pulse = self.read()
            self.assertEqual(kind, b"H")
        self.send(self.pack[6:] + self.pulse)
        self.assertEqual(self.done(), b"\0")
        self.control("finish")
        self.case.clean()

    def test_bad_heartbeat_is_an_explicit_error(self):
        self.open("start")
        self.send(self.pack + b"?" * 8)
        self.assertEqual(self.done(), bytes([125]))
        self.assertIn(b"Expected a caller heartbeat", self.log)
        self.assertFalse(self.output)
        self.assertFalse((self.case.home / "starts").exists())
        self.case.clean()

    def test_absent_stop_and_stalled_pack_never_start(self):
        self.assertIn(b"already gone", self.control("stop"))
        self.assertIn(b"expired", self.control("attach", "0", "0", *self.request, code=125))
        self.open("start")
        self.send(self.pack[:-1])
        self.control("stop")
        self.assertFalse((self.case.home / "starts").exists())
        self.case.clean()

    def test_stop_races_a_second_stop_and_the_first_loses_its_link(self):
        # Hold cleanup open after the first stop was accepted, so the second
        # connection is already waiting on the same socket as cleanup ends.
        self.request[0] = """
import os, signal, sys, time
from pathlib import Path
def stop(number, frame):
    (Path.home() / 'stopping').touch()
    time.sleep(1)
    sys.exit(125)
signal.signal(signal.SIGTERM, stop)
print('running', file=sys.stderr, flush=True)
time.sleep(15)
"""
        self.open("start")
        self.send(self.pack + self.pulse)
        while b"running" not in self.log:
            self.assertIsNone(self.consume())
        first = subprocess.Popen(self.launch("stop"), env=self.case.env)
        deadline = time.monotonic() + 5
        while not (self.case.home / "stopping").exists():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)
        first.kill()
        first.wait(timeout=3)
        self.assertIn(b"already gone", self.control("stop"))
        self.case.clean()

    def test_receiver_exception_does_not_dump_the_command(self):
        self.source = SOURCE.replace("self.child.communicate()",
                                     "self.child.communicate(); raise subprocess.TimeoutExpired(self.args, 1)")
        self.request[0] = "import sys,time; print('running',file=sys.stderr,flush=True); time.sleep(10)"
        self.open("start")
        self.send(self.pack + self.pulse)
        while b"running" not in self.log:
            self.assertIsNone(self.consume())
        self.assertEqual(self.control("stop", code=125), b"Runner: The receiver could not finish\n")
        self.case.clean()

    def test_stop_allows_slow_cleanup(self):
        self.slow_cleanup(stop=True)

    def test_expiry_allows_slow_cleanup(self):
        self.slow_cleanup(stop=False)

    def slow_cleanup(self, *, stop):
        if not stop:
            self.source = SOURCE.replace("LEASE = 180", "LEASE = 1")
        self.request[0] = """
from pathlib import Path
import signal, sys, time
folder = Path.home() / 'checkout'
def finish(number, frame):
    (Path.home() / 'stopping').touch()
    time.sleep(16)
    folder.rmdir()
    sys.exit(125)
signal.signal(signal.SIGTERM, finish)
folder.mkdir()
print('running', file=sys.stderr, flush=True)
time.sleep(35)
"""
        self.open("start")
        self.send(self.pack + self.pulse)
        while b"running" not in self.log:
            self.assertIsNone(self.consume())
        self.close(self.link)
        start = time.monotonic()
        if not stop:
            # Once the lease expired, another stop must still wait for cleanup.
            while not (self.case.home / "stopping").exists():
                self.assertLess(time.monotonic() - start, 4)
                time.sleep(.02)
        done = subprocess.run(self.launch("stop"), env=self.case.env,
                              input=b"", capture_output=True, timeout=25)
        self.assertEqual(done.returncode, 0, done.stderr[:80])
        self.assertFalse((self.case.home / "checkout").exists(), "Receiver killed during cleanup")
        self.assertGreaterEqual(time.monotonic() - start, 16)
        self.assertIn(b"already gone", self.control("stop"))
        self.case.clean()

    def wait_for_removal(self):
        until = time.monotonic() + 6
        while (self.case.runner / ".work" / ("job-" + test_receive.ID)).exists():
            self.assertLess(time.monotonic(), until)
            time.sleep(.02)

    def send(self, data):
        remaining = memoryview(data)
        while remaining:
            remaining = remaining[self.link.stdin.write(remaining):]

    def done(self):
        until = time.monotonic() + 10
        while time.monotonic() < until:
            code = self.consume()
            if code is not None:
                return code
        self.fail("Missing job status")


if __name__ == "__main__":
    unittest.main()
