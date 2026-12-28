"""Read-only checks sent with a new runner job."""
import configparser
import os
from pathlib import Path
import stat
import sys


SYSTEM = Path("/")


class Starting(ValueError):
    """The host's no-windows timer might not have run after a restart."""


def check_windows():
    # A running WSL instance can disagree with the configuration on disk.
    entries = SYSTEM / "proc/sys/fs/binfmt_misc"
    if os.environ.get("WSL_INTEROP") or any(p.name.startswith("WSLInterop") for p in entries.iterdir()):
        raise Starting("Windows interop is still registered")
    private = SYSTEM / "run/WSL"
    if not private.is_dir() or os.access(private, os.R_OK) or os.access(private, os.X_OK):
        raise Starting("the WSL runtime directory is not private")


def linux_storage():
    if os.getuid() == 0 or os.geteuid() == 0:
        raise ValueError("the runner must be unprivileged")
    options = configparser.ConfigParser()
    options.read_string((SYSTEM / "etc/wsl.conf").read_text())
    for section, flag in (("automount", "enabled"), ("automount", "mountFsTab"),
                          ("interop", "enabled"), ("interop", "appendWindowsPath")):
        if options.getboolean(section, flag):
            raise ValueError(f"WSL {section}.{flag} must be off")
    mounts = (SYSTEM / "proc/mounts").read_text().splitlines()
    if not mounts:
        raise ValueError("empty mount table")
    for line in mounts:
        device, target, kind, flags, _, _ = line.split()
        if kind.lower() in ("9p", "drvfs", "cifs", "virtiofs"):
            modes = flags.split(",")
            if not (kind == "9p" and device == "drivers" and target == "/usr/lib/wsl/drivers"
                    and "ro" in modes and "rw" not in modes):
                raise ValueError(f"unexpected {kind} mount at {target}")
    for drive in ("mnt/c", "mnt/d"):
        path = SYSTEM / drive
        if path.resolve(strict=True) != path or path.stat().st_dev != SYSTEM.stat().st_dev or any(path.iterdir()):
            raise ValueError(f"expected an empty Linux directory at /{drive}")


def prepare_storage():
    linux_storage()
    home = Path.home()
    root = home / "cauldron-runner"
    if not home.is_absolute() or home.resolve(strict=True) != home or root.resolve(strict=True) != root:
        raise ValueError("unexpected runner home")
    if Path.cwd() not in (home, root / ".work"):
        raise ValueError("unexpected working directory")

    def local(path):
        if not path.is_absolute() or path.resolve().is_relative_to(SYSTEM / "mnt"):
            raise ValueError(f"expected a Linux path for {path}")

    local(home)
    for name in ("TMPDIR", "TMP", "TEMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"):
        if name in os.environ:
            local(Path(os.environ[name]))
    for fd in range(3):
        if stat.S_ISREG(os.fstat(fd).st_mode):
            local(Path(os.readlink(SYSTEM / f"proc/self/fd/{fd}")))
    for name in (".work", ".cache", "jobs"):
        if (root / name).resolve() != root / name:
            raise ValueError(f"unexpected redirect of {name}")
    for name in ("node/bin/node", "tools", "chrome", "rustup", "cargo", "node-compiled", "npm", "packs"):
        if not (root / ".cache" / name).resolve().is_relative_to(root / ".cache"):
            raise ValueError(f"unexpected redirect of cached {name}")
    # Git, npm and the job inherit no caller-selected config, cache or output paths.
    os.environ.clear()
    os.environ.update(HOME=str(home), PATH="/usr/bin:/bin", LANG="C.UTF-8", TMPDIR=str(root / ".work"))


def check_storage(host="arroyo"):
    try:
        check_windows()
        if host == "arroyo":
            prepare_storage()
    except (OSError, RuntimeError, configparser.Error) as error:
        raise ValueError(str(error)) from error


# Reconnect, stop and finish must still reach an existing supervisor.
if __name__ == "__main__" and sys.argv[1] in ("start", "--status", "--check-arroyo", "--check-seattle"):
    try:
        check_storage(HOST)
    except ValueError as error:
        if isinstance(error, Starting) and sys.argv[1].startswith("--check-"):
            print(error, file=sys.stderr)
            sys.exit(123)
        print(f"{HOST.capitalize()} storage check failed: {error}", file=sys.stderr)
        sys.exit(125)
