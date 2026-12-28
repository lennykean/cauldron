"""Arroyo admission and stop, in two temporary queues without contacting either host."""
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import queueing as q


class ArroyoTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        tmp = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.stack.enter_context(patch.dict(os.environ, CAULDRON_MAIN=tmp))
        self.main = Path(tmp)
        self.config = self.main / ".work/codex/runners.json"
        self.config.parent.mkdir(parents=True)
        self.settings = {"seattle": {"jobs": 1, "memory_mb": 8000}, "arroyo": {"jobs": 1, "memory_mb": 6000}}
        self.configure()
        self.seattle = self.main / ".cache/runner/seattle"
        self.arroyo = self.seattle.parent / "arroyo"
        self.log = self.stack.enter_context(redirect_stderr(io.StringIO()))
        self.stack.enter_context(redirect_stdout(self.log))

    def configure(self):
        self.config.write_text(json.dumps(self.settings))

    def occupy(self, folder):
        running = self.stack.enter_context(ExitStack())
        _, file = running.enter_context(q._ticket(folder, 1000, 100, "active"))
        file.write("running\n")
        file.flush()
        return running

    def test_closed_or_oversized_jobs_cannot_fall_back_or_probe(self):
        self.occupy(self.seattle)
        self.settings["arroyo"]["memory_mb"] = 9000
        self.configure()
        for memory, seconds, mac, reason in [
                (6001, 1, False, "6000 MB"), (1, 901, False, "900 second"), (1, 1, True, "Mac-only")]:
            with self.subTest(memory=memory, seconds=seconds, mac=mac), self.assertRaisesRegex(ValueError, reason):
                with q.reserve("arroyo", memory, seconds, requires_mac=mac, available_mb=self.fail):
                    self.fail()
        for jobs, memory, reason in [(1, 49, "49 MB"), (0, 6000, "closed"), (0, 0, "closed")]:
            self.settings["arroyo"] = dict(jobs=jobs, memory_mb=memory)
            self.configure()
            with self.subTest(jobs=jobs, memory=memory), self.assertRaisesRegex(ValueError, reason):
                with q.reserve("arroyo", 50, 1, available_mb=self.fail):
                    self.fail()

    def test_seattle_needs_occupied_places_or_a_recent_connection_failure(self):
        self.occupy(self.seattle)
        for jobs, reason in [(2, "open place"), (0, "closed"), (None, "without Seattle limits")]:
            if jobs is None:
                del self.settings["seattle"]
            else:
                # No room under the promised total, but one place can still be open.
                self.settings["seattle"] = dict(jobs=jobs, memory_mb=1000)
            self.configure()
            with self.subTest(jobs=jobs), self.assertRaisesRegex(ValueError, reason):
                with q.reserve("arroyo", 50, 1, available_mb=self.fail):
                    self.fail()

    def test_expired_outage_or_a_released_place_invalidates_the_reading(self):
        for outage in [False, True]:
            with self.subTest(outage=outage):
                if outage:
                    q._save(self.seattle / "retry", q.time.time() + 30)
                else:
                    busy = self.occupy(self.seattle)

                def probe(host):
                    self.assertEqual(host, "arroyo")
                    if outage:
                        q._save(self.seattle / "retry", q.time.time() - 1)
                    else:
                        busy.close()
                    return 6000

                with self.assertRaisesRegex(ValueError, "open place"):
                    with q.reserve("arroyo", 6000, 900, available_mb=probe):
                        self.fail()
                self.assertEqual(list(self.arroyo.glob("*.job")), [])

    def test_one_slot_and_drain_still_hold_after_the_probe(self):
        self.occupy(self.seattle)
        active = self.occupy(self.arroyo)
        self.settings["arroyo"]["jobs"] = 3
        self.configure()
        events = []

        def wake(_):
            if not events:
                events.append("release")
                active.close()
            elif events == ["release", "probe"]:
                events.append("open")
                self.settings["arroyo"]["jobs"] = 1
                self.configure()
            else:
                self.fail(events)

        def probe(host):
            events.append("probe")
            if events == ["release", "probe"]:
                self.settings["arroyo"]["jobs"] = 0
                self.configure()
            return 6000

        with patch("queueing.time.sleep", side_effect=wake):
            with q.reserve("arroyo", 6000, 900, available_mb=probe) as host:
                self.assertEqual(host, "arroyo")
        self.assertEqual(events, ["release", "probe", "open", "probe"])
        self.assertIn("single place", self.log.getvalue())
        self.assertIn("queue is closed", self.log.getvalue())

    def test_busy_and_lost_checks_retry_on_the_same_ticket(self):
        self.occupy(self.seattle)
        attempts = []
        now = 1000

        def advance(seconds):
            nonlocal now
            now += seconds
            self.assertLess(now, 1160)

        def probe(host):
            self.assertEqual(host, "arroyo")
            path, = self.arroyo.glob("*.job")
            attempts.append((now, path.stat().st_ino))
            if len(attempts) == 1:
                raise q.Busy("The host has other work")
            if len(attempts) == 2:
                raise q.Unavailable("No reply")
            return 2499 if len(attempts) == 3 else 3000

        with patch("queueing.time") as clock:
            clock.time.side_effect = clock.monotonic.side_effect = lambda: now
            clock.sleep.side_effect = advance
            with q.reserve("arroyo", 2500, 500, available_mb=probe) as host:
                self.assertEqual(host, "arroyo")
        self.assertEqual([when for when, _ in attempts], [1000, 1060, 1090, 1150])
        self.assertEqual(len({inode for _, inode in attempts}), 1)
        self.assertEqual(self.log.getvalue().count("The host has other work"), 1)
        self.assertIn("No reply", self.log.getvalue())
        self.assertIn("2499 MB", self.log.getvalue())

    def clock(self):
        self.now = 1000
        clock = self.stack.enter_context(patch("queueing.time"))
        clock.time.side_effect = clock.monotonic.side_effect = lambda: self.now
        clock.sleep.side_effect = self.advance
        return clock

    def advance(self, seconds):
        self.now += seconds
        self.assertLess(self.now, 1200)

    def test_cancelled_first_caller_does_not_shorten_a_busy_pause(self):
        self.occupy(self.seattle)
        clock = self.clock()
        clock.sleep.side_effect = KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt), q.reserve(
                "arroyo", 50, 10, available_mb=lambda _: 49):
            self.fail()
        clock.sleep.side_effect = self.advance
        with q.reserve("arroyo", 50, 10, available_mb=lambda _: 50):
            self.assertEqual(self.now, 1060)

    def test_startup_grace_is_shared_even_after_cancellation_and_expires_explicitly(self):
        self.occupy(self.seattle)
        clock = self.clock()
        attempts = []

        def pending(host):
            attempts.append(self.now)
            raise q.Starting("Windows interop is still registered")

        clock.sleep.side_effect = KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt), q.reserve("arroyo", 50, 1, available_mb=pending):
            self.fail()
        self.advance(40)
        clock.sleep.side_effect = self.advance
        with self.assertRaisesRegex(OSError, "120 seconds.*Windows interop"), q.reserve(
                "arroyo", 50, 1, available_mb=pending):
            self.fail()
        self.assertEqual(self.now, 1120)
        self.assertEqual(attempts, [1000, *range(1040, 1121, 5)])
        with self.assertRaisesRegex(OSError, "Windows interop"), q.reserve(
                "arroyo", 50, 1, available_mb=self.fail):
            self.fail()
        self.advance(5)
        with q.reserve("arroyo", 50, 1, available_mb=lambda _: 100):
            self.assertFalse((self.arroyo / "deferred").exists())

    def test_seattle_keeps_the_ticket_when_time_steps_back_between_checks(self):
        self.regression(during=False)

    def test_seattle_keeps_the_ticket_when_time_steps_back_during_a_check(self):
        self.regression(during=True)

    def regression(self, during):
        clock = self.clock()
        self.now = 1000
        attempts = []

        def probe(host):
            path, = self.seattle.glob("*.job")
            attempts.append((self.now, path.stat().st_ino))
            if len(attempts) > 1:
                return 200
            if during:
                self.now = 995
            raise q.Starting("Windows interop is still registered")

        def step_back(_):
            self.assertFalse(during)
            self.assertEqual(self.now, 1000)
            self.now = 995

        clock.sleep.side_effect = step_back
        with q.reserve("seattle", 200, 10, available_mb=probe):
            self.assertEqual([when for when, _ in attempts], [1000, 995])
            self.assertEqual(len({inode for _, inode in attempts}), 1)
            self.assertIn("Clock moved back", self.log.getvalue())

    def test_approved_spare_never_probes_early_after_a_clock_regression(self):
        self.occupy(self.seattle)
        clock = self.clock()
        clock.sleep.side_effect = KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt), q.reserve("arroyo", 50, 10, available_mb=lambda _: 49):
            self.fail()
        self.now -= 1
        with self.assertRaisesRegex(OSError, "Clock moved back"), q.reserve(
                "arroyo", 50, 10, available_mb=self.fail):
            self.fail()

    def test_abandoned_startup_is_fresh_after_121_seconds_without_a_check(self):
        clock = self.clock()
        calls = []

        def probe(host):
            calls.append(self.now)
            if len(calls) < 3:
                raise q.Starting("the WSL runtime directory is accessible")
            return 100

        clock.sleep.side_effect = KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt), q.reserve("seattle", 50, 10, available_mb=probe):
            self.fail()
        self.advance(121)
        clock.sleep.side_effect = self.advance
        with q.reserve("seattle", 50, 10, available_mb=probe):
            self.assertEqual(calls, [1000, 1121, 1126])
            self.assertIn("previous startup check", self.log.getvalue())

    def test_ongoing_checks_through_a_long_outage_cannot_buy_a_second_grace(self):
        self.clock()
        calls = []

        def probe(host):
            calls.append(self.now)
            if 1000 < self.now < 1125:
                raise q.Unavailable("No connection")
            raise q.Starting("Windows interop is still registered")

        with self.assertRaisesRegex(OSError, "120 seconds.*Windows interop"), q.reserve(
                "seattle", 50, 10, available_mb=probe):
            self.fail()
        self.assertEqual(calls, [1000, 1005, 1035, 1065, 1095, 1125])

    def test_unavailable_does_not_reset_an_open_startup_grace(self):
        self.clock()
        attempts = []

        def pending(host):
            attempts.append(self.now)
            if self.now == 1005:
                raise q.Unavailable("No connection")
            raise q.Starting("the WSL runtime directory is accessible")

        with self.assertRaisesRegex(OSError, "120 seconds.*WSL runtime"), q.reserve(
                "seattle", 50, 1, available_mb=pending):
            self.fail()
        self.assertEqual(self.now, 1120)
        self.assertEqual(attempts[:3], [1000, 1005, 1035])
        self.assertIn("No connection", self.log.getvalue())
        self.assertIn("keeping your place", self.log.getvalue())

    def test_startup_recovery_rechecks_after_stop_then_uses_normal_seattle_cadence(self):
        self.clock()
        attempts = []

        def probe(host):
            path, = self.seattle.glob("*.job")
            attempts.append((self.now, path.stat().st_ino))
            if self.now == 1000:
                self.assertEqual(q.stop(self.fail), 0)
                raise q.Starting("the WSL runtime directory is accessible")
            return 49 if self.now == 1005 else 50

        with q.reserve("seattle", 50, 1, available_mb=probe):
            self.assertFalse((self.seattle / "deferred").exists())
        self.assertEqual([when for when, _ in attempts], [1000, 1005, 1010])
        self.assertEqual(len(set(inode for _, inode in attempts)), 1)

    def test_one_hosts_stop_keeps_the_other_hosts_lease_and_generation(self):
        calls = []

        def stop(identity, owner, source):
            calls.append((identity, owner, source))
            return True

        with q.reserve("seattle", 100, 10, available_mb=lambda _: 1000, identity="s", owner="so"):
            with q.lease("s", "so", "s-source") as outer:
                with q.reserve("arroyo", 100, 10, available_mb=lambda _: 1000, identity="a", owner="ao"):
                    with q.lease("a", "ao", "a-source") as inner:
                        self.assertEqual(q.stop(stop, host="arroyo"), 0)
                        self.assertEqual(calls, [("a", "ao", "a-source")])
                        self.assertEqual(q._generation(self.seattle), b"")
                        self.assertIn("active Arroyo jobs", self.log.getvalue())
                        inner.finished()
                self.assertEqual(q.stop(stop), 0)
                self.assertEqual(calls[-1], ("s", "so", "s-source"))
                outer.finished()
        for folder in [self.seattle, self.arroyo]:
            self.assertFalse(list(folder.glob("*.job")))

    def test_stop_during_a_check_requires_a_fresh_check_and_blocks_a_late_start(self):
        self.occupy(self.seattle)
        attempts = []

        def probe(host):
            attempts.append(host)
            if len(attempts) == 1:
                self.assertEqual(q.stop(self.fail, host="arroyo"), 0)
            return 3000

        with q.reserve("arroyo", 60, 1, available_mb=probe, identity="id", owner="owner"):
            self.assertEqual(attempts, ["arroyo", "arroyo"])
            self.assertEqual(q.stop(self.fail, host="arroyo"), 0)
            with self.assertRaisesRegex(OSError, "Arroyo was stopped"):
                with q.lease("id", "owner", "source"):
                    self.fail()


if __name__ == "__main__":
    unittest.main(verbosity=2)
