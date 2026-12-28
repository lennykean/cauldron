"""Pack the current worktree as one commit without its history or configuration.

    python3 tools/runner/snapshot.py FILE.pack [--include tests/fixture.txt] [--without tests/local.txt]

The report on stdout stays with the caller. Only the pack goes to a worker.
"""
import argparse
import json
import os
from pathlib import Path
import posixpath
import stat
import subprocess
import sys
import tempfile


SOURCE = {".c", ".cpp", ".css", ".go", ".h", ".html", ".java", ".js", ".mjs", ".py",
          ".rs", ".sh", ".ts", ".tsx", ".wat"}
PRIVATE = {".aws", ".cache", ".config", ".docker", ".git", ".gitconfig", ".idea", ".netrc",
           ".ssh", ".work", "credentials", "credentials.json", "id_ed25519", "id_rsa", "node_modules",
           "auth.json", "config.json", "private", "scratch", "secrets.json", "settings.json"}
PRIVATE_EXTENSIONS = {".cer", ".crt", ".env", ".jks", ".kdbx", ".key", ".keystore",
                      ".log", ".p12", ".pem", ".pfx", ".ppk", ".secret"}


# The repository ships these public examples for the image tests. Neither a
# new path nor a replacement at a known path is allowed by these exceptions.
PUBLIC = {
    "templates/python-api/.env.example": "2ec5faad21238fa1fb27861ee3d6fc3de78f50d9",
    "templates/web-app/.env.example": "921a9664ca1049b5bd930bb8f2fe281cf623a208",
}
for image in ("nginx", "node", "python"):
    PUBLIC[f"tests/images/{image}/tls-cert.pem"] = "e8220e863263ba356e0b9f53ec8681f2b50af0c0"
    PUBLIC[f"tests/images/{image}/tls-key.pem"] = "e6b94ea05a0e6278fab037b7f9fe6c7e449ad80a"


def git(*args, data=None, output=subprocess.PIPE, **extra):
    env = dict(PATH=os.environ["PATH"], GIT_OPTIONAL_LOCKS="0",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", **extra)
    return subprocess.run(["git", *args], env=env, input=data, stdout=output, check=True).stdout


def paths(data):
    return {os.fsdecode(name) for name in data.split(b"\0") if name}


def private(path):
    parts = path.lower().split("/")
    return (bool(PRIVATE.intersection(parts)) or parts[-1].startswith(".env") or
            posixpath.splitext(parts[-1])[1] in PRIVATE_EXTENSIONS)


def select_files(tracked, candidates, include, without, staged, fixtures):
    roots = {name.split("/")[0] for name in tracked if "/" in name}
    selected = set()
    links = {}
    for name in candidates:
        if name in without or (private(name) and name not in fixtures):
            continue
        path = Path(name)
        if name not in tracked:
            # New source files under known project folders are ordinary WIP.
            # Other new files, such as test data, need an exact path.
            if path.parts[0] not in roots or any(p.startswith(".") for p in path.parts):
                continue
            if path.suffix not in SOURCE and name not in include:
                continue
        if any(parent.is_symlink() for parent in path.parents):
            raise ValueError(f"Cannot pack a path below a link: {name}")
        try:
            mode = path.lstat().st_mode
        except FileNotFoundError:
            continue  # Deleted from the worktree.
        if stat.S_ISREG(mode):
            selected.add(name)
        elif stat.S_ISLNK(mode):
            target = os.readlink(path)
            if not posixpath.isabs(target):
                links[name] = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
    # Only direct links to an included file. Never follow a link to get its bytes.
    selected |= {name for name, target in links.items() if target in selected}
    if include - selected:
        raise ValueError(f"Cannot include {sorted(include - selected)}")
    if without - candidates:
        raise ValueError(f"No such project file: {sorted(without - candidates)}")
    missing = [name for name in candidates - selected - without
               if name in staged or (name not in tracked and name.split("/")[0] in roots)]
    if missing:
        raise ValueError(f"Choose --include NAME or --without NAME for {sorted(missing)}. "
                         "Private files can only be left out.")
    for name in sorted(candidates - selected):
        print(f"Excluded {name}", file=sys.stderr)
    return selected


def snapshot(destination, include=(), without=()):
    """Create a new Path atomically or write to the caller's open binary file."""
    if git("rev-parse", "--show-prefix").strip():
        raise ValueError("Run from the root of the worktree")
    source = git("rev-parse", "HEAD").decode().strip()
    tracked = paths(git("ls-tree", "-rz", "--name-only", source))
    candidates = paths(git("ls-files", "-z", "--cached", "--others", "--exclude-standard"))
    staged = paths(git("diff", "--cached", "--no-renames", "--name-only", "-z", source))
    fixtures = set()
    for entry in git("ls-tree", "-rz", source, "--", *PUBLIC).split(b"\0")[:-1]:
        record, name = entry.split(b"\t", 1)
        if record.split()[2].decode() == PUBLIC.get(os.fsdecode(name)):
            fixtures.add(os.fsdecode(name))
    fixtures -= paths(git("diff", "--name-only", "-z", source, "--", *PUBLIC))
    selected = select_files(tracked, candidates, set(include), set(without), staged, fixtures)
    # A private repository keeps even temporary objects out of the caller's Git
    # database. No refs, parents, original commit messages or authors are copied.
    with tempfile.TemporaryDirectory() as folder:
        git("init", "-q", "--bare", folder)
        job = dict(GIT_DIR=folder, GIT_WORK_TREE=os.getcwd())
        names = b"".join(os.fsencode(name) + b"\0" for name in sorted(selected))
        git("update-index", "--add", "-z", "--stdin", data=names, **job)
        tree = git("write-tree", **job).decode().strip()
        # Verify the links actually recorded in Git, even if a file changed
        # between the directory checks and update-index.
        entries = git("ls-files", "--stage", "-z", **job).split(b"\0")[:-1]
        for entry in entries:
            record, name = entry.split(b"\t", 1)
            if os.fsdecode(name) in fixtures and record.split()[1].decode() != PUBLIC[os.fsdecode(name)]:
                raise ValueError(f"Fixture has changed: {os.fsdecode(name)}")
        files = {os.fsdecode(entry.split(b"\t", 1)[1]) for entry in entries if entry.startswith(b"100")}
        for name in selected - files:
            target = os.fsdecode(git("cat-file", "blob", f"{tree}:{name}", **job))
            if posixpath.normpath(posixpath.join(posixpath.dirname(name), target)) not in files:
                raise ValueError(f"Link has changed: {name}")
        # Keep project npm settings only if identical to the committed files.
        for name in selected:
            if posixpath.basename(name) == ".npmrc":
                if git("rev-parse", f"{source}:{name}") != git("rev-parse", f"{tree}:{name}", **job):
                    raise ValueError(f"Refusing changed settings in {name}")
        date = git("log", "-1", "--format=%ct", source).decode().strip() + " +0000"
        for role in ("AUTHOR", "COMMITTER"):
            job[f"GIT_{role}_NAME"] = "Cauldron Runner"
            job[f"GIT_{role}_EMAIL"] = "runner@example.invalid"
            job[f"GIT_{role}_DATE"] = date
        commit = git("commit-tree", tree, "-m", f"Worktree of {source}", **job).decode().strip()

        def write(pack):
            git("pack-objects", "--threads=2", "--stdout", "--revs",
                data=f"{commit}\n".encode(), output=pack, **job)

        if isinstance(destination, Path):
            with tempfile.NamedTemporaryFile(dir=destination.parent) as pack:
                write(pack)
                os.link(pack.name, destination)
        else:
            write(destination)
    return dict(source=source, commit=commit, excluded=sorted(candidates - selected),
                added=sorted(selected - tracked))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("destination", type=Path)
    parser.add_argument("--include", action="append", default=[])
    parser.add_argument("--without", action="append", default=[])
    options = parser.parse_args()
    try:
        print(json.dumps(snapshot(options.destination, options.include, options.without)))
    except ValueError as error:
        parser.error(str(error))
