"""One Seattle reading, sent with the startup checks before admission."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import time


def usage(directory, identities):
    # Only the guard's published file for a job can reduce its reservation.
    reports = {}
    try:
        if directory.is_symlink() or directory.parent.is_symlink():
            return {}
    except OSError:
        return {}
    for identity in identities:
        if not re.fullmatch("[a-f0-9]{32}", identity):
            continue
        path = directory / identity
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_size > 64:
                    continue
                data = os.read(fd, 64)
            finally:
                os.close(fd)
        except OSError:
            continue  # A missing report earns no usage credit.
        report = re.fullmatch(rb"([1-9][0-9]{0,19}) ([1-9][0-9]{0,9})\n", data)
        if len(data) == info.st_size and report:
            reports[path.name] = (int(report[1]), int(report[2]))
    # Use the clock shared with the Linux limiter process. Older Python
    # builds can give time.monotonic_ns() a process-specific epoch.
    now = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
    return {job: [now - stamp, mb] for job, (stamp, mb) in reports.items()
            if 0 <= now - stamp < 3_000_000_000}


def sample(proc, directory, identities):
    memory = re.findall(rb"^MemAvailable:[ \t]+([0-9]{1,16}) kB$", (proc / "meminfo").read_bytes(), re.M)
    if len(memory) != 1:
        raise ValueError("Missing or invalid MemAvailable in /proc/meminfo")
    load = re.match(rb"([0-9]{1,8}\.[0-9]+) ", (proc / "loadavg").read_bytes())
    if not load:
        raise ValueError("Missing or invalid one-minute load in /proc/loadavg")
    return int(memory[0]) // 1024, float(load[1]), usage(directory, identities)


def report(system):
    try:
        print(json.dumps(sample(system / "proc", Path.home() / "cauldron-runner/.work/usage", sys.argv[2:])))
    except (ValueError, OSError) as error:
        print(f"Seattle reading failed: {error}", file=sys.stderr)
        sys.exit(125)
