"""Exercise Seattle admission with private file locks, a virtual clock and no connections."""
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import fcntl
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import queueing as q


FIRST = "1" * 32
SECOND = "2" * 32


class MeasuredTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        tmp = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.stack.enter_context(patch.dict(os.environ, CAULDRON_MAIN=tmp))
        self.main = Path(tmp)
        self.config = self.main / ".work/codex/runners.json"
        self.config.parent.mkdir(parents=True)
        self.configure()
        self.folder = self.main / ".cache/runner/seattle"
        self.now = 1000
        self.clock = self.stack.enter_context(patch("queueing.time"))
        self.clock.time.side_effect = self.clock.monotonic.side_effect = lambda: self.now
        self.clock.sleep.side_effect = self.advance
        self.log = self.stack.enter_context(redirect_stderr(io.StringIO()))
        self.stack.enter_context(redirect_stdout(self.log))

    def advance(self, seconds):
        self.now += seconds
        self.assertLess(self.now, 1200, self.log.getvalue()[-400:])

    def configure(self, jobs=4, total=8000):
        self.config.write_text(json.dumps({"seattle": {"jobs": jobs, "memory_mb": total}}))

    def run_request(self, probe, size=2000, seconds=60, late=False):
        def measure(host, *, identities):
            self.assertIsInstance(identities, list)
            return probe(host)

        with q.reserve("seattle", size, seconds, measured=True, late=late, available_mb=measure) as host:
            self.assertEqual(host, "seattle")

    def legacy(self, memory=4000):
        running = self.stack.enter_context(ExitStack())
        _, file = running.enter_context(q._ticket(self.folder, memory, 600, "old"))
        file.write("running\n")
        file.flush()
        return running

    def active(self, memory=4000, identity=FIRST, **options):
        # Use a real measured admission, including its start marker and current UUID.
        admission = q.reserve("seattle", memory, 500, available_mb=lambda _, *, identities: q.Reading(30000, 1, {}),
                              measured=True, identity=identity, owner="owner", **options)
        running = self.stack.enter_context(ExitStack())
        running.enter_context(admission)
        return running

    def probe_sequence(self, values, **options):
        times = []

        def probe(host):
            self.assertEqual(host, "seattle")
            self.assertLess(len(times), len(values), self.log.getvalue())
            value = values[len(times)]
            times.append(self.now)
            return value

        self.run_request(probe, **options)
        return times

    def test_both_limits_are_strict_and_recheck_without_a_probe_storm(self):
        times = self.probe_sequence([q.Reading(20000, 26, {}), q.Reading(4000, 25.99, {}),
                                     q.Reading(4001, 25.99, {})])
        self.assertEqual(times, [1000, 1005, 1010])
        self.assertIn("load is 26", self.log.getvalue())
        self.assertIn("4000 MB available", self.log.getvalue())
        self.assertIn("more than 3000 MB", self.log.getvalue())

    def test_charge_only_unused_memory(self):
        self.active()
        times = self.probe_sequence([q.Reading(4500, 4, {FIRST: 1100}), q.Reading(4501, 4, {FIRST: 1100})])
        self.assertEqual(times, [1000, 1005])
        self.assertIn("Allow 500 MB", self.log.getvalue())
        path, = self.folder.glob("*.request")
        self.assertNotIn("owner", path.read_text())

    def test_a_running_job_keeps_two_fifths_and_a_new_one_needs_half(self):
        self.active()
        # 1600 for the running job, 1000 for the new one, and more than 3000 free.
        self.assertEqual(self.probe_sequence([q.Reading(free, 1, {}) for free in (5600, 5601)]), [1000, 1005])
        self.assertIn("Allow 1600 MB", self.log.getvalue())
        self.advance(100)
        self.assertEqual(q._unused(list(q._live(self.folder)), {})[0], 1600)

    def test_a_new_job_that_is_declared_late_needs_its_full_limit(self):
        self.assertEqual(self.probe_sequence([q.Reading(free, 1, {}) for free in (5000, 5001)], late=True), [1000, 1005])

    def test_all_limits_together_stay_within_the_total(self):
        self.configure(total=6000)
        self.active()
        self.assertEqual(self.probe_sequence([q.Reading(30000, 1, {})], size=2000), [1000])
        waiting, _ = self.stack.enter_context(q._ticket(self.folder, 2001, 60, "large", measured=True))
        with q._lock(self.folder):
            host, why = q._eligible(self.main, "seattle", self.folder, waiting, 2001, measured=True,
                                    reading=q.Reading(30000, 1, {}), admit=True)
        self.assertIsNone(host)
        self.assertIn("4000 of 6000 MB reserved", why)
        self.assertIn("It needs 2001 MB", why)

    def test_a_waiting_caller_uses_the_rule_that_is_in_the_main_folder_now(self):
        self.active()
        path = self.main / "tools/runner/queueing.py"
        path.parent.mkdir(parents=True)
        source = Path(q.__file__).read_text()
        contents = ["def broken(", source.replace("RUNNING = 0.4", "RUNNING = 0.1")]
        self.assertNotEqual(contents[1], source)

        def wake(seconds):
            self.advance(seconds)
            if contents:
                path.unlink(missing_ok=True)
                path.write_text(contents.pop(0))

        self.clock.sleep.side_effect = wake
        # 400 for the running job instead of 1600.
        times = self.probe_sequence([q.Reading(4401, 1, {})] * 2)
        self.assertEqual(times[0], 1000)
        self.assertLess(times[1], 1005)
        self.assertIn("Keeping the rule from before", self.log.getvalue())

    def test_use_counts_up_to_the_share_of_its_job(self):
        self.active(4001)
        # 1600 MiB share minus 1500 already in use. Exactly 3000 free is too little.
        samples = [q.Reading(free, 1, {FIRST: 1500}) for free in (4100, 4101)]
        self.assertEqual(self.probe_sequence(samples), [1000, 1005])
        self.assertIn("Allow 100 MB", self.log.getvalue())
        active = list(q._live(self.folder))
        for used, expected in [(None, 1600), (False, 1600), (-1, 1600), (0, 1600),
                               (1, 1599), (1599, 1), (1600, 0), (2200, 0), (9000, 0)]:
            with self.subTest(used=used):
                self.assertEqual(q._unused(active, {FIRST: used})[0], expected)

    def test_late_declarations_are_individual_and_not_counted_twice(self):
        self.configure(total=32000)
        self.active(7000)
        self.active(7500, SECOND, late=True)
        self.active(2000, "3" * 32, late=True)
        used = {FIRST: 3000, SECOND: 100}
        self.assertEqual(q._unused(list(q._live(self.folder)), used)[0], 7400 + 2000)
        samples = [q.Reading(free, 1, used) for free in (13400, 13401)]
        self.assertEqual(self.probe_sequence(samples), [1000, 1005])
        self.assertIn("Allow 9400 MB", self.log.getvalue())

    def test_late_requires_measured_seattle(self):
        for host in ("mac", "arroyo", "seattle"):
            with self.subTest(host=host), self.assertRaisesRegex(ValueError, "late"):
                with q.reserve(host, 1000, 60, late=True):
                    self.fail("Unexpected start")

    def test_absent_invalid_or_unrelated_use_never_earns_credit(self):
        self.active()
        values = [None, {}, {SECOND: 4000}, {FIRST: 0}, {FIRST: -1}, {FIRST: True}, {FIRST: 3.5}, {FIRST: "4000"}]
        times = self.probe_sequence([q.Reading(5600, 1, used) for used in values] + [q.Reading(5601, 1, {})])
        self.assertEqual(times, list(range(1000, 1045, 5)))
        self.assertIn("No usage credit for 1 without fresh usage", self.log.getvalue())

    def test_excess_usage_never_cancels_another_jobs_reservation(self):
        self.active(memory=4000, identity=FIRST)
        self.active(memory=3000, identity=SECOND)
        self.configure(total=9000)
        times = self.probe_sequence([q.Reading(5200, 1, {FIRST: 9999}), q.Reading(5201, 1, {FIRST: 9999})])
        self.assertEqual(times, [1000, 1005])
        self.assertIn("Allow 1200 MB", self.log.getvalue())
        self.assertIn("No usage credit for 1 without fresh usage", self.log.getvalue())

    def test_only_active_jobs_with_known_ids_reach_the_probe(self):
        old = self.legacy(100)
        self.active(memory=2000, identity=FIRST)
        self.active(memory=3000, identity=SECOND)
        calls = []

        def probe(host, *, identities):
            calls.append(identities)
            return q.Reading(14000, 1, {FIRST: 100, SECOND: 200, "3" * 32: 7777})

        with q.reserve("seattle", 500, 60, measured=True, identity="4" * 32, owner="private", available_mb=probe):
            self.assertEqual(calls, [[FIRST, SECOND]])
        old.close()

    def test_missing_or_invalid_host_measurements_do_not_revert_to_legacy_rules(self):
        for reading in (None, 8000, q.Reading(-1, 10, {}), q.Reading(True, 1, {}), q.Reading(10000, -1, {}),
                        q.Reading(10000, float("inf"), {}), q.Reading(10000, float("nan"), {}),
                        q.Reading(10000, None, {}), q.Reading(10000, False, {})):
            with self.subTest(reading=reading), self.assertRaisesRegex(OSError, "Seattle"):
                self.run_request(lambda _: reading)
            self.assertFalse(list(self.folder.glob("*.job")))

    def test_invalid_response_does_not_become_a_retriable_stale_sample(self):
        def probe(_):
            self.advance(3)
            return q.Reading(9000, None, {})

        with self.assertRaisesRegex(OSError, "invalid Seattle"):
            self.run_request(probe)
        self.assertEqual(self.now, 1003)

    def test_older_client_starting_during_the_probe_invalidates_it_then_counts(self):
        calls = []

        def probe(_):
            with (self.folder / "probe").open() as lock, self.assertRaises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            calls.append(self.now)
            if len(calls) == 1:
                self.legacy()
                return q.Reading(30000, 0, {})
            return q.Reading(5600 if len(calls) == 2 else 5601, 1, {})

        self.run_request(probe)
        self.assertEqual(calls, [1000, 1000, 1005])
        self.assertIn("changed during the check", self.log.getvalue())
        self.assertIn("Allow 1600 MB", self.log.getvalue())

    def test_measured_admission_still_waits_for_host_startup_and_drops_stale_data(self):
        calls = []

        def probe(_):
            calls.append(self.now)
            if len(calls) == 1:
                raise q.Starting("the WSL runtime directory is accessible")
            if len(calls) == 2:
                self.advance(4)
            return q.Reading(5001, 3, {})

        self.run_request(probe)
        self.assertEqual(calls, [1000, 1005, 1014])
        self.assertIn("WSL runtime", self.log.getvalue())
        self.assertIn("sample is stale", self.log.getvalue())

    def test_lost_or_stale_samples_preserve_one_ticket(self):
        calls, inodes = [], []

        def probe(_):
            path, = self.folder.glob("*.job")
            inodes.append(path.stat().st_ino)
            calls.append(self.now)
            if len(calls) == 1:
                self.advance(3)
            if len(calls) == 2:
                raise q.Unavailable("no connection")
            return q.Reading(5001, 2, {})

        self.run_request(probe)
        self.assertEqual(calls, [1000, 1008, 1038])
        self.assertEqual(len(set(inodes)), 1)
        self.assertIn("sample is stale", self.log.getvalue())
        self.assertIn("no connection", self.log.getvalue())

    def test_repeated_stale_data_keeps_the_ticket_and_backs_off_through_a_stop(self):
        attempts = []

        def probe(_):
            path, = self.folder.glob("*.job")
            attempts.append((self.now, path.stat().st_ino))
            if len(attempts) <= 5:
                if len(attempts) == 3:
                    self.assertEqual(q.stop(self.fail), 0)
                self.advance(3)
            return q.Reading(5001, 1, {})

        self.run_request(probe)
        self.assertEqual([when for when, _ in attempts], [1000, 1008, 1021, 1044, 1087, 1150])
        self.assertEqual(len(set(inode for _, inode in attempts)), 1)
        self.assertIn("after 60 seconds", self.log.getvalue())

    def test_short_job_can_probe_during_a_stale_head_delay_but_only_pass_on_fresh_evidence(self):
        for free in [5000, 5001]:
            with self.subTest(free=free), ExitStack() as head:
                _, file = head.enter_context(q._ticket(self.folder, 4000, 900, "large", measured=True))
                path = Path(file.name).with_suffix(".request")
                request = json.loads(path.read_text())
                request.update(next_reading=self.now + 60, delay_reason="stale")
                path.write_text(json.dumps(request))
                attempts = []

                def wake(seconds):
                    self.advance(seconds)
                    self.assertEqual(free, 5001)
                    self.assertEqual(attempts, [5001])
                    head.close()

                def probe(_):
                    attempts.append(free)
                    return q.Reading(free, 0, {})

                self.clock.sleep.side_effect = wake
                self.run_request(probe)
                self.assertEqual(attempts, [5000] if free == 5000 else [5001, 5001])

    def test_stop_and_drain_reject_the_previous_reading(self):
        calls = []

        def probe(_):
            calls.append(self.now)
            if len(calls) == 1:
                q.stop(self.fail)
                self.configure(jobs=0)
            return q.Reading(5001, 0, {})

        def reopen(seconds):
            self.advance(seconds)
            self.assertEqual(calls, [1000])
            self.configure()

        self.clock.sleep.side_effect = reopen
        self.run_request(probe)
        self.assertEqual(calls, [1000, 1000.25])
        self.assertIn("queue is closed", self.log.getvalue())

    def test_fresh_memory_gives_a_fitting_head_priority_over_a_short_job(self):
        head = self.stack.enter_context(ExitStack())
        first, _ = head.enter_context(q._ticket(self.folder, 6000, 900, "build", measured=True))
        with q._lock(self.folder):
            host, why = q._eligible(self.main, "seattle", self.folder, first, 6000, measured=True,
                                    reading=q.Reading(6000, 0, {}), admit=True)
        self.assertIsNone(host, why)
        calls = []

        def probe(_):
            calls.append(self.now)
            return q.Reading(6001, 0, {})

        def release(seconds):
            self.advance(seconds)
            self.assertEqual(calls, [1000])
            head.close()

        self.clock.sleep.side_effect = release
        self.run_request(probe)
        self.assertEqual(calls, [1000, 1000.25])
        self.assertNotIn("Starting early", self.log.getvalue())

    def test_measured_short_job_uses_a_fresh_probe_and_the_same_wait_budget(self):
        first, _ = self.stack.enter_context(q._ticket(self.folder, 4000, 900, "build", measured=True))
        self.now += 931
        with q._lock(self.folder):
            host, why = q._eligible(self.main, "seattle", self.folder, first, 4000, measured=True,
                                    reading=q.Reading(5000, 0, {}), admit=True)
        self.assertIsNone(host, why)
        self.assertEqual(self.probe_sequence([q.Reading(5000, 0, {})], seconds=599), [1931])
        self.assertIn("Starting early", self.log.getvalue())
        self.now += 0.01
        second, _ = self.stack.enter_context(q._ticket(self.folder, 2000, 599, "late", measured=True))
        with q._lock(self.folder):
            host, why = q._eligible(self.main, "seattle", self.folder, second, 2000, measured=True,
                                    reading=q.Reading(5000, 0, {}), admit=True)
        self.assertIsNone(host)
        self.assertIn("1800 s allowance", why)


if __name__ == "__main__":
    unittest.main(verbosity=2)
