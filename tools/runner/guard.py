"""Linux end of a runner job. Its caller writes a dot at least once a second on stdin.

    python3 tools/runner/guard.py [--arroyo=TIMESTAMP] --memory=1000 --time=60 command [args...]
    python3 tools/runner/guard.py --check-arroyo

The command has no input. Losing the caller returns 125, even if a pipe is
still open. The load guard returns 126 on refusal or stop. The other codes
are those of tools/limit.ts.
"""
import argparse
import ctypes
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys
import time


LOAD_FILE = Path("/run/host-load")
LOAD_OWNER = (0, 0)
MEMINFO = Path("/proc/meminfo")


class HostBusy(RuntimeError):
    """Refuse the spare runner, or stop using it."""


def hostname():
    return os.uname().nodename


def memory_kib(field):
    try:
        info = MEMINFO.read_text()
    except OSError as error:
        raise HostBusy(f"cannot read {MEMINFO}: {error}") from error
    found = re.search(rf"^{field}:\s+([0-9]+) kB$", info, re.MULTILINE)
    if not found:
        raise HostBusy(f"{MEMINFO} has no valid {field}")
    return int(found[1])


def priorities():
    if os.getpriority(os.PRIO_PROCESS, 0) != 19:
        raise HostBusy("expected nice 19")
    try:
        idle = subprocess.check_output(["ionice"], env=dict(os.environ, LC_ALL="C"), timeout=2)
    except (OSError, subprocess.SubprocessError) as error:
        raise HostBusy(f"could not check ionice: {error}") from error
    if idle.strip() != b"idle":
        raise HostBusy("expected idle disk priority (ionice -c 3)")


def reading():
    # One bounded read. A partial update or a pipe is not a host measurement.
    try:
        fd = os.open(LOAD_FILE, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise HostBusy(f"{LOAD_FILE} is not a regular file")
            if (info.st_uid, info.st_gid) != LOAD_OWNER or stat.S_IMODE(info.st_mode) != 0o644:
                raise HostBusy(f"unexpected owner or permissions on {LOAD_FILE}")
            data = os.read(fd, 64)
        finally:
            os.close(fd)
    except OSError as error:
        raise HostBusy(f"cannot read {LOAD_FILE}: {error}") from error
    fields = re.fullmatch(rb"([0-9]{1,12}) ([0-9]{1,3}) ([0-9]{1,12})\n", data)
    if not fields or len(data) != info.st_size or int(fields[2]) > 100:
        raise HostBusy(f"invalid or partial reading in {LOAD_FILE}")
    return tuple(map(int, fields.groups()))


class HostLoad:
    def __init__(self, permit=None):
        if hostname() != "ARROYO":
            raise HostBusy("wrong host for Arroyo")
        if os.cpu_count() != 4:
            raise HostBusy("expected four processors")
        # The 6 GiB WSL limit leaves this much visible to Ubuntu, in whole MiB.
        total = memory_kib("MemTotal") // 1024
        if total != 5928:
            raise HostBusy(f"expected MemTotal 5928 MiB, got {total}")
        priorities()
        self.permit = permit
        self.previous = None
        self.quiet = 0
        self.deadline = time.monotonic() + 45

    def sample(self):
        sample = reading()
        stamp, cpu, free = sample
        age = time.time() - stamp
        if age < 0 or age > 60:
            raise HostBusy(f"{LOAD_FILE} is stale or dated in the future")
        if sample == self.previous:
            if time.monotonic() > self.expires:
                raise HostBusy(f"{LOAD_FILE} is stale")
            return False
        if self.previous and stamp <= self.previous[0]:
            raise HostBusy(f"{LOAD_FILE} changed at the same time or went backwards")
        self.previous = sample
        self.expires = time.monotonic() + 60 - age
        return True

    def ready(self):
        # The SSH admission probe, checkout and command share only the last
        # approved timestamp. On a change, observe a whole quiet streak again.
        if time.monotonic() > self.deadline:
            raise HostBusy("no three quiet readings within 45 seconds")
        if self.sample():
            stamp, cpu, free = self.previous
            if cpu >= 40 or free <= 10000:
                raise HostBusy(f"busy before start ({cpu}% CPU, {free} MB free)")
            if self.permit is not None and stamp < self.permit:
                raise HostBusy(f"{LOAD_FILE} went backwards since admission")
            self.quiet += 1
            if stamp == self.permit:
                self.quiet = 3
        return self.quiet >= 3

    def running(self):
        if self.sample():
            _, cpu, free = self.previous
            if cpu > 65 or free < 6000:
                raise HostBusy(f"stopped the job ({cpu}% CPU, {free} MB free)")


def check_arroyo(permit=None):
    """Read-only admission probe, also used before the receiver checks out files."""
    watch = HostLoad(permit)
    while not watch.ready():
        time.sleep(1)
    return watch.previous[0]


class Disconnected(Exception):
    pass


def adopt_children():
    # A short-lived process can detach a child between two samples by limit.ts.
    # Have Linux give it to this worker instead of PID 1 when its parent exits.
    children = Path(f"/proc/self/task/{os.getpid()}/children")
    if children.read_text().strip():
        raise RuntimeError("Run the guard in a process of its own")
    pr_set_child_subreaper = 36
    if ctypes.CDLL(None, use_errno=True).prctl(pr_set_child_subreaper, 1, 0, 0, 0):
        raise OSError(ctypes.get_errno(), "Cannot adopt the job's children")
    return children


def stop_children(children):
    # Only direct children. After each parent dies, its children become ours.
    # Until we reap them, their numbers cannot be given to another process.
    while True:
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        for pid in children.read_text().split():
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                pass  # It exited while we were reading /proc.
        time.sleep(0.01)


def heartbeat(last):
    if select.select([0], [], [], 0.1)[0]:
        data = os.read(0, 4096)
        if not data or data.strip(b"."):
            raise Disconnected("The caller closed the connection")
        return time.monotonic()
    if time.monotonic() - last >= 15:
        raise Disconnected("The caller stopped answering")
    return None


class Usage:
    """Forward only the outer limiter's samples. Missing data reserves the full budget."""

    def __init__(self, target):
        self.target = target
        self.stage = target.with_suffix(".tmp")
        self.reader, self.writer = os.pipe()
        try:
            os.set_blocking(self.reader, False)
            os.set_blocking(self.writer, False)
        except OSError:
            os.close(self.reader)
            os.close(self.writer)
            raise
        self.active = True

    @classmethod
    def here(cls):
        if hostname() != "seattle" or os.environ.get("CAULDRON_RUNNER") != "seattle":
            return None
        job = Path.cwd()
        root = Path.home() / "cauldron-runner"
        if job.parent != root / "jobs" or not re.fullmatch(r"[0-9a-f]{32}", job.name):
            return None
        directory = root / ".work" / "usage"
        try:
            if directory.parent.is_symlink():
                raise OSError(f"unexpected link to {directory.parent}")
            directory.mkdir(mode=0o700, exist_ok=True)
            if directory.is_symlink():
                raise OSError(f"unexpected link to {directory}")
            return cls(directory / job.name)
        except OSError as error:
            print(f"Cannot report job memory, the queue cannot deduct this usage: {error}", file=sys.stderr)
            return None

    def update(self):
        if not self.active:
            return
        try:
            try:
                data = os.read(self.reader, 65536)
            except BlockingIOError:
                return
            if not data:
                self.active = False
                return
            # Each record is one short pipe write. Publish the newest complete one.
            line = data.splitlines(keepends=True)[-1]
            if not re.fullmatch(rb"[0-9]+ [0-9]+\n", line):
                raise ValueError("malformed limiter report")
            with open(self.stage, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
                f.write(line)
            self.stage.replace(self.target)
        except (OSError, ValueError) as error:
            self.active = False
            self.remove()
            print(f"Cannot report job memory, the queue cannot deduct this usage: {error}", file=sys.stderr)

    def close(self):
        os.close(self.reader)
        self.remove()

    def remove(self):
        for path in (self.target, self.stage):
            try:
                path.unlink(missing_ok=True)
            except OSError as error:
                print(f"Could not remove job memory report {path}: {error}", file=sys.stderr)


def run(command, watch=None, *, report=False, late=False):
    children = adopt_children()
    interrupted = 0

    def interrupt(number, frame):
        nonlocal interrupted
        interrupted = number

    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupt)
    child = usage = None
    last = time.monotonic()
    next_check = last
    try:
        while not interrupted:
            if child:
                status = child.poll()
                if status is not None:
                    return status if status >= 0 else 128 - status
                if usage:
                    usage.update()
                if watch and time.monotonic() >= next_check:
                    watch.running()
                    next_check = time.monotonic() + 1
            pulse = heartbeat(last)
            if pulse is None:
                continue
            last = pulse
            if child is None and not interrupted:
                if watch:
                    if time.monotonic() < next_check:
                        continue
                    next_check = time.monotonic() + 1
                    if not watch.ready():
                        continue
                usage = Usage.here() if report else None
                options = {}
                if usage:
                    options["pass_fds"] = (usage.writer,)
                    # Older limiters parse only numeric descriptors. A late job
                    # on such a checkout keeps its allowance without a sample.
                    channel = str(usage.writer) + (":late" if late else "")
                    options["env"] = dict(os.environ, CAULDRON_USAGE_FD=channel)
                try:
                    child = subprocess.Popen(command, stdin=subprocess.DEVNULL, start_new_session=True, **options)
                finally:
                    if usage:
                        os.close(usage.writer)
        return 128 + interrupted
    finally:
        stop_children(children)
        if child:
            child.wait()
        if usage:
            usage.close()


def job(command):
    # Keep orphans inside the tree sampled by limit.ts while the command
    # runs. If the limiter itself dies, the outer guard adopts them instead.
    adopt_children()
    os.environ.pop("CAULDRON_USAGE_FD", None)  # Older limiters leave it in the environment.
    child = subprocess.Popen(command)
    while True:
        pid, status = os.wait()
        if pid == child.pid:
            child.returncode = code = os.waitstatus_to_exitcode(status)
            return code if code >= 0 else 128 - code


def dispatch():
    if sys.argv[1:] == ["--check-arroyo"]:
        permit = check_arroyo()
        print(memory_kib("MemAvailable") // 1024, permit)
        return 0
    parser = argparse.ArgumentParser()
    parser.add_argument("--arroyo", type=int)
    parser.add_argument("--late", action="store_true")
    parser.add_argument("--time", required=True, type=int)
    parser.add_argument("--memory", required=True, type=int)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if min(args.time, args.memory) < 1 or not args.command:
        parser.error("Supply positive limits and a command")
    command = ["node", "tools/limit.ts", f"--memory={args.memory}", f"--time={args.time}",
               sys.executable, __file__, "--job", *args.command]
    notice = os.environ.pop("CAULDRON_DISCONNECT_FD", None)
    if notice is not None:
        os.set_inheritable(int(notice), False)
    try:
        if args.arroyo is not None:
            if args.late:
                raise HostBusy("late peaks are supported only on Seattle")
            if args.memory > 6000 or args.time > 900:
                raise HostBusy("maximum 6000 MB and 900 seconds")
            return run(command, HostLoad(args.arroyo))
        if hostname().lower() == "arroyo":
            raise HostBusy("wrong host for a job without --arroyo")
        if args.late:
            return run(command, report=notice is not None, late=True)
        return run(command, report=notice is not None)
    except Disconnected as error:
        if notice is not None:
            os.write(int(notice), b"!")
        # A suspended caller can leave a full output pipe as well.
        if select.select([], [2], [], 0)[1]:
            print(error, file=sys.stderr)
        return 125


def main():
    try:
        return dispatch()
    except HostBusy as error:
        print(f"Arroyo unavailable: {error}", file=sys.stderr)
        return 126
    except OSError as error:
        print(f"Guard error: {error}", file=sys.stderr)
        return 125


if __name__ == "__main__":
    sys.exit(job(sys.argv[2:]) if sys.argv[1:2] == ["--job"] else main())
