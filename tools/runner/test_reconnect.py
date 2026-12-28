"""An offline peer can lose SSH at every stage of the same job."""
from contextlib import redirect_stderr
import io
import json
import subprocess
import time
import unittest
from unittest.mock import Mock, patch

import test_transport
import transport


PEER = r'''#!/usr/bin/env python3
import json, os, shlex, struct, subprocess, sys
from pathlib import Path
args = shlex.split(sys.argv[-1])
work = Path(os.environ["CAULDRON_MAIN"]) / ".work"
if args[4] == "--check-seattle":
    print("[8192, 4.5, {}]")
    sys.exit()
action = args[4]
with (work / "calls").open("a") as log:
    print(action, *args[7:9] if action in ("start", "attach") else [], file=log)
if action == "stop" and (work / "delay-stop").exists():
    import time
    time.sleep(40)
if action in ("stop", "finish"):
    sys.exit(0)
if action == "--status":
    assert os.read(0, 8192)
    sys.exit(255)
assert action in ("start", "attach")
identity, owner = args[5:7]
assert args[12] == identity and len(owner) == 32
frozen = work / "original"
if action == "start":
    assert not frozen.exists()
    frozen.write_text(json.dumps([identity, owner, *args[9:]]))
else:
    assert json.loads(frozen.read_text()) == [identity, owner, *args[9:]]
    if args[-1] == "expired":
        print("Previous job has expired", file=sys.stderr)
        sys.exit(125)

def frame(kind, payload, cut=False):
    data = struct.pack("!cI", kind, len(payload)) + payload
    sys.stdout.buffer.write(data[:-2] if cut else data)
    sys.stdout.buffer.flush()

attempt = len((work / "calls").read_text().splitlines())
pack = work / "upload"
offset = pack.stat().st_size if pack.exists() else 0
frame(b"P", str(offset).encode())
beat = struct.pack("!Q", attempt)
frame(b"H", beat)
remaining = int(args[14]) - offset
with pack.open("ab") as target:
    while remaining:
        data = os.read(0, min(8192, remaining))
        assert data
        target.write(data)
        remaining -= len(data)
        if attempt == 1:
            assert remaining
            sys.exit(255)
assert os.read(0, 8) == beat
log = b"one run\nfollowed by " + "plum 🍑".encode() + b"\n"
result = work / "results"
if attempt == 2:
    # Git rejects a single missing or repeated pack byte.
    with pack.open("rb") as source:
        subprocess.run(["git", "index-pack", "--stdin"], cwd=work.parent, stdin=source,
                       stdout=subprocess.DEVNULL, check=True)
    assert not result.exists()
    result.mkdir()
    (result / "answer.log").write_bytes(log)
    (result / "shot.png").write_bytes(bytes(range(256)))
    sender = {"__name__": "sender"}
    exec(args[17], sender)
    with (work / "spool").open("wb") as spool:
        sender["send"](result, spool, json.loads(args[18]))
        spool.write(bytes([int(args[-2])]))
spool = (work / "spool").read_bytes()
logs, files = map(int, args[7:9])
if attempt == 2:
    assert logs == files == 0
    frame(b"L", log[:-3])
    frame(b"R", spool[:90])
    frame(b"R", spool[90:], cut=True)
    sys.exit(255)
if attempt == 3:
    assert logs == len(log) - 3 and files == 90
    frame(b"L", log[logs:])
    frame(b"R", spool[files:])
else:
    assert attempt == 4 and logs == len(log) and files == len(spool)
status = int(args[-2])
frame(b"D", bytes([0 if status == 255 else status]))
sys.exit(255 if attempt == 3 else 0)
'''


class ConnectionTimers(unittest.TestCase):
    def test_reservation_covers_the_supervisor_and_cleanup(self):
        import supervisor
        self.assertEqual(transport.LEASE, supervisor.LEASE)
        self.assertEqual(transport.queueing.RETAIN_SECONDS, supervisor.LEASE + 15)
        self.assertEqual(transport.LOG_LIMIT, supervisor.LOG_LIMIT)

    def stalled(self, reply):
        # Simulate each select timeout without slowing down the test. One
        # case still has an active downlink, but its pack writer never wakes.
        now = 0
        child = Mock()
        child.stdout.fileno.return_value = 10

        def poll(readers, writers, errors, timeout):
            nonlocal now
            now += timeout
            return (readers if reply else [], [], [])

        with patch.object(transport, "time") as clock, patch.object(transport, "generation", return_value=b""), \
                patch.object(transport.select, "select", side_effect=poll), \
                patch.object(transport.os, "read", side_effect=reply), redirect_stderr(io.StringIO()) as err:
            clock.monotonic.side_effect = lambda: now
            transfer = transport.Transfer(None, io.BytesIO(b"pack"), 4, None, None, [])
            self.assertIsNone(transfer.transmit(child, b""))
        return now, err.getvalue()

    def test_pack_before_the_latest_pulse_even_with_backpressure(self):
        def pulse(number):
            return b"H\0\0\0\x08" + bytes([number]) * 8

        replies = [b"P\0\0\0\x010" + pulse(1), pulse(2), pulse(3), pulse(4), pulse(5),
                   b"L\0\0\0\x03log", b"D\0\0\0\x01\0", b""]
        child = Mock(returncode=0)
        child.poll.return_value = 0
        log = io.BytesIO()
        transfer = transport.Transfer(None, io.BytesIO(b"pack"), 4, log, io.BytesIO(), [])
        with patch.object(transport, "generation", return_value=b""), \
                patch.object(transport.select, "select", side_effect=lambda r, w, x, t: (r, w, [])), \
                patch.object(transport.os, "read", side_effect=replies), \
                patch.object(transport.os, "write", side_effect=[4, 3, BlockingIOError(), 5, 8]) as write, \
                patch.object(transport.sys, "stdout"):
            self.assertEqual(transfer.transmit(child, b""), 0)
        self.assertEqual(log.getvalue(), b"log")
        self.assertEqual([call.args[1] for call in write.call_args_list],
                         [b"pack", b"\x03"*8, b"\x03"*5, b"\x03"*5, b"\x05"*8])

    def test_a_stop_while_waiting_to_echo_cannot_start_a_command(self):
        child = Mock()
        transfer = transport.Transfer(None, io.BytesIO(b"pack"), 4, None, None, [])
        with patch.object(transport, "generation", side_effect=[b"", b"", b"stopped"]), \
                patch.object(transport.select, "select", side_effect=[([child.stdout], [], []), ([], [child.stdin], [])]), \
                patch.object(transport.os, "read", return_value=b"P\0\0\0\x014H\0\0\0\x08abcdefgh"), \
                patch.object(transport.os, "write") as write:
            with self.assertRaises(transport.Stopped):
                transfer.transmit(child, b"")
        write.assert_not_called()

    def test_absence_ends_after_three_minutes(self):
        now = 0

        def advance(seconds):
            nonlocal now
            now += seconds
            self.assertLess(now, 181)

        with patch.object(transport, "time") as clock, patch.object(transport, "generation", return_value=b""), \
                patch.object(transport, "connection"), redirect_stderr(io.StringIO()):
            clock.monotonic.side_effect = lambda: now
            clock.sleep.side_effect = advance
            launch = transport.Launch("supervisor", "id", "owner", [])
            transfer = transport.Transfer(launch, None, 4, io.BytesIO(), io.BytesIO(), [])
            with patch.object(transfer, "transmit", return_value=None):
                self.assertEqual(transfer.run(b""), 255)
        self.assertAlmostEqual(now, 180, delta=0.2)

    def test_silence_reconnects_after_fifteen_seconds(self):
        seconds, _ = self.stalled(None)
        self.assertAlmostEqual(seconds, 15, delta=0.25)

    def test_pulses_do_not_hide_a_stalled_pack(self):
        beats = [b"P\x00\x00\x00\x010"] + [b"H\x00\x00\x00\x08abcdefgh"] * 160
        seconds, error = self.stalled(beats)
        self.assertAlmostEqual(seconds, 30, delta=0.5)
        self.assertIn("Could not send the Git pack", error)


class Reconnect(unittest.TestCase):
    def setUp(self):
        self.fixture = test_transport.Transport()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.setUp()
        (self.fixture.work / 'bin/ssh').write_text(PEER)

    def test_stop_needs_a_reply_even_as_the_lease_expires(self):
        case = self.fixture
        folder = case.root / '.cache/runner/seattle'
        folder.mkdir(parents=True)
        claim = folder / '1-1-2200.lease'
        claim.write_text(json.dumps(['a' * 32, 'b' * 32, 'frozen']))
        claim.with_suffix('.job').write_text('running\n')
        (case.work / 'bin/ssh').write_text("""#!/usr/bin/env python3
import os, shlex, sys
from pathlib import Path
assert shlex.split(sys.argv[-1])[3:] == ['frozen', 'stop', 'a' * 32, 'b' * 32]
(Path(os.environ['CAULDRON_MAIN']) / '.cache/runner/seattle/1-1-2200.lease').unlink()
sys.exit(255)
""")
        result = subprocess.run([test_transport.LAUNCHER, 'seattle', 'stop'], cwd=case.root, env=case.env,
                                capture_output=True, text=True, timeout=6)
        self.assertEqual(result.returncode, 125, result.stderr)
        self.assertIn('Could not confirm', result.stderr)
        self.assertFalse(claim.exists())

    def test_lost_job_without_stop_confirmation_may_still_be_running(self):
        case = self.fixture
        delay = case.work / 'delay-stop'
        delay.touch()
        started = time.monotonic()
        _, err = case.finish(case.start(mode='expired'), 255)
        self.assertGreaterEqual(time.monotonic() - started, 12)
        job, = (case.work / 'remote').iterdir()
        folder = case.root / '.cache/runner/seattle'
        claim, = folder.glob('*.lease')
        self.assertEqual(json.loads(claim.read_text())[0], job.name)
        # A subsequent explicit stop can finish the outstanding reservation.
        delay.unlink()
        subprocess.run([test_transport.LAUNCHER, 'seattle', 'stop'], cwd=case.root, env=case.env,
                       check=True, capture_output=True, timeout=6)
        self.assertFalse(claim.exists())
        self.assertFalse((job / 'files').exists())
        for text in (err, (job / 'command.log').read_text()):
            self.assertIn('the connection to seattle was lost', text)
            self.assertIn('No result.', text)
            self.assertIn(f'did not confirm stopping job {job.name}', text)
            self.assertIn('may still run for up to three minutes', text)
            self.assertNotIn('start the job again', text)

    def reconnect(self, code):
        case = self.fixture
        out, err = case.finish(case.start(code, 'resume'), code)
        self.assertEqual(out.count('one run'), 1)
        job, = (case.work / 'remote').iterdir()
        expected = 'one run\nfollowed by plum 🍑\n'
        self.assertIn(expected, out)
        self.assertEqual((job / 'command.log').read_text(), expected)
        self.assertEqual((job / 'files/answer.log').read_text(), expected)
        self.assertEqual((job / 'files/shot.png').read_bytes(), bytes(range(256)))
        calls = (case.work / 'calls').read_text().splitlines()
        self.assertEqual([line.split()[0] for line in calls], ['start', 'attach', 'attach', 'attach', 'finish'])
        self.assertNotIn('start the job again', err)
        self.assertNotIn('Using the Mac', err)
        owner = json.loads((case.work / 'original').read_text())[1]
        self.assertNotEqual(owner, job.name)
        self.assertNotIn(owner, out + err + (job / 'manifest.json').read_text())

    def test_resume_pack_log_picture_and_status(self):
        self.reconnect(0)

    def test_resume_command_255(self):
        self.reconnect(255)

    def test_expired_job_cannot_start_again(self):
        case = self.fixture
        _, err = case.finish(case.start(mode='expired'), 255)
        self.assertIn('the connection to seattle was lost', err)
        self.assertIn('start the job again', err)
        self.assertIn('Previous job has expired', err)
        job, = (case.work / 'remote').iterdir()
        self.assertFalse((job / 'files').exists())
        actions = [line.split()[0] for line in (case.work / 'calls').read_text().splitlines()]
        self.assertEqual(actions.count('start'), 1)
        self.assertEqual(actions.count('attach'), 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
