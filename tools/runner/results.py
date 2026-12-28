"""Requested logs and pictures from one job. Both ends have the same list of names."""
from contextlib import contextmanager
import errno
import os
from pathlib import Path
import stat
import struct
import sys
from tempfile import SpooledTemporaryFile
from typing import BinaryIO


FILE_LIMIT = 100_000_000
TOTAL_LIMIT = 500_000_000


# Send a one-based request number and byte count, never a destination pathname.
# Two zeros end this part of the stream, including when no files were made.
_HEADER = struct.Struct("!IQ")
_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def validate(paths):
    """Names are relative to the job's .work directory."""
    if not isinstance(paths, (list, tuple)):
        raise ValueError("Supply a list of result paths")
    seen = set()
    for name in paths:
        if not isinstance(name, str) or not name.endswith((".log", ".png")):
            raise ValueError("Only .log and .png results can be returned")
        parts = name.casefold().split("/")
        if (not name.isprintable() or "\\" in name or ":" in name or
                any(not p or p.startswith(".") or p in ("keep", "default", "user-data")
                    or "profile" in p for p in parts)):
            raise ValueError(f"Invalid result path {name!r}")
        if name.casefold() in seen:
            raise ValueError(f"Duplicate result {name!r}")
        seen.add(name.casefold())
    return list(paths)


@contextmanager
def _parent(root, name, create=False):
    # Open each directory relative to its parent, so none can be a symlink.
    folder = os.open(root, _DIRECTORY)
    try:
        for part in name.split("/")[:-1]:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=folder)
                except FileExistsError:
                    pass
            child = os.open(part, _DIRECTORY, dir_fd=folder)
            os.close(folder)
            folder = child
        yield folder
    finally:
        os.close(folder)


def _write(stream, data):
    remaining = memoryview(data)
    while remaining:
        n = stream.write(remaining)
        if not n:
            raise OSError("Cannot write job results")
        remaining = remaining[n:]


def _copy(source, stream, size):
    while size:
        data = source.read(min(65536, size))
        if not data:
            raise EOFError("Incomplete job result")
        _write(stream, data)
        size -= len(data)


def _source(root, name):
    try:
        with _parent(root, name) as folder:
            path = Path(name).name
            if not stat.S_ISREG(os.stat(path, dir_fd=folder, follow_symlinks=False).st_mode):
                return None
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            return os.fdopen(fd, "rb")
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
            raise
        # Failed jobs can leave only some of the requested results.
        return None


def _check_size(name, size, total):
    if size > FILE_LIMIT:
        raise ValueError(f"{name} exceeds the file limit of {FILE_LIMIT} bytes")
    if total + size > TOTAL_LIMIT:
        raise ValueError(f"{name} exceeds the job limit of {TOTAL_LIMIT} bytes")


def _prepare(root, name, copy, total):
    source = _source(root, name)
    if source is None:
        return None
    with source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            return None
        _check_size(name, info.st_size, total)
        _copy(source, copy, info.st_size)
    copy.seek(0)
    return info.st_size


def send(root: Path, stream: BinaryIO, paths):
    sent = []
    total = 0
    for number, name in enumerate(validate(paths), 1):
        # Once the header has gone out we must supply every byte. Finish reading
        # the source first, so even a failure halfway through leaves the next file usable.
        with SpooledTemporaryFile(max_size=1024 * 1024) as copy:
            try:
                size = _prepare(root, name, copy, total)
            except ValueError as error:
                print(f"Skipping a result because {error}", file=sys.stderr)
                continue
            except (OSError, EOFError) as error:
                print(f"Cannot read {name} ({error}). Skipping this result.", file=sys.stderr)
                continue
            if size is None:
                continue
            _write(stream, _HEADER.pack(number, size))
            _copy(copy, stream, size)
            total += size
            sent.append(name)
    _write(stream, _HEADER.pack(0, 0))
    stream.flush()
    return sent


def receive(root: Path, stream: BinaryIO, paths):
    """Write inside this run's private directory, stopping exactly at the end marker."""
    names = validate(paths)
    root.mkdir(mode=0o700, exist_ok=True)
    received = []
    last = 0
    total = 0
    while True:
        header = bytearray()
        while len(header) < _HEADER.size:
            data = stream.read(_HEADER.size - len(header))
            if not data:
                raise EOFError("Missing job result header")
            header.extend(data)
        number, size = _HEADER.unpack(header)
        if (number, size) == (0, 0):
            return received
        if not last < number <= len(names):
            raise ValueError("Unexpected job result number")
        last = number
        name = names[number - 1]
        _check_size(name, size, total)
        with _parent(root, name, create=True) as folder:
            path = Path(name).name
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=folder)
            try:
                with os.fdopen(fd, "wb") as file:
                    _copy(stream, file, size)
            except BaseException:
                os.unlink(path, dir_fd=folder)
                raise
        total += size
        received.append(name)
