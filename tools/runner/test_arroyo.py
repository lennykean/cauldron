"""Local launcher and receiver. The only peer is a script in a temporary home."""
from contextlib import redirect_stderr
import fcntl
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import time
import unittest
from unittest.mock import patch

import storage
import test_transport
import transport


# Keep the real guard's load parsing, preflight, host checks and argument handling.
# Simulate Linux counters, clock progression and the final Linux-only process monitor.
LINUX = r'''
LOAD_FILE = Path.home() / "host-load"
MEMINFO = Path.home() / "meminfo"
LOAD_OWNER = (os.getuid(), os.getgid())
hostname = lambda: "ARROYO"
os.cpu_count = lambda: 4
priorities = lambda: None
phase = "admission" if sys.argv[-1] == "--check-arroyo" else "checkout" if __name__ == "runner_guard" else "command"
scenario = (Path.home() / "scenario").read_text()
source = reading
def reading():
    index = 0
    log = Path.home() / "samples"
    if log.exists():
        index = log.read_text().splitlines().count(phase)
    with log.open("a") as stream:
        print(phase, file=stream)
    stamp, cpu, free = source()
    if phase == "admission":
        return stamp + index, cpu, free
    if scenario == phase:
        return stamp + 3, 40, free
    if scenario == "running" and phase == "command" and index:
        return stamp + 3, 66, free
    if scenario == "changed":
        return stamp + 3 + index if phase == "checkout" else stamp + 5, cpu, free
    return stamp + 2, cpu, free

def run(command, watch):
    assert command[7:10] == ["nice", "-n", "19"]
    assert watch.ready()
    assert os.read(0, 1) == b"."
    if scenario == "wait":
        (Path.home() / "started").touch()
        while os.read(0, 1):
            pass
        return 125
    status = subprocess.call(command[10:], stdin=subprocess.DEVNULL)
    if scenario == "running":
        watch.running()
    return status
'''

PEER = r'''#!/usr/bin/env python3
import os, shlex, sys
from pathlib import Path

home = Path.home()
work = Path(os.environ["CAULDRON_MAIN"]) / ".work"
assert sys.argv[1:4] == ["-F", str(work / "codex/ssh_config"), "arroyo"], sys.argv[:4]
args = shlex.split(sys.argv[-1])
assert args[:6] == ["/usr/bin/nice", "-n", "19", "/usr/bin/ionice", "-c", "3"]
args = args[6:]
assert args[:3] == ["/usr/bin/python3", "-IBS", "-c"]
os.chdir(home)
def system(source):
    return source.replace('SYSTEM = Path("/")', 'SYSTEM = Path.home()')
action = args[4]
with (home / "calls").open("a") as log:
    print(action, file=log)
def simulated(source):
    start = 'if __name__ == "__main__":'
    assert source.count(start) == 1
    return source.replace(start, (home / "linux").read_text() + "\n" + start)
if action == "--check-arroyo":
    (home / "monitor").write_text(args[3])
    args[3] = simulated(args[3])
args[3] = system(args[3])
if action in ("start", "attach"):
    assert args[10] == "--status"
    assert args[11] == (home / "monitor").read_text()
    assert args[17].startswith("--arroyo=")
    args[11] = system(simulated(args[11]))
    setup = """
import os, subprocess
from pathlib import Path
os.uname = lambda: type("Host", (), dict(nodename="ARROYO"))
original_run = subprocess.run
if (Path.home() / "scenario").read_text() == "storage-change":
    (Path.home() / "proc/sys/fs/binfmt_misc/WSLInterop").write_text("enabled" + chr(10))
def checked(*a, **kw):
    if a[0][:2] == ["git", "init"]:
        (Path.home() / "checked-out").touch()
    return original_run(*a, **kw)
subprocess.run = checked
"""
    args[9] = setup + args[9].replace('Path("/proc/meminfo")', '(Path.home() / "meminfo")')
sys.argv = ["runner", *args[4:]]
try:
    exec(compile(args[3], "runner", "exec"), {"__name__": "__main__"})
finally:
    if action == "start" and (home / "scenario").read_text() == "reconnect":
        (home / "proc/sys/fs/binfmt_misc/WSLInterop").touch()
        sys.exit(255)
'''


class Arroyo(unittest.TestCase):
    def setUp(self):
        case = self.case = test_transport.Transport()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.home = case.home
        self.config = case.work / "codex/runners.json"
        # The existing local fixture has an empty SSH config and puts its bin first.
        (case.work / "bin/ssh").write_text(PEER)
        (self.home / "linux").write_text(LINUX)
        (self.home / "scenario").write_text("normal")
        (self.home / "meminfo").write_text(f"MemTotal: {5928 * 1024} kB\nMemAvailable: 5000000 kB\n")
        self.load = self.home / "host-load"
        for folder in ["etc", "proc/self/fd", "mnt/c", "mnt/d"]:
            (self.home / folder).mkdir(parents=True)
        for fd in range(3):
            (self.home / f"proc/self/fd/{fd}").symlink_to(case.server / "spool")
        (self.home / "etc/wsl.conf").write_text(
            "[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n")
        (self.home / "proc/mounts").write_text("drivers /usr/lib/wsl/drivers 9p ro,nosuid,nodev 0 0\n")
        self.interop = self.home / "proc/sys/fs/binfmt_misc/WSLInterop"
        self.private = case.private
        self.load.write_text(f"{int(time.time()) - 10} 39 10001\n")
        self.load.chmod(0o644)
        case.base[1] = "arroyo"
        case.base.append("--small-job")
        self.config.write_text('{"seattle":{"jobs":1,"memory_mb":6000},"arroyo":{"jobs":1,"memory_mb":6000}}')
        queue = case.root / ".cache/runner/seattle"
        queue.mkdir(parents=True)
        self.other = (queue / "1-12345-1000.job").open("w")
        self.addCleanup(self.other.close)
        fcntl.flock(self.other, fcntl.LOCK_EX)
        self.other.write("running\n")
        self.other.flush()

    def calls(self):
        return (self.home / "calls").read_text().splitlines()

    def start(self, scenario="normal"):
        (self.home / "scenario").write_text(scenario)
        caller = self.case.start(status=7)
        self.addCleanup(self.case.cancel, caller)
        return caller

    def test_explicit_small_job_and_true_exit(self):
        def mounts():
            root = self.home / "mnt"
            return {p: (p.stat().st_mtime_ns, p.stat().st_ctime_ns) for p in [root, *root.rglob("*")]}

        initial = mounts()
        out, err = self.case.finish(self.start(), 7)
        self.assertEqual(mounts(), initial, "the job must leave the mounted-drive directories untouched")
        self.assertIn("Arroyo job", out)
        self.assertNotIn("Seattle job", out + err)
        self.assertEqual(self.calls(), ["--check-arroyo", "start", "finish"])
        self.assertEqual((self.home / "samples").read_text().splitlines(),
                         ["admission"] * 3 + ["checkout", "command"])
        folder, = (self.case.work / "remote").iterdir()
        self.assertEqual(json.loads((folder / "manifest.json").read_text())["host"], "arroyo")
        self.assertEqual((folder / "files/answer.log").read_text(), folder.name)

    def test_new_stamp_earns_a_fresh_quiet_streak(self):
        self.case.finish(self.start("changed"), 7)
        self.assertEqual((self.home / "samples").read_text().splitlines(),
                         ["admission"] * 3 + ["checkout"] * 3 + ["command"])

    def test_busy_after_upload_refuses_even_checkout(self):
        out, err = self.case.finish(self.start("checkout"), 126)
        self.assertIn("Arroyo refused before checkout", out)
        self.assertIn("No result", err)
        self.assertFalse((self.home / "checked-out").exists())
        self.assertEqual(list((self.case.work / "remote").glob("*/files")), [])

    def test_busy_after_checkout_refuses_command(self):
        out, err = self.case.finish(self.start("command"), 126)
        self.assertTrue((self.home / "checked-out").exists())
        self.assertIn("busy before start", out)
        self.assertIn("Missing result answer.log", err)
        self.assertNotIn("one run", out)

    def test_stopped_job_is_not_started_again(self):
        out, err = self.case.finish(self.start("running"), 126)
        self.assertIn("stopped the job (66% CPU", out)
        self.assertEqual(out.count("one run"), 1)
        self.assertEqual(self.calls(), ["--check-arroyo", "start", "finish"])
        self.assertNotIn("No result", err)
        folder, = (self.case.work / "remote").iterdir()
        self.assertEqual((folder / "files/answer.log").read_text(), folder.name)

    def test_reconnect_and_cleanup_use_original_host(self):
        out, err = self.case.finish(self.start("reconnect"), 7)
        self.assertEqual(out.count("one run"), 1)
        self.assertIn("Reconnecting to Arroyo job", err)
        self.assertEqual(self.calls(), ["--check-arroyo", "start", "attach", "finish"])

    def test_stop_works_with_missing_load_and_closed_queue(self):
        caller = self.start("wait")
        end = time.monotonic() + 12
        while not (self.home / "started").exists():
            self.assertIsNone(caller.poll())
            self.assertLess(time.monotonic(), end)
            time.sleep(.05)
        self.load.unlink()
        self.other.close()
        self.interop.write_text("enabled\ninterpreter /init\n")
        self.config.write_text('{"seattle":{"jobs":0,"memory_mb":0},"arroyo":{"jobs":0,"memory_mb":0}}')
        for host in ("seattle", "arroyo"):
            subprocess.run([test_transport.LAUNCHER, host, "stop"], env=self.case.env,
                           cwd=self.case.root, check=True, timeout=15)
            if host == "seattle":
                self.assertEqual(self.calls(), ["--check-arroyo", "start"])
                self.assertIsNone(caller.poll())
        _, err = self.case.finish(caller, 125)
        self.assertIn("Stopping Arroyo job", err)
        self.assertIn("stop", self.calls())
        self.assertEqual(self.calls().count("--check-arroyo"), 1)
        self.assertFalse(list((self.case.root / ".cache/runner/arroyo").glob("*.job")))

    def test_only_small_explicit_jobs_without_build(self):
        base = self.case.base
        for args in (base[:-1] + ["--", "true"], base + ["--requires-mac", "--", "true"],
                     base + ["--time=901", "--", "true"], base + ["--memory=6001", "--", "true"],
                     base + ["--", "tools/build.sh"], base + ["--", "bash", "tools/runner/restore.sh", "build"],
                     base + ["--", "sh", "-c", "echo test > /mnt/c/check"], base + ["--", "echo", "C:/check"]):
            with self.subTest(args=args):
                child = subprocess.run(args, env=self.case.env, capture_output=True, timeout=5)
                self.assertNotEqual(child.returncode, 0)
                self.assertIn(b"Arroyo", child.stderr)
        self.assertFalse((self.home / "calls").exists())

    def test_missing_or_invalid_load_never_starts(self):
        self.load.unlink()
        with patch.dict("os.environ", self.case.env), patch.object(transport, "MAIN", self.case.root), \
                patch.object(transport.subprocess, "run", wraps=subprocess.run) as probe:
            for text in (None, "not a reading\n", "1 1 55555\n"):
                if text:
                    self.load.write_text(text)
                    self.load.chmod(0o644)
                with self.subTest(text=text), self.assertRaises(transport.queueing.Busy):
                    here = Path(__file__).parent
                    source = transport.storage_script("arroyo") + (here / "guard.py").read_text()
                    transport.available_mb("arroyo", guard=source, report={})
            self.assertEqual([call.kwargs["timeout"] for call in probe.call_args_list], [65] * 3)
        self.assertEqual(self.calls(), ["--check-arroyo"] * 3)

    def restart(self, host, *, recovers, mode=0):
        case = self.case
        args = case.base[1:]
        if host == "seattle":
            self.other.close()
            (case.work / "bin/ssh").write_text(test_transport.SSH)
            args = ["seattle", *args[1:-1]]
        if mode:
            self.private.chmod(mode)
        else:
            self.interop.write_text("disabled\ninterpreter /init\n")
        folder = case.root / ".cache/runner" / host
        tickets = set()
        notices = io.StringIO()
        now = 1000

        def advance(_seconds):
            nonlocal now
            tickets.add(next(folder.glob("*.job")).stat().st_ino)
            self.assertFalse((self.home / "samples").exists())
            if recovers:
                self.interop.unlink(missing_ok=True)
                self.private.chmod(0)
                self.load.write_text(f"{int(time.time()) - 8} 39 10001\n")
            else:
                # Jump straight to the last poll on the real queue.
                self.assertEqual(now, 1000)
            now += 60 if recovers else 120

        with patch.dict(os.environ, case.env), patch.object(transport, "MAIN", case.root), \
                patch.object(transport.queueing, "time") as clock, redirect_stderr(notices), \
                patch.object(transport, "exchange", return_value=7) as send:
            clock.time.side_effect = clock.monotonic.side_effect = lambda: now
            clock.sleep.side_effect = advance
            if recovers:
                self.assertEqual(transport.main([*args, "--", "task"]), 7)
                send.assert_called_once()
                if host == "arroyo":
                    stamp = int(self.load.read_text().split()[0])
                    self.assertEqual(send.call_args.args[3]["quiet_stamp"], stamp + 2)
            else:
                with self.assertRaisesRegex(OSError, f"{host} job after 120 seconds") as failure:
                    transport.main([*args, "--", "task"])
                print(failure.exception)
                send.assert_not_called()
        self.assertIn("WSL runtime directory" if mode else "Windows interop", notices.getvalue())
        self.assertEqual(len(tickets), 1)
        self.assertFalse(list(folder.glob("*.job")))
        self.assertFalse((self.home / "checked-out").exists())

    def test_arroyo_uses_fresh_quiet_readings_after_restart(self):
        self.restart("arroyo", recovers=True)

    def test_seattle_rechecks_after_restart(self):
        self.restart("seattle", recovers=True, mode=0o700)

    def test_arroyo_refuses_readable_wsl_directory(self):
        self.restart("arroyo", recovers=False, mode=0o700)

    def test_seattle_refuses_even_a_disabled_wsl_interop_entry(self):
        self.restart("seattle", recovers=False)

    def test_arroyo_refuses_late_interop_entry(self):
        self.interop = self.interop.with_name("WSLInterop-late")
        self.restart("arroyo", recovers=False)

    def test_seattle_refuses_searchable_wsl_directory(self):
        self.restart("seattle", recovers=False, mode=0o111)

    def test_user_can_cancel_while_waiting_for_windows_timer(self):
        self.interop.write_text("enabled\ninterpreter /init\n")
        caller = self.start()
        end = time.monotonic() + 8
        folder = self.case.root / ".cache/runner/arroyo"
        while not (folder / "deferred").exists():
            self.assertIsNone(caller.poll())
            self.assertLess(time.monotonic(), end)
            time.sleep(.05)
        caller.terminate()
        self.case.finish(caller, 130)
        self.assertEqual(self.calls(), ["--check-arroyo"])
        self.assertFalse(list(folder.glob("*.job")))
        self.assertFalse((self.home / "samples").exists())

    def test_storage_checked_again_after_upload(self):
        out, err = self.case.finish(self.start("storage-change"), 125)
        self.assertIn("storage check failed before checkout", out)
        self.assertIn("No result", err)
        self.assertFalse((self.home / "checked-out").exists())

    def check_storage(self):
        with patch.dict(os.environ, self.case.env, clear=True), patch.object(storage, "SYSTEM", self.home), \
                patch.object(Path, "cwd", return_value=self.home):
            storage.check_storage()
            self.assertEqual(os.environ["TMPDIR"], str(self.case.server / ".work"))
            self.assertEqual(os.environ["PATH"], "/usr/bin:/bin")
            self.assertNotIn("GIT_CONFIG_GLOBAL", os.environ)

    def test_mounts_and_empty_linux_drive_directories(self):
        self.check_storage()
        for disk in ("c", "d"):
            file = self.home / "mnt" / disk / "unexpected"
            file.touch()
            with self.subTest(disk=disk), self.assertRaisesRegex(ValueError, "empty Linux directory"):
                self.check_storage()
            file.unlink()
        for line in ("drivers /usr/lib/wsl/drivers 9p rw", "drive /mnt/c 9p ro", "disk /data drvfs rw",
                     "disk /data cifs rw", "disk /data virtiofs ro"):
            (self.home / "proc/mounts").write_text(line + " 0 0\n")
            with self.subTest(mount=line), self.assertRaisesRegex(ValueError, "unexpected .* mount"):
                self.check_storage()

    def test_root_and_redirected_paths_refused(self):
        with patch.object(os, "getuid", return_value=0), self.assertRaisesRegex(ValueError, "unprivileged"):
            self.check_storage()
        for name in ("TMPDIR", "XDG_CACHE_HOME", "HOME"):
            with self.subTest(name=name), patch.dict(self.case.env, {name: str(self.home / "mnt/c")}), \
                    self.assertRaises(ValueError):
                self.check_storage()
        for path in (".cache", "jobs", ".work", ".cache/node/bin/node", ".cache/npm"):
            destination = self.case.server / path
            saved = destination.with_name("original")
            if destination.exists():
                destination.rename(saved)
            destination.symlink_to(self.home / "mnt/d")
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "redirect"):
                self.check_storage()
            destination.unlink()
            if saved.exists():
                saved.rename(destination)
        output = self.home / "proc/self/fd/1"
        output.unlink()
        output.symlink_to(self.home / "mnt/d/log")
        with patch.object(os, "fstat") as info, self.assertRaisesRegex(ValueError, "Linux path"):
            info.return_value.st_mode = stat.S_IFREG
            self.check_storage()


if __name__ == "__main__":
    unittest.main(verbosity=2)
