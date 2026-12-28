"""Local only. Independent processes, one temporary repository and no real tickets."""
from contextlib import redirect_stderr, redirect_stdout, ExitStack
import fcntl
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

import queueing
from queueing import reserve, run_mac


# The worktree of this caller holds its inputs and results. Only the queue,
# the coordinator's settings and the amount of free memory are shared.
CALLER = """
import os, sys, time
from pathlib import Path
from types import SimpleNamespace
import queueing
from queueing import reserve
main = Path(os.environ["CAULDRON_MAIN"])
clock = main / "clock"
if clock.exists():
    queueing.time = SimpleNamespace(time=lambda: float(clock.read_text()), monotonic=time.monotonic, sleep=time.sleep)
def available(host):
    assert host == "seattle"
    free = int((main / "free").read_text())
    with Path("probes").open("a") as output:
        print(host, file=output)
    while Path("hold").exists(): time.sleep(0.01)
    if (main / "offline").exists(): raise queueing.Unavailable("no reply")
    return free

options = {"team": sys.argv[3]} if len(sys.argv) > 3 else {}
with reserve("seattle", int(sys.argv[1]), int(sys.argv[2]), available_mb=available, **options) as host:
    Path("started").write_text(host)
    while not Path("finish").exists(): time.sleep(0.01)
"""

FAKE_TURN = """
import json, os, signal, stat, subprocess, sys, time
from pathlib import Path
assert Path(__file__) == Path.cwd() / "fake turn.py"
assert stat.S_ISREG(os.fstat(1).st_mode)
assert os.fstat(1).st_ino == os.fstat(2).st_ino
def stop(number, frame):
    Path("cancelled").touch()
    sys.exit(143)
signal.signal(signal.SIGTERM, stop)
with Path("tickets").open("a") as out:
    print(json.dumps(sys.argv[1:]), file=out)
while Path("hold").exists(): time.sleep(0.01)
print("helper", file=sys.stderr, flush=True)
sys.exit(subprocess.call(sys.argv[3:], env={**os.environ, "CAULDRON_PLACE": "1"}))
"""


class QueueTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.main = Path(tmp.name).resolve()
        self.config = self.main / ".work/codex/runners.json"
        self.config.parent.mkdir(parents=True)
        self.queue = self.main / ".cache/runner/seattle"
        env = patch.dict(os.environ, CAULDRON_MAIN=str(self.main), PYTHONPATH=str(Path(__file__).resolve().parent))
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("CAULDRON_TURN", None)
        self.replace(self.main / "free", "400")
        self.configure(2, 200)

    def replace(self, path, text):
        temp = path.with_suffix(".new")
        temp.write_text(text)
        temp.replace(path)

    def configure(self, jobs, memory):
        self.replace(self.config, json.dumps({"seattle": {"jobs": jobs, "memory_mb": memory}}))

    def worktree(self, name):
        folder = self.main / name
        folder.mkdir()
        return folder

    def child(self, folder, *command):
        with (folder / "messages").open("w") as log:
            proc = subprocess.Popen([sys.executable, "-B", "-c", *command], cwd=folder, stdout=subprocess.DEVNULL, stderr=log)
        self.addCleanup(self.stop, proc)
        return proc

    def stop(self, proc):
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=3)

    def until(self, check, event="queue event"):
        end = time.monotonic() + 5
        while not check():
            self.assertLess(time.monotonic(), end, f"missing {event}")
            time.sleep(0.01)

    def submit(self, name, memory, hold=False, team=None, seconds=1):
        tree = self.worktree(name)
        if hold:
            (tree / "hold").touch()
        proc = self.child(tree, CALLER, str(memory), str(seconds), *([team] if team else []))
        self.until(lambda: list(self.queue.glob(f"*-{proc.pid}-*.job")))
        return tree, proc

    def running(self, tree):
        self.until(lambda: (tree / "started").exists() and (tree / "started").read_text() == "seattle",
                   f"admission for {tree.name}")

    def finish(self, tree, proc):
        (tree / "finish").touch()
        self.assertEqual(proc.wait(timeout=3), 0)

    def test_fifo_and_both_limits_across_worktrees(self):
        a, first = self.submit("one", 100)
        self.running(a)
        b, second = self.submit("two", 150)
        c, third = self.submit("three", 30, seconds=1200)
        # Two would take total promises over 200. A long build cannot jump ahead.
        time.sleep(0.4)
        self.assertFalse((b / "probes").exists())
        self.assertFalse((c / "probes").exists())
        self.finish(a, first)
        self.running(b)
        self.running(c)
        d, fourth = self.submit("four", 10)
        time.sleep(0.4)
        self.assertFalse((d / "probes").exists(), "a third job would fit in memory but not the job count")
        self.finish(b, second)
        self.running(d)
        self.finish(c, third)
        self.finish(d, fourth)
        self.assertEqual(list(self.queue.glob("*.job")), [])

    def room_for_tests(self, jobs=2, memory=10000):
        self.configure(jobs, memory)
        self.replace(self.main / "free", "20000")

    def test_repeated_short_arrivals_stop_in_time_for_the_large_job(self):
        self.room_for_tests(3)
        clock = self.main / "clock"
        self.replace(clock, "1000")
        active, owner = self.submit("active", 6000)
        self.running(active)
        head, large = self.submit("head", 7000, seconds=1200)
        long, _ = self.submit("long", 20, seconds=600)
        big, _ = self.submit("big", 4000, seconds=100)
        one, first = self.submit("one", 2400, seconds=599)
        self.running(one)
        early = (one / "messages").read_text()
        self.assertIn("Starting early on seattle", early)
        self.assertIn(f"PID {large.pid}", early)
        self.assertIn("6000 of 10000 MB reserved", early)
        self.assertIn("7000 MB", early)
        self.assertIn("2400 MB, 599 s", early)
        self.assertIn("requested 20 MB and 600 s", (long / "messages").read_text())
        self.assertIn("requested 4000 MB and 100 s", (big / "messages").read_text())
        two, second = self.submit("two", 1600, seconds=180)
        self.running(two)
        self.finish(one, first)
        self.finish(two, second)
        for n, stamp in enumerate((1061, 1700, 2200)):
            self.replace(clock, str(stamp))
            later, child = self.submit(f"later-{n}", 3999, seconds=180)
            self.running(later)
            self.finish(later, child)
        self.replace(clock, "2530")
        tail, _ = self.submit("tail", 1)
        self.until(lambda: "1800 s allowance" in (tail / "messages").read_text())
        for tree in [head, long, big, tail]:
            self.assertFalse((tree / "probes").exists())
        self.finish(active, owner)
        self.running(head)
        self.finish(head, large)

    def test_waiting_with_all_places_taken_counts_toward_the_limit(self):
        self.room_for_tests()
        for wait, seconds, permitted in [(931, 599, True), (932, 599, False), (1800, 1, False), (2000, 1, False)]:
            with self.subTest(wait=wait, seconds=seconds), ExitStack() as stack:
                clock = stack.enter_context(patch("queueing.time.time", return_value=1000))
                _, active = stack.enter_context(queueing._ticket(self.queue, 5000, 1200, "active"))
                active.write("running\n")
                active.flush()
                with queueing._ticket(self.queue, 1000, 1200, "busy") as (_, busy):
                    busy.write("running\n")
                    busy.flush()
                    head, _ = stack.enter_context(queueing._ticket(self.queue, 7000, 1200, "head"))
                    host, why = queueing._eligible(self.main, "seattle", self.queue, head, 7000)
                    self.assertIsNone(host)
                    self.assertIn("All 2 places", why)
                    clock.return_value += wait
                short, _ = stack.enter_context(queueing._ticket(self.queue, 40, seconds, "short"))
                host, why = queueing._eligible(self.main, "seattle", self.queue, short, 40, admit=True)
                self.assertEqual(host, "seattle" if permitted else None, why)

    def test_size_duration_and_elapsed_are_checked_again_after_probe(self):
        self.room_for_tests()
        for head, size, seconds, delay, allowed in [
                (3999, 1, 1, 0, False), (4000, 4000, 1, 0, False), (4000, 3999, 600, 0, False),
                (4000, 3999, 599, 931, True), (4000, 3999, 599, 931.01, False), (6999, 1, 1, 0, True),
                (7000, 1, 1, -1, False)]:
            with self.subTest(head=head, size=size, seconds=seconds, delay=delay), ExitStack() as stack:
                clock = stack.enter_context(patch("queueing.time.time", return_value=1000))
                _, active = stack.enter_context(queueing._ticket(self.queue, 6002 if head == 3999 else 6001, 1200, "active"))
                active.write("running\n")
                active.flush()
                stack.enter_context(queueing._ticket(self.queue, head, 1200, "head"))
                short, _ = stack.enter_context(queueing._ticket(self.queue, size, seconds, "short"))
                initial, why = queueing._eligible(self.main, "seattle", self.queue, short, size)
                self.assertEqual(initial, "seattle" if head >= 4000 and size < 4000 and seconds < 600 else None, why)
                clock.return_value += delay
                host, why = queueing._eligible(self.main, "seattle", self.queue, short, size, admit=True)
                self.assertEqual(host, "seattle" if allowed else None, why)

    def test_fifo_for_fitting_requests_and_oldest_build_budget(self):
        self.room_for_tests()
        with ExitStack() as stack:
            stack.enter_context(patch("queueing.time.time", return_value=2000))
            _, active = stack.enter_context(queueing._ticket(self.queue, 7000, 1200, "active"))
            active.write("running\n")
            active.flush()
            stack.enter_context(queueing._ticket(self.queue, 8000, 1200, "head"))
            _, earlier = stack.enter_context(queueing._ticket(self.queue, 7000, 1200, "earlier"))
            # A priority ticket ahead of an earlier arrival must not reset its budget.
            request = Path(earlier.name).with_suffix(".request")
            request.write_text(json.dumps({"seconds": 1200, "queued": 600}))
            stack.enter_context(queueing._ticket(self.queue, 3001, 1, "too big"))
            long, _ = stack.enter_context(queueing._ticket(self.queue, 300, 131, "too late"))
            first, _ = stack.enter_context(queueing._ticket(self.queue, 2500, 130, "fits"))
            last, _ = stack.enter_context(queueing._ticket(self.queue, 300, 1, "later"))
            self.assertIsNone(queueing._eligible(self.main, "seattle", self.queue, long, 300)[0])
            self.assertEqual(queueing._eligible(self.main, "seattle", self.queue, first, 2500)[0], "seattle")
            host, why = queueing._eligible(self.main, "seattle", self.queue, last, 300)
            self.assertIsNone(host)
            self.assertIn("fits (PID", why)

    def test_older_window_is_respected_without_blocking_a_later_eligible_request(self):
        self.room_for_tests()
        with ExitStack() as stack:
            clock = stack.enter_context(patch("queueing.time.time", return_value=1000))
            _, active = stack.enter_context(queueing._ticket(self.queue, 6000, 1200, "active"))
            active.write("running\n")
            active.flush()
            _, head = stack.enter_context(queueing._ticket(self.queue, 7000, 1200, "old head"))
            _, old = stack.enter_context(queueing._ticket(self.queue, 2000, 90, "old short"))
            short, _ = stack.enter_context(queueing._ticket(self.queue, 1200, 30, "current"))
            record = Path(head.name).with_suffix(".request")
            record.write_text(json.dumps({"seconds": 1200, "queued": 1000, "opened": 1000,
                                          "limits": queueing._stamp(self.config), "stop": None,
                                          "blockers": [Path(active.name).name], "places": 1}))
            Path(old.name).with_suffix(".request").write_text('{"seconds": 90, "queued": 1000}')
            original = record.read_bytes()
            self.assertIsNone(queueing._eligible(self.main, "seattle", self.queue, short, 1200)[0])
            clock.return_value += 61
            self.assertEqual(queueing._eligible(self.main, "seattle", self.queue, short, 1200)[0], "seattle")
            self.assertEqual(record.read_bytes(), original)

    def test_an_older_waiting_ticket_keeps_its_place(self):
        self.room_for_tests()
        active, owner = self.submit("active", 5000)
        self.running(active)
        # Earlier versions leave an empty job file while waiting. No request metadata.
        path = self.queue / f"2-{os.getpid()}-7000.job"
        with path.open("x+") as older:
            fcntl.flock(older, fcntl.LOCK_EX)
            short, small = self.submit("short", 40)
            self.until(lambda: "older queue" in (short / "messages").read_text())
            self.assertFalse((short / "probes").exists())
        self.running(short)
        self.finish(short, small)
        self.finish(active, owner)
        self.assertFalse(path.exists())

    def test_a_cancelled_probe_does_not_use_a_place(self):
        self.room_for_tests()
        active, owner = self.submit("active", 5000)
        self.running(active)
        head, large = self.submit("head", 7000)
        short, cancelled = self.submit("short", 50, hold=True)
        self.until(lambda: (short / "probes").exists())
        later, next_job = self.submit("later", 50)
        self.assertFalse((later / "probes").exists())
        self.stop(cancelled)
        self.running(later)
        self.finish(later, next_job)
        self.finish(active, owner)
        self.running(head)
        self.finish(head, large)

    def test_a_departure_gives_a_newly_fitting_head_priority_during_a_probe(self):
        self.room_for_tests(3)
        active, owner = self.submit("first", 3000)
        self.running(active)
        other, blocker = self.submit("second", 3000)
        self.running(other)
        head, large = self.submit("head", 7000)
        short, small = self.submit("short", 30, hold=True)
        self.until(lambda: (short / "probes").exists())
        self.finish(other, blocker)
        (short / "hold").unlink()
        self.running(head)
        time.sleep(0.5)
        self.assertFalse((short / "started").exists())
        self.assertEqual((short / "probes").read_text(), "seattle\n")
        self.finish(active, owner)
        self.running(short)
        self.finish(short, small)
        self.finish(head, large)

    def test_spare_places_can_be_used_again_during_the_allowance(self):
        # A real queue had 4536 MB and three places spare. A 964 MB job
        # left before any short test arrived. The first still needed 8000 MB.
        self.configure(6, 18000)
        self.replace(self.main / "free", "18000")
        burst, brief = self.submit("burst", 964)
        self.running(burst)
        active, owner = self.submit("active", 4500)
        self.running(active)
        build, builder = self.submit("build", 8000)
        self.running(build)
        head, large = self.submit("head", 8000, seconds=1200)
        self.until(lambda: "13464 of 18000" in (head / "messages").read_text())
        self.finish(burst, brief)
        too_big, _ = self.submit("big", 4800)
        first, restore = self.submit("restore", 3000, seconds=260)
        self.running(first)
        second, small = self.submit("check", 964, seconds=90)
        self.running(second)
        self.finish(first, restore)
        self.finish(second, small)
        extra, another = self.submit("extra", 573)
        last, little = self.submit("last", 572)
        self.running(extra)
        self.running(last)
        self.finish(extra, another)
        self.finish(last, little)
        tail, final = self.submit("tail", 1)
        self.running(tail)
        self.finish(tail, final)
        for tree in [head, too_big]:
            self.assertFalse((tree / "probes").exists())
        self.finish(active, owner)
        self.running(head)
        self.finish(head, large)
        self.finish(build, builder)

    def test_recovery_does_not_restart_the_wait_allowance(self):
        self.room_for_tests()
        clock = self.main / "clock"
        self.replace(clock, "1000")
        active, owner = self.submit("active", 5000)
        self.running(active)
        head, large = self.submit("head", 7000)
        self.until(lambda: "5000 of 10000" in (head / "messages").read_text())
        offline = self.main / "offline"
        offline.touch()
        short, small = self.submit("short", 40)
        self.until(lambda: "No new submission" in (short / "messages").read_text())
        offline.unlink()
        self.replace(clock, "2930")
        self.until(lambda: "waited at least 1800 s" in (short / "messages").read_text())
        self.assertEqual((short / "probes").read_text(), "seattle\n")
        self.assertFalse((short / "started").exists())
        self.finish(active, owner)
        self.running(head)
        self.running(short)
        self.finish(head, large)
        self.finish(short, small)

    def test_low_free_memory_still_requires_a_fresh_probe(self):
        self.room_for_tests()
        active, owner = self.submit("active", 5000)
        self.running(active)
        self.submit("head", 7000)
        self.replace(self.main / "free", "39")
        short, small = self.submit("short", 40, hold=True)
        self.until(lambda: (short / "probes").exists())
        self.replace(self.main / "free", "40")
        (short / "hold").unlink()
        time.sleep(1)
        self.assertFalse((short / "started").exists())
        self.assertIn("last reading was 39 MB", (short / "messages").read_text())
        self.running(short)
        self.assertEqual((short / "probes").read_text().count("seattle"), 2)
        self.finish(short, small)
        self.finish(active, owner)

    def test_limits_and_stop_are_checked_again_after_the_probe(self):
        for change, reason in [("smaller", "limits changed"), ("closed", "queue is closed"), ("stop", "stop was requested")]:
            with self.subTest(change=change):
                self.room_for_tests()
                active, owner = self.submit(change + "-active", 5000)
                self.running(active)
                head, large = self.submit(change + "-head", 7000)
                short, small = self.submit(change + "-short", 40, hold=True)
                self.until(lambda: (short / "probes").exists())
                if change == "stop":
                    (self.queue / "stop").write_text("new generation")
                elif change == "closed":
                    self.configure(0, 0)
                else:
                    self.configure(2, 9000)
                (short / "hold").unlink()
                time.sleep(0.4)
                self.assertFalse((short / "started").exists())
                self.assertIn(reason, (short / "messages").read_text())
                self.configure(2, 10000)
                self.finish(active, owner)
                self.running(head)
                self.running(short)
                self.finish(short, small)
                self.finish(head, large)

    def test_the_head_gets_a_newly_available_place_during_a_short_jobs_probe(self):
        self.room_for_tests()
        active, owner = self.submit("active", 5000)
        self.running(active)
        head, large = self.submit("head", 7000)
        short, small = self.submit("short", 40, hold=True)
        self.until(lambda: (short / "probes").exists())
        self.configure(2, 12000)
        (short / "hold").unlink()
        self.running(head)
        self.assertFalse((short / "started").exists())
        self.assertEqual((short / "probes").read_text(), "seattle\n")
        self.finish(active, owner)
        self.running(short)
        self.assertEqual((short / "probes").read_text(), "seattle\nseattle\n")
        self.finish(short, small)
        self.finish(head, large)

    def test_outage_backoff_survives_a_cancelled_head_and_a_closed_queue(self):
        self.configure(1, 200)
        clock = self.main / "clock"
        offline = self.main / "offline"
        self.replace(clock, "1000")
        offline.touch()
        a, first = self.submit("first", 100, hold=True)
        self.until(lambda: (a / "probes").exists())
        b, second = self.submit("second", 100, team="next")
        c, third = self.submit("last", 100)
        ticket = next(self.queue.glob(f"*-{second.pid}-*.job"))
        inode = ticket.stat().st_ino
        (a / "hold").unlink()
        for tree in (a, b, c):
            self.until(lambda: "No new submission is needed" in (tree / "messages").read_text())
        self.stop(first)
        self.replace(clock, "1029")
        self.until(lambda: f"next (PID {second.pid})" in (b / "messages").read_text())
        self.assertFalse((b / "probes").exists())
        (b / "hold").touch()
        self.replace(clock, "1030")
        self.until(lambda: (b / "probes").exists())
        self.configure(0, 0)
        (self.queue / "stop").write_text("stop running jobs")
        (b / "hold").unlink()
        self.until(lambda: "queue is closed" in (b / "messages").read_text())
        self.assertIn("no reply", (b / "messages").read_text())
        self.replace(clock, "1120")
        time.sleep(0.4)
        self.assertEqual((b / "probes").read_text(), "seattle\n")
        self.assertFalse((c / "probes").exists())
        offline.unlink()
        self.configure(1, 200)
        self.running(b)
        self.assertEqual(ticket.stat().st_ino, inode)
        self.assertEqual((b / "probes").read_text(), "seattle\nseattle\n")
        self.assertFalse((c / "probes").exists())
        self.finish(b, second)
        self.running(c)
        self.finish(c, third)
        self.assertFalse((self.queue / "retry").exists())
        self.assertEqual(list(self.queue.glob("*.job")), [])

    def test_bad_settings_end_an_outage_wait(self):
        def offline(host):
            self.config.write_text("{")
            raise queueing.Unavailable("lost contact")

        with self.assertRaisesRegex(ValueError, "runners.json"):
            with reserve("seattle", 100, 1, available_mb=offline):
                self.fail("invalid settings must not start a job")
        self.assertEqual(list(self.queue.glob("*.job")), [])

    def test_low_free_memory_waits_without_charging_active_jobs_twice(self):
        a, first = self.submit("active", 120)
        self.running(a)
        self.replace(self.main / "free", "59")
        b, second = self.submit("next", 60)
        self.until(lambda: (b / "probes").exists() and (b / "probes").read_text())
        time.sleep(1)
        self.assertEqual((b / "probes").read_text(), "seattle\n", "back off after a low reading")
        self.assertFalse((b / "started").exists())
        self.assertIn(f"PID {second.pid}", (b / "messages").read_text())
        self.assertIn("last reading was 59 MB", (b / "messages").read_text())
        self.replace(self.main / "free", "60")
        self.running(b)
        self.finish(b, second)
        self.finish(a, first)

    def test_recheck_after_probe_and_drain_while_running(self):
        a, first = self.submit("active", 100)
        self.running(a)
        b, second = self.submit("waiting", 70, hold=True)
        self.until(lambda: (b / "probes").exists())
        self.configure(0, 0)
        self.finish(a, first)  # An unfinished probe cannot hold up a release.
        (b / "hold").unlink()
        time.sleep(0.4)
        self.assertFalse((b / "started").exists())
        self.assertEqual((b / "probes").read_text(), "seattle\n")
        self.configure(1, 80)
        self.running(b)
        self.finish(b, second)

    def test_closed_queue_reports_at_once_and_every_ten_minutes(self):
        self.configure(0, 0)
        now = 0
        ticks = iter([599, 600, 1199, 1200, 1201])

        def advance(delay):
            nonlocal now
            now = next(ticks)
            if now == 1201:
                self.configure(1, 100)

        messages = io.StringIO()
        with patch("queueing.time") as clock, redirect_stderr(messages):
            clock.time.side_effect = lambda: now
            clock.monotonic.side_effect = lambda: now
            clock.sleep.side_effect = advance
            with reserve("seattle", 50, 1, available_mb=lambda host: 100) as host:
                self.assertEqual(host, "seattle")
        lines = messages.getvalue().splitlines()
        self.assertEqual(len(lines), 3)
        for minutes, line in zip((0, 10, 20), lines):
            self.assertIn(f"{minutes} min", line)
            self.assertIn("closed", line)
            self.assertIn(f"PID {os.getpid()}", line)

    def test_waiters_see_the_first_pending_team_and_pid(self):
        a, first = self.submit("active", 100)
        self.running(a)
        # Left when an older caller collected a dead job without knowing its label.
        (self.queue / "99-9999-10.team").write_text("old")
        b, second = self.submit("head", 150, team="team-two")
        c, third = self.submit("last", 20, seconds=1200)
        self.until(lambda: (b / "messages").read_text() and (c / "messages").read_text())
        self.assertEqual((a / "messages").read_text(), "")
        self.assertIn("100 of 200 MB reserved", (b / "messages").read_text())
        self.assertIn("1 before you", (c / "messages").read_text())
        self.assertIn(f"team-two (PID {second.pid})", (c / "messages").read_text())
        self.finish(a, first)
        self.running(b)
        self.running(c)
        self.finish(b, second)
        self.finish(c, third)
        self.assertEqual(list(self.queue.glob("*.team")), [])
        self.assertEqual(list(self.queue.glob("*.request")), [])

    def leased(self, delay):
        tree = self.worktree("lease")
        proc = self.child(tree, """
import queueing as q, time, sys
from pathlib import Path
q.RETAIN_SECONDS = float(sys.argv[1])
with q.reserve("seattle", 100, 90, identity="id", owner="owner", available_mb=lambda host: 200):
    with q.lease("id", "owner", "frozen supervisor") as job:
        Path("started").write_text("seattle")
        while not Path("finish").exists(): time.sleep(.01)
        if Path("complete").exists(): job.finished()
""", str(delay))
        self.running(tree)
        ticket, = self.queue.glob("*.job")
        claim = ticket.with_suffix(".lease")
        self.assertEqual(claim.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(claim.read_text()), ["id", "owner", "frozen supervisor"])
        return tree, proc, ticket

    def test_the_original_lock_survives_death_until_the_lease_ends(self):
        self.assertEqual(queueing.RETAIN_SECONDS, 195)
        _, caller, ticket = self.leased(1)
        inode = ticket.stat().st_ino
        tree, waiter = self.submit("waiting", 200)
        start = time.monotonic()
        self.stop(caller)
        time.sleep(0.4)
        self.assertFalse((tree / "probes").exists())
        self.assertEqual(ticket.stat().st_ino, inode)
        with ticket.open() as file, self.assertRaises(BlockingIOError):
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.running(tree)
        self.assertGreaterEqual(time.monotonic() - start, 1)
        self.finish(tree, waiter)
        self.assertFalse(list(self.queue.glob("*.lease")))
        self.assertFalse(list(self.queue.glob("*.job")))

    def test_a_confirmed_finish_releases_without_a_lease_delay(self):
        tree, caller, ticket = self.leased(195)
        (tree / "complete").touch()
        self.finish(tree, caller)
        self.assertFalse(ticket.exists())
        self.assertFalse(ticket.with_suffix(".lease").exists())

    def test_stop_reaches_an_orphan_without_disturbing_a_waiter(self):
        tree, caller, ticket = self.leased(5)
        queued, waiter = self.submit("waiting", 200)
        self.configure(0, 0)
        self.finish(tree, caller)  # lost the connection, no confirmed end
        self.assertIn("Keeping the reservation", (tree / "messages").read_text())
        waiting, = self.queue.glob(f"*-{waiter.pid}-*.job")
        inode = waiting.stat().st_ino
        calls = []

        def stop(*details):
            calls.append(details)
            with queueing._lock(self.queue):
                self.assertTrue(ticket.exists())
                self.assertTrue((self.queue / "stop").read_bytes())
            if len(calls) == 1:
                raise OSError("offline")
            return True

        with redirect_stderr(io.StringIO()) as errors, patch("queueing.time.sleep"):
            self.assertEqual(queueing.stop(stop), 0)
        self.assertIn("A disconnected job may keep running", errors.getvalue())
        self.assertEqual(calls, [("id", "owner", "frozen supervisor")] * 2)
        self.assertFalse(ticket.exists(), "a confirmed stop left the departed caller in the queue")
        self.assertFalse(ticket.with_suffix(".expiry").exists())
        self.assertEqual(waiting.stat().st_ino, inode)
        self.assertFalse((queued / "probes").exists())
        self.configure(1, 200)
        self.running(queued)
        self.finish(queued, waiter)

    def test_an_unconfirmed_stop_cannot_free_or_report_success(self):
        with reserve("seattle", 100, 60, identity="id", owner="owner", available_mb=lambda host: 200):
            with queueing.lease("id", "owner", "source") as active:
                with redirect_stderr(io.StringIO()) as errors, patch("queueing.time.monotonic", side_effect=[10, 205]):
                    self.assertEqual(queueing.stop(lambda *args: False), 125)
                self.assertIn("Could not confirm", errors.getvalue())
                self.assertTrue(list(self.queue.glob("*.lease")))
                active.finished()
        self.assertFalse(list(self.queue.glob("*.lease")))

    def test_an_expired_reservation_does_not_confirm_a_stop(self):
        self.queue.mkdir(parents=True)
        claim = self.queue / "1-555-100.lease"
        claim.write_text('["id", "owner", "supervisor"]')

        def disconnected(*details):
            claim.unlink()
            return False

        with redirect_stderr(io.StringIO()) as error:
            self.assertEqual(queueing.stop(disconnected), 125)
        self.assertIn("Could not confirm", error.getvalue())

    def test_simultaneous_stop_keeps_running_owners_and_source_separate(self):
        with ExitStack() as stack:
            for name in ("one", "two"):
                stack.enter_context(reserve("seattle", 100, 60, identity=name, owner=name + "-owner",
                                            available_mb=lambda host: 200))
                stack.enter_context(queueing.lease(name, name + "-owner", name + "-supervisor"))
            calls = []

            def stop(*details):
                calls.append(details)
                return True

            self.assertEqual(queueing.stop(stop), 0)
            self.assertEqual(len(list(self.queue.glob("*.job"))), 2, "both callers still own their places")
            self.assertEqual(sorted(calls), [("one", "one-owner", "one-supervisor"),
                                             ("two", "two-owner", "two-supervisor")])
        self.assertFalse(list(self.queue.glob("*.job")))
        self.assertFalse(list(self.queue.glob("*.lease")))

    def test_stop_between_admission_and_exchange_prevents_a_start(self):
        with reserve("seattle", 100, 60, identity="id", owner="owner", available_mb=lambda host: 200):
            self.assertEqual(queueing.stop(lambda *args: self.fail("no supervisor yet")), 0)
            with self.assertRaisesRegex(OSError, "stopped before"):
                with queueing.lease("id", "owner", "source"):
                    self.fail("started after stop")
        self.assertFalse(list(self.queue.glob("*.job")))

    def test_losing_both_local_processes_still_reserves_the_whole_lease(self):
        self.queue.mkdir(parents=True)
        ticket = self.queue / "1-123-100.job"
        ticket.write_text("running\n")
        ticket.with_suffix(".lease").write_text('["id", "owner", "source"]')
        with patch("queueing.time.time", return_value=5000) as clock:
            self.assertTrue(list(queueing._live(self.queue))[0].active)
            clock.return_value += 194
            self.assertEqual(list(queueing._live(self.queue))[0].memory, 100)
            clock.return_value += 1
            self.assertFalse(list(queueing._live(self.queue)))
        self.assertFalse(list(self.queue.glob("1-*")))

    def test_dead_owner_and_interrupted_waiter_free_their_places(self):
        self.configure(1, 100)
        a, first = self.submit("active", 100, team="first")
        self.running(a)
        b, second = self.submit("waiting", 100, team="second")
        second.terminate()
        self.assertEqual(second.wait(timeout=3), -signal.SIGTERM)
        c, third = self.submit("next", 100)
        first.kill()
        self.running(c)  # Even before the killed process has been reaped.
        self.assertFalse((b / "started").exists())
        self.finish(c, third)
        self.assertEqual(list(self.queue.glob("*.job")), [])
        self.assertEqual(list(self.queue.glob("*.team")), [])
        self.assertEqual(list(self.queue.glob("*.request")), [])

    def test_only_the_head_probes_even_with_two_free_places(self):
        a, first = self.submit("head", 100, hold=True)
        self.until(lambda: (a / "probes").exists())
        b, second = self.submit("next", 60)
        time.sleep(0.4)
        self.assertFalse((b / "probes").exists())
        (a / "hold").unlink()
        self.running(a)
        self.running(b)
        self.finish(a, first)
        self.finish(b, second)

    def test_failure_or_interrupt_releases_the_ticket(self):
        def offline(host):
            raise OSError("unavailable")

        with self.assertRaisesRegex(OSError, "unavailable"):
            with reserve("seattle", 20, 1, available_mb=offline):
                self.fail("offline host")
        with self.assertRaises(KeyboardInterrupt):
            with reserve("seattle", 20, 1, available_mb=lambda host: 100):
                raise KeyboardInterrupt
        self.assertEqual(list(self.queue.glob("*.job")), [])

    def test_only_enabled_host_can_be_probed(self):
        for host, memory, mac in [("mac", 1, False), ("seattle", 1, True), ("seattle", 201, False)]:
            with reserve(host, memory, 1, requires_mac=mac, available_mb=self.fail) as chosen:
                self.assertEqual(chosen, "mac")
        self.config.write_text('{"arroyo":{"jobs":1,"memory_mb":500}}')
        with self.assertRaises(ValueError):
            with reserve("arroyo", 20, 1, available_mb=self.fail):
                self.fail()
        for _ in range(2):
            with reserve("seattle", 1, 1, available_mb=self.fail) as chosen:
                self.assertEqual(chosen, "mac")
            self.config.unlink(missing_ok=True)

    def test_no_start_without_a_memory_reading(self):
        with self.assertRaisesRegex(ValueError, "available_mb"):
            with reserve("seattle", 1, 1):
                self.fail()
        with self.assertRaisesRegex(OSError, "memory"):
            with reserve("seattle", 1, 1, available_mb=lambda host: None):
                self.fail()

    def test_invalid_settings_never_probe(self):
        for text in ["{", "[]", '{"seattle":{"jobs":true,"memory_mb":10}}', '{"seattle":{"jobs":2,"memory_mb":0}}']:
            self.config.write_text(text)
            with self.assertRaisesRegex(ValueError, "runners.json"):
                with reserve("seattle", 20, 1, available_mb=self.fail):
                    self.fail()

    def fake_turn(self):
        tree = self.worktree("mac")
        script = tree / "fake turn.py"
        script.write_text(FAKE_TURN)
        self.config.with_name("turn.py").symlink_to(script)
        (tree / "tools").symlink_to(Path(__file__).resolve().parents[1])
        return tree

    def test_mac_resolves_helper_and_gives_each_turn_one_direct_log(self):
        tree = self.fake_turn()
        here = Path.cwd()
        self.addCleanup(os.chdir, here)
        os.chdir(tree)
        command = [sys.executable, "-c", "import sys; print(sys.argv[1]); sys.exit(7)", "two words"]
        output = io.StringIO()
        with redirect_stdout(output):
            self.assertEqual(run_mac(command, 150, 20, "sample"), 7)
            override = tree / "link.py"
            self.config.with_name("turn.py").rename(override)
            os.environ["CAULDRON_TURN"] = str(override)
            self.assertEqual(run_mac(command, 150, 20, "sample"), 7)
        paths = output.getvalue().splitlines()
        self.assertEqual(len(set(paths)), 2)
        for path in paths:
            log = Path(path).read_text()
            self.assertIn("helper\ntwo words", log)
            self.assertIn("The limit is 150 MB", log)
        tickets = [json.loads(line) for line in (tree / "tickets").read_text().splitlines()]
        self.assertEqual(tickets, [["sample", "1", "node", "tools/limit.ts", "--memory=150", "--time=20",
                                    "nice", "-n", "10", *command]] * 2)

    def test_interrupted_mac_caller_cancels_its_one_waiting_ticket(self):
        tree = self.fake_turn()
        (tree / "hold").touch()
        wait = """
from queueing import run_mac
try:
    run_mac(["echo", "never"], 80, 10, "sample")
except KeyboardInterrupt:
    pass
"""
        tickets = tree / "tickets"
        for count, sig in enumerate((signal.SIGINT, signal.SIGTERM, signal.SIGKILL), 1):
            (tree / "cancelled").unlink(missing_ok=True)
            proc = self.child(tree, wait)
            self.until(lambda: tickets.exists() and len(tickets.read_text().splitlines()) >= count)
            proc.send_signal(sig)
            proc.wait(timeout=3)
            self.until(lambda: (tree / "cancelled").exists())
            self.assertEqual(len(tickets.read_text().splitlines()), count)


if __name__ == "__main__":
    unittest.main(verbosity=2)
