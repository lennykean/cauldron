"""Run on Linux from the repository root with python3 tools/runner/test_guard.py."""
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


GUARD = Path(__file__).with_name("guard.py")
# A detached child, still holding the connection's output after its parent goes.
TREE = """
import os, subprocess, sys, time
child = subprocess.Popen(["sleep", sys.argv[2]], start_new_session=True)
print(os.getpid(), child.pid, flush=True)
if sys.argv[1] == 'wait': time.sleep(int(sys.argv[2]))
"""


def alive(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().split(") ")[1][0] != "Z"
    except FileNotFoundError:
        return False


class GuardTests(unittest.TestCase):
    def start(self, *args, memory=160, seconds=10, combine=False, env=None, cwd=None):
        proc = subprocess.Popen([sys.executable, GUARD.resolve(), f"--memory={memory}", f"--time={seconds}", *args],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, cwd=cwd, env=env, stderr=subprocess.STDOUT if combine else None)
        self.addCleanup(self.finish, proc)
        return proc

    def finish(self, proc):
        if not proc.stdin.closed:
            proc.stdin.close()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()

    def ready(self, proc):
        # The caller stays alive through startup. Only then does the test
        # cut the connection or stop sending heartbeats.
        for _ in range(12):
            proc.stdin.write(b".")
            proc.stdin.flush()
            if select.select([proc.stdout], [], [], 0.25)[0]:
                return
        self.fail("the command did not reach its first line in three seconds")

    def tree(self, how="wait", seconds=10):
        proc = self.start(sys.executable, "-c", TREE, how, str(max(12, seconds + 2)), seconds=seconds)
        self.ready(proc)
        pids = [int(x) for x in proc.stdout.readline().split()]
        self.assertEqual(len(pids), 2)
        for pid in pids:
            self.addCleanup(self.stop, pid)
        return proc, pids

    def stop(self, pid):
        if alive(pid):
            os.kill(pid, signal.SIGKILL)

    def ended(self, proc, pids, code, timeout=2):
        self.assertEqual(proc.wait(timeout=timeout), code)
        self.assertEqual([pid for pid in pids if alive(pid)], [])
        self.assertTrue(select.select([proc.stdout], [], [], 1)[0], "the output pipe stayed open")
        self.assertEqual(proc.stdout.read(), b"")

    def test_disconnected_before_start(self):
        proc = self.start("echo", "must not run")
        proc.stdin.close()
        self.ended(proc, [], 125)

    def test_dead_caller_closes_the_pipe(self):
        proc, pids = self.tree()
        proc.stdin.close()
        self.ended(proc, pids, 125)

    def test_a_late_pulse_restarts_the_grace_period(self):
        # Both the job and its children must outlive the four-second pause
        # and the full fifteen seconds after the next pulse.
        proc, pids = self.tree(seconds=25)
        time.sleep(4)
        self.assertIsNone(proc.poll())
        renewed = time.monotonic()
        proc.stdin.write(b".")
        proc.stdin.flush()
        self.ended(proc, pids, 125, timeout=18)
        self.assertGreaterEqual(time.monotonic() - renewed, 15)

    def test_live_caller_then_suspended_sender(self):
        proc, pids = self.tree(seconds=25)
        # Keep the job alive beyond the silent connection deadline.
        send = """
import os, time
for n in range(9):
    os.write(1, b'.')
    time.sleep(0.4)
os.write(2, b'ready')
time.sleep(8)
"""
        sender = subprocess.Popen([sys.executable, "-c", send], stdout=proc.stdin, stderr=subprocess.PIPE)
        try:
            self.assertEqual(sender.stderr.read(5), b"ready")
            self.assertIsNone(proc.poll())
            sender.send_signal(signal.SIGSTOP)
            self.ended(proc, pids, 125, timeout=18)
        finally:
            sender.kill()
            sender.wait()
            sender.stderr.close()

    def test_remote_hangup(self):
        proc, pids = self.tree()
        proc.send_signal(signal.SIGHUP)
        self.ended(proc, pids, 129)

    def test_parent_ends_before_the_limiter_can_sample_its_child(self):
        proc, pids = self.tree("exit")
        self.ended(proc, pids, 0)

    def test_malformed_input_cancels_the_tree(self):
        proc, pids = self.tree()
        proc.stdin.write(b".x")
        proc.stdin.flush()
        self.ended(proc, pids, 125)

    def test_caller_stops_reading_a_full_output_pipe(self):
        code = """
import os, subprocess
child = subprocess.Popen(["sleep", "12"], start_new_session=True)
print(os.getpid(), child.pid, flush=True)
os.write(1, b"x" * 2_000_000)
"""
        proc = self.start(sys.executable, "-c", code, combine=True)
        self.ready(proc)
        pids = [int(x) for x in proc.stdout.readline().split()]
        self.assertEqual(len(pids), 2)
        for pid in pids:
            self.addCleanup(self.stop, pid)
        self.assertTrue(select.select([proc.stdout], [], [], 1)[0])
        proc.stdin.close()
        self.assertEqual(proc.wait(timeout=2), 125)
        self.assertFalse(any(map(alive, pids)))
        count = len(proc.stdout.read())
        self.assertGreater(count, 0)
        self.assertLess(count, 2_000_000)

    def test_orphan_counts_while_the_main_command_waits(self):
        # The worker must account for the process even after its short-lived
        # parent exits. All processes have their own end in case the test fails.
        leaf = "import time; a = bytearray(70_000_000); time.sleep(6)"
        branch = f"import subprocess,sys; print(subprocess.Popen([sys.executable, '-c', {leaf!r}], start_new_session=True).pid)"
        root = f"import subprocess,sys,time; subprocess.run([sys.executable, '-c', {branch!r}], check=True); time.sleep(6)"
        proc = self.start(sys.executable, "-c", root, memory=40)
        self.ready(proc)
        pid = int(proc.stdout.readline())
        self.addCleanup(self.stop, pid)
        self.ended(proc, [pid], 137)

    def place(self, seconds):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        cache = Path(folder.name) / ".cache"
        cache.mkdir()
        (cache / "places").write_text("1 1")
        environment = {**os.environ, "CAULDRON_MAIN": folder.name}
        environment.pop("CAULDRON_PLACE", None)
        owner = subprocess.Popen(["node", "tools/limit.ts", "--time=20", "sh", "-c", "echo ready; sleep 15"],
                                 env=environment, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
        self.addCleanup(owner.stdout.close)
        self.addCleanup(owner.wait, 3)
        self.addCleanup(owner.terminate)
        self.assertEqual(owner.stdout.readline(), b"ready\n")
        proc = self.start("echo", "RAN", seconds=seconds, combine=True, env=environment)
        self.ready(proc)
        self.assertIn(b"Waits until", proc.stdout.readline())
        return proc, owner, environment

    def test_waiting_does_not_use_the_runtime(self):
        proc, owner, _ = self.place(2)
        for _ in range(6):
            if proc.poll() is not None:
                break
            proc.stdin.write(b".")
            proc.stdin.flush()
            time.sleep(0.5)
        owner.terminate()
        self.assertEqual(proc.wait(timeout=3), 0)
        self.assertIn(b"RAN\n", proc.stdout.read())

    def test_disconnect_while_waiting_cancels_the_job(self):
        proc, owner, env = self.place(8)
        proc.stdin.close()
        self.assertEqual(proc.wait(timeout=2), 125)
        owner.terminate()
        owner.wait(timeout=2)
        next_job = self.start("echo", "NEXT", seconds=3, env=env)
        self.ready(next_job)
        self.assertEqual(next_job.stdout.readline(), b"NEXT\n")
        self.assertEqual(next_job.wait(timeout=2), 0)
        self.assertNotIn(b"RAN", proc.stdout.read())

    def test_timeout_keeps_the_reason_and_peak(self):
        proc = self.start("sleep", "8", seconds=1, combine=True)
        proc.stdin.write(b".")
        proc.stdin.flush()
        self.assertEqual(proc.wait(timeout=3), 124)
        log = proc.stdout.read()
        self.assertIn(b"Stopped after 1 seconds.", log)
        self.assertIn(b"Memory: at most ", log)
        self.assertNotIn(b"The build used up the time.", log)

    def test_only_a_build_still_running_at_the_deadline_gets_the_diagnostic(self):
        # Stand in for the build commands, but run the actual guard and limiter.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for folder in ("tools", "other/tools", "core/scripts", "bridge/client", "editor/web"):
                (root / folder).mkdir(parents=True)
            (root / "tools/limit.ts").write_bytes(Path("tools/limit.ts").read_bytes())
            for script in ("tools/build.sh", "other/tools/build.sh"):
                (root / script).write_text('echo building\nsleep "$1"\nexit "${2:-0}"\n')
            (root / "bridge/client/build.sh").write_text('cd "$(dirname "$0")"\necho building\nsleep 8\n')
            component = """
console.log('component');
if (process.argv.includes('memory')) globalThis.bytes = Buffer.alloc(90_000_000, 1);
setTimeout(() => {}, 8000);
"""
            for script in ("core/scripts/build.ts", "editor/web/build.ts", "bridge/build.mjs"):
                (root / script).write_text(component)
            for command, status, timed_out, building in [
                ("bash tools/build.sh 8 && echo tested", 124, True, True),
                ("cd core && node scripts/build.ts web", 124, True, True),
                ("sh bridge/client/build.sh", 124, True, True),
                ("cd editor && node --disable-warning=ExperimentalWarning web/build.ts", 124, True, True),
                ("node bridge/build.mjs check", 124, True, False),
                ("sh tools/build.sh 0 && sleep 8", 124, True, False),
                ("sh other/tools/build.sh 8", 124, True, False),
                ("sh tools/build.sh 0 124", 124, False, False),
                ("sh tools/build.sh 0 && exit 7", 7, False, False),
                ("node core/scripts/build.ts memory", 137, False, False),
            ]:
                with self.subTest(command=command):
                    proc = self.start("sh", "-ec", command, seconds=1 if timed_out else 8,
                                      memory=55 if status == 137 else 160, cwd=root, combine=True)
                    self.ready(proc)
                    self.assertEqual(proc.wait(timeout=4), status)
                    log = proc.stdout.read()
                    self.assertEqual(b"Stopped after " in log, timed_out, log)
                    self.assertEqual(b"too much memory" in log, status == 137, log)
                    self.assertEqual(b"The build used up the time." in log, building, log)
                    self.assertIn(b"Memory: at most ", log)

            for status in (125, 129):
                with self.subTest(status=status):
                    proc = self.start("sh", "tools/build.sh", "8", cwd=root, combine=True)
                    self.ready(proc)
                    if status == 125:
                        proc.stdin.close()
                    else:
                        proc.send_signal(signal.SIGHUP)
                    self.assertEqual(proc.wait(timeout=3), status)
                    self.assertNotIn(b"The build used up the time.", proc.stdout.read())

            # An unrelated descriptor closed after the listing. In a second
            # run even the script's own descriptor cannot be inspected.
            probe = root / "probe.mjs"
            probe.write_text("""
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { readdirSync, readlinkSync } = fs;
fs.readdirSync = (path, ...args) => {
    const files = readdirSync(path, ...args);
    return String(path).endsWith('/fd') ? ['gone', ...files] : files;
};
fs.readlinkSync = (path, ...args) => {
    if (process.env.DENIED && String(path).includes('/fd/')) {
        throw Object.assign(new Error('private-file-name'), { code: 'EACCES' });
    }
    return readlinkSync(path, ...args);
};
syncBuiltinESMExports();
""")
            for denied in ("", "yes"):
                with self.subTest(denied=denied):
                    env = {**os.environ, "NODE_OPTIONS": f"--import={probe}", "DENIED": denied}
                    proc = self.start("sh", "tools/build.sh", "8", "private-argument",
                                      cwd=root, env=env, seconds=1, combine=True)
                    self.ready(proc)
                    self.assertEqual(proc.wait(timeout=4), 124)
                    log = proc.stdout.read()
                    self.assertIn(b"Stopped after 1 seconds.", log)
                    self.assertIn(b"Memory: at most ", log)
                    self.assertEqual(b"The build used up the time." in log, not denied, log)
                    self.assertEqual(log.count(b"Could not check whether a build was still running."), int(bool(denied)), log)
                    self.assertNotIn(b"private-", log)

    def test_time_and_memory(self):
        proc, pids = self.tree(seconds=1)
        self.ended(proc, pids, 124)
        proc = self.start(sys.executable, "-c", "import time; a = bytearray(70_000_000); time.sleep(8)", memory=40)
        proc.stdin.write(b".")
        proc.stdin.flush()
        self.ended(proc, [], 137)

    def test_input_is_private_and_output_and_status_survive(self):
        proc = self.start("sh", "-c", "cat; echo ok; exit 7")
        proc.stdin.write(b".")
        proc.stdin.flush()
        self.assertEqual(proc.wait(timeout=2), 7)
        self.assertEqual(proc.stdout.read(), b"ok\n")

    def test_last_line_after_the_command_fills_the_error_pipe(self):
        program = """
import os, sys
print('x' * 262144, flush=True)
os.set_blocking(2, False)
count = 0
for size in (4096, 1):
    try:
        while True:
            count += os.write(2, b'y' * size)
    except BlockingIOError:
        pass
print(count, flush=True)
sys.exit(37)
"""
        proc = subprocess.Popen([sys.executable, GUARD, "--memory=160", "--time=5", sys.executable, "-c", program],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.finish, proc)
        self.addCleanup(proc.stderr.close)
        self.ready(proc)
        self.assertEqual(proc.stdout.readline(), b"x" * 262144 + b"\n")
        count = int(proc.stdout.readline())
        self.assertGreater(count, 0)
        # Let the limiter print its own line while the pipe is still full.
        time.sleep(0.3)
        self.assertEqual(proc.stderr.read(count), b"y" * count)
        self.assertEqual(proc.wait(timeout=2), 37)
        self.assertRegex(proc.stderr.read(), rb"^Memory: at most \d+ MB\. The limit is 160 MB\.\n$")


    def test_seattle_reports_only_the_outer_tree_and_removes_its_record(self):
        self.check_outer_reports(late=False)

    def test_late_job_keeps_reporting_after_ninety_seconds(self):
        self.check_outer_reports(late=True)

    def check_outer_reports(self, late):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            root = home / "cauldron-runner"
            job = root / "jobs" / ("c1" * 16)
            job.mkdir(parents=True)
            (job / "tools").symlink_to(Path("tools").resolve())
            (root / ".work").mkdir()
            report = root / ".work" / "usage" / job.name
            setup = f"""
import sys
sys.path.insert(0, {str(GUARD.resolve().parent)!r})
import guard
guard.hostname = lambda: 'seattle'
sys.exit(guard.main())
"""
            # Advance only Node's reporting clock once the first real samples arrive.
            # The command, its deadline, guard heartbeat and cleanup still run in real time.
            advance = job / "advance"
            timer = job / "timer.cjs"
            timer.write_text("""
if (process.env.CAULDRON_USAGE_FD) {
    const now = process.hrtime.bigint;
    const {existsSync} = require('node:fs');
    process.hrtime.bigint = () => now() + (existsSync('advance') ? 91_000_000_000n : 0n);
}
""")
            # Hold memory in the outer command while an inner limiter watches a small child.
            # An inherited reporting channel would replace the large sample with a small one.
            program = """
import os, subprocess, time
assert "CAULDRON_USAGE_FD" not in os.environ
held = bytearray(32 * 1024 * 1024)
print("ready", flush=True)
subprocess.run(["node", "tools/limit.ts", "--time=8", "sleep", "6"], check=True)
"""
            notice, writer = os.pipe()
            self.addCleanup(os.close, notice)
            self.addCleanup(os.close, writer)
            flags = ["--late"] if late else []
            proc = subprocess.Popen(
                [sys.executable, "-B", "-c", setup, *flags, "--memory=160", "--time=12", sys.executable, "-c", program],
                cwd=job, env=dict(os.environ, HOME=str(home), CAULDRON_RUNNER="seattle",
                                  NODE_OPTIONS=f"--require={timer}", CAULDRON_DISCONNECT_FD=str(writer)),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, pass_fds=(writer,))
            self.addCleanup(self.finish, proc)
            self.ready(proc)
            self.assertEqual(proc.stdout.readline(), b"ready\n")
            deadline = time.monotonic() + 4
            previous, samples = 0, []
            while time.monotonic() < deadline and len(samples) < 3:
                if report.exists():
                    line = report.read_bytes()
                    self.assertRegex(line, rb"^[0-9]+ [0-9]+\n$")
                    stamp, used = map(int, line.split())
                    self.assertGreaterEqual(stamp, previous)
                    self.assertLess(time.monotonic_ns() - stamp, 3_000_000_000)
                    if stamp > previous and (used >= 32 or samples):
                        self.assertGreaterEqual(used, 32)
                        self.assertLessEqual(used, 160)
                        samples.append(used)
                        previous = stamp
                time.sleep(0.05)
            self.assertEqual(len(samples), 3, "missing current job memory")
            print(f"Outer limiter PSS samples in MiB: {samples}")
            self.assertEqual(report.stat().st_mode & 0o777, 0o600)
            advance.touch()
            deadline = time.monotonic() + 1.5
            while time.monotonic() < deadline:
                stamp, used = map(int, report.read_bytes().split())
                if stamp - previous >= 90_000_000_000:
                    break
                time.sleep(0.05)
            self.assertGreaterEqual(stamp - previous, 90_000_000_000)
            self.assertGreaterEqual(used, 32)
            proc.stdin.close()
            self.ended(proc, [], 125)
            self.assertTrue(select.select([notice], [], [], 1)[0])
            self.assertEqual(list(report.parent.iterdir()), [])

    def test_arroyo_without_a_requested_spare_job_refuses_before_start(self):
        setup = f"""
import sys
sys.path.insert(0, {str(GUARD.resolve().parent)!r})
import guard
guard.hostname = lambda: 'ARROYO'
sys.exit(guard.main())
"""
        proc = subprocess.Popen(
            [sys.executable, "-B", "-c", setup, "--memory=160", "--time=5",
             sys.executable, "-c", "print('command ran')"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(self.finish, proc)
        self.addCleanup(proc.stderr.close)
        proc.stdin.write(b".")
        proc.stdin.flush()
        self.assertEqual(proc.wait(timeout=4), 126)
        self.assertEqual(proc.stdout.read(), b"")
        self.assertIn(b"without --arroyo", proc.stderr.read())

    def test_arroyo_reaps_on_bad_samples_stale_file_or_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report = root / "host-load"
            (root / "meminfo").write_text(f"MemTotal: {5928 * 1024} kB\n")
            setup = f"""
import sys, os
from pathlib import Path
sys.path.insert(0, {str(GUARD.resolve().parent)!r})
import guard
guard.LOAD_FILE = Path({str(report)!r})
guard.MEMINFO = Path({str(root / "meminfo")!r})
guard.LOAD_OWNER = (os.getuid(), os.getgid())
guard.hostname = lambda: 'ARROYO'
guard.os.cpu_count = lambda: 4
read = guard.reading
def observe():
    stamp, cpu, free = read()
    print('read', stamp, file=sys.stderr, flush=True)
    return stamp, cpu, free
guard.reading = observe
sys.exit(guard.main())
"""

            def write(age, cpu, free):
                file = root / "writing"
                stamp = int(time.time()) - age
                file.write_text(f"{stamp} {cpu} {free}\n")
                file.chmod(0o644)
                file.replace(report)
                return stamp

            def start(permit):
                proc = subprocess.Popen(
                    ["nice", "-n", "19", "ionice", "-c", "3", sys.executable, "-B", "-c", setup,
                     f"--arroyo={permit}", "--memory=160", "--time=15", sys.executable, "-c",
                     "import os; print(os.nice(0), flush=True)\n" + TREE, "wait", "20"],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                self.addCleanup(self.finish, proc)
                self.addCleanup(proc.stderr.close)
                proc.stdin.write(b".")
                proc.stdin.flush()
                return proc

            proc = start(write(10, 40, 12000))
            self.assertEqual(proc.wait(timeout=3), 126)
            self.assertEqual(proc.stdout.read(), b"")
            self.assertIn(b"before start", proc.stderr.read())
            # A new stamp during setup needs three fresh readings. Stop and
            # loss of the caller must preempt the wait without starting work.
            for sig, code in [(True, 143), (False, 125)]:
                proc = start(write(20, 10, 11000) - 15)
                self.assertFalse(select.select([proc.stdout], [], [], 0.5)[0])
                if sig:
                    proc.terminate()
                else:
                    proc.stdin.close()
                self.ended(proc, [], code)
            # The permit from the earlier phase is too old. Two quiet
            # samples do not suffice. The third one allows a real start.
            first = write(40, 10, 11000)
            proc = start(first - 15)
            for age in (25, 10):
                self.assertTrue(select.select([proc.stderr], [], [], 3)[0])
                self.assertEqual(proc.stderr.readline(), f"read {first}\n".encode())
                self.assertFalse(select.select([proc.stdout], [], [], 0)[0])
                first = write(age, 10, 11000)
                proc.stdin.write(b".")
                proc.stdin.flush()
                time.sleep(1.05)
                proc.stdin.write(b".")
                proc.stdin.flush()
            self.ready(proc)
            self.assertEqual(proc.stdout.readline().strip(), b"19")
            pids = list(map(int, proc.stdout.readline().split()))
            self.assertEqual(len(pids), 2)
            for pid in pids:
                self.addCleanup(self.stop, pid)
            proc.terminate()
            self.ended(proc, pids, 143)
            for case in ("cpu", "memory", "stale", "absent", "stop"):
                with self.subTest(case=case):
                    proc = start(write(40, 30, 11000))
                    self.ready(proc)
                    self.assertEqual(proc.stdout.readline().strip(), b"19")
                    pids = list(map(int, proc.stdout.readline().split()))
                    self.assertEqual(len(pids), 2)
                    for pid in pids:
                        self.addCleanup(self.stop, pid)
                    if case == "cpu":
                        write(10, 66, 12000)
                    elif case == "memory":
                        write(10, 10, 5999)
                    elif case == "stale":
                        write(61, 10, 15000)
                    elif case == "absent":
                        report.unlink()
                    else:
                        proc.terminate()
                    self.ended(proc, pids, 143 if case == "stop" else 126, timeout=3)
                    if case != "stop":
                        self.assertIn(b"Arroyo", proc.stderr.read())


class UsageTests(unittest.TestCase):
    def setUp(self):
        from unittest.mock import patch
        import guard
        self.guard = guard
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.root = self.home / "cauldron-runner"
        self.job = self.root / "jobs" / ("ab" * 16)
        self.records = self.root / ".work" / "usage"
        self.records.parent.mkdir(parents=True)
        def given(mock):
            self.addCleanup(mock.stop)
            return mock.start()
        self.host = given(patch.object(guard, "hostname", return_value="seattle"))
        self.cwd = given(patch.object(Path, "cwd", return_value=self.job))
        given(patch.object(Path, "home", return_value=self.home))
        given(patch.dict(os.environ, CAULDRON_RUNNER="seattle"))

    def test_private_job_only(self):
        self.host.return_value = "ARROYO"
        self.assertIsNone(self.guard.Usage.here())
        self.host.return_value = "seattle"
        self.cwd.return_value = self.home / self.job.name
        self.assertIsNone(self.guard.Usage.here())
        self.cwd.return_value = self.root / "jobs" / "not-a-job"
        self.assertIsNone(self.guard.Usage.here())
        self.cwd.return_value = self.job
        del os.environ["CAULDRON_RUNNER"]
        self.assertIsNone(self.guard.Usage.here())
        self.assertFalse(self.records.exists())

    def test_late_is_requested_only_for_the_designated_host(self):
        read, write = os.pipe()
        self.addCleanup(os.close, read)
        self.addCleanup(os.close, write)
        for flags, late in [([], False), (["--late"], True)]:
            argv = ["guard", *flags, "--time=120", "--memory=256", "true"]
            with patch.dict(os.environ, CAULDRON_DISCONNECT_FD=str(write)), patch.object(sys, "argv", argv), \
                    patch.object(self.guard, "run", return_value=0) as run:
                self.assertEqual(self.guard.main(), 0)
                self.assertIs(run.call_args.kwargs["report"], True)
                self.assertIs(run.call_args.kwargs.get("late", False), late)

    def test_busy_report_pipe_and_malformed_samples(self):
        from contextlib import redirect_stderr
        from io import StringIO
        usage = self.guard.Usage.here()
        self.addCleanup(usage.close)
        self.addCleanup(os.close, usage.writer)
        report = self.records / self.job.name
        usage.update()
        self.assertFalse(report.exists())
        os.write(usage.writer, b"1000000000 34\n1500000000 63\n")
        usage.update()
        self.assertEqual(report.read_bytes(), b"1500000000 63\n")
        os.write(usage.writer, b"2000000000 0\n")
        usage.update()
        self.assertEqual(report.read_bytes(), b"2000000000 0\n")
        stderr = StringIO()
        with redirect_stderr(stderr):
            os.write(usage.writer, b"2500000000 20")
            usage.update()
        self.assertIn("the queue cannot deduct this usage", stderr.getvalue())
        self.assertFalse(report.exists())

    def test_unavailable_directory_leaves_reservation_intact(self):
        from contextlib import redirect_stderr
        from io import StringIO
        self.records.symlink_to(self.home)
        stderr = StringIO()
        with redirect_stderr(stderr):
            self.assertIsNone(self.guard.Usage.here())
        self.assertIn("unexpected link", stderr.getvalue())
        self.assertIn("the queue cannot deduct this usage", stderr.getvalue())
        self.assertFalse((self.home / self.job.name).exists())


class ArroyoTests(unittest.TestCase):
    def setUp(self):
        import guard
        self.guard = guard
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.load = self.root / "host-load"
        self.memory = self.root / "meminfo"
        self.memory.write_text("MemTotal:        6070272 kB\n")
        self.write("100 39 10001\n")
        for name, value in [("LOAD_FILE", self.load), ("MEMINFO", self.memory), ("hostname", lambda: "ARROYO"), ("priorities", lambda: None)]:
            replace = patch.object(guard, name, value)
            replace.start()
            self.addCleanup(replace.stop)
        for where, value in [("os.cpu_count", 4), ("time.time", 160)]:
            replace = patch(where, return_value=value)
            replace.start()
            self.addCleanup(replace.stop)
        # Model a file supplied by root without needing root privileges.
        replace = patch.object(guard, "LOAD_OWNER", (os.getuid(), os.getgid()))
        replace.start()
        self.addCleanup(replace.stop)

    def write(self, data, mode=0o644):
        new = self.root / "writing"
        new.write_bytes(data.encode())
        new.chmod(mode)
        new.replace(self.load)

    def test_approved_reading_and_exact_start_boundaries(self):
        self.guard.check_arroyo(100)
        for sample in ["100 40 10001\n", "100 39 10000\n", "100 100 0\n"]:
            self.write(sample)
            with self.subTest(sample=sample), self.assertRaisesRegex(self.guard.HostBusy, "before start"):
                self.guard.check_arroyo()

    def test_missing_partial_untrusted_and_stale_are_busy(self):
        for sample in ["", "159 32", "159 32 12000", "159  32 12000\n", "159 32 12000\n\n",
                       "159 32 12000\n159 32 12000\n", "159 101 13000\n", "159 -1 14100\n",
                       "159 1 " + "9"*100 + "\n", "99 1 10001\n", "161 1 20000\n"]:
            self.write(sample)
            with self.subTest(sample=sample), self.assertRaisesRegex(self.guard.HostBusy, "host-load"):
                self.guard.check_arroyo()
        self.write("159 32 17000\n", 0o666)
        with self.assertRaisesRegex(self.guard.HostBusy, "permissions"):
            self.guard.check_arroyo()
        self.load.unlink()
        with self.assertRaisesRegex(self.guard.HostBusy, "host-load"):
            self.guard.check_arroyo()
        self.load.symlink_to(self.memory)
        with self.assertRaisesRegex(self.guard.HostBusy, "host-load"):
            self.guard.check_arroyo()
        self.load.unlink()
        os.mkfifo(self.load)
        with self.assertRaisesRegex(self.guard.HostBusy, "regular"):
            self.guard.check_arroyo()
        self.write("159 32 17000\n")
        self.guard.LOAD_OWNER = (os.getuid() + 1, os.getgid())
        with self.assertRaisesRegex(self.guard.HostBusy, "owner"):
            self.guard.check_arroyo()

    def test_wrong_host_and_missing_system_limits(self):
        for name in ["seattle", "other"]:
            with patch.object(self.guard, "hostname", return_value=name), self.assertRaisesRegex(self.guard.HostBusy, "host"):
                self.guard.check_arroyo()
        with patch("os.cpu_count", return_value=5), self.assertRaisesRegex(self.guard.HostBusy, "processors"):
            self.guard.check_arroyo()
        self.memory.write_text("MemTotal: 6291457 kB\n")
        with self.assertRaisesRegex(self.guard.HostBusy, "MemTotal"):
            self.guard.check_arroyo()
        self.memory.unlink()
        with self.assertRaisesRegex(self.guard.HostBusy, "meminfo"):
            self.guard.check_arroyo()

    def test_probe_prints_only_available_mib_and_refuses_a_busy_host(self):
        from contextlib import redirect_stderr, redirect_stdout
        from io import StringIO
        self.memory.write_text("MemTotal: 6070272 kB\nMemAvailable: 4000000 kB\n")
        out, err = StringIO(), StringIO()
        with patch.object(sys, "argv", ["guard", "--check-arroyo"]), redirect_stdout(out), redirect_stderr(err):
            samples = iter(["125 1 19000\n", "140 0 20000\n"])
            with patch("time.sleep", side_effect=lambda _: self.write(next(samples))):
                self.assertEqual(self.guard.main(), 0)
            self.write("160 1 5999\n")
            self.assertEqual(self.guard.main(), 126)
        self.assertEqual(out.getvalue(), "3906 140\n")
        self.assertIn("5999 MB free", err.getvalue())

    def test_wrong_route_and_oversized_requests_never_start(self):
        from contextlib import redirect_stderr
        from io import StringIO
        for args in [[], ["--arroyo=100", "--late"], ["--arroyo=100", "--time=901"], ["--arroyo=100", "--memory=6001"]]:
            argv = ["guard", "--time=900", "--memory=6000", *args, "false"]
            err = StringIO()
            with patch.object(sys, "argv", argv), patch.object(self.guard, "run") as run, redirect_stderr(err):
                self.assertEqual(self.guard.main(), 126)
                run.assert_not_called()
                self.assertIn("Arroyo", err.getvalue())

    def test_three_distinct_readings_for_admission_and_recheck_after_delay(self):
        with patch("time.sleep", side_effect=lambda _: self.write(next(samples))):
            for permit in (None, 100):
                self.write("110 39 10001\n")
                samples = iter(["110 39 10001\n", "125 1 19000\n", "140 0 20000\n"])
                self.assertEqual(self.guard.check_arroyo(permit), 140)
                self.assertEqual(self.guard.check_arroyo(140), 140)
        with patch("time.sleep", side_effect=lambda _: self.write("150 40 10001\n")):
            with self.assertRaisesRegex(self.guard.HostBusy, "before start"):
                self.guard.check_arroyo()

    def test_one_unsafe_reading_stops_immediately(self):
        for cpu, free in [(66, 6000), (65, 5999)]:
            self.write("110 39 10001\n")
            watch = self.guard.HostLoad(110)
            self.assertTrue(watch.ready())
            self.write("120 65 6000\n")
            watch.running()
            watch.running()
            self.write(f"130 {cpu} {free}\n")
            with self.assertRaisesRegex(self.guard.HostBusy, "stopped"):
                watch.running()

    def test_stale_during_work_and_clock_changes(self):
        watch = self.guard.HostLoad(100)
        self.assertTrue(watch.ready())
        with patch("time.time", return_value=161), self.assertRaisesRegex(self.guard.HostBusy, "stale"):
            watch.running()
        with patch("time.monotonic", return_value=watch.expires + 1), self.assertRaisesRegex(self.guard.HostBusy, "stale"):
            watch.running()
        self.write("140 32 17000\n")
        watch.running()
        self.write("135 32 17000\n")
        with self.assertRaisesRegex(self.guard.HostBusy, "backwards"):
            watch.running()
        with patch("time.monotonic", return_value=watch.deadline + 1):
            with self.assertRaisesRegex(self.guard.HostBusy, "45 seconds"):
                watch.ready()


if __name__ == "__main__":
    unittest.main(verbosity=2)
