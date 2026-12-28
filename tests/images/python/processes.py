"""Starting other programs with subprocess and os."""
import os
import signal
import subprocess
import sys
import tempfile

run = subprocess.run
print(run(["echo", "hello"], capture_output=True, text=True).stdout)
print(run("echo $GREETING | tr a-z A-Z; exit 3", shell=True, capture_output=True, env={"GREETING": "hi", "PATH": os.environ["PATH"]}))
print(run(["cat"], input="through standard input", capture_output=True, text=True).stdout)
print(run(["pwd"], cwd="/usr", capture_output=True, text=True).stdout.strip())
print(run([sys.executable, "-c", "import sys; print(sys.argv[1:]); sys.exit(7)", "a b", "c"], capture_output=True, text=True))
print(run(["sh", "-c", "kill -9 $$"]).returncode, run(["sh", "-c", "echo out; echo err >&2"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT).stdout)

for command in (["/nosuchprogram"], ["/etc/passwd"]):
    try:
        run(command)
    except OSError as error:
        print(type(error).__name__, error.strerror)
try:
    run(["false"], check=True)
except subprocess.CalledProcessError as error:
    print(error)
try:
    run(["sleep", "1000"], timeout=0.2)
except subprocess.TimeoutExpired as error:
    print(error)

# A conversation with a program that keeps running.
talk = subprocess.Popen(["cat"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
for word in ("one", "two"):
    talk.stdin.write(word + "\n")
    print(talk.stdout.readline().strip(), talk.poll())
talk.stdin.close()
print(talk.wait())

# Two programs with a pipe between them, and more data than a pipe holds.
first = subprocess.Popen(["seq", "1", "100000"], stdout=subprocess.PIPE)
second = subprocess.Popen(["wc", "-l"], stdin=first.stdout, stdout=subprocess.PIPE)
first.stdout.close()
print(second.communicate()[0].strip(), first.wait())

sleeper = subprocess.Popen(["sleep", "1000"], start_new_session=True)
print(os.getpgid(sleeper.pid) == sleeper.pid)
os.killpg(sleeper.pid, signal.SIGTERM)
print(sleeper.wait())

# With a function to run in the child, Python uses fork and not vfork.
print(run(["sh", "-c", "umask"], capture_output=True, preexec_fn=lambda: os.umask(0o077)).stdout)
reader, writer = os.pipe()
run(["sh", "-c", f"echo extra >&{writer}"], pass_fds=[writer])
print(os.read(reader, 100))

with tempfile.TemporaryFile() as file:
    run(["echo", "into a file"], stdout=file)
    file.seek(0)
    print(file.read())

children = [subprocess.Popen(["sh", "-c", f"exit {i}"]) for i in range(20)]
print([child.wait() for child in children])
with os.popen("echo popen") as output:
    print(os.system("exit 5") >> 8, output.read().strip())

sys.stdout.flush()
child = os.fork()
if child == 0:
    print("in the child", os.getppid() == 1 or os.getppid() > 0)
    sys.stdout.flush()
    os._exit(9)
print(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))
try:
    os.waitpid(-1, 0)
except ChildProcessError as error:
    print("ChildProcessError")
sys.stdout.flush()
os.execvp("echo", ["echo", "echo took the place of Python"])
