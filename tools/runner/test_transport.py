"""Offline integration. A new local ssh stand-in receives each connection."""
from contextlib import redirect_stderr
import errno
import io
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import transport

TOOLS = Path(__file__).resolve().parent.parent
LAUNCHER = TOOLS / "remote.sh"

# Let the real receiver unpack the Git stream in a temporary home. Stand in
# only for Linux's memory reading and guard. No real SSH configuration exists.
SSH = r"""#!/usr/bin/env python3
import os, shlex, sys
from pathlib import Path
root = Path(os.environ["CAULDRON_MAIN"])
assert sys.argv[1:4] == ["-F", str(root / ".work/codex/ssh_config"), "seattle"]
assert len(sys.argv) == 5
args = shlex.split(sys.argv[-1])
assert args[:3] == ["python3", "-B", "-c"]
action = args[4]
with (root / ".work/connections").open("a") as f:
    print(os.getpid(), action, file=f)
def system(source):
    return source.replace('SYSTEM = Path("/")', 'SYSTEM = Path.home()')
args[3] = system(args[3])
mode = args[-1]
if action == "attach" and mode in ("upload", "disconnect", "lost-output", "lost-exit"):
    print("Job has expired", file=sys.stderr)
    sys.exit(125)
if mode in ("upload", "disconnect"):
    import struct
    def send(tag, body):
        sys.stdout.buffer.write(struct.pack("!cI", tag, len(body)) + body)
        sys.stdout.buffer.flush()
    send(b"P", b"0")
    if mode == "upload":
        assert os.read(0, 8192)
    else:
        send(b"L", b"lost connection\n")
    sys.exit(255)
if action in ("start", "attach"):
    assert args[10] == "--status"
    assert "def heartbeat(" in args[11]
    args[11] = (root / ".work/guard").read_text()
    memory = "MemAvailable: 1 kB" if mode == "memory" else "MemAvailable: 8192000 kB"
    args[9] = system(args[9]).replace('Path("/proc/meminfo").read_text()', repr(memory))
    if mode == "no-status":
        args[9] = args[9].replace("sys.stdout.buffer.write(bytes([status]))", "pass")
    if mode == "oversize":
        args[17] += "\nFILE_LIMIT = 16\n"
    if mode in ("partial", "lost-output"):
        args[17] += '''
from io import BytesIO
original = send
def send(source, stream, paths):
    buffer = BytesIO()
    sent = original(source, buffer, paths)
    stream.write(buffer.getvalue()[:-13])
    stream.flush()
    return sent
'''
sys.argv = ["supervisor", *args[4:]]
try:
    exec(compile(args[3], "supervisor.py", "exec"), {"__name__":"__main__"})
finally:
    if mode in ("lost-output", "lost-exit", "wait-loss"):
        (Path.home() / "proc/sys/fs/binfmt_misc/WSLInterop").touch()
        sys.exit(255)
"""

GUARD = r'''
import os, sys, subprocess, time
from pathlib import Path
assert sys.argv[1:6] == ["--memory=2200", "--time=100", "nice", "-n", "10"]
assert os.read(0, 1) == b"."
if sys.argv[-1] == "silent":
    for _ in range(3):
        assert os.read(0, 1) == b"."
print("ready", flush=True)
if sys.argv[-1] in ("wait", "wait-loss"):
    while os.read(0, 1):
        pass
    sys.exit(125)
if sys.argv[-1] == "pair":
    path = Path.home() / Path.cwd().name
    path.touch()
    end = time.monotonic() + 10
    while len(list(Path.home().glob("?"*32))) < 2:
        assert time.monotonic() < end
        time.sleep(.05)
sys.exit(subprocess.call(sys.argv[6:], stdin=subprocess.DEVNULL))
'''

CHECK = r'''
import subprocess, sys
from pathlib import Path
assert Path("tests/local.ts").read_text() == "edited"
assert Path("tests/new.ts").stat().st_size == 200000
assert Path(".cache/built/example").read_text() == "warm"
assert not Path(".work/keep").exists()
assert subprocess.check_output(["git", "rev-list", "--count", "HEAD"]).strip() == b"1"
print("files sent:", *subprocess.check_output(["git","ls-files"]).decode().splitlines())
print("one run", sys.argv[1], flush=True)
Path(".work/answer.log").write_text(Path.cwd().name)
Path(".work/shot.png").write_bytes(b"picture")
sys.exit(int(sys.argv[2]))
'''


class Transport(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = root = Path(self.temp.name).resolve()
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(root)
        self.work = root / ".work"
        self.home = self.work / "home"
        self.server = self.home / "cauldron-runner"
        for d in ["tests", "tools", ".work/bin", ".work/codex", ".work/keep",
                  ".work/home/cauldron-runner/.cache/node/bin", ".work/home/cauldron-runner/.cache/built"]:
            (root / d).mkdir(parents=True)
        (self.server / ".cache/node/bin/node").touch()
        (self.server / ".cache/built/example").write_text("warm")
        (self.home / "proc/sys/fs/binfmt_misc").mkdir(parents=True)
        (self.home / "proc/meminfo").write_text("MemAvailable: 8388608 kB\n")
        (self.home / "proc/loadavg").write_text("4.50 3.78 3.25 4/71 513\n")
        self.private = self.home / "run/WSL"
        self.private.mkdir(mode=0, parents=True)
        self.addCleanup(self.private.chmod, 0o700)
        (self.work / "bin/ssh").write_text(SSH)
        (self.work / "bin/ssh").chmod(0o700)
        (self.work / "guard").write_text(GUARD)
        (self.work / "codex/ssh_config").touch()
        (self.work / "codex/runners.json").write_text('{"seattle":{"jobs":2,"memory_mb":5000},"arroyo":{"jobs":0,"memory_mb":0}}')
        self.env = dict(PATH=f"{self.work}/bin:{Path(sys.executable).parent}:/usr/bin:/bin",
                        HOME=str(self.home), GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                        CAULDRON_MAIN=str(root), CAULDRON_TURN=str(self.work / "no-turn"),
                        CAULDRON_RUNNER="arroyo")
        (root / "tools/env.sh").write_text("export CAULDRON_MAIN=$PWD\n")
        (root / ".gitignore").write_text(".work\n.cache\n")
        (root / "tests/check.py").write_text(CHECK)
        (root / "tests/local.ts").write_text("before")
        for args in (["init", "-q"], ["add", "."], ["-c", "user.name=Test", "-c",
                     "user.email=test@example.invalid", "commit", "-qm", "private message"]):
            subprocess.run(["git", *args], cwd=root, env=self.env, check=True)
        (root / "tests/local.ts").write_text("edited")
        (root / "tests/new.ts").write_bytes(os.urandom(200000))
        (root / "personal.txt").write_text("not selected")
        self.base = [str(LAUNCHER), "seattle", "--team=t", "--time=100", "--memory=2200"]
        self.options = ["--result", "answer.log", "--result", "shot.png"]
        self.literal = "spaces ' $HOME $(printf x) ; #"

    def start(self, status=0, mode="run"):
        return subprocess.Popen([*self.base, *self.options, "--", "python3", "tests/check.py",
                                 self.literal, str(status), mode], cwd=self.root, env=self.env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def finish(self, child, code):
        out, err = child.communicate(timeout=25)
        self.assertEqual(child.returncode, code, (out, err))
        self.assertNotIn("Traceback", err)
        return out, err

    def connections(self, count):
        lines = (self.work / "connections").read_text().splitlines()
        self.assertEqual(len({line.split()[0] for line in lines}), len(lines))
        actions = [line.split()[1] for line in lines]
        self.assertEqual(actions.count("--check-seattle"), count)
        self.assertEqual(actions.count("start"), count)
        self.assertTrue(set(actions) <= {"--check-seattle", "start", "attach", "finish", "stop"})
        self.assertEqual(list((self.root / ".cache/runner/seattle").glob("*.job")), [])

    def test_two_distinct_jobs_from_worktree_without_launcher(self):
        pair = [self.start(mode="pair") for _ in range(2)]
        for child in pair:
            out, err = self.finish(child, 0)
            self.assertIn("Excluded personal.txt", err)
            self.assertEqual(out.count("one run " + self.literal), 1)
            self.assertIn("files sent: .gitignore tests/check.py tests/local.ts tests/new.ts tools/env.sh", out)
        self.connections(2)
        jobs = list((self.work / "remote").iterdir())
        self.assertEqual(len(jobs), 2)
        for job in jobs:
            report = json.loads((job / "manifest.json").read_text())
            self.assertEqual(report["added"], ["tests/new.ts"])
            self.assertEqual(report["excluded"], ["personal.txt"])
            self.assertEqual((job / "files/answer.log").read_text(), job.name)
            self.assertIn("one run", (job / "command.log").read_text())
        self.assertEqual(list((self.server / "jobs").iterdir()), [])

    def test_failure_timeout_and_guard_status_keep_both_files(self):
        for code in [1, 124, 125, 126, 254, 255]:
            out, err = self.finish(self.start(code), code)
            self.assertNotIn("connection to seattle was lost", err)
            self.assertNotIn("140 KB/s", err)
            self.assertEqual(out.count("one run"), 1)
            job = self.work / "remote" / out.split()[2].rstrip(",")
            self.assertEqual((job / "files/shot.png").read_bytes(), b"picture")
            self.assertEqual((job / "files/answer.log").read_text(), job.name)
        self.connections(6)

    def loss(self, mode, runs, code=0):
        out, err = self.finish(self.start(code, mode=mode), 255)
        self.assertEqual(out.count("one run"), runs)
        job, = (self.work / "remote").iterdir()
        log = (job / "command.log").read_text()
        self.assertEqual(log.count("one run"), runs)
        for text in (err, log):
            self.assertEqual("140 KB/s" in text, bool(runs))
        for line in ("the connection to seattle was lost", "start the job again", "No result"):
            self.assertIn(line, err)
            self.assertIn(line, log)
        for name in ("shot.png", "answer.log"):
            self.assertIn(f"Missing result {name}", err)
        self.assertFalse((job / "files").exists())
        self.assertNotIn("Using the Mac", err)
        self.connections(1)
        return out

    def test_resume_cannot_launch_a_new_job(self):
        self.assertIn("lost connection", self.loss("disconnect", 0))

    def test_half_upload_without_a_remote_log(self):
        self.loss("upload", 0)

    def test_disconnect_after_first_file(self):
        self.loss("lost-output", 1)

    def test_lost_exit_after_all_files(self):
        self.loss("lost-exit", 1)

    def test_lost_exit_after_command_255(self):
        self.loss("lost-exit", 1, code=255)

    def invalid(self, mode):
        out, err = self.finish(self.start(mode=mode), 125)
        self.assertEqual(out.count("one run"), 1)
        self.assertIn("Incomplete results", err)
        self.assertNotIn("connection to seattle was lost", err)
        for name in ("shot.png", "answer.log"):
            self.assertIn(f"Missing result {name}", err)
        job, = (self.work / "remote").iterdir()
        self.assertIn("Incomplete results", (job / "command.log").read_text())
        self.assertFalse((job / "files").exists())
        self.assertEqual(list((self.server / "jobs").iterdir()), [])
        self.connections(1)

    def test_interrupted_collection_does_not_publish_a_partial_set(self):
        self.invalid("partial")

    def test_missing_status_is_not_a_pass(self):
        self.invalid("no-status")

    def test_healthy_silent_job(self):
        out, err = self.finish(self.start(mode="silent"), 0)
        self.assertEqual(out.count("one run"), 1)
        self.assertNotIn("connection to seattle was lost", err)
        self.connections(1)

    def test_insufficient_memory_before_command(self):
        out, err = self.finish(self.start(mode="memory"), 126)
        self.assertIn("Not enough free memory", out)
        self.assertNotIn("one run", out)
        self.assertNotIn("connection to seattle was lost", err)
        self.connections(1)

    def test_oversized_result_keeps_other_evidence(self):
        out, err = self.finish(self.start(7, mode="oversize"), 7)
        self.assertIn("exceeds the file limit", out)
        self.assertIn("Missing result answer.log", err)
        self.assertNotIn("connection to seattle was lost", err)
        job, = (self.work / "remote").iterdir()
        self.assertEqual((job / "files/shot.png").read_bytes(), b"picture")
        self.connections(1)

    def ready(self, job):
        until = time.monotonic() + 12
        while not any("ready" in f.read_text() for f in self.work.glob("remote/*/command.log")):
            if time.monotonic() > until or job.poll() is not None:
                job.kill()
                self.fail(str(job.communicate()))
            time.sleep(0.1)

    def test_stop_closes_input_and_reports_missing_results(self):
        with self.start(mode="wait") as job:
            self.ready(job)
            self.private.chmod(0o700)
            subprocess.run([LAUNCHER, "seattle", "stop"], cwd=self.root, env=self.env, check=True)
            _, err = self.finish(job, 125)
            self.assertIn("Stopping Seattle job", err)
            self.assertNotIn("connection to seattle was lost", err)
            self.assertIn("Missing result shot.png", err)
        self.connections(1)

    def test_explicit_stop_takes_priority_over_disconnect(self):
        with self.start(mode="wait-loss") as job:
            self.ready(job)
            subprocess.run([LAUNCHER, "seattle", "stop"], cwd=self.root, env=self.env, check=True)
            _, err = self.finish(job, 125)
            self.assertIn("Stopping Seattle job", err)
            self.assertNotIn("connection to seattle was lost", err)
        self.connections(1)

    def test_stop_explains_how_to_hold_waiters(self):
        result = subprocess.run([LAUNCHER, "seattle", "stop"], cwd=self.root, env=self.env,
                                check=True, capture_output=True, text=True)
        self.assertIn("jobs to 0 first", result.stdout)
        self.assertFalse((self.work / "connections").exists())

    def test_termination_names_missing_results(self):
        with self.start(mode="wait") as job:
            self.ready(job)
            job.terminate()
            _, err = self.finish(job, 130)
            self.assertNotIn("connection to seattle was lost", err)
            self.assertIn("Missing result shot.png", err)
            self.assertIn("Missing result answer.log", err)
        self.connections(1)

    def test_killed_caller_leaves_no_local_pack(self):
        with self.start(mode="wait") as job:
            self.ready(job)
            job.kill()
            self.finish(job, -9)
        subprocess.run([LAUNCHER, "seattle", "stop"], cwd=self.root, env=self.env, check=True)
        end = time.monotonic() + 5
        while any((self.server / "jobs").iterdir()) and time.monotonic() < end:
            time.sleep(.1)
        self.assertEqual(list((self.server / "jobs").iterdir()), [])
        self.assertEqual(list((self.work / "remote").rglob("job.pack")), [])

    def test_failed_upload_names_missing_results(self):
        def stall(child, ticket):
            # The failure should happen during an upload, after SSH opens.
            self.assertTrue(select.select([child.stdout], [], [], 5)[0])
            self.assertEqual(child.stdout.read(6), b"P\0\0\0\x010")
            raise TimeoutError("Could not send the Git pack")

        errors = io.StringIO()
        previous = Path.cwd()
        try:
            os.chdir(self.root)
            with patch.dict(os.environ, self.env), patch.object(transport, "MAIN", self.root), \
                    redirect_stderr(errors), \
                    patch.object(transport.Transfer, "transmit", side_effect=stall):
                with self.assertRaisesRegex(TimeoutError, "Could not send the Git pack"):
                    transport.main([*self.base[1:], *self.options, "--", "task"])
        finally:
            os.chdir(previous)
        self.assertIn("Missing result shot.png", errors.getvalue())
        self.assertIn("Missing result answer.log", errors.getvalue())
        self.connections(1)

    def test_invalid_hosts_and_paths_do_not_connect(self):
        invalid = [[str(LAUNCHER), name, *self.base[2:]] for name in
                   ("arroyo", "ARROYO", "192.168.1.57", "cauldron@arroyo", "../seattle", "")]
        invalid += [[*self.base, "--result", path] for path in ("", "../a.log", "a.txt", "keep/a.png")]
        for args in invalid:
            with self.subTest(args=args):
                result = subprocess.run([*args, "--", "echo"], cwd=self.root, env=self.env,
                                        capture_output=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.work / "connections").exists())

    def waiting(self):
        (self.work / "codex/runners.json").write_text('{"seattle":{"jobs":0,"memory_mb":0}}')
        client = self.start()
        self.addCleanup(self.cancel, client)
        message = f"First in line is t (PID {client.pid})"
        data = b""
        end = time.monotonic() + 10
        while message.encode() not in data and time.monotonic() < end:
            if select.select([client.stderr], [], [], .1)[0]:
                piece = os.read(client.stderr.fileno(), 65536)
                if not piece:
                    break
                data += piece
        self.assertIn(message, data.decode())
        self.assertFalse((self.work / "connections").exists())
        return client, data.decode()

    def cancel(self, client):
        if client.poll() is None:
            client.kill()
            client.communicate(timeout=5)

    def reopen(self):
        (self.work / "codex/runners.json").write_text('{"seattle":{"jobs":2,"memory_mb":5000}}')

    def test_closed_queue_names_the_team_without_contact(self):
        caller, notice = self.waiting()
        caller.terminate()
        _, err = self.finish(caller, 130)
        self.assertIn("Missing result shot.png", err)
        self.assertIn("Missing result answer.log", err)
        self.assertIn("snapshot", notice)
        self.assertFalse((self.work / "remote").exists())
        self.assertEqual(list((self.root / ".cache/runner/seattle").glob("*.job")), [])

    def test_submission_contents_survive_edits_while_waiting(self):
        original = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=self.root, env=self.env).decode().strip()
        caller, notice = self.waiting()
        (self.root / "tests/local.ts").write_text("later")
        (self.root / "tests/new.ts").unlink()
        (self.root / "tests/later.ts").touch()
        subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                        "commit", "-qam", "later version"], cwd=self.root, env=self.env, check=True)
        self.reopen()
        out, _ = self.finish(caller, 0)
        self.assertEqual(out.count("one run"), 1)
        job, = (self.work / "remote").iterdir()
        report = json.loads((job / "manifest.json").read_text())
        self.assertIn(report["commit"], notice)
        self.assertIn(original, notice)
        self.assertEqual(report["source"], original)
        self.assertEqual(report["added"], ["tests/new.ts"])
        self.assertNotIn("later.ts", out)
        self.assertEqual((self.root / "tests/local.ts").read_text(), "later")
        self.connections(1)

    def test_killed_waiter_releases_anonymous_pack(self):
        scratch = self.work / "temp"
        scratch.mkdir()
        self.env["TMPDIR"] = str(scratch)
        caller, notice = self.waiting()
        caller.kill()
        self.finish(caller, -9)
        self.assertIn("snapshot", notice)
        self.assertEqual(list(scratch.iterdir()), [])
        self.assertFalse((self.work / "remote").exists())
        self.reopen()
        out, _ = self.finish(self.start(), 0)
        self.assertEqual(out.count("one run"), 1)
        self.connections(1)

    def test_snapshot_failure_does_not_ask_for_a_place(self):
        (self.root / "tests/unknown.txt").touch()
        _, err = self.finish(self.start(), 125)
        self.assertIn("tests/unknown.txt", err)
        self.assertIn("Missing result answer.log", err)
        self.assertFalse((self.work / "connections").exists())
        self.assertFalse((self.root / ".cache/runner").exists())
        self.assertFalse((self.work / "remote").exists())

    def test_full_disk_during_pack_never_uses_a_ticket(self):
        original = self.work / "previous.pack"
        original.write_bytes(b"keep")

        def fail(stream, *args):
            self.assertEqual(os.fstat(stream.fileno()).st_nlink, 0)
            stream.write(b"partial")
            raise OSError(errno.ENOSPC, "No space")

        with patch.dict(os.environ, self.env), patch.object(transport, "snapshot", side_effect=fail) as pack, \
                patch.object(transport.queueing, "reserve", side_effect=AssertionError("premature ticket")) as reserve, \
                self.assertRaisesRegex(OSError, "No space"):
            transport.main([*self.base[1:], "--", "task"])
        reserve.assert_not_called()
        self.assertTrue(pack.call_args.args[0].closed)
        self.assertEqual(original.read_bytes(), b"keep")
        self.assertFalse((self.work / "remote").exists())

    def test_mac_only_needs_no_snapshot(self):
        (self.root / "tests/unknown.txt").touch()
        for args in (["mac", *self.base[2:]], [*self.base[1:], "--requires-mac"]):
            with patch.dict(os.environ, self.env), patch.object(transport.queueing, "run_mac", return_value=9) as mac:
                self.assertEqual(transport.main([*args, "--", "task"]), 9)
                mac.assert_called_once_with(["task"], 2200, 100, "t")
        self.assertFalse((self.work / "connections").exists())
        self.assertFalse((self.root / ".cache/runner").exists())
        self.assertFalse((self.work / "remote").exists())

    def test_missing_ssh_configuration_ends_before_contact(self):
        (self.work / "codex/ssh_config").unlink()
        _, err = self.finish(self.start(), 125)
        self.assertIn("local SSH configuration", err)
        self.assertIn("Missing result answer.log", err)
        self.assertFalse((self.work / "connections").exists())
        self.assertFalse((self.work / "remote").exists())
        self.assertEqual(list((self.root / ".cache/runner/seattle").glob("*.job")), [])

    def test_only_contact_loss_is_transient(self):
        with patch.object(transport, "MAIN", self.root), patch.object(transport.subprocess, "run") as probe:
            with patch.object(transport.os, "access", return_value=False):
                with self.assertRaisesRegex(OSError, "local SSH configuration") as config:
                    transport.available_mb("seattle")
                self.assertNotIsInstance(config.exception, transport.Unavailable)
                probe.assert_not_called()
            probe.side_effect = subprocess.TimeoutExpired("private details", 12)
            with self.assertRaisesRegex(transport.Unavailable, "timed out") as timeout:
                transport.available_mb("seattle")
            self.assertNotIn("private details", str(timeout.exception))
            probe.side_effect = None
            probe.return_value = subprocess.CompletedProcess([], 255, "", "private details")
            with self.assertRaisesRegex(transport.Unavailable, "SSH failed") as lost:
                transport.available_mb("seattle")
            self.assertNotIn("private details", str(lost.exception))
            for code in (0, 1):
                probe.return_value = subprocess.CompletedProcess([], code, "bad", "")
                with self.assertRaisesRegex(OSError, "No memory reading") as error:
                    transport.available_mb("seattle")
                self.assertNotIsInstance(error.exception, transport.Unavailable)

    def test_transient_probe_keeps_one_ticket_and_snapshot(self):
        folder = self.root / ".cache/runner/seattle"
        seen = []
        errors = io.StringIO()
        now = 1000

        def advance(seconds):
            nonlocal now
            now += seconds
            if now > 1300:
                self.fail("No recovery after five minutes")

        def outage(host, **kwargs):
            ticket, = folder.glob("*.job")
            seen.append((ticket.stat().st_ino, ticket.with_suffix(".request").read_text()))
            self.assertEqual(ticket.read_text(), "")
            if len(seen) <= 4:
                (self.root / "tests/local.ts").write_text("after submission")
                raise transport.Unavailable("timeout" if len(seen) == 1 else "failed probe")
            return transport.queueing.Reading(8192, 4.5, {})

        with redirect_stderr(errors), patch.dict(os.environ, self.env), \
                patch.object(transport.queueing, "time") as clock, \
                patch.object(transport, "time", clock), patch.object(transport, "available_mb", outage), \
                patch.object(transport, "snapshot", wraps=transport.snapshot) as pack, \
                patch.object(transport.queueing, "run_mac", return_value=17) as mac, \
                patch.object(transport, "exchange", return_value=9) as send:
            clock.time.side_effect = clock.monotonic.side_effect = lambda: now
            clock.sleep.side_effect = advance
            self.assertEqual(transport.main([*self.base[1:], "--", "task"]), 9)
        self.assertIn("timeout", errors.getvalue())
        self.assertEqual(errors.getvalue().count("failed probe"), 1)
        self.assertIn("No new submission is needed", errors.getvalue())
        self.assertEqual(len(seen), 5)
        self.assertGreaterEqual(now, 1120)
        self.assertEqual(len(set(seen)), 1)
        self.assertEqual(list(folder.glob("*.job")), [])
        pack.assert_called_once()
        send.assert_called_once()
        self.assertIs(send.call_args.args[2], pack.call_args.args[0])
        self.assertEqual(send.call_args.args[3]["seconds"], 100)
        self.assertTrue(pack.call_args.args[0].closed)
        mac.assert_not_called()

    def test_configured_mac_fallback_names_its_source(self):
        errors = io.StringIO()
        (self.work / "codex/runners.json").write_text('{"seattle":{"jobs":2,"memory_mb":2000}}')
        with redirect_stderr(errors), patch.dict(os.environ, self.env), \
                patch.object(transport, "snapshot", wraps=transport.snapshot) as pack, \
                patch.object(transport.queueing, "run_mac", return_value=17) as mac:
            self.assertEqual(transport.main([*self.base[1:], "--", "task"]), 17)
            pack.assert_called_once()
            self.assertTrue(pack.call_args.args[0].closed)
            mac.assert_called_once_with(["task"], 2200, 100, "t")
        self.assertIn("Discarding Seattle snapshot", errors.getvalue())
        self.assertIn("local worktree at execution", errors.getvalue())
        self.assertFalse((self.work / "remote").exists())
        self.assertFalse((self.work / "connections").exists())

    def test_full_disk_preserves_other_jobs_and_limits_streamed_log(self):
        original = self.work / "existing.log"
        original.write_text("preserved")
        with patch.object(transport.sys, "stdout") as terminal, patch.object(transport, "LOG_LIMIT", 12):
            with (self.work / "bounded.log").open("xb") as log:
                transfer = transport.Transfer(("", "", "", []), None, 0, log, None, [])
                transfer.record(b"L", b"x" * 12)
                with self.assertRaisesRegex(ValueError, "size limit"):
                    transfer.record(b"L", b"excess")
                self.assertEqual(log.tell(), 12)
                terminal.buffer.write.assert_called_once_with(b"x" * 12)
                with patch.object(log, "write", side_effect=OSError(errno.ENOSPC, "No space")), \
                        self.assertRaises(OSError):
                    log.seek(0)
                    transfer.record(b"L", b"x")
        self.assertEqual(original.read_text(), "preserved")


if __name__ == "__main__":
    unittest.main(verbosity=2)
