"""Send the current worktree to a selected runner. The Mac queue handles Mac-only work."""
import argparse
from contextlib import contextmanager
from functools import partial
import json
import math
import os
from pathlib import Path
import re
import select
import shlex
import signal
import struct
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple
import uuid

import queueing
import results
from queueing import Unavailable
from receive import small_job
from snapshot import snapshot

HERE = Path(__file__).resolve().parent
MAIN = Path(os.environ["CAULDRON_MAIN"])
RUNNERS = ("seattle", "arroyo")


def ssh(host, command):
    # No connection sharing. On these hosts a second session repeats the first command.
    config = MAIN / ".work/codex/ssh_config"
    if host not in RUNNERS:
        raise ValueError("Expected a runner name")
    if not config.is_file() or not os.access(config, os.R_OK):
        raise OSError(f"Cannot read the local SSH configuration for {host}")
    if host == "arroyo":
        # Include the probe, supervisor, pack handling and cleanup.
        python, flag, inline, *args = shlex.split(command)
        if (python, flag, inline) != ("python3", "-B", "-c"):
            raise ValueError("Expected a Python runner command")
        command = shlex.join(["/usr/bin/nice", "-n", "19", "/usr/bin/ionice", "-c", "3",
                              "/usr/bin/python3", "-IBS", "-c", *args])
    return ["ssh", "-F", str(config), host, command]


def storage_script(host):
    return f"HOST = {host!r}\n" + (HERE / "storage.py").read_text() + "\n"


def seattle_reading(output, elapsed, identities):
    try:
        free, load, reports = json.loads(output)
        valid = (type(free) is int and free >= 0 and type(load) in (int, float)
                 and math.isfinite(load) and load >= 0 and isinstance(reports, dict))
    except (TypeError, ValueError, OverflowError):
        valid = False
    if not valid:
        raise OSError("No memory reading or one-minute load from seattle")
    # Both clocks are monotonic, but their epochs differ. Add the entire
    # round trip to each age as a conservative upper bound.
    used = {}
    for job, reading in reports.items():
        if job not in identities or not isinstance(reading, list) or len(reading) != 2:
            continue
        age, mb = reading
        if (type(mb) is int and mb > 0 and type(age) is int and age >= 0
                and 0 <= elapsed and age + elapsed < 3_000_000_000):
            used[job] = mb
    return queueing.Reading(free, load, used)


def seattle_probe(storage):
    return storage + (HERE / "reading.py").read_text() + "\nreport(SYSTEM)\n"


def available_mb(host, *, guard=None, report=None, identities=()):
    if host == "arroyo":
        if not guard or report is None:
            raise ValueError("Arroyo requires a load monitor")
        report.pop("quiet_stamp", None)
    source = guard or seattle_probe(storage_script(host))
    command = shlex.join(["python3", "-B", "-c", source, f"--check-{host}", *identities])
    # The spare observes three distinct quiet samples for up to 45 seconds.
    timeout = 65 if host == "arroyo" else 12
    started = time.monotonic_ns()
    try:
        probe = subprocess.run(ssh(host, command), stdin=subprocess.DEVNULL, capture_output=True,
                               timeout=timeout, text=True)
    except subprocess.TimeoutExpired:
        raise Unavailable(f"The connection timed out after {timeout} seconds") from None
    if probe.returncode == 255:
        raise Unavailable("SSH failed with status 255")
    if probe.returncode:
        reason = probe.stderr.strip().splitlines()
        if probe.returncode == 123 and reason and reason[-1] in (
                "Windows interop is still registered", "the WSL runtime directory is not private"):
            raise queueing.Starting(reason[-1])
        if host == "arroyo" and probe.returncode == 126:
            raise queueing.Busy(reason[-1] if reason and reason[-1].startswith("Arroyo unavailable:")
                                else "Arroyo refused the load check")
        if reason and reason[-1].startswith(f"{host.capitalize()} storage check failed:"):
            raise OSError(reason[-1])
        if host == "seattle":
            if probe.returncode == 125 and reason and reason[-1].startswith("Seattle reading failed:"):
                raise OSError(reason[-1])
            raise OSError(f"No memory reading or one-minute load from seattle. The check exited with status {probe.returncode}")
        raise OSError(f"No memory reading from {host}. The check exited with status {probe.returncode}")
    if host == "arroyo":
        reading = re.fullmatch(r"([0-9]{1,4}) ([1-9][0-9]{0,11})\n?", probe.stdout)
        if not reading or int(reading[1]) > 6000:
            raise OSError("Expected free MB and the time of the third quiet reading from Arroyo")
        report["quiet_stamp"] = int(reading[2])
        return int(reading[1])
    return seattle_reading(probe.stdout, time.monotonic_ns() - started, identities)


def generation(host):
    try:
        return (MAIN / ".cache/runner" / host / "stop").read_bytes()
    except FileNotFoundError:
        return b""


class Stopped(Exception):
    """A local stop takes priority even if SSH reports a disconnection."""


def check_running(host, ticket):
    if ticket != generation(host):
        raise Stopped()


def control(host, action, identity, owner, supervisor):
    command = shlex.join(["python3", "-B", "-c", supervisor, action, identity, owner])
    try:
        reply = subprocess.run(ssh(host, command), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=12)
        return not reply.returncode
    except (OSError, subprocess.TimeoutExpired):
        return False


@contextmanager
def connection(host, command):
    with subprocess.Popen(ssh(host, command), stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        try:
            os.set_blocking(child.stdin.fileno(), False)
            yield child
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.kill()


HEADER = struct.Struct("!cI")
LEASE = 180
SILENCE = 15
UPLOAD_STALL = 30
LOG_LIMIT = 100_000_000


def frames(buffer, data):
    # A short final frame is discarded with its connection. We acknowledge
    # only the bytes committed to the two files, not bytes read from SSH.
    buffer.extend(data)
    while len(buffer) >= HEADER.size:
        kind, size = HEADER.unpack_from(buffer)
        if size > 65536:
            raise ValueError("Oversized runner frame")
        end = HEADER.size + size
        if len(buffer) < end:
            break
        yield kind, buffer[HEADER.size:end]
        del buffer[:end]


class Launch(NamedTuple):
    supervisor: str
    identity: str
    owner: str
    args: list


class Transfer:
    def __init__(self, launch, pack, size, log, spool, paths, host="seattle"):
        self.launch = launch
        self.host = host
        self.name = host.capitalize()
        self.pack, self.size = pack, size
        self.log, self.spool = log, spool
        # One 12-byte header per file, an empty end marker and the command status.
        self.limit = results.TOTAL_LIMIT + (len(paths) + 1) * 12 + 1
        self.action = "start"
        self.expires = time.monotonic() + LEASE

    def command(self):
        return shlex.join(["python3", "-B", "-c", self.launch.supervisor, self.action,
                           self.launch.identity, self.launch.owner, str(self.log.tell()),
                           str(self.spool.tell()), *self.launch.args])

    def record(self, kind, data):
        if kind == b"L":
            if self.log.tell() + len(data) > LOG_LIMIT:
                raise ValueError(f"{self.name} log exceeded the size limit")
            self.log.write(data)
            self.log.flush()
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        elif kind == b"R":
            if self.spool.tell() + len(data) > self.limit:
                raise ValueError(f"{self.name} results exceeded the size limit")
            self.spool.write(data)
        else:
            raise ValueError(f"Unexpected frame from {self.name}")

    def complete(self, child, ticket, deadline, status):
        # A complete result and status are still tentative until SSH exits.
        while child.poll() is None and time.monotonic() < min(deadline, self.expires):
            check_running(self.host, ticket)
            time.sleep(0.05)
        if child.returncode == 125:
            if self.action == "start":
                raise OSError(f"{self.name} could not start the supervisor")
            return 255  # An explicit refusal to reattach (for example, lease expiry).
        if child.returncode is None or child.returncode == 255 or child.returncode < 0:
            return None  # Retry, even if we already saw the status.
        if child.returncode:
            raise OSError(f"{self.name} supervisor exited with status {child.returncode}")
        return status

    def transmit(self, child, ticket):
        # P always precedes the first byte we send, including on a retry.
        # From then on a missing supervisor must never start this job again.
        pending = status = None
        uploaded = time.monotonic()
        pulse = partial = b""
        buffer = bytearray()
        deadline = time.monotonic() + SILENCE
        writing = True
        while time.monotonic() < min(deadline, self.expires):
            check_running(self.host, ticket)
            if pending and time.monotonic() - uploaded > UPLOAD_STALL:
                print("Could not send the Git pack for 30 seconds.", file=sys.stderr)
                return None
            ready = pending or partial or pulse
            writers = [child.stdin] if writing and ready and status is None else []
            readers, writers, _ = select.select([child.stdout], writers, [], 0.2)
            if time.monotonic() >= min(deadline, self.expires):
                return None
            if readers:
                data = os.read(child.stdout.fileno(), 65536)
                if not data:
                    return self.complete(child, ticket, deadline, None if buffer else status)
                for kind, part in frames(buffer, data):
                    if status is not None:
                        raise ValueError(f"Extra {self.name} frame after the job status")
                    if pending is None:
                        if kind != b"P" or len(part) > 20 or not part.isdigit() or int(part) > self.size:
                            raise ValueError(f"Expected a valid {self.name} pack offset")
                        self.action = "attach"
                        uploaded = time.monotonic()
                        self.pack.seek(int(part))
                        pending = self.pack.read(65536)
                    elif kind == b"H" and len(part) == 8:
                        # Echo the latest runner timestamp only after the pack.
                        # A delayed reply cannot prolong the lease from its arrival.
                        pulse = part
                    elif kind == b"D" and len(part) == 1:
                        status = part[0]
                    else:
                        self.record(kind, part)
                    deadline = time.monotonic() + SILENCE
                    self.expires = time.monotonic() + LEASE
            if writers and status is None:
                check_running(self.host, ticket)
                try:
                    count = os.write(child.stdin.fileno(), pending or partial or pulse)
                except BlockingIOError:
                    continue
                except BrokenPipeError:
                    writing = False
                    continue
                if pending:
                    uploaded = time.monotonic()
                    pending = pending[count:] or self.pack.read(65536)
                elif partial:
                    partial = partial[count:]
                else:
                    partial, pulse = pulse[count:], b""
        return None

    def run(self, ticket):
        delay = 0.5
        notice = 0
        while time.monotonic() < self.expires:
            check_running(self.host, ticket)
            with connection(self.host, self.command()) as child:
                status = self.transmit(child, ticket)
            check_running(self.host, ticket)
            if status is not None:
                return status
            if time.monotonic() >= notice:
                print(f"Reconnecting to {self.name} job {self.launch.identity} at {self.log.tell()} log bytes "
                      f"and {self.spool.tell()} result bytes. No need to resubmit.", file=sys.stderr, flush=True)
                notice = time.monotonic() + 30
            resume = min(time.monotonic() + delay, self.expires)
            while time.monotonic() < resume:
                check_running(self.host, ticket)
                time.sleep(0.1)
            delay = min(5, delay * 2)
        return 255


def collect(stream, root, paths):
    stream.seek(0)
    results.receive(root, stream, paths)
    status = stream.read(2)
    if len(status) != 1:
        raise ValueError("Expected one job status after the results")
    return status[0]


def prepare(pack, options, command, identity, guard, storage):
    # Bind the worktree and launcher files to this submission, even when a
    # caller edits the worktree or another launcher lands during the wait.
    report = snapshot(pack, options.include, options.without)
    report.update(host=options.host, memory_mb=options.memory, seconds=options.time, bytes=pack.tell())
    pack.seek(0)
    supervisor = storage + (HERE / "supervisor.py").read_text()
    receiver = (storage if options.host == "seattle" else "") + (HERE / "receive.py").read_text()
    args = [receiver, "--status", guard, identity, report["commit"], str(report["bytes"]),
            str(options.memory), str(options.time),
            (HERE / "results.py").read_text(), json.dumps(options.result), *command]
    print(f"Prepared {options.host.capitalize()} snapshot {report['commit']} from {report['source']} "
          f"({report['bytes']} bytes). Later edits will not be sent.", file=sys.stderr, flush=True)
    return report, Launch(supervisor, identity, uuid.uuid4().hex, args)


def exchange(root, options, source, report, launch):
    host = options.host
    name = host.capitalize()
    ticket = generation(host)
    root.mkdir(mode=0o700, parents=True)
    print(f"{name} job {root.name}, logs and results in {root}", flush=True)
    (root / "manifest.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"Sending one Git pack ({report['bytes']} bytes), {report['source']} as {report['commit']}", flush=True)
    log = root / "command.log"

    def invalid(message):
        print(message, file=sys.stderr)
        try:
            with log.open("a") as output:
                print("\n" + message, file=output)
        except OSError as error:
            print(f"Could not record the failure in {log}: {error}", file=sys.stderr)

    supervisor, identity, owner, _ = launch
    with tempfile.TemporaryFile(dir=root) as spool, queueing.lease(identity, owner, supervisor) as lease:
        terminal = lost = False
        try:
            with log.open("xb") as output:
                transfer = Transfer(launch, source, report["bytes"], output, spool, options.result, host)
                status = transfer.run(ticket)
            if status == 255:
                lost = True
                message = f"the connection to {host} was lost\nNo result."
                if spool.tell():
                    message += ("\nA slow download can delay heartbeat replies past 15 seconds. "
                                "With 2 MB queued, that can happen below about 140 KB/s.")
                invalid(message)
                return 255
            # A complete D and SSH success confirm the receiver stopped. The
            # inner result stream and command exit still need validation.
            terminal = True
            lease.finished()
            with tempfile.TemporaryDirectory(dir=root, prefix=".incomplete-") as directory:
                pending = Path(directory)
                try:
                    code = collect(spool, pending, options.result)
                    if status != (0 if code == 255 else code):
                        raise ValueError(f"Job status {code} does not match the transport exit")
                    check_running(host, ticket)
                    pending.rename(root / "files")
                    return code
                except (EOFError, OSError, ValueError) as error:
                    invalid(f"Incomplete results from {name} ({status}): {error}. No result.")
                    return status or 125
        except Stopped:
            invalid(f"Stopping {name} job. No result.")
            return 125
        except KeyboardInterrupt:
            invalid(f"{name} job cancelled. No result.")
            raise
        except (OSError, ValueError) as error:
            invalid(f"{name} job interrupted ({error}). No result.")
            raise
        finally:
            if terminal:
                if not control(host, "finish", identity, owner, supervisor):
                    print(f"{name} did not confirm result cleanup. The job lease will expire.", file=sys.stderr)
            elif control(host, "stop", identity, owner, supervisor):
                lease.finished()
                if lost:
                    invalid("start the job again")
            else:
                invalid(f"{name} did not confirm stopping job {identity}. "
                        "It may still run for up to three minutes. Wait before retrying.")


def submit(options, command):
    if options.host in RUNNERS and not options.requires_mac:
        root = Path.cwd() / ".work/remote" / uuid.uuid4().hex
        host = None
        try:
            # No pack name to leak on SIGKILL. A waiting job owns its open file
            # but does not occupy any runner capacity while packing.
            with tempfile.TemporaryFile() as pack:
                storage = storage_script(options.host)
                guard = (storage if options.host == "arroyo" else "") + (HERE / "guard.py").read_text()
                report, launch = prepare(pack, options, command, root.name, guard, storage)
                measured = options.host == "seattle"
                source = seattle_probe(storage) if measured else guard
                probe = partial(available_mb, guard=source, report=report)
                with queueing.reserve(options.host, options.memory, options.time,
                                      available_mb=probe, team=options.team, measured=measured, late=options.late,
                                      identity=root.name, owner=launch.owner) as host:
                    if host == options.host:
                        if host == "arroyo":
                            if "quiet_stamp" not in report:
                                raise ValueError("No quiet reading from Arroyo")
                            # Keep the supervisor's fixed ID and pack offsets.
                            launch.args.insert(8, f"--arroyo={report['quiet_stamp']}")
                        elif options.late:
                            launch.args.insert(8, "--late")
                            report["late"] = True
                        return exchange(root, options, pack, report, launch)
                    if options.host != "seattle" or host != "mac":
                        raise ValueError(f"Unexpected route from {options.host} to {host}")
            print(f"Discarding Seattle snapshot {report['commit']}. Later edits may run on the Mac.", file=sys.stderr)
        finally:
            if host != "mac":
                for path in options.result:
                    if not (root / "files" / path).is_file():
                        print(f"Missing result {path}", file=sys.stderr)
    print("Using the Mac queue with the local worktree at execution. Requested files stay in .work.", file=sys.stderr)
    return queueing.run_mac(command, options.memory, options.time, options.team)


def main(args):
    if len(args) == 2 and args[0] in RUNNERS and args[1] == "stop":
        return queueing.stop(partial(control, args[0], "stop"), host=args[0])
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("host", choices=(*RUNNERS, "mac"))
    parser.add_argument("--small-job", action="store_true",
                        help="confirm an Arroyo job has no full build or multi-project browser")
    parser.add_argument("--late", action="store_true",
                        help="keep the full Seattle memory limit reserved for a job that peaks late")
    parser.add_argument("--requires-mac", action="store_true")
    parser.add_argument("--team", required=True)
    parser.add_argument("--memory", type=int, required=True)
    parser.add_argument("--time", type=int, required=True)
    parser.add_argument("--result", action="append", default=[], help="relative .log or .png path below .work")
    parser.add_argument("--include", action="append", default=[])
    parser.add_argument("--without", action="append", default=[])
    if "--" not in args:
        parser.error("Supply -- COMMAND [ARGS...]")
    separator = args.index("--")
    options = parser.parse_args(args[:separator])
    command = args[separator + 1:]
    if not command or not command[0] or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", options.team):
        parser.error("Supply a team name and a command")
    if options.late and (options.host != "seattle" or options.requires_mac):
        parser.error("--late applies only to Seattle jobs")
    if options.host == "arroyo":
        if options.requires_mac or not options.small_job:
            parser.error("Arroyo requires --small-job and cannot run Mac-only work")
        small_job(options.memory, options.time, command)
    elif options.small_job:
        parser.error("--small-job applies only to an explicit arroyo request")
    results.validate(options.result)
    return submit(options, command)


def cancel(number, frame):
    raise KeyboardInterrupt()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGHUP, cancel)
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(error, file=sys.stderr)
        sys.exit(125)
