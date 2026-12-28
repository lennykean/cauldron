"""Local admission for all worktrees. Only the caller knows how to reach a runner."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, ExitStack
from contextvars import ContextVar
import fcntl
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple
import uuid


class Unavailable(OSError):
    """A temporary connection failure while checking free memory."""


class Starting(RuntimeError):
    """The runner is reachable, but its startup checks have not passed."""


class Busy(RuntimeError):
    """A healthy runner has declined work for now."""


class Reading(NamedTuple):
    """A fresh Seattle sample, with current MiB per measured running job."""
    available_mb: int
    load: float
    used_mb: dict


RETRY_SECONDS = 30


def _limits(memory_mb, seconds):
    if any(type(n) is not int or n <= 0 for n in (memory_mb, seconds)):
        raise ValueError("Supply positive integer limits for memory and time")


def _capacity(main, host):
    config = main / ".work/codex/runners.json"
    try:
        hosts = json.loads(config.read_text())
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        raise ValueError(f"Cannot read the JSON in {config}") from None
    if isinstance(hosts, dict) and host not in hosts:
        return None
    entry = hosts.get(host) if isinstance(hosts, dict) else None
    if isinstance(entry, dict):
        jobs, memory = entry.get("jobs"), entry.get("memory_mb")
        if type(jobs) is int and type(memory) is int and jobs >= 0 and memory >= (1 if jobs else 0):
            if host == "arroyo":
                return min(jobs, 1), min(memory, 6000)
            return jobs, memory
    raise ValueError(f"Invalid {host} limits in {config}. Supply jobs and memory_mb")


@contextmanager
def _lock(folder, name="lock"):
    with (folder / name).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


class _Ticket(NamedTuple):
    number: int
    memory: int
    active: bool
    path: Path

    def owner(self):
        label = self.path.with_suffix(".team")
        team = label.read_text() if label.exists() else "unknown team"
        return f"{team} (PID {self.path.stem.split('-')[1]})"

    def request(self):
        path = self.path.with_suffix(".request")
        return json.loads(path.read_text()) if path.exists() else None


def _remove(path):
    path.unlink()
    path.with_suffix(".team").unlink(missing_ok=True)
    path.with_suffix(".request").unlink(missing_ok=True)
    path.with_suffix(".lease").unlink(missing_ok=True)
    path.with_suffix(".expiry").unlink(missing_ok=True)


def _live(folder):
    # Keep a lock on each ticket for the lifetime of its owner. Unlike a clock
    # or even kill(pid, 0), this handles SIGKILL, zombies and a reused PID.
    for path in folder.glob("*.job"):
        with path.open("r+") as file:
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                if not _orphaned(path):
                    _remove(path)
                    continue
            number, _pid, memory = map(int, path.stem.split("-"))
            yield _Ticket(number, memory, bool(file.read()), path)


def _save(path, value):
    # Under the host lock. A cancelled waiter must not leave the next one half a record.
    temp = path.parent / "next"
    temp.write_text(json.dumps(value))
    temp.replace(path)


@contextmanager
def _ticket(folder, memory_mb, seconds, team, measured=False, late=False):
    folder.mkdir(parents=True, exist_ok=True)
    with ExitStack() as owner:
        with _lock(folder):
            # An older caller may already have removed a dead job on its own.
            for pattern in ("*.team", "*.request"):
                for label in folder.glob(pattern):
                    if not label.with_suffix(".job").exists():
                        label.unlink()
            number = max((job.number for job in _live(folder)), default=0) + 1
            path = folder / f"{number}-{os.getpid()}-{memory_mb}.job"
            file = owner.enter_context(path.open("x+"))
            fcntl.flock(file, fcntl.LOCK_EX)
            # Older callers treat any text in a job file as a running job.
            # Count the whole wait, even when every place was in use at arrival.
            request = {"seconds": seconds, "queued": time.time(), "short_jobs": True}
            if measured:
                request["measured"] = True
            if late:
                request["late"] = True
            _save(path.with_suffix(".request"), request)
            if team:
                path.with_suffix(".team").write_text(team)
        try:
            yield number, file
        finally:
            with _lock(folder):
                if path.exists() and not _orphaned(path):
                    _remove(path)


def _stamp(path):
    try:
        stat = path.stat()
        return [stat.st_ino, stat.st_mtime_ns]
    except FileNotFoundError:
        return None


# Time held after a pass includes the command and some work outside its
# deadline: pack and checkout (60 s), stop (15 s), and an unconfirmed lease.
# The budget limits new admissions. Never cancel a job to meet this estimate.
MAX_WAIT = 30 * 60
LARGE_MB = 4000


def _delayed(request, now):
    return 0 < request.get("next_reading", 0) - now <= 60


def _short_job(main, folder, waiting, fits, number):
    """Choose the first small request that fits without crowding out an older build."""
    first = waiting[0]
    if first.memory < LARGE_MB:
        return False, f"Only a job of {LARGE_MB} MB or more can be passed"
    request = first.request()
    if not request or "queued" not in request:
        return False, "The first caller uses the older queue without a start time"
    limits = _stamp(main / ".work/codex/runners.json")
    stop = _stamp(folder / "stop")
    # time.monotonic() did not share a reference across processes on older macOS Python.
    now = time.time()
    if "opened" not in request:
        # An older client recognizes zero places as a closed passing window.
        request.update(opened=now, limits=limits, stop=stop, places=0, blockers=[])
        _save(first.path.with_suffix(".request"), request)
    if stop != request["stop"]:
        return False, "A stop was requested"
    if limits != request["limits"]:
        return False, "The limits changed"
    if now < request["opened"] or now < request["queued"]:
        return False, "The clock moved back"

    oldest = request["queued"]
    if now - oldest >= MAX_WAIT:
        return False, "The first job has waited at least 1800 s"
    allowance = 60 + 15 + RETAIN_SECONDS
    for other in waiting[1:]:
        details = other.request()
        if not details or "queued" not in details:
            return False, "An earlier caller uses the older queue without a start time"
        if other.memory >= LARGE_MB:
            if now < details["queued"]:
                return False, "The clock moved back"
            oldest = min(oldest, details["queued"])
        seconds = details["seconds"]
        if _delayed(details, now):
            if other.number == number:
                return False, details["delay_reason"]
            continue
        if other.memory >= 4000 or seconds >= 600:
            if other.number == number:
                return False, f"Passing needs less than 4000 MB and less than 600 s, requested {other.memory} MB and {seconds} s"
            continue
        if not fits(other):
            if other.number == number:
                return False, f"There is no room for this {other.memory} MB request either"
            continue
        if now - oldest + seconds + allowance > MAX_WAIT:
            if other.number == number:
                return False, f"This {seconds} s job and {allowance} s overhead would exceed an older large job's 1800 s allowance"
            continue
        if not details.get("short_jobs"):
            # Old processes will not start early once their original window has closed.
            if not request["places"] or now - request["opened"] > 60 or now - request["queued"] + seconds > 600:
                continue
        if other.number != number:
            return False, f"The first short job that fits is {other.owner()}"
        return True, f"This {other.memory} MB, {seconds} s job fits with {allowance} s overhead inside the 1800 s allowance"
    return False, "No short job fits"


def _waiting_for_host(folder):
    # The next caller must observe the same pause even after a cancelled head.
    retry = folder / "retry"
    try:
        remaining = float(retry.read_text()) - time.time()
    except FileNotFoundError:
        return False
    if 0 < remaining <= RETRY_SECONDS:
        return True
    retry.unlink()
    return False


def _deferred(folder):
    try:
        delay = json.loads((folder / "deferred").read_text())
    except FileNotFoundError:
        return {}
    elapsed = time.time() - delay["recorded"]
    if elapsed < 0:
        if folder.name != "seattle":
            raise OSError(f"Clock moved back while waiting for {folder.name}. Cannot verify the retry time")
        print("Clock moved back. Keeping Seattle tickets and checking again now.", file=sys.stderr, flush=True)
    elif "start" in delay and elapsed > 120:
        print("The previous startup check was over 120 seconds ago. Checking again.", file=sys.stderr, flush=True)
    else:
        return delay
    (folder / "deferred").unlink(missing_ok=True)
    return {}


def _postpone(folder, reason, *, checked=None):
    # Keep a shared deadline when the original waiter is cancelled. Another
    # connection failure does not prove the host finished starting.
    with _lock(folder):
        now = time.time()
        if checked is None:
            _save(folder / "deferred", dict(recorded=now, until=now + 60, reason=f"{reason}. Retrying after 60 seconds."))
            return
        start = _deferred(folder).get("start", checked)
        if now < start:
            if folder.name == "seattle":
                print("Clock moved back during the Seattle check. Keeping your place and checking again.",
                      file=sys.stderr, flush=True)
                return
            raise OSError(f"Clock moved back during the {folder.name} startup check")
        if now - start >= 120:
            message = f"Cannot start the {folder.name} job after 120 seconds because {reason}"
            _save(folder / "deferred", dict(recorded=now, start=start, until=now + 5, reason=message, expired=True))
            raise OSError(message)
        message = f"Waiting up to 120 seconds because {reason}. Retrying within five seconds."
        _save(folder / "deferred", dict(recorded=now, start=start, until=min(now + 5, start + 120), reason=message))


@contextmanager
def _admission_lock(folder):
    # Arroyo depends on Seattle. Seattle never needs the Arroyo lock.
    with _lock(folder), ExitStack() as stack:
        if folder.name == "arroyo":
            seattle = folder.parent / "seattle"
            seattle.mkdir(exist_ok=True)
            stack.enter_context(_lock(seattle))
        yield


def _require_full_seattle(main, seattle):
    limits = _capacity(main, "seattle")
    if limits is None:
        raise ValueError("Cannot use Arroyo without Seattle limits")
    if not limits[0]:
        raise ValueError("Seattle is closed by the coordinator. This does not enable Arroyo")
    if not _waiting_for_host(seattle) and sum(job.active for job in _live(seattle)) < limits[0]:
        raise ValueError("Seattle has an open place. Submit there instead of Arroyo")


def _state(main, folder, active):
    # A legacy client may have admitted a job since the host was sampled.
    return [_stamp(main / ".work/codex/runners.json"), _stamp(folder / "stop"),
            {job.path.name: _stamp(job.path) for job in active}]


def _identity(details):
    value = details.get("identity")
    return value if isinstance(value, str) and re.fullmatch("[0-9a-f]{32}", value) else None


def _share(job, part):
    """What a job is expected to use. Only one that is declared late may need all of its limit."""
    return job.memory if (job.request() or {}).get("late") else int(job.memory * part)


# On a whole evening with up to 36000 MB of limits at once, the jobs never used more than 14000 MB together.
RUNNING = 0.4
STARTING = 0.5


def _unused(active, used):
    """MemAvailable already excludes current use. Reserve only the gap to each job's share."""
    outstanding = missing = 0
    credited = set()
    for job in active:
        identity = _identity(job.request() or {})
        current = used.get(identity) if identity and identity not in credited else None
        if type(current) is int and current > 0:
            credited.add(identity)
        else:
            current = 0
            missing += 1
        outstanding += max(0, _share(job, RUNNING) - current)
    return outstanding, f" No usage credit for {missing} without fresh usage." if missing else ""


def _validate(reading):
    if (not isinstance(reading, Reading) or type(reading.available_mb) is not int
            or reading.available_mb < 0 or type(reading.load) not in (int, float)
            or (isinstance(reading.load, float) and not math.isfinite(reading.load)) or reading.load < 0):
        raise OSError("Missing or invalid Seattle memory or one-minute load reading")


def _room(reading, active):
    if reading.load >= 26:
        return 0, f"Seattle one-minute load is {reading.load}, must be below 26."
    unused, note = _unused(active, reading.used_mb if isinstance(reading.used_mb, dict) else {})
    # The remaining memory must be strictly above 3000 MB, even on equality.
    room = max(0, reading.available_mb - unused - 3001)
    return room, (f"Seattle has {reading.available_mb} MB available. Allow {unused} MB for growing jobs "
                  f"and leave more than 3000 MB free.{note}")


def _measured_room(main, folder, first, active, total, reading):
    # A refusal can point the next small caller at the probe. It never admits a job.
    request = first.request() or {}
    state = _state(main, folder, active)
    now = time.time()
    if reading is not None:
        room, reason = _room(reading, active)
        if request:
            request["hint"] = dict(at=now, state=state, room=room, reason=reason)
            _save(first.path.with_suffix(".request"), request)
        return room, reason
    hint = request.get("hint")
    if hint and hint["state"] == state and 0 <= now - hint["at"] < 5:
        return hint["room"], hint["reason"]
    if _delayed(request, now) and first.memory >= LARGE_MB:
        # A short caller may obtain a sample, but cannot pass if that
        # fresh sample says the first job fits.
        return int(LARGE_MB * STARTING) - 1, "The first caller needs a fresh reading. A short job may check."
    if request.get("measured"):
        return total, "The first job gets the next Seattle reading."
    # An earlier launcher still decides whether to probe by adding promises.
    return total - sum(job.memory for job in active), ""


def _eligible(main, host, folder, number, memory_mb, admit=False, *, measured=False, reading=None):
    limits = _capacity(main, host)
    if limits is None:
        if host == "arroyo":
            raise ValueError("No limits configured for Arroyo")
        return "mac", f"No limits configured for {host}"
    jobs, total = limits
    if jobs and memory_mb > total:
        reason = f"Requested {memory_mb} MB exceeds the {total} MB limit on {host}"
        if host == "arroyo":
            raise ValueError(reason)
        return "mac", reason
    tickets = list(_live(folder))
    active = [job for job in tickets if job.active]
    waiting = sorted(job for job in tickets if not job.active)
    first = waiting[0]
    slots = jobs - len(active)
    room = left = total - sum(job.memory for job in active)
    ahead = sum(job.number < number for job in waiting)
    line = (f"{ahead} before you. " if ahead else "") + f"First in line is {first.owner()}."
    if not jobs:
        return None, f"The queue is closed. {line}"
    if _waiting_for_host(folder):
        return None, (f"{host} is unavailable. We are keeping your place. No new submission is needed. "
                      f"The queue retries the memory check after {RETRY_SECONDS} seconds. {line}")
    delay = _deferred(folder)
    if delay and time.time() < delay["until"]:
        if delay.get("expired"):
            raise OSError(delay["reason"])
        return None, f'{delay["reason"]} {line}'
    if slots <= 0:
        if host == "arroyo":
            return None, f"The single place on Arroyo is in use. {line}"
        return None, f"All {jobs} places are in use. {line}"
    if host == "arroyo":
        _require_full_seattle(main, folder.parent / "seattle")
    detail = ""
    if measured:
        own = next(job for job in waiting if job.number == number).request() or {}
        if _delayed(own, time.time()):
            return None, f'{own["delay_reason"]} {line}'
        room, detail = _measured_room(main, folder, first, active, total, reading)
        if detail and not room:
            return None, f"{detail} {line} It needs {_share(first, STARTING)} MB."

    def fits(job):
        return job.memory <= left and (_share(job, STARTING) if measured else job.memory) <= room

    if fits(first):
        if first.number == number:
            return host, "" if admit else line
        if detail:
            return None, f"{detail} {line}"
        return None, f"The first job fits the configured limits and goes next. {line}"
    if first.memory > total:
        return None, f"The first job exceeds the {total} MB limit. {line}"
    passes, why = _short_job(main, folder, waiting, fits, number)
    if not detail or first.memory > left:
        detail = f"{total - left} of {total} MB reserved."
        need = first.memory
    else:
        need = _share(first, STARTING)
    reason = f"{detail} {line} It needs {need} MB. {why}."
    return host if passes else None, reason


class _Check:
    """_eligible as it is in the main folder now. A change of the rule also counts for those who wait already, so its
    arguments and the request files have to stay readable for both."""

    def __init__(self, main):
        self.path = main / "tools/runner/queueing.py"
        self.stamp = _stamp(self.path)
        self.rule = _eligible

    def __call__(self, *args, **options):
        stamp = _stamp(self.path)
        if stamp and stamp != self.stamp:
            self.stamp = stamp
            try:
                now = {"__name__": "queueing_now", "__file__": str(self.path)}
                exec(compile(self.path.read_text(), str(self.path), "exec"), now)
                self.rule = now["_eligible"]
            except Exception as error:
                print(f"Keeping the rule from before, because the new one cannot be read. {error}", file=sys.stderr, flush=True)
        return self.rule(*args, **options)


def _wait(main, host, folder, number, file, memory_mb, available_mb, admission=None, measured=False):
    check = _Check(main)
    next_probe = stale_delay = 0
    refusal = None
    start = next_notice = time.monotonic()
    previous = last_error = None
    while True:
        with _admission_lock(folder):
            chosen, why = check(main, host, folder, number, memory_mb, measured=measured)
        if chosen == "mac":
            print(f"{why}. Using the Mac queue.", file=sys.stderr, flush=True)
            return chosen
        if chosen and time.monotonic() >= next_probe:
            # A running job can leave during a probe, making the first waiter
            # eligible. Serialize probes without holding up releases.
            with _lock(folder, "probe"):
                with _admission_lock(folder):
                    chosen, why = check(main, host, folder, number, memory_mb, measured=measured)
                    generation = _generation(folder)
                    if measured:
                        active = sorted(job for job in _live(folder) if job.active)
                        before = _state(main, folder, active)
                        identities = [key for job in active if (key := _identity(job.request() or {}))]
                if chosen != host:
                    continue
                if not callable(available_mb):
                    raise ValueError("Supply available_mb to check the runner before starting")
                try:
                    checked = time.time()
                    started = time.monotonic()
                    free = available_mb(host, identities=identities) if measured else available_mb(host)
                except Starting as error:
                    _postpone(folder, str(error) or "the runner is still starting", checked=checked)
                    continue
                except Busy as error:
                    if host != "arroyo":
                        raise
                    _postpone(folder, str(error) or "Arroyo is busy")
                    continue
                except Unavailable as error:
                    with _lock(folder):
                        _save(folder / "retry", time.time() + RETRY_SECONDS)
                        # The interval since the last attempt distinguishes a
                        # quiet queue from a caller still checking during an outage.
                        delay = _deferred(folder)
                        if "start" in delay:
                            delay["recorded"] = time.time()
                            _save(folder / "deferred", delay)
                    if str(error) != last_error:
                        print(f"Cannot check free memory on {host}. {error}.", file=sys.stderr, flush=True)
                        last_error = str(error)
                    continue
                last_error = None
                if measured:
                    _validate(free)
                elif type(free) is not int or free < 0:
                    raise OSError(f"No memory reading from {host}")
                (folder / "deferred").unlink(missing_ok=True)
                if measured or free >= memory_mb:
                    with _admission_lock(folder):
                        if host == "arroyo" and generation != _generation(folder):
                            print("Arroyo was stopped during the check. Checking again.", file=sys.stderr, flush=True)
                            continue
                        if measured:
                            if not 0 <= time.monotonic() - started < 3:
                                stale_delay = min(60, max(5, stale_delay * 2))
                                path = Path(file.name).with_suffix(".request")
                                request = json.loads(path.read_text())
                                reason = (f"The Seattle sample is stale. Keeping your place and checking again "
                                          f"after {stale_delay} seconds.")
                                request.update(next_reading=time.time() + stale_delay, delay_reason=reason)
                                _save(path, request)
                                continue
                            stale_delay = 0
                            if _state(main, folder, [job for job in _live(folder) if job.active]) != before:
                                print("Seattle reservations, stop or limits changed during the check. Checking again.",
                                      file=sys.stderr, flush=True)
                                continue
                        chosen, why = check(main, host, folder, number, memory_mb, admit=True,
                                                measured=measured, reading=free if measured else None)
                        if chosen != host:
                            continue
                        if measured:
                            path = Path(file.name).with_suffix(".request")
                            request = json.loads(path.read_text())
                            for field in ("hint", "next_reading", "delay_reason"):
                                request.pop(field, None)
                            request.update(started=time.time(), identity=admission.identity if admission else None)
                            _save(path, request)
                        file.write("running\n")
                        file.flush()
                        if admission:
                            admission.generation = _generation(folder)
                    if why:
                        print(f"Starting early on {host}. {why}", file=sys.stderr, flush=True)
                    return host
                refusal = f"Need {memory_mb} MB free on {host}. The last reading was {free} MB."
                if host == "arroyo":
                    _postpone(folder, refusal.rstrip("."))
                    continue
                next_probe = time.monotonic() + 5
        if chosen and refusal:
            why += f" {refusal}"
        now = time.monotonic()
        if now >= next_notice or why != previous:
            previous = why
            print(f"Waiting for {host}, {int((now - start) // 60)} min. {why}", file=sys.stderr, flush=True)
            next_notice = now + 600
        time.sleep(0.25)


@contextmanager
def reserve(host, memory_mb, seconds, *, requires_mac=False, available_mb=None, team=None,
            identity=None, owner=None, measured=False, late=False):
    """Wait in order, using spare capacity for small jobs while a large job waits for memory."""
    if host not in ("seattle", "arroyo", "mac"):
        raise ValueError("Expected seattle, arroyo or mac")
    _limits(memory_mb, seconds)
    if late and (not measured or host != "seattle" or requires_mac):
        raise ValueError("A late peak requires measured Seattle admission")
    if measured and host != "seattle":
        raise ValueError("Measured admission applies only to Seattle")
    if host == "arroyo" and requires_mac:
        raise ValueError("A Mac-only job cannot run on Arroyo")
    if host == "arroyo" and seconds > 900:
        raise ValueError(f"Requested {seconds} seconds exceeds the 900 second limit on Arroyo")
    if host != "mac" and not requires_mac:
        main = Path(os.environ["CAULDRON_MAIN"])
        if host == "arroyo":
            limits = _capacity(main, host)
            if limits is None:
                raise ValueError("No limits configured for Arroyo")
            if not limits[0]:
                raise ValueError("Arroyo is closed. Ask the coordinator before submitting")
        folder = main / ".cache/runner" / host
        with _ticket(folder, memory_mb, seconds, team, measured, late) as (number, file):
            job = _Admission(identity, owner, file) if identity and owner else None
            if _wait(main, host, folder, number, file, memory_mb, available_mb, job, measured) == host:
                previous = _current.set(job)
                try:
                    yield host
                finally:
                    _current.reset(previous)
                return
    yield "mac"


# Keep the local promise through the supervisor's 180-second lease and its
# final cleanup. Otherwise a dead caller could free memory that's still in use.
RETAIN_SECONDS = 180 + 15
_current = ContextVar("admitted")


def _generation(folder):
    try:
        return (folder / "stop").read_bytes()
    except FileNotFoundError:
        return b""


def _hold(path, descriptor, seconds):
    # This process inherits the original flock so even old launchers count
    # the running job after SIGKILL. Its pipe has a single writer, the caller.
    if sys.stdin.buffer.read(1):
        return 0
    deadline = time.monotonic() + seconds
    while path.with_suffix(".lease").exists() and time.monotonic() < deadline:
        time.sleep(0.1)
    with _lock(path.parent):
        if path.exists() and os.path.samestat(path.stat(), os.fstat(descriptor)):
            _remove(path)
    return 0


def _orphaned(path):
    # The deadline records when a departed caller's hold can end. After
    # a Mac restart use the first observation if no handoff ran.
    if not path.with_suffix(".lease").exists():
        return False
    expiry = path.with_suffix(".expiry")
    if not expiry.exists():
        _save(expiry, time.time() + RETAIN_SECONDS)
    return time.time() < float(expiry.read_text())


class _Admission:
    def __init__(self, identity, owner, file):
        self.identity = identity
        self.owner = owner
        self.file = file
        self.confirmed = False

    def finished(self):
        self.confirmed = True


@contextmanager
def lease(identity, owner, supervisor):
    """Start before the first exchange. Confirm only a finished or stopped job."""
    job = _current.get(None)
    if not job or (identity, owner) != (job.identity, job.owner):
        raise ValueError("No matching runner reservation")
    path = Path(job.file.name)
    host = path.parent.name.capitalize()
    claim = path.with_suffix(".lease")
    descriptor = job.file.fileno()
    with _lock(path.parent):
        if job.generation != _generation(path.parent):
            raise OSError(f"{host} was stopped before the job started")
        if job.confirmed or claim.exists():
            raise ValueError(f"The {host} job already used its lease")
        # The owner and the exact supervisor sent to the runner are needed
        # for stop even if the submitting worktree or caller disappears.
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as record:
            json.dump([identity, owner, supervisor], record)
        Path(record.name).replace(claim)
        try:
            keeper = subprocess.Popen(
                [sys.executable, "-B", __file__, "--hold", str(path), str(descriptor), str(RETAIN_SECONDS)],
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(descriptor,), start_new_session=True)
        except BaseException:
            claim.unlink()
            raise
    try:
        yield job
    finally:
        with _lock(path.parent):
            if job.confirmed:
                claim.unlink(missing_ok=True)
            done = not claim.exists()
        if done:
            keeper.stdin.write(b".")
        keeper.stdin.close()
        if done:
            if keeper.wait():
                raise OSError(f"The {host} reservation keeper failed")
        else:
            print(f"No confirmation from {host}. Keeping the reservation for {RETAIN_SECONDS} seconds "
                  "unless a stop is confirmed.", file=sys.stderr, flush=True)


def stop(remote_stop, *, host="seattle"):
    """Signal active callers and reach detached supervisors independently."""
    if host not in ("seattle", "arroyo"):
        raise ValueError("Expected seattle or arroyo for stop")
    folder = Path(os.environ["CAULDRON_MAIN"]) / ".cache/runner" / host
    name = host.capitalize()
    folder.mkdir(parents=True, exist_ok=True)
    print("To keep waiting jobs from starting, have the coordinator set jobs to 0 first.")
    with _lock(folder):
        _save(folder / "stop", uuid.uuid4().hex)
        pending = {p: json.loads(p.read_text()) for p in folder.glob("*.lease")}
    print(f"Asked all active {name} jobs to stop", flush=True)
    warned = False
    unconfirmed = 0
    end = time.monotonic() + RETAIN_SECONDS
    while pending:
        with ThreadPoolExecutor(max_workers=len(pending)) as pool:
            calls = {p: pool.submit(remote_stop, *data) for p, data in pending.items()}
            for path, call in calls.items():
                try:
                    stopped = call.result()
                except (OSError, subprocess.TimeoutExpired):
                    stopped = False
                with _lock(folder):
                    if not path.exists() or json.loads(path.read_text()) != pending[path]:
                        # Local expiry can race the last retry. It is not an
                        # acknowledgement from the remote supervisor.
                        if not stopped:
                            unconfirmed += 1
                        del pending[path]
                    elif stopped:
                        # A caller that already left cannot reap its ticket.
                        # Complete its handoff before reporting success.
                        ticket = path.with_suffix(".job")
                        if ticket.exists() and path.with_suffix(".expiry").exists():
                            _remove(ticket)
                        else:
                            path.unlink()
                        del pending[path]
        if not pending:
            break
        if not warned:
            print(f"{name} has not confirmed the stop. A disconnected job may keep running "
                  "until its lease expires. Retrying.", file=sys.stderr, flush=True)
            warned = True
        remaining = end - time.monotonic()
        if remaining <= 0:
            unconfirmed += len(pending)
            break
        time.sleep(min(5, remaining))
    if unconfirmed:
        print(f"Could not confirm that {name} stopped every job. Unconfirmed count {unconfirmed}.", file=sys.stderr)
        return 125
    return 0


def run_mac(command, memory_mb, seconds, team):
    """Submit once. Give turn.py a direct log even while it waits for hours."""
    _limits(memory_mb, seconds)
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", team) or not command:
        raise ValueError("Supply a team name and command")
    if seconds > 25 * 60:
        raise ValueError("Split Mac jobs longer than 25 minutes")
    default = Path(os.environ["CAULDRON_MAIN"]) / ".work/codex/turn.py"
    turn = Path(os.environ.get("CAULDRON_TURN", default)).resolve(strict=True)
    folder = Path.cwd() / ".work"
    folder.mkdir(exist_ok=True)
    minutes = min(25, (seconds + 10 + 59) // 60)
    limited = ["node", "tools/limit.ts", f"--memory={memory_mb}", f"--time={seconds}", "nice", "-n", "10", *command]
    args = [sys.executable, __file__, str(os.getpid()), turn, team, str(minutes), *limited]
    with tempfile.NamedTemporaryFile(dir=folder, prefix=f"{team}-", suffix=".log", delete=False) as log:
        print(log.name, flush=True)
        child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            return child.wait()
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait()


def _watch(owner, args):
    # The caller may die even by SIGKILL while turn.py is waiting. Forward
    # cancellation to the one helper we started. It stops its own process group.
    stopped = False

    def stop(number, frame):
        nonlocal stopped
        stopped = True

    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, stop)
    if stopped or os.getppid() != owner:
        return 143
    child = subprocess.Popen([sys.executable, *args])
    try:
        while not stopped and os.getppid() == owner:
            code = child.poll()
            if code is not None:
                return code if code >= 0 else 128 - code
            time.sleep(0.1)
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait()
    return 143


if __name__ == "__main__":
    if sys.argv[1] == "--hold":
        sys.exit(_hold(Path(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])))
    sys.exit(_watch(int(sys.argv[1]), sys.argv[2:]))
