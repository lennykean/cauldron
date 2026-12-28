"""Changes files, and says what has to be safe after each fsync. Or tells what is in them.
If the disk is full, it goes on trying.

    python files.py work SEED VERSION FOLDER...    begins with this version, until somebody ends it
    python files.py look FOLDER...                 as JSON
"""

import errno
import hashlib
import json
import os
import random
import sys
import time

NAMES = [f"{folder}/{number}" for folder in ("a", "a/b", "c") for number in range(4)]


def content(name, version):
    """Every byte follows from the name and the version, so one can see whether something is missing."""
    size = int.from_bytes(hashlib.sha256(f"{name} {version}".encode()).digest()[:4], "little")
    size = size % 400_000 if size % 5 == 0 else size % 9_000
    line = f"{name} {version}\n".encode()
    return line * (size // len(line) + 1)


def sync_folder(path):
    descriptor = os.open(path, os.O_RDONLY)
    os.fsync(descriptor)
    os.close(descriptor)


def write(path, data, flags):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | flags, 0o644)
    size = os.fstat(descriptor).st_size
    try:
        done = 0
        while done < len(data):
            done += os.write(descriptor, data[done:])
        os.fsync(descriptor)
    except OSError:
        # A part of a line would be in front of the next one.
        if flags & os.O_APPEND:
            os.ftruncate(descriptor, size)
        raise
    finally:
        os.close(descriptor)


def replace(path, data):
    write(f"{path}.new", data, os.O_TRUNC)
    os.rename(f"{path}.new", path)
    sync_folder(os.path.dirname(path))


def work(seed, version, folders):
    numbers = random.Random(seed)
    for folder in folders:
        os.makedirs(f"{folder}/a/b", exist_ok=True)
        os.makedirs(f"{folder}/c", exist_ok=True)
    while True:
        version += 1
        try:
            change(numbers, version, folders)
        except OSError as error:
            if error.errno != errno.ENOSPC:
                raise
            print("full", "disk", version, flush=True)
            time.sleep(0.01)


def change(numbers, version, folders):
    folder = numbers.choice(folders)
    name = numbers.choice(NAMES)
    path = f"{folder}/{name}"
    kind = numbers.randrange(10)
    if kind < 4:
        replace(path, content(name, version))
        print("replaced", path, version, flush=True)
    elif kind < 6:
        # In place. Whoever ends this in the middle may leave a part of it.
        write(f"{folder}/plan", f"{name} {version}\n".encode(), os.O_APPEND)
        write(path, content(name, version), os.O_TRUNC)
        print("replaced", path, version, flush=True)
    elif kind < 9:
        write(f"{folder}/log", f"line {version}\n".encode(), os.O_APPEND)
        print("appended", f"{folder}/log", version, flush=True)
    elif os.path.exists(path):
        write(f"{folder}/plan", f"{name} {version}\n".encode(), os.O_APPEND)
        os.unlink(path)
        sync_folder(os.path.dirname(path))
        print("removed", path, version, flush=True)


def read(path):
    try:
        with open(path, "rb") as file:
            return file.read()
    except FileNotFoundError:
        return None


def look(folders):
    found = {}
    for folder in folders:
        # The newest change that began, for each file.
        planned = {}
        for line in (read(f"{folder}/plan") or b"").decode(errors="replace").splitlines():
            name, _, version = line.partition(" ")
            if version.isdigit():
                planned[name] = int(version)
        files = {}
        for name in NAMES:
            data = read(f"{folder}/{name}")
            words = (data or b"").split(b"\n", 1)[0].decode(errors="replace").split(" ")
            version = int(words[1]) if len(words) == 2 and words[0] == name and words[1].isdigit() else None
            files[f"{folder}/{name}"] = {
                "size": None if data is None else len(data),
                "version": version,
                "whole": version is not None and data == content(name, version),
                "planned": planned.get(name, 0),
            }
        log = (read(f"{folder}/log") or b"").split(b"\n")
        # What comes behind the last line was not confirmed.
        lines = log[:-1]
        good = [line for line in lines if line.startswith(b"line ") and line[5:].isdigit()]
        numbers = [int(line[5:]) for line in good]
        found[folder] = {
            "files": files,
            "log": {"numbers": numbers, "strange": [line[:100].decode(errors="replace") for line in lines if line not in good][:5], "rest": len(log[-1])},
        }
    print(json.dumps(found))


if __name__ == "__main__":
    if sys.argv[1] == "work":
        work(int(sys.argv[2]), int(sys.argv[3]), sys.argv[4:])
    else:
        look(sys.argv[2:])
