"""Run one snapshot from the caller. Stdin carries a Git pack followed by the guard's heartbeats.

The caller supplies the guard and result sender independently of the snapshot.
Only the requested results use stdout. All other output goes to stderr.
"""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import tempfile


STOPS = (signal.SIGHUP, signal.SIGINT, signal.SIGTERM)


def small_job(memory, seconds, command):
    """The caller declares a small job. Catch direct requests for a full build too."""
    if not (0 < memory <= 6000 and 0 < seconds <= 900):
        raise ValueError("Arroyo requires positive limits up to 6000 MB and 900 seconds")
    line = " ".join(command)
    if re.search(r"\b(?:tools/build\.sh|tools/runner/restore\.sh\s+build|editor/scripts/build\.mjs)\b", line):
        raise ValueError("Full builds cannot run on Arroyo")
    if re.search(r"/mnt(?:/|\b)|\b[A-Za-z]:[/\\]", line):
        raise ValueError("Arroyo jobs cannot use /mnt or Windows drive paths")


def checkout(job, metadata, commit, remaining):
    def git(*args, stdin=subprocess.DEVNULL):
        subprocess.run(["git", *args], cwd=job, stdin=stdin, stdout=sys.stderr, check=True)

    # tools/env.sh and tools/cache.ts use the parent of the common Git directory.
    # Keep it stable even for a snapshot from before runners existed.
    git("init", "-q", f"--separate-git-dir={metadata}")
    with tempfile.TemporaryFile(dir=job) as pack:
        while remaining:
            if not select.select([0], [], [], 30)[0]:
                raise TimeoutError("Waited 30 seconds for the Git pack")
            # A buffered reader could take the first heartbeat with the last bytes of the pack.
            data = os.read(0, min(65536, remaining))
            if not data:
                raise OSError("The Git pack ended early")
            pack.write(data)
            remaining -= len(data)
        pack.seek(0)
        git("index-pack", "--stdin", "--threads=3", stdin=pack)
    git("checkout", "-q", "--detach", commit)
    path = subprocess.check_output(["git", "rev-parse", "--git-path", "info/exclude"], cwd=job,
                                   stdin=subprocess.DEVNULL, text=True).strip()
    with (job / path).open("a") as exclude:
        exclude.write("\n/.cache\n/.work/\n")


def prepare_editors(editor):
    # The client sends this receiver independently of the snapshot. Old
    # snapshots may still have removed every build but the last four.
    builds, kept = editor / "builds", editor / "kept"
    stage, old_copy = kept / ".new", kept / ".old"
    outputs = ("out/vs/cauldron/extension-host.js", "out/vs/code/browser/chromeExtension/workbench.js")

    def keys(folder):
        if folder.is_symlink():
            raise ValueError(f"Unexpected editor directory link: {folder}")
        if not folder.exists():
            return set()
        return {p.name for p in folder.iterdir() if re.fullmatch("[a-f0-9]{16}", p.name)}

    def same(key):
        a, b = builds / key, kept / key
        try:
            return not (a.is_symlink() or b.is_symlink()) and all((a / f).samefile(b / f) for f in outputs)
        except InterruptedError:
            raise
        except OSError:
            # The per-key attempt below names any missing or unreadable files.
            return False

    def pending():
        visible, saved = keys(builds), keys(kept)
        return saved - visible, (visible - saved) | {k for k in visible & saved if not same(k)}

    def copy_tree(source, target):
        # shutil.copytree collects OSError, including a caller's InterruptedError.
        # Stop immediately instead, before any incomplete copy can be published.
        target.mkdir()
        with os.scandir(source) as entries:
            for entry in entries:
                dest = target / entry.name
                if entry.is_dir(follow_symlinks=False):
                    copy_tree(entry.path, dest)
                elif entry.is_symlink():
                    dest.symlink_to(os.readlink(entry.path))
                elif entry.is_file(follow_symlinks=False):
                    os.link(entry.path, dest, follow_symlinks=False)
                else:
                    raise ValueError(f"Unexpected editor file: {entry.path}")
        shutil.copystat(source, target)

    def discard_partial():
        for partial in (stage, old_copy):
            if partial.exists():
                print(f"Removing interrupted editor copy {partial}", file=sys.stderr)
                shutil.rmtree(partial)

    def link(source, target):
        for path in (source, source / "extensions", source / "node_modules"):
            if not path.is_dir() or path.is_symlink():
                raise ValueError(f"Missing or invalid editor directory: {path}")
        for name in outputs:
            path = source / name
            if path.is_symlink() or not path.is_file() or not path.stat().st_size:
                raise ValueError(f"Missing or invalid editor output: {path}")
        target.parent.mkdir(exist_ok=True)
        copy_tree(source, stage)
        # Replace only a private backup. Never merge generations or write
        # files directly under a name readers can see.
        if target.parent == kept and target.exists():
            target.rename(old_copy)
        stage.rename(target)
        if old_copy.exists():
            shutil.rmtree(old_copy)

    def recover(key, change):
        # Match recoverPublication. Prefer that complete generation to a prior backup.
        identity = str(change.get("id", ""))
        old = editor / "retired-builds" / identity
        if not re.fullmatch(r"[0-9]+-[0-9]+", identity) or not old.is_dir() or old.is_symlink():
            raise ValueError(f"Cannot recover {key} from {journal}")
        info = old.stat()
        if f"{info.st_dev}-{info.st_ino}" != identity:
            raise ValueError(f"Unexpected generation for {key} in {journal}")
        old.rename(builds / key)
        journal.unlink()
        print(f"Recovered interrupted publication of editor {key}", file=sys.stderr)

    import sqlite3

    class Deadline(Exception):
        pass

    def expired(*_):
        raise Deadline

    restore, save = set(), set()
    journal = editor / "replacing.json"
    previous = signal.signal(signal.SIGALRM, expired)
    signal.alarm(12)
    db = None
    try:
        restore, save = pending()
        if not restore and not save and not stage.exists() and not old_copy.exists():
            return
        db = sqlite3.connect(editor / "source.sqlite", timeout=0.25 if restore else 0)
        try:
            db.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as error:
            if str(error) != "database is locked":
                raise
            restore, save = pending()
            # Commands can wrap an editor restore, or need no editor. Do not
            # guess. readPublished rejects only a key still awaiting restore.
            if restore:
                print(f"Editor source lock busy. Restore deferred for {sorted(restore)}", file=sys.stderr)
            if save:
                print(f"Editor source lock busy. Backup deferred for {sorted(save)}", file=sys.stderr)
            if stage.exists() or old_copy.exists():
                print("Editor source lock busy. Private editor copy cleanup deferred.", file=sys.stderr)
            return
        restore, save = pending()
        if not restore and not save:
            discard_partial()

        change = {}
        if journal.exists():
            try:
                change = json.loads(journal.read_text())
                if not isinstance(change, dict) or not isinstance(change.get("to"), str):
                    raise ValueError("missing publication target")
            except InterruptedError:
                raise
            except (ValueError, OSError) as error:
                # An old saved tree might conflict with a newer interrupted
                # publication. We can still protect the other visible builds.
                print(f"Cannot read {journal}: {error}. Restore deferred for {sorted(restore)}", file=sys.stderr)
                restore.clear()

        for key in sorted(restore):
            try:
                discard_partial()
                if change.get("to") == f"builds/{key}":
                    recover(key, change)
                    save.add(key)
                else:
                    link(kept / key, builds / key)
                    print(f"Restored editor {key} from kept files", file=sys.stderr)
                restore.remove(key)
            except InterruptedError:
                raise
            except (OSError, ValueError) as error:
                print(f"Could not restore editor {key}: {error}", file=sys.stderr)

        for key in sorted(save):
            try:
                discard_partial()
                link(builds / key, kept / key)
                print(f"Kept editor {key} by hard link", file=sys.stderr)
                save.remove(key)
            except InterruptedError:
                raise
            except (OSError, ValueError) as error:
                print(f"Could not back up editor {key}: {error}", file=sys.stderr)
    except InterruptedError:
        raise
    except Deadline:
        print(f"Editor setup exceeded 12 seconds. Unfinished keys: {sorted(restore | save)}", file=sys.stderr)
    except (OSError, ValueError, sqlite3.Error) as error:
        print(f"Could not prepare editor copies in {editor} for {sorted(restore | save)}: {error}", file=sys.stderr)
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
        if db is not None:
            db.close()


def execute(job, cache, temporary, guard, memory, seconds, command, stamp, late):
    program = temporary / "guard.py"
    program.write_text(guard)
    env = dict(os.environ, TMPDIR=str(temporary), PATH=f"{cache}/node/bin:{os.environ['PATH']}",
               CARGO_BUILD_JOBS="3", JOBS="3", GOMAXPROCS="3", RAYON_NUM_THREADS="3",
               # Only editor builds use this many decimal GB as a free-space floor on the runner.
               CAULDRON_EDITOR_FREE_GB="40", CAULDRON_RUNNER=os.uname().nodename,
               BINARYEN_CORES="1", npm_config_cache=str(cache / "npm"), HEADED="0")
    args = ["bash", "-ec", '. tools/env.sh\nexec "$@"', "runner", sys.executable, "-B", str(program),
            *([f"--arroyo={stamp}"] if stamp else []), *(["--late"] if late else []),
            f"--memory={memory}", f"--time={seconds}",
            "nice", "-n", "19" if stamp else "10", *command]
    # A command can legitimately exit 125. Only the guard can tell us it
    # stopped for a lost caller, even when the output pipes are full.
    notice, writer = os.pipe()
    child = None
    try:
        env["CAULDRON_DISCONNECT_FD"] = str(writer)
        child = subprocess.Popen(args, cwd=job, env=env, stdout=sys.stderr, pass_fds=(writer,))
        status = child.wait()
        if select.select([notice], [], [], 0)[0]:
            return None
        return status if status >= 0 else 128 - status
    finally:
        os.close(writer)
        os.close(notice)
        # The guard reaps the command's descendants before we remove their directory.
        if child is not None and child.poll() is None:
            child.terminate()
            child.wait()


def remove_directory(folder):
    def retry(action, name, info):
        path = Path(name)
        if (not isinstance(info[1], PermissionError) or action not in (os.unlink, os.rmdir)
                or folder not in path.parents):
            raise info[1]
        # Deleting a name needs write access to its parent. Changing the
        # entry itself could change a link target outside the job.
        parent = os.open(path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fchmod(parent, os.fstat(parent).st_mode | stat.S_IWUSR)
            action(path.name, dir_fd=parent)
        finally:
            os.close(parent)

    try:
        shutil.rmtree(folder, onerror=retry)
    except OSError as error:
        # The caller needs the original exit status even after a cleanup failure.
        print(f"Could not remove {folder}: {error}", file=sys.stderr)


def receive(args):
    # An earlier launcher can still be preparing its pack when this file changes.
    framed = args[:1] == ["--status"]
    if framed:
        args = args[1:]
    guard, identity, commit, size, memory, seconds, *rest = args
    stamp = None
    late = rest[:1] == ["--late"]
    if late:
        rest.pop(0)
    elif rest and rest[0].startswith("--arroyo="):
        stamp = int(rest.pop(0).split("=", 1)[1])
        if stamp < 1:
            raise ValueError("Missing quiet reading for Arroyo")
    sender, requested, *command = rest
    if not re.fullmatch("[0-9a-f]{32}", identity) or not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("Expected a job ID and a snapshot commit")
    size, memory, seconds = int(size), int(memory), int(seconds)
    if min(size, memory, seconds) < 1 or not guard or not command:
        raise ValueError("Supply a pack, positive limits, a guard and a command")
    if stamp:
        small_job(memory, seconds, command)
        # The load may have changed during upload. Use the same guard as the
        # admission check and the command, before writing any checkout files.
        monitor = {"__name__": "runner_guard"}
        exec(compile(guard, "guard.py", "exec"), monitor)
        if not {"check_arroyo", "check_storage"} <= monitor.keys():
            raise ValueError("Arroyo requires the load and storage checks")
        try:
            stamp = monitor["check_arroyo"](stamp)
            monitor["check_storage"]()
        except monitor["HostBusy"] as error:
            print(f"Arroyo refused before checkout: {error}", file=sys.stderr)
            return 126
        except ValueError as error:
            raise ValueError(f"Arroyo storage check failed before checkout: {error}") from error
        if type(stamp) is not int or stamp < 1:
            raise ValueError("Arroyo supplied no quiet reading before checkout")
    elif os.uname().nodename.lower() == "arroyo":
        raise ValueError("Refusing an unmarked job on Arroyo before checkout")
    paths = json.loads(requested)
    results = {"__name__": "runner_results"}
    if sender:
        exec(compile(sender, "results.py", "exec"), results)
        paths = results["validate"](paths)
    elif paths != [] or framed:
        raise ValueError("Requested results without a sender")

    root = (Path.home() / "cauldron-runner").resolve()
    cache = root / ".cache"
    if not (cache / "node/bin/node").is_file():
        raise OSError("Run tools/runner/install.sh first")
    temp = root / ".work"
    temp.mkdir(exist_ok=True)
    job = root / "jobs" / identity
    job.parent.mkdir(exist_ok=True)
    with os.scandir(job.parent) as entries:
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                print(f"Existing job directory (may be active): {entry.name}", file=sys.stderr)
    metadata = root / (".git-" + identity)
    with os.scandir(root) as entries:
        for entry in entries:
            if re.fullmatch(r"\.git-[0-9a-f]{32}", entry.name) and entry.is_dir(follow_symlinks=False):
                print(f"Existing Git directory (may be active): {entry.name}", file=sys.stderr)
    with ExitStack() as cleanup:
        job.mkdir(mode=0o700)
        cleanup.callback(remove_directory, job)
        try:
            metadata.mkdir(mode=0o700)
            cleanup.callback(remove_directory, metadata)
            checkout(job, metadata, commit, size)
            (job / ".cache").symlink_to(cache, target_is_directory=True)
            (job / ".work").mkdir()
            work = Path(tempfile.mkdtemp(dir=temp, prefix="t."))
            cleanup.callback(remove_directory, work)
            if not stamp:
                prepare_editors(cache / "editor")
            info = Path("/proc/meminfo").read_text()
            free = re.search(r"^MemAvailable:\s+(\d+) kB$", info, re.MULTILINE)
            if not free or int(free[1]) < memory * 1024:
                print("Not enough free memory to start the job", file=sys.stderr)
                return 126
            status = execute(job, cache, work, guard, memory, seconds, command, stamp, late)
            if status is None:
                # No result, even if the job had already written some files.
                # A stalled diagnostic must not prevent removing this checkout.
                os.set_blocking(2, False)
                return 255 if framed else 125
            print(f"Job {identity} exited with status {status}", file=sys.stderr)
            # The command itself may exit with 125 or 126. Its result stream tells
            # the caller that setup completed, even if there are no files.
            if sender:
                sent = results["send"](job / ".work", sys.stdout.buffer, paths)
                for name in paths:
                    if name not in sent:
                        print(f"Missing result: {name}", file=sys.stderr)
            if framed:
                # Reserve exit 255 for a lost connection. The caller also needs
                # the command status and a complete result stream to accept a run.
                sys.stdout.buffer.write(bytes([status]))
                sys.stdout.buffer.flush()
                if status == 255:
                    return 0
            return status
        finally:
            # Neither a second stop nor a late hangup should interrupt directory removal.
            signal.pthread_sigmask(signal.SIG_BLOCK, STOPS)


def interrupted(number, frame):
    signal.pthread_sigmask(signal.SIG_BLOCK, STOPS)
    raise InterruptedError("The caller stopped the job")


if __name__ == "__main__":
    os.umask(0o077)
    for sig in STOPS:
        signal.signal(sig, interrupted)
    try:
        sys.exit(receive(sys.argv[1:]))
    except BrokenPipeError:
        # Prevent a second flush of the closed output pipe at interpreter shutdown.
        with open(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), 1)
        sys.exit(125)
    except (ValueError, OSError, EOFError, subprocess.CalledProcessError) as error:
        print(f"Runner: {error}", file=sys.stderr)
        sys.exit(125)
