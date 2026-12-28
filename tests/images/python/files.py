"""Files, folders and what the os module does with them."""
import errno
import glob
import os
import pathlib
import shutil
import stat
import tempfile

os.chdir(tempfile.mkdtemp())

with open("text", "w") as file:
    file.write("first line\nzweite Zeile äöü\n")
with open("text", "a") as file:
    file.write("third\n")
with open("text") as file:
    print(file.readline().strip(), file.tell(), file.read().split())
with open("text", "r+b") as file:
    file.seek(-6, os.SEEK_END)
    print(file.read())
    file.seek(0)
    file.write(b"FIRST")
    file.truncate(20)
print(repr(open("text", "rb").read()))

info = os.stat("text")
print(stat.filemode(info.st_mode), info.st_size, info.st_nlink, info.st_uid)
os.utime("text", ns=(1, 1_700_000_000_123_456_789))
print(os.stat("text").st_mtime_ns)

os.makedirs("a/b/c")
pathlib.Path("a/b/one.txt").write_text("1")
pathlib.Path("a/two.txt").write_text("22")
os.symlink("two.txt", "a/link")
for folder, folders, files in sorted(os.walk("a")):
    print(folder, sorted(folders), sorted(files))
print(sorted((entry.name, entry.is_dir(), entry.is_symlink()) for entry in os.scandir("a")))
print(sorted(glob.glob("**/*.txt", recursive=True)))
print(pathlib.Path("a/link").resolve().name, os.path.realpath("a/link") == os.path.realpath("a/two.txt"))

shutil.copytree("a", "copy", symlinks=True)
shutil.move("copy/b", "moved")
os.replace("moved/one.txt", "text")
print(sorted(os.listdir()), open("text").read(), os.readlink("copy/link"))
shutil.rmtree("a")
print(os.path.exists("a"))

for name, action in {
    "missing": lambda: open("missing"),
    "is a folder": lambda: open("copy", "w"),
    "exists": lambda: os.mkdir("copy"),
    "not empty": lambda: os.rmdir("copy"),
    "not a folder": lambda: os.listdir("text"),
    "exclusive": lambda: open("text", "x"),
    "bad descriptor": lambda: os.close(12345),
}.items():
    try:
        action()
        print(name, "worked")
    except OSError as error:
        print(name, type(error).__name__, errno.errorcode[error.errno])

with tempfile.NamedTemporaryFile(suffix=".txt") as file:
    file.write(b"temporary")
    file.flush()
    print(os.path.getsize(file.name), file.name.endswith(".txt"))
print(os.path.exists(file.name))
with tempfile.TemporaryFile() as file:
    print(os.fstat(file.fileno()).st_nlink)

reader, writer = os.pipe()
os.write(writer, b"through a pipe")
print(os.read(reader, 100), os.get_inheritable(reader))
usage = shutil.disk_usage("/")
print(usage.total > 0, usage.free > 0)
