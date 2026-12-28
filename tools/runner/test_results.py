"""Offline tests of the Linux sender and Mac receiver on the same binary stream."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr
import errno
from io import BytesIO, StringIO
from pathlib import Path
from stat import S_IMODE
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import results


class Pieces(BytesIO):
    def read(self, size=-1):
        return super().read(min(size, 7))

    def write(self, data):
        return super().write(data[:23])


class ResultTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.job = Path(tmp.name) / ".work"
        self.job.mkdir()
        self.files = Path(tmp.name) / "files"

    def test_bootstrap_and_local_receiver(self):
        # The sender is supplied as source to a job that may not contain this module.
        namespace = {"__name__": "runner_results"}
        exec(Path(results.__file__).read_text(), namespace)
        paths = results.validate(["output/one.log", "missing.log", "proof.png", "empty.log"])
        (self.job / "output").mkdir()
        data = {"output/one.log": b"one\n", "proof.png": bytes(range(256)) * 300, "empty.log": b""}
        for name, contents in data.items():
            (self.job / name).write_bytes(contents)
        (self.job / "other.log").touch()
        stream = Pieces()
        self.assertEqual(namespace["send"](self.job, stream, paths), list(data))
        stream.write(b"status")
        stream.seek(0)
        self.assertEqual(results.receive(self.files, stream, paths), list(data))
        self.assertEqual(stream.read(), b"status")
        self.assertEqual(S_IMODE(self.files.stat().st_mode), 0o700)
        self.assertEqual(S_IMODE((self.files / "output").stat().st_mode), 0o700)
        self.assertFalse((self.files / "other.log").exists())
        for name, contents in data.items():
            self.assertEqual((self.files / name).read_bytes(), contents)
            self.assertEqual(S_IMODE((self.files / name).stat().st_mode), 0o600)

    def test_preflight(self):
        for name in ["", "a.txt", "/file.log", "../proof.png", "a/./b.log", "a//b.log",
                     "keep/a.log", "a/keep/b.png", "tmp-profile-42/a.log", "Default/b.png", "a\\b.log"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                results.validate([name])
        with self.assertRaises(ValueError):
            results.validate(["a.log", "A.log"])

    def test_no_results_and_no_following_links(self):
        (self.job / "sub").mkdir()
        (self.job / "sub/a.log").touch()
        (self.job / "alias").symlink_to("sub")
        (self.job / "a.png").symlink_to("sub/a.log")
        (self.job / "folder.log").mkdir()
        paths = ["a.png", "alias/a.log", "folder.log"]
        stream = BytesIO()
        self.assertEqual(results.send(self.job, stream, paths), [])
        self.assertEqual(results.send(self.job, stream, []), [])
        stream.seek(0)
        self.assertEqual(results.receive(self.files, stream, paths), [])
        self.assertEqual(results.receive(self.files, stream, []), [])
        self.assertEqual(list(self.files.iterdir()), [])

    def test_interrupted_copy_and_existing_file(self):
        paths = ["out.log"]
        (self.job / "out.log").write_bytes(b"sample")
        data = BytesIO()
        results.send(self.job, data, paths)
        cut = data.getvalue().index(b"sample") + 2
        with self.assertRaises(EOFError):
            results.receive(self.files, BytesIO(data.getvalue()[:cut]), paths)
        self.assertFalse((self.files / "out.log").exists())
        (self.files / "out.log").write_bytes(b"prior")
        data.seek(0)
        with self.assertRaises(FileExistsError):
            results.receive(self.files, data, paths)
        self.assertEqual((self.files / "out.log").read_bytes(), b"prior")

    def test_receiver_does_not_follow_a_directory_link(self):
        (self.job / "sub").mkdir()
        (self.job / "sub/file.log").touch()
        self.files.mkdir(mode=0o700)
        (self.files / "sub").symlink_to(self.job)
        stream = BytesIO()
        paths = ["sub/file.log"]
        results.send(self.job, stream, paths)
        stream.seek(0)
        with self.assertRaises(OSError):
            results.receive(self.files, stream, paths)
        self.assertFalse((self.job / "file.log").exists())

    def test_full_disk_keeps_prior_results(self):
        paths = ["first.log", "next.png"]
        (self.job / "first.log").write_bytes(b"completed")
        (self.job / "next.png").write_bytes(b"picture")
        self.files.mkdir(mode=0o700)
        (self.files / "prior.log").write_bytes(b"prior")
        stream = BytesIO()
        results.send(self.job, stream, paths)
        stream.seek(0)

        def disk_full(file, data):
            if data == b"picture":
                file.write(data[:1])
                raise OSError(errno.ENOSPC, "disk full")
            file.write(data)

        with patch.object(results, "_write", disk_full), self.assertRaises(OSError) as error:
            results.receive(self.files, stream, paths)
        self.assertEqual(error.exception.errno, errno.ENOSPC)
        self.assertEqual((self.files / "prior.log").read_bytes(), b"prior")
        self.assertEqual((self.files / "first.log").read_bytes(), b"completed")
        self.assertFalse((self.files / "next.png").exists())

    def test_failed_and_timed_out_jobs_return_their_own_results(self):
        def collect(status):
            run = self.job / str(status)
            run.mkdir()
            payload = str(status).encode()
            (run / "same.log").write_bytes(payload)
            paths = ["same.log", "missing.png"]
            stream = BytesIO()
            results.send(run, stream, paths)
            stream.write(bytes([status]))
            stream.seek(0)
            received = results.receive(run / "files", stream, paths)
            self.assertEqual(stream.read(), bytes([status]))
            self.assertEqual([p for p in paths if p not in received], ["missing.png"])
            self.assertEqual((run / "files/same.log").read_bytes(), payload)

        with ThreadPoolExecutor(max_workers=2) as jobs:
            list(jobs.map(collect, [1, 124, 125]))

    def test_end_marker_is_required_even_after_a_complete_file(self):
        (self.job / "one.log").write_bytes(b"one")
        stream = BytesIO()
        results.send(self.job, stream, ["one.log"])
        with self.assertRaises(EOFError):
            results.receive(self.files, BytesIO(stream.getvalue()[:-1]), ["one.log"])
        self.assertEqual((self.files / "one.log").read_bytes(), b"one")

    def test_unrequested_result_number(self):
        (self.job / "one.log").touch()
        stream = BytesIO()
        results.send(self.job, stream, ["one.log"])
        stream.seek(0)
        with self.assertRaises(ValueError):
            results.receive(self.files, stream, [])
        self.assertEqual(list(self.files.iterdir()), [])

    def test_skips_large_files_and_still_returns_a_picture(self):
        data = {"large.log": b"1234567", "ok.log": b"123456", "extra.log": b"1234", "last.png": b"png"}
        for name, contents in data.items():
            (self.job / name).write_bytes(contents)
        stream, messages = BytesIO(), StringIO()
        with patch.multiple(results, create=True, FILE_LIMIT=6, TOTAL_LIMIT=9):
            with redirect_stderr(messages):
                sent = results.send(self.job, stream, list(data))
            self.assertEqual(sent, ["ok.log", "last.png"])
            stream.seek(0)
            self.assertEqual(results.receive(self.files, stream, list(data)), sent)
        self.assertIn("large.log", messages.getvalue())
        self.assertIn("extra.log", messages.getvalue())
        self.assertEqual((self.files / "last.png").read_bytes(), b"png")

    def test_read_failure_does_not_take_the_picture_with_it(self):
        paths = ["bad.log", "last.png"]
        (self.job / "bad.log").write_bytes(b"abcdef")
        (self.job / "last.png").write_bytes(b"picture")
        opened = results._source

        def read(root, name):
            if name == "bad.log" and code == errno.EACCES:
                raise PermissionError(code, "cannot open")
            file = opened(root, name)
            if name == "bad.log":
                file.read = Mock(side_effect=[b"abc", OSError(code, "cannot read")])
            return file

        for code in [errno.EACCES, errno.EIO]:
            with self.subTest(code=code):
                stream, messages = BytesIO(), StringIO()
                with patch.object(results, "_source", read), redirect_stderr(messages):
                    sent = results.send(self.job, stream, paths)
                self.assertIn("bad.log", messages.getvalue())
                self.assertEqual(sent, ["last.png"])
                stream.seek(0)
                folder = self.job / str(code)
                self.assertEqual(results.receive(folder, stream, paths), sent)
                self.assertEqual((folder / "last.png").read_bytes(), b"picture")

    def test_receiver_refuses_each_limit_before_writing_the_file(self):
        header = results._HEADER.pack
        for first, second in [(b"", b"1234567"), (b"123456", b"1234")]:
            with self.subTest(first=first), patch.multiple(results, create=True, FILE_LIMIT=6, TOTAL_LIMIT=9):
                data = header(1, len(first)) + first + header(2, len(second)) + second + header(0, 0)
                stream = BytesIO(data)
                folder = self.job / str(len(first))
                with self.assertRaises(ValueError):
                    results.receive(folder, stream, ["one.log", "two.log"])
                self.assertEqual((folder / "one.log").read_bytes(), first)
                self.assertFalse((folder / "two.log").exists())
                self.assertEqual(stream.read(len(second)), second)

    def test_broken_transport_still_raises(self):
        (self.job / "one.log").write_bytes(b"one")
        stream = BytesIO()
        stream.write = Mock(side_effect=BrokenPipeError)
        with self.assertRaises(BrokenPipeError):
            results.send(self.job, stream, ["one.log"])

    def test_real_file_limit_needs_no_payload(self):
        stream = BytesIO(results._HEADER.pack(1, 100_000_001))
        with self.assertRaisesRegex(ValueError, "big.log"):
            results.receive(self.files, stream, ["big.log"])
        self.assertFalse((self.files / "big.log").exists())


if __name__ == "__main__":
    unittest.main()
