"""Real launch preflights against the temporary Seattle peer from test_transport."""
from contextlib import redirect_stderr
import io
import json
import os
from pathlib import Path
import time
import unittest
from unittest.mock import patch

import queueing
import test_transport
import transport


class ReadingTests(unittest.TestCase):
    def setUp(self):
        case = self.case = test_transport.Transport()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.proc = case.home / "proc"
        self.usage = case.server / ".work/usage"
        self.usage.mkdir(parents=True)
        self.memory = self.proc / "meminfo"
        self.load = self.proc / "loadavg"
        self.load.write_text("25.99 35.01 12.65 1/99 157\n")
        self.memory.write_text(f"MemAvailable:    {6700 * 1024 + 1023} kB\n")
        for context in (patch.dict(os.environ, case.env), patch.object(transport, "MAIN", case.root)):
            context.start()
            self.addCleanup(context.stop)

    def test_only_fresh_reports_from_guard_are_counted(self):
        now = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
        for i, row in enumerate([f"{now} 854\n", f"{now - 3_000_000_000} 355\n", f"{now} 0\n",
                                 f"{now} -14\n", "invalid\n", f"{now + 60_000_000_000} 10\n",
                                 f"{now} 600", f"{now} 550\nwrong\n"]):
            (self.usage / f"{i:032x}").write_text(row)
        valid = self.usage / ("0" * 32)
        (self.usage / ("b" * 32)).symlink_to(valid)
        os.mkfifo(self.usage / ("c" * 32))
        (self.usage / "temporary.tmp").write_bytes(valid.read_bytes())
        names = [path.name for path in self.usage.iterdir()]
        (self.usage / ("d" * 32)).write_bytes(valid.read_bytes())  # A dead guard left this job behind.
        self.assertEqual(transport.available_mb("seattle", identities=names),
                         queueing.Reading(6700, 25.99, {valid.name: 854}))
        moved = self.usage.with_name("old")
        self.usage.rename(moved)
        self.assertEqual(transport.available_mb("seattle", identities=names), queueing.Reading(6700, 25.99, {}))
        self.usage.symlink_to(moved)
        self.assertEqual(transport.available_mb("seattle", identities=names), queueing.Reading(6700, 25.99, {}))

    def test_age_includes_travel_back_to_caller(self):
        name = "2" * 32
        wire = json.dumps([7000, 1.5, {name: [2_500_000_000, 1260]}])
        self.assertEqual(transport.seattle_reading(wire, 499_999_999, [name]).used_mb, {name: 1260})
        self.assertEqual(transport.seattle_reading(wire, 499_999_999, []).used_mb, {})
        self.assertEqual(transport.seattle_reading(wire, 500_000_000, [name]).used_mb, {})
        for invalid in ["5000", "[7000,true,{}]", "[-1,12,{}]", "[7000,NaN,{}]", "[7000,1e999,{}]"]:
            with self.subTest(invalid=invalid), self.assertRaises(OSError):
                transport.seattle_reading(invalid, 1, [name])

    def test_invalid_host_data_never_starts_a_job(self):
        for path, value, field in ((self.load, "NaN 1 1", "one-minute load"),
                                   (self.load, "", "one-minute load"),
                                   (self.memory, "MemAvailable: 14900 MB", "MemAvailable"),
                                   (self.memory, None, "meminfo")):
            original = path.read_text()
            if value is None:
                path.unlink()
            else:
                path.write_text(value)
            try:
                with self.subTest(field=field, value=value):
                    _, err = self.case.finish(self.case.start(), 125)
                    self.assertIn("Seattle reading failed:", err)
                    self.assertIn(field, err)
                    self.assertNotIn("Using the Mac", err)
            finally:
                path.write_text(original)
        self.assertFalse((self.case.work / "remote").exists())

    def test_late_option_only_applies_to_seattle(self):
        case = self.case
        original = case.base
        for host, flags in [("mac", []), ("seattle", ["--requires-mac"]), ("arroyo", ["--small-job"])]:
            with self.subTest(host=host):
                case.base = [original[0], host, *original[2:], *flags, "--late"]
                _, err = case.finish(case.start(), 2)
                self.assertIn("--late applies only to Seattle", err)
        self.assertFalse((case.work / "connections").exists())

    def test_only_a_declared_late_job_keeps_its_whole_limit(self):
        case = self.case
        self.memory.write_text("MemAvailable: 16384000 kB\n")
        (case.work / "codex/runners.json").write_text('{"seattle":{"jobs":2,"memory_mb":16000}}')
        original = case.base[:-1]
        for memory, explicit in [(2200, True), (7000, False)]:
            with self.subTest(memory=memory):
                case.base = [*original, f"--memory={memory}"]
                if explicit:
                    case.base.append("--late")
                # Observe the real request while the guard owns the job.
                guard = f"""
import json, sys
from pathlib import Path
folder = Path.home().parents[1] / ".cache/runner/seattle"
request, = folder.glob("*.request")
assert json.loads(request.read_text()).get("late", False) is {explicit}
if {explicit}:
    assert sys.argv.pop(1) == "--late"
"""
                (case.work / "guard").write_text(guard + test_transport.GUARD.replace(
                    "--memory=2200", f"--memory={memory}"))
                out, _ = case.finish(case.start(status=7), 7)
                self.assertEqual(out.count("one run " + case.literal), 1)

    def test_rechecks_high_load_and_reserves_unused_memory(self):
        name = "3" * 32
        now = 1000
        folder = self.case.root / ".cache/runner/seattle"
        notices = io.StringIO()
        self.load.write_text("26.00 9.20 8.83 1/15 250\n")
        (self.case.work / "codex/runners.json").write_text('{"seattle":{"jobs":2,"memory_mb":16000}}')

        def advance(_):
            nonlocal now
            self.assertLess(now, 1010)
            if now == 1000:
                self.load.write_text("25.99 9.20 8.83 1/15 250\n")
            else:
                # With 6700 MiB free, half of a 2200 MiB request must leave more
                # than 3000 MiB after reserving the unused share of 6500 MiB.
                stamp = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
                (self.usage / name).write_text(f"{stamp} 1\n")
            now += 5

        with queueing._ticket(folder, 6500, 150, "other") as (_, active), \
                patch.object(queueing, "time") as clock, redirect_stderr(notices), \
                patch.object(transport, "exchange", return_value=7) as send:
            active.write("running\n")
            active.flush()
            details = Path(active.name).with_suffix(".request")
            saved = json.loads(details.read_text())
            saved.update(identity=name)
            details.write_text(json.dumps(saved))
            clock.monotonic.side_effect = clock.time.side_effect = lambda: now
            clock.sleep.side_effect = advance
            self.assertEqual(transport.main([*self.case.base[1:], "--", "task"]), 7)
            send.assert_called_once()
        self.assertEqual(now, 1010)
        self.assertIn("one-minute load", notices.getvalue())
        self.assertIn("2600 MB", notices.getvalue())
        self.assertEqual((self.case.work / "connections").read_text().count("--check-seattle"), 3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
