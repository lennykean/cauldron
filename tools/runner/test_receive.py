"""Offline runner tests. A local Git pack, an empty home and stand-ins for Linux and the caller."""
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

import results


ROOT = Path(__file__).resolve().parents[2]
ID = "c" * 32
LINUX = """
from pathlib import Path
original = Path.read_text
def read(self, *a, **kw):
    if str(self) == '/proc/meminfo':
        return 'MemTotal: 999999 kB\\nMemAvailable: 131072 kB\\n'
    return original(self, *a, **kw)
Path.read_text = read
"""
GUARD = """
import subprocess, sys
assert sys.argv[1:6] == ['--memory=128', '--time=8', 'nice', '-n', '10']
if sys.stdin.buffer.read(1) != b'.':
    sys.exit(125)
sys.exit(subprocess.call(sys.argv[3:], stdin=subprocess.DEVNULL))
"""
RESULTS = Path(__file__).with_name("results.py").read_text()
COMMAND = """
import os, subprocess, sys
from pathlib import Path
here = Path.cwd()
shared = Path.home() / 'cauldron-runner'
assert here == shared / 'jobs' / ('c' * 32)
assert here.stat().st_mode & 0o077 == 0
assert (here / '.cache').samefile(shared / '.cache')
temp = Path(os.environ['TMPDIR'])
assert temp.parent == shared / '.work' and temp.stat().st_mode & 0o077 == 0
assert not subprocess.check_output(['git','status','--porcelain'])
assert os.environ['CAULDRON_MAIN'] == str(shared)
assert os.environ['RUSTUP_HOME'] == str(shared / '.cache/rustup')
assert os.environ['CARGO_HOME'] == str(shared / '.cache/cargo')
metadata = Path(subprocess.check_output(['git', 'rev-parse', '--absolute-git-dir'], text=True).strip())
assert metadata == shared / ('.git-' + here.name)
assert metadata.stat().st_mode & 0o077 == 0
assert os.environ['DOCKER_CONTEXT'] == 'cauldron'
assert os.environ['npm_config_cache'] == str(shared / '.cache/npm')
assert all(os.environ[name] == '3' for name in ['JOBS','GOMAXPROCS','RAYON_NUM_THREADS','CARGO_BUILD_JOBS'])
assert os.environ['BINARYEN_CORES'] == '1' and os.environ['HEADED'] == '0'
assert sys.argv[1] == 'one $* literal' and sys.stdin.read() == ''
subprocess.run(['node','--input-type=module','-e',
    "import {cacheDir} from './tools/cache.ts'; import {workDir} from './editor/scripts/paths.mjs'; "
    "if (cacheDir !== process.env.HOME + '/cauldron-runner/.cache' || workDir !== cacheDir + '/editor') process.exit(1)"], check=True)
print('command output')
print('diagnostic', file=sys.stderr)
(here / '.work/answer.log').write_bytes(b'log bytes')
(temp / 'chrome').mkdir()
sys.exit(7)
"""


class ReceiveTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        home = Path(folder.name).resolve()
        env = dict(HOME=str(home), PATH="/usr/bin:/bin", GIT_CONFIG_NOSYSTEM="1")
        repo = home / "source"
        (repo / "tools/runner").mkdir(parents=True)
        (repo / "editor/scripts").mkdir(parents=True)
        for name in ("paths.mjs", "published.mjs"):
            shutil.copyfile(ROOT / "editor/scripts" / name, repo / "editor/scripts" / name)
        for name in ("env.sh", "cache.ts", "chrome.ts"):
            shutil.copyfile(ROOT / "tools" / name, repo / "tools" / name)
        (repo / "tools/runner/guard.py").write_text("raise RuntimeError('wrong guard')")
        (repo / "tools/runner/results.py").write_text("raise RuntimeError('wrong sender')")

        def git(*args, data=None):
            return subprocess.check_output(["git", *args], input=data, cwd=repo, env=env)

        git("init", "-q")
        git("add", ".")
        git("-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "-qm", "fixture")
        cls.commit = git("rev-parse", "HEAD").decode().strip()
        cls.pack = git("pack-objects", "--stdout", "--revs", data=b"HEAD\n")

    def setUp(self):
        top = tempfile.TemporaryDirectory()
        self.addCleanup(top.cleanup)
        self.home = Path(top.name).resolve()
        self.env = dict(HOME=str(self.home), PATH="/usr/bin:/bin", GIT_CONFIG_NOSYSTEM="1")
        self.runner = self.home / "cauldron-runner"
        cache = self.runner / ".cache"
        (cache / "node/bin").mkdir(parents=True)
        (cache / "node/bin/node").symlink_to(shutil.which("node"))
        uname = cache / "node/bin/uname"
        uname.write_text('#!/bin/sh\nif test "$1" = -m; then echo x86_64; else echo Linux; fi\n')
        uname.chmod(0o700)
        self.marker = cache / "keep"
        self.marker.write_text("reused")
        self.other = self.runner / "jobs/neighbour"
        self.other.mkdir(parents=True)
        (self.other / "old.log").write_text("still here")
        (self.runner / ".work").mkdir()

    def args(self, *, memory=128, commit=None, identity=ID, results=RESULTS, guard=GUARD,
             setup="", command=COMMAND, names='["answer.log"]'):
        program = LINUX + setup + Path(__file__).with_name("receive.py").read_text()
        return [sys.executable, "-B", "-c", program, guard, identity, commit or self.commit,
                str(len(self.pack)), str(memory), "8", results, names, sys.executable, "-c", command, "one $* literal"]

    def clean(self):
        self.assertEqual(self.marker.read_text(), "reused")
        self.assertEqual(list((self.runner / "jobs").iterdir()), [self.other])
        self.assertEqual((self.other / "old.log").read_text(), "still here")
        self.assertFalse(list((self.runner / ".work").iterdir()))
        self.assertFalse(list(self.runner.glob(".git-*")))

    def receive(self, code, *, data=None, **options):
        child = subprocess.run(self.args(**options), input=self.pack + b"." if data is None else data,
                               cwd=self.home, env=self.env, capture_output=True, timeout=10)
        self.assertEqual(child.returncode, code, child.stderr)
        self.clean()
        return child

    def log(self, child):
        with tempfile.TemporaryDirectory(dir=self.home) as directory:
            folder = Path(directory)
            sent = results.receive(folder, io.BytesIO(child.stdout), ["answer.log"])
            return (folder / "answer.log").read_bytes() if sent else None

    def test_run_and_collect_even_on_failure(self):
        child = self.receive(7)
        self.assertEqual(self.log(child), b"log bytes")
        self.assertEqual(child.stderr.count(b"command output"), 1)
        self.assertIn(b"diagnostic", child.stderr)

    def editor(self, folder="builds", version="A"):
        build = self.runner / ".cache/editor" / folder / ("a" * 16)
        for file in ["out/vs/code/browser/chromeExtension/workbench.js", "out/vs/cauldron/extension-host.js",
                     "extensions/version", "node_modules/version"]:
            (build / file).parent.mkdir(parents=True, exist_ok=True)
            (build / file).write_text(version)
        os.utime(build, (7, 7))
        return build

    def test_editor_links_survive_legacy_cleanup_and_a_replacement(self):
        web = self.editor()
        kept = web.parents[1] / "kept" / web.name
        (web / "extensions/link").symlink_to("version")
        self.receive(0, command="pass", names="[]")
        self.assertTrue((web / "extensions/version").samefile(kept / "extensions/version"))
        shutil.rmtree(web)
        check = f"""
from pathlib import Path
web = Path('.cache/editor/builds/{web.name}')
assert web.stat().st_mtime == 7
assert (web / 'extensions/link').is_symlink()
assert (web / 'extensions/link').read_text() == 'A'
"""
        child = self.receive(0, identity="b"*32, command=check, names="[]")
        self.assertIn(b"Restored editor " + web.name.encode(), child.stderr)
        self.assertTrue((web / "node_modules/version").samefile(kept / "node_modules/version"))
        shutil.rmtree(web)
        self.editor(version="B")
        self.receive(0, command="pass", names="[]")
        shutil.rmtree(web)
        self.receive(0, command="pass", names="[]")
        for file in ("extensions/version", "node_modules/version", "out/vs/cauldron/extension-host.js"):
            self.assertEqual((web / file).read_text(), "B")
        self.assertFalse((web / "extensions/link").exists())

    def test_editor_setup_stops_before_exposing_partial_output(self):
        saved = self.editor("kept")
        web = saved.parents[1] / "builds" / saved.name
        fail = """
import os
link = os.link
def link_some(source, destination, **kwargs):
    if 'extension-host.js' in str(source): raise OSError('fixture disk full')
    return link(source, destination, **kwargs)
os.link = link_some
"""
        child = self.receive(0, setup=fail, command="print('plain command ran')", names="[]")
        self.assertIn(b"plain command ran", child.stderr)
        self.assertIn(b"fixture disk full", child.stderr)
        self.assertIn(saved.name.encode(), child.stderr)
        self.assertFalse(web.exists())
        self.receive(0, command="pass", names="[]")
        self.assertTrue(web.is_dir())

    def test_editor_hit_runs_while_an_unrelated_writer_holds_the_source(self):
        import sqlite3
        ready = self.editor()
        missing = ready.parent / ("b" * 16)
        shutil.copytree(ready, missing)
        self.receive(0, command="pass", names="[]")
        db = sqlite3.connect(ready.parents[1] / "source.sqlite")
        self.addCleanup(db.close)
        db.execute("BEGIN IMMEDIATE")
        child = self.receive(0, command="pass", names="[]",
                             setup="import sqlite3\nsqlite3.connect = lambda *a, **k: sys.exit('Unexpected lock')\n")
        self.assertNotIn(b"deferred", child.stderr)
        new = ready.parent / ("c" * 16)
        shutil.copytree(ready, new)
        child = self.receive(0, command="pass", names="[]")
        self.assertIn(b"deferred", child.stderr)
        self.assertIn(new.name.encode(), child.stderr)
        shutil.rmtree(missing)
        child = self.receive(0, command="print('no editor')", names="[]")
        self.assertIn(b"source lock", child.stderr)
        self.assertLess(child.stderr.index(missing.name.encode()), child.stderr.index(b"no editor"))
        lookup = """
import subprocess, sys
sys.exit(subprocess.call(['node', '--input-type=module', '-e', '''
import fs from 'node:fs';
import {join} from 'node:path';
import {buildsDir, desktopExtensionsDir} from './editor/scripts/paths.mjs';
import {readPublished} from './editor/scripts/published.mjs';
fs.mkdirSync(desktopExtensionsDir,{recursive:true});
if (!readPublished(join(buildsDir,'KEY'), () => true)) throw new Error('Cold');
''']))
"""
        self.receive(0, command=lookup.replace("KEY", ready.name), names="[]")
        child = self.receive(1, command=lookup.replace("KEY", missing.name), names="[]")
        self.assertNotIn(b"Error: Cold", child.stderr)
        self.assertIn(b"awaiting restore", child.stderr)
        self.assertNotIn(b"Retry after the source lock is released", child.stderr)
        db.close()
        self.receive(0, command=lookup.replace("KEY", missing.name), names="[]")
        self.assertTrue((ready.parents[1] / "kept" / new.name).exists())

    def test_editor_does_not_publish_an_incomplete_or_replacing_generation(self):
        saved = self.editor("kept")
        editor = saved.parents[1]
        web = editor / "builds" / saved.name
        (editor / "replacing.json").write_text('{"to":"builds/' + saved.name + '"}')
        child = self.receive(0, command="print('plain command ran')", names="[]")
        self.assertIn(b"replacing.json", child.stderr)
        self.assertFalse(web.exists())
        (editor / "replacing.json").unlink()
        (saved / "out/vs/cauldron/extension-host.js").unlink()
        child = self.receive(0, command="print('plain command ran')", names="[]")
        self.assertIn(b"extension-host.js", child.stderr)
        self.assertFalse(web.exists())

    def test_editor_backup_errors_leave_other_builds_and_commands_usable(self):
        good = self.editor()
        editor = good.parents[1]
        kept = editor / "kept"
        for name in "bcde":
            shutil.copytree(good, good.parent / (name * 16))
        (good.parent / ("b" * 16) / "extensions/version").unlink()
        (good.parent / ("b" * 16) / "extensions").rmdir()
        (editor / "replacing.json").write_text("{")
        fail = """
import errno, os
link = os.link
def disk_full(src, dest, **kwargs):
    if 'd' * 16 in str(src) and 'extension-host.js' in str(src):
        raise OSError(errno.ENOSPC, 'fixture full disk')
    return link(src, dest, **kwargs)
os.link = disk_full
"""
        child = self.receive(0, setup=fail, command="print('plain command ran')", names="[]")
        for name in [b"replacing.json", b"b"*16, b"d"*16, b"fixture full disk", b"plain command ran"]:
            self.assertIn(name, child.stderr)
        for key in "bd":
            self.assertFalse((kept / (key * 16)).exists())
        for key in "ace":
            self.assertEqual((kept / (key * 16) / "extensions/version").read_text(), "A")

    def test_editor_setup_deadline_leaves_a_private_copy_for_the_next_job(self):
        ready = self.editor()
        kept = ready.parents[1] / "kept"
        other = ready.parent / ("c" * 16)
        shutil.copytree(ready, other)
        setup = """
import os, signal
def deadline(*args, **kwargs):
    assert signal.alarm(0) in (11, 12)
    os.kill(os.getpid(), signal.SIGALRM)
os.link = deadline
"""
        child = self.receive(0, setup=setup, command="print('plain command ran')", names="[]")
        for name in (b"12 seconds", ready.name.encode(), other.name.encode(), b"plain command ran"):
            self.assertIn(name, child.stderr)
        self.assertFalse((kept / ready.name).exists())
        self.receive(0, command="pass", names="[]")
        for key in (ready.name, other.name):
            self.assertEqual((kept / key / "node_modules/version").read_text(), "A")

    def test_editor_setup_interrupt_never_runs_the_command(self):
        ready = self.editor()
        for stop in ("os.kill(os.getpid(), signal.SIGTERM)", "raise InterruptedError('fixture stop')"):
            with self.subTest(stop=stop):
                setup = f"import os, signal\ndef stop(*a, **kw): {stop}\nos.link = stop\n"
                child = self.receive(125, setup=setup, command="print('unexpected command')", names="[]")
                self.assertNotIn(b"unexpected command", child.stderr)
                self.assertFalse((ready.parents[1] / "kept" / ready.name).exists())

    def test_editor_setup_recovers_journal_before_using_old_backup_or_packs(self):
        import json
        web = self.editor(version="new")
        kept = self.editor("kept", "old")
        editor = web.parents[1]
        identity = f"{web.stat().st_dev}-{web.stat().st_ino}"
        old = editor / "retired-builds" / identity
        old.parent.mkdir()
        web.rename(old)
        journal = editor / "replacing.json"
        journal.write_text(json.dumps(dict(to=f"builds/{web.name}", id=identity)))
        check = """
import subprocess
subprocess.run(['node', '--input-type=module', '-e', '''
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {buildsDir} from './editor/scripts/paths.mjs';
import {readPublished} from './editor/scripts/published.mjs';
const web = join(buildsDir,'a'.repeat(16));
const read = (...names) => fs.readFileSync(join(...names),'utf8');
const versions = readPublished(web,(build,packs) => [
    read(build,'out/vs/cauldron/extension-host.js'),
    read(build,'out/vs/code/browser/chromeExtension/workbench.js'),
    read(build,'extensions/version'), read(build,'node_modules/version'), read(packs,'fixture')]);
assert.deepEqual(versions,Array(5).fill('new'));
'''], check=True)
"""
        packs = editor / "extensions-1.151.1"
        packs.mkdir()
        (packs / "fixture").write_text("new")
        child = self.receive(0, command=check, names="[]")
        self.assertIn(b"Recovered interrupted publication", child.stderr)
        self.assertFalse(journal.exists())
        self.assertTrue((web / "extensions/version").samefile(kept / "extensions/version"))
        shutil.rmtree(web)
        self.receive(0, command=check, names="[]")

    def test_editor_interruption_while_retiring_old_links_never_exposes_a_partial_copy(self):
        web = self.editor(version="current")
        self.editor("kept", "previous")
        interrupt = """
import shutil
from pathlib import Path
original_remove = shutil.rmtree
def stop(folder, *a, **kwargs):
    path = Path(folder)
    if path.parent.name == 'kept':
        (path / 'extensions/version').unlink()
        raise OSError('interrupted old copy cleanup')
    return original_remove(folder, *a, **kwargs)
shutil.rmtree = stop
"""
        child = self.receive(0, setup=interrupt, command="print('plain command ran')", names="[]")
        self.assertIn(b"interrupted old copy cleanup", child.stderr)
        shutil.rmtree(web)
        self.receive(0, command="pass", names="[]")
        self.assertEqual((web / "extensions/version").read_text(), "current")
        self.assertEqual((web / "node_modules/version").read_text(), "current")

    def test_editor_receiver_respects_the_publishers_emergency_eviction(self):
        web = self.editor()
        kept = web.parents[1] / "kept" / web.name
        write = """
import subprocess
subprocess.run(['node', '--input-type=module', '-e', '''
import fs from 'node:fs';
import {join} from 'node:path';
import {buildsDir,workDir} from './editor/scripts/paths.mjs';
import {publish} from './editor/scripts/published.mjs';
import {DatabaseSync} from 'node:sqlite';
const db = new DatabaseSync(join(workDir, 'source.sqlite'));
db.exec('BEGIN IMMEDIATE');
const first = join(buildsDir, 'a'.repeat(16));
const copy = join(workDir, 'kept', 'a'.repeat(16));
if (fs.statSync(join(copy,'extensions/version')).ino !== fs.statSync(join(first,'extensions/version')).ino) {
    throw new Error('Missing backup before emergency eviction');
}
fs.cpSync(first, '.work/editor', {recursive:true});
fs.statfsSync = () => ({bavail:14n, bsize:1000000000n});
publish('.work/editor', join(buildsDir, 'b'.repeat(16)), () => [first]);
db.close();
'''], check=True)
"""
        child = self.receive(0, command=write, names="[]")
        self.assertIn(b"below 15 GB", child.stderr)
        self.assertFalse(kept.exists())
        self.assertFalse(web.exists())
        self.receive(0, command="pass", names="[]")
        self.assertFalse(web.exists())
        self.assertTrue((web.parent / ("b"*16)).is_dir())

    def test_editor_disk_budget_is_set_in_the_job_only(self):
        self.env["CAULDRON_EDITOR_FREE_GB"] = "1"
        command = """
import subprocess
subprocess.run(['node', '-e',
    "require('node:assert/strict').equal(process.env.CAULDRON_EDITOR_FREE_GB, '40')"], check=True)
"""
        self.receive(0, command=command, names="[]")
        self.assertEqual(self.env["CAULDRON_EDITOR_FREE_GB"], "1")

    def test_stable_tool_paths_after_a_different_job(self):
        # Stand in for kernel/rust-std/sysroot.sh and pnpm. Their generated
        # files store absolute paths that must survive removing this checkout.
        write = """
import os
from pathlib import Path
cache = Path(os.environ['CAULDRON_MAIN']) / '.cache'
rust = Path(os.environ['RUSTUP_HOME'])
root = cache / 'rust-std/example'
root.mkdir(parents=True)
for file, target in [('rustc-path', rust/'bin/rustc'), ('c-library-path', cache/'wosix-sysroot/example'),
                     ('linker-path', root/'bin/linker'), ('store', cache/'editor/xdg/data/pnpm/store')]:
    target.parent.mkdir(parents=True, exist_ok=True)
    target.touch()
    (root/file).write_text(str(target))
(root/'host').symlink_to(rust/'bin')
"""
        self.receive(0, identity='b'*32, command=write)
        check = """
import os
from pathlib import Path
cache = Path(os.environ['CAULDRON_MAIN']) / '.cache'
root = cache / 'rust-std/example'
for file in ['rustc-path', 'c-library-path', 'linker-path', 'store']:
    target = Path((root/file).read_text())
    assert target.is_file() and target.is_relative_to(cache), target
assert (root/'host/rustc').is_file()
"""
        self.receive(0, command=check)

    def test_existing_metadata_is_never_taken_over(self):
        other = self.runner / ('.git-' + ID)
        other.mkdir()
        marker = other / 'keep'
        marker.write_text('held')
        child = subprocess.run(self.args(command="pass"), input=self.pack + b".", cwd=self.home, env=self.env,
                               capture_output=True, timeout=10)
        self.assertEqual(child.returncode, 125, child.stderr)
        self.assertIn(other.name.encode(), child.stderr)
        self.assertIn(b'may be active', child.stderr)
        self.assertEqual(marker.read_text(), 'held')
        marker.unlink()
        other.rmdir()
        self.clean()

    def test_without_collection(self):
        self.assertEqual(self.receive(7, results="", names="[]").stdout, b"")

    def test_timeout_keeps_the_log(self):
        guard = '''
import subprocess, sys
try:
    subprocess.run(sys.argv[3:], timeout=1, check=True)
except subprocess.TimeoutExpired:
    sys.exit(124)
'''
        command = "import time; open('.work/answer.log','wb').write(b'before timeout'); time.sleep(10)"
        child = self.receive(124, guard=guard, command=command)
        self.assertEqual(self.log(child), b"before timeout")

    def test_closed_output_pipe(self):
        reader, writer = os.pipe()
        os.close(reader)
        try:
            child = subprocess.run(self.args(), input=self.pack + b".", cwd=self.home, env=self.env,
                                   stdout=writer, stderr=subprocess.PIPE, timeout=10)
        finally:
            os.close(writer)
        self.assertEqual(child.returncode, 125, child.stderr)
        self.clean()

    def test_reserved_exit_codes(self):
        for code in [0, 124, 125, 126, 255]:
            with self.subTest(status=code):
                command = f"open('.work/answer.log','wb').write(b'once'); print('ran'); exit({code})"
                child = self.receive(code, command=command)
                self.assertEqual(self.log(child), b"once")
                self.assertEqual(child.stderr.count(b"ran\n"), 1)

    def test_status_protocol_is_opt_in_for_older_launchers(self):
        command = "exit(255)"
        legacy = self.receive(255, command=command)
        args = self.args(command=command)
        args.insert(4, "--status")
        new = subprocess.run(args, input=self.pack + b".", cwd=self.home, env=self.env,
                             capture_output=True, timeout=10)
        self.assertEqual(new.returncode, 0, new.stderr)
        self.assertEqual(new.stdout, legacy.stdout + bytes([255]))
        self.clean()

    def test_disconnect_during_upload(self):
        child = self.receive(125, data=self.pack[:-1])
        self.assertIn(b"ended early", child.stderr)

    def test_disconnect_before_command(self):
        child = self.receive(125, data=self.pack)
        self.assertIn(b"answer.log", child.stderr)
        self.assertIsNone(self.log(child))

    def test_unmarked_job_on_arroyo_stops_before_checkout(self):
        setup = "import os\nos.uname = lambda: type('Host', (), dict(nodename='ARROYO'))\n"
        child = self.receive(125, setup=setup, command="print('unexpected command')", names="[]")
        self.assertIn(b"unmarked job on Arroyo before checkout", child.stderr)
        self.assertNotIn(b"unexpected command", child.stderr)

    def test_editor_compiler_marker_does_not_limit_other_go_commands(self):
        self.env.update(CAULDRON_RUNNER="previous", GOMEMLIMIT="400MiB", GOGC="85")
        for host in ("seattle", "other"):
            with self.subTest(host=host):
                setup = ("import os\n"
                         f"os.uname = lambda: type('System', (), dict(nodename={host!r}))\n")
                child = self.receive(0, setup=setup, names="[]", command="""
import os
print(os.environ.get("CAULDRON_RUNNER"), os.environ["GOMEMLIMIT"], os.environ["GOGC"])
""")
                expected = host + " 400MiB 85"
                self.assertIn(expected.encode(), child.stderr)
                print("Other command received", expected)

    def test_upload_idle(self):
        child = self.receive(125, setup="import select\nselect.select = lambda a,b,c,t: ([],[],[])\n")
        self.assertIn(b"30 seconds", child.stderr)

    def test_checkout_failure(self):
        self.receive(125, commit="d" * 40)

    def test_memory_changed(self):
        child = self.receive(126, memory=129)
        self.assertFalse(child.stdout)
        self.assertIn(b"memory", child.stderr)

    def test_existing_job(self):
        self.other = self.other.rename(self.runner / "jobs" / ID)
        self.receive(125)

    def test_job_and_result_names(self):
        for name in ["", "invalid", "../neighbour"]:
            with self.subTest(name=name):
                self.receive(125, identity=name)
        child = self.receive(125, names='["../bad.log"]', command="print('executed')")
        self.assertNotIn(b"executed", child.stderr)

    def test_silent_caller_with_full_output(self):
        # Use the guard's real disconnect handler. Fill the connection without
        # starting a Linux process tree in this portable test.
        guard = "__name__ = 'worker'\n" + Path(__file__).with_name("guard.py").read_text() + """
def run(command, *, report):
    if report is not True:
        raise AssertionError("Expected the receiver to request memory reports")
    Path('.work/answer.log').write_bytes(b'partial')
    os.set_blocking(2, False)
    try:
        for chunk in (b'x' * 4096, b'x'):
            try:
                while True:
                    os.write(2, chunk)
            except BlockingIOError:
                continue
    finally:
        os.set_blocking(2, True)
    raise Disconnected('The caller stopped answering')
sys.exit(main())
"""
        for framed in (False, True):
            with self.subTest(framed=framed):
                args = self.args(guard=guard)
                if framed:
                    args.insert(4, "--status")
                with subprocess.Popen(args, stdin=subprocess.PIPE, cwd=self.home, env=self.env,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
                    child.stdin.write(self.pack + b".")
                    child.stdin.flush()
                    try:
                        self.assertEqual(child.wait(timeout=4), 255 if framed else 125)
                    except subprocess.TimeoutExpired:
                        self.fail("The receiver waited on the full pipe instead of removing the job")
                    finally:
                        if child.poll() is None:
                            child.kill()
                    out, err = child.communicate(timeout=2)
                    self.assertIn(b"x" * 4096, err)
                    self.assertFalse(out)
                self.clean()

    def test_lost_guard_does_not_publish_partial_results(self):
        guard = "__name__ = 'worker'\n" + Path(__file__).with_name("guard.py").read_text() + """
def run(command, *, report):
    if report is not True:
        raise AssertionError("Expected the receiver to request memory reports")
    Path('.work/answer.log').write_bytes(b'partial')
    raise Disconnected('The caller closed the connection')
sys.exit(main())
"""
        child = self.receive(125, guard=guard)
        self.assertIn(b"closed the connection", child.stderr)
        self.assertFalse(child.stdout)

    def test_full_disk(self):
        setup = """
import errno, tempfile
def no_space(*args, **kw):
    raise OSError(errno.ENOSPC, 'No space left')
tempfile.TemporaryFile = no_space
"""
        child = self.receive(125, setup=setup)
        self.assertIn(b"No space left", child.stderr)

    def test_read_only_directories(self):
        # A module cache has read-only directories. A link in one of them
        # must not give the job permission to change its target.
        self.other.chmod(0o555)
        self.addCleanup(self.other.chmod, 0o700)
        command = """
from pathlib import Path
import os
for root in (Path.cwd(), Path(os.environ['TMPDIR'])):
    cache = root / 'pkg'
    folder = cache / 'mod'
    folder.mkdir(parents=True)
    (folder / 'source').write_text('read only')
    folder.chmod(0o555)
    cache.chmod(0o555)
links = Path('links')
links.mkdir()
(links / 'neighbour').symlink_to(Path.cwd().parent / 'neighbour')
links.chmod(0o555)
Path('.work/answer.log').write_text('built')
"""
        child = self.receive(0, command=command)
        self.assertEqual(self.log(child), b"built")
        self.assertEqual(self.other.stat().st_mode & 0o777, 0o555)

    def test_persistent_cleanup_failure(self):
        setup = """
import os, shutil, sys
remove = os.unlink
def refuse(name, *args, **kwargs):
    if os.path.basename(name) == 'held':
        print('cannot unlink', file=sys.stderr)
        raise PermissionError('still in use')
    remove(name, *args, **kwargs)
os.unlink = refuse
"""
        command = """
from pathlib import Path
Path('held').touch()
Path('.work/answer.log').write_text('failed')
exit(7)
"""
        child = subprocess.run(self.args(setup=setup, command=command), input=self.pack + b".",
                               cwd=self.home, env=self.env, capture_output=True, timeout=10)
        self.assertEqual(child.returncode, 7, child.stderr)
        self.assertEqual(self.log(child), b"failed")
        leftover = self.runner / "jobs" / ID
        self.assertIn(str(leftover).encode(), child.stderr)
        self.assertIn(b"still in use", child.stderr)
        self.assertEqual(child.stderr.count(b"cannot unlink"), 2)
        self.assertTrue((leftover / "held").exists())
        self.assertEqual((self.other / "old.log").read_text(), "still here")
        self.assertEqual(self.marker.read_text(), "reused")
        self.assertFalse(list((self.runner / ".work").iterdir()))

    def test_previous_job(self):
        child = self.receive(0, command="pass")
        self.assertIn(b"neighbour", child.stderr)
        self.assertIn(b"may be active", child.stderr)

    def test_signals_during_cleanup(self):
        setup = """
import os, shutil, signal, sys
remove = shutil.rmtree
def remove_and_interrupt(folder, *args, **kwargs):
    print('removing', folder, file=sys.stderr)
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        os.kill(os.getpid(), sig)
    remove(folder, *args, **kwargs)
shutil.rmtree = remove_and_interrupt
"""
        child = self.receive(7, setup=setup)
        self.assertEqual(self.log(child), b"log bytes")
        self.assertEqual(child.stderr.count(b"removing "), 3)
        during_upload = """
import select
def stop(*args):
    os.kill(os.getpid(), signal.SIGHUP)
select.select = stop
"""
        child = self.receive(125, setup=setup + during_upload)
        self.assertIn(b"removing", child.stderr)

    def test_simultaneous_jobs(self):
        waiting = """
import os, sys
from pathlib import Path
Path('.work/started').write_text(os.environ['TMPDIR'])
sys.exit(125 if sys.stdin.buffer.read(1) == b'' else 0)
"""
        first = "b" * 32
        file = self.runner / "jobs" / first / ".work/started"
        with subprocess.Popen(self.args(identity=first, guard=waiting), stdin=subprocess.PIPE, cwd=self.home,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=self.env) as child:
            try:
                child.stdin.write(self.pack)
                child.stdin.flush()
                deadline = time.monotonic() + 5
                while child.poll() is None and time.monotonic() < deadline:
                    if file.exists() and file.stat().st_size:
                        break
                    time.sleep(0.02)
                temporary = Path(file.read_text())
                self.assertTrue(temporary.is_dir())
                metadata = self.runner / ('.git-' + first)
                self.assertTrue((metadata / 'HEAD').is_file())
                second = subprocess.run(self.args(), input=self.pack + b".", cwd=self.home, env=self.env,
                                        capture_output=True, timeout=10)
                self.assertEqual(second.returncode, 7, second.stderr)
                self.assertIn(first.encode(), second.stderr)
                self.assertIn(b"may be active", second.stderr)
                self.assertTrue(file.exists() and temporary.is_dir())
                self.assertTrue((metadata / 'HEAD').is_file())
                self.assertFalse((self.runner / ('.git-' + ID)).exists())
                self.assertFalse((self.runner / "jobs" / ID).exists())
            finally:
                child.stdin.close()
                child.wait(timeout=5)
        self.assertEqual(child.returncode, 125)
        self.clean()


if __name__ == "__main__":
    unittest.main()
