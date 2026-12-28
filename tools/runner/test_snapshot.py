"""Restore each pack offline in a repository with no other objects."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

TOOL = Path(__file__).resolve().with_name("snapshot.py")
ENVIRONMENT = dict(PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)


def git(where, *args, data=None):
    return subprocess.check_output(["git", *args], cwd=where, env=ENVIRONMENT, input=data)


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.source = self.root / "source"
        self.target = self.root / "target"
        self.pack = self.root / "snapshot.pack"
        for folder in (self.source, self.target):
            folder.mkdir()
            git(folder, "init", "-q")
        self.write("tests/first.ts", "first")
        self.write("tests/second.ts", "second")
        self.write("source/remove.c", "remove")
        self.write(".gitignore", "*.ignored\n")
        self.commit()

    def write(self, name, contents):
        path = self.source / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(contents)

    def commit(self):
        git(self.source, "add", ".")
        git(self.source, "-c", "user.name=Original", "-c", "user.email=original@example.invalid", "commit", "-qm", "Private history")

    def call(self, *options):
        return subprocess.run([sys.executable, "-B", TOOL, self.pack, *options],
                              cwd=self.source, env=ENVIRONMENT, capture_output=True, text=True)

    def restore(self, *options):
        head = git(self.source, "rev-parse", "HEAD")
        index = self.source / ".git/index"
        before = index.read_bytes()
        result = self.call(*options)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(index.read_bytes(), before)
        self.assertEqual(git(self.source, "rev-parse", "HEAD"), head)
        report = json.loads(result.stdout)
        self.assertEqual(report["source"], head.decode().strip())
        git(self.target, "index-pack", "--stdin", data=self.pack.read_bytes())
        git(self.target, "checkout", "-q", "-B", "job", report["commit"])
        self.assertEqual(git(self.target, "rev-list", "--count", "HEAD"), b"1\n")
        self.assertNotIn(b"Original", git(self.target, "cat-file", "commit", "HEAD"))
        return report

    def test_clean_is_reproducible(self):
        first = self.restore()
        self.assertEqual(git(self.target, "rev-parse", "HEAD^{tree}"), git(self.source, "rev-parse", "HEAD^{tree}"))
        self.pack.unlink()
        self.assertEqual(first, self.restore())

    def test_current_contents_without_touching_index(self):
        self.write("tests/first.ts", "staged")
        self.write("tests/second.ts", "also staged")
        self.write("source/added.sh", "#!/bin/sh\n")
        git(self.source, "add", ".")
        self.write("tests/second.ts", "unstaged")
        (self.source / "source/added.sh").chmod(0o755)
        (self.source / "source/remove.c").unlink()
        self.write("tests/story/new test.ts", "new")
        self.restore()
        for name, expected in [("tests/first.ts", "staged"), ("tests/second.ts", "unstaged"), ("tests/story/new test.ts", "new")]:
            self.assertEqual((self.target / name).read_text(), expected)
        self.assertFalse((self.target / "source/remove.c").exists())
        self.assertTrue(os.access(self.target / "source/added.sh", os.X_OK))
        self.assertEqual(git(self.source, "show", ":tests/second.ts"), b"also staged")

    def test_private_files_and_old_history_are_absent_even_as_objects(self):
        for name in ["tests/key.pem", "tests/.env", "tests/settings.json", ".work/keep/example.ts", "source/.ssh/extra.ts"]:
            self.write(name, "fixture to omit")
        self.commit()
        omitted = git(self.source, "rev-parse", "HEAD:tests/key.pem").strip()
        self.write("tests/unknown.ignored", "ignored")
        self.write("tests/scratch/job.ts", "scratch")
        self.write("tests/data.txt", "unselected")
        self.write("source/.npmrc", "fixture to omit")
        self.write("unknown/new.ts", "other")
        report = self.restore("--without", "tests/data.txt", "--without", "source/.npmrc",
                              "--without", "tests/scratch/job.ts")
        self.assertIn("tests/key.pem", report["excluded"])
        self.assertIn("tests/data.txt", report["excluded"])
        self.assertEqual(len(git(self.target, "ls-files", "-z").split(b"\0")) - 1, 4)
        self.assertNotIn(omitted, git(self.target, "cat-file", "--batch-all-objects", "--batch-check"))

    def test_precise_selection(self):
        self.write("tests/a.txt", "selected")
        self.write("tests/b.txt", "other")
        self.restore("--include", "tests/a.txt", "--without", "tests/b.txt")
        self.assertEqual((self.target / "tests/a.txt").read_text(), "selected")
        self.assertFalse((self.target / "tests/b.txt").exists())

    def test_selection_cannot_override_exclusions(self):
        for name in [".work/keep/x.ts", "tests/.env.local", "source/user.key", "tests/.ssh/x.ts", "tests/settings.json", "tests/other.ignored"]:
            self.write(name, "private")
            self.assertNotEqual(self.call("--include", name).returncode, 0)
            self.assertFalse(self.pack.exists())

    def test_changed_project_settings_are_refused(self):
        self.write("source/.npmrc", "public fixture")
        self.commit()
        self.restore()
        self.pack.unlink()
        self.write("source/.npmrc", "local change")
        self.assertNotEqual(self.call().returncode, 0)
        self.assertFalse(self.pack.exists())

    def test_new_patch_requires_a_choice_even_when_staged(self):
        name = "tests/patches/99-extra.patch"
        self.write(name, "patch")
        for staged in (False, True):
            if staged:
                git(self.source, "add", name)
            result = self.call()
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(name, result.stderr)
            self.assertIn("--include", result.stderr)
            self.assertIn("--without", result.stderr)
            self.assertFalse(self.pack.exists())
        self.restore("--include", name)
        self.assertEqual((self.target / name).read_text(), "patch")

    def test_new_data_never_goes_missing_silently(self):
        self.write("source/new.json", "data")
        result = self.call()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("source/new.json", result.stderr)
        self.restore("--without", "source/new.json")
        self.assertFalse((self.target / "source/new.json").exists())

    def test_subfolder_is_refused(self):
        result = subprocess.run([sys.executable, "-B", TOOL, self.pack], cwd=self.source / "tests",
                                env=ENVIRONMENT, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("root", result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertFalse(self.pack.exists())

    def test_another_pem_and_changed_fixture_are_reported(self):
        fake = "tests/images/night/test.pem"
        changed = "tests/images/nginx/tls-cert.pem"
        self.write(fake, "synthetic example")
        self.write(changed, "different synthetic example")
        self.commit()
        result = self.call()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(fake, result.stderr)
        self.assertIn(changed, result.stderr)
        self.pack.unlink()
        self.restore()
        for name in [fake, changed]:
            self.assertFalse((self.target / name).exists())

    def test_links_are_never_followed(self):
        for name, target in [("ok.ts", "../source/remove.c"), ("escape.ts", "../../outside"), ("omit.ts", ".env"), ("abs.ts", "/tmp")]:
            (self.source / "tests" / name).symlink_to(target)
        self.write("tests/.env", "private")
        self.restore("--without", "tests/.env", "--without", "tests/escape.ts",
                     "--without", "tests/omit.ts", "--without", "tests/abs.ts")
        self.assertEqual(os.readlink(self.target / "tests/ok.ts"), "../source/remove.c")
        for name in ["escape.ts", "omit.ts", "abs.ts"]:
            self.assertFalse((self.target / "tests" / name).is_symlink())


if __name__ == "__main__":
    unittest.main(verbosity=2)
