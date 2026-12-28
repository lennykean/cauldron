"""Archive a packaged Pages site without the build machine's file metadata."""

import gzip
from pathlib import Path
import stat
import sys
import tarfile


def add(archive, path, name):
    info = path.lstat()
    # Fresh headers have zero IDs and timestamps, empty names and no attributes.
    entry = tarfile.TarInfo(name)
    if stat.S_ISDIR(info.st_mode):
        entry.type = tarfile.DIRTYPE
        entry.mode = 0o755
        archive.addfile(entry)
        for child in sorted(path.iterdir()):
            add(archive, child, f"{name}/{child.name}")
    elif stat.S_ISREG(info.st_mode):
        entry.size = info.st_size
        with path.open("rb") as data:
            archive.addfile(entry, data)
    else:
        raise ValueError(f"Unexpected link or special file: {name}")


site, target = map(Path, sys.argv[1:])
if not stat.S_ISDIR(site.lstat().st_mode) or site.resolve() in target.resolve().parents:
    raise SystemExit("Expected a site directory and an archive path outside it")
with target.open("xb") as output:
    with gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0, compresslevel=6) as stream:
        with tarfile.open(mode="w", fileobj=stream, format=tarfile.PAX_FORMAT) as archive:
            add(archive, site, ".")
