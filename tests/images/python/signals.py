"""Signals: handlers, timers, and interrupted calls."""
import os
import select
import signal
import sys
import threading
import time

seen = []
signal.signal(signal.SIGUSR1, lambda number, frame: seen.append(signal.Signals(number).name))
os.kill(os.getpid(), signal.SIGUSR1)
print(seen)

signal.signal(signal.SIGALRM, lambda *_: seen.append("alarm"))
signal.setitimer(signal.ITIMER_REAL, 0.05, 0.05)
while seen.count("alarm") < 3:
    signal.pause()
signal.setitimer(signal.ITIMER_REAL, 0)
print(seen.count("alarm") >= 3)

# The sleep goes on after the handler.
signal.setitimer(signal.ITIMER_REAL, 0.05)
start = time.monotonic()
time.sleep(0.2)
print(time.monotonic() - start >= 0.2)


# A handler that raises ends the call.
class Late(Exception):
    pass


def late(*_):
    raise Late


signal.signal(signal.SIGALRM, late)
signal.setitimer(signal.ITIMER_REAL, 0.05)
try:
    os.read(os.pipe()[0], 1)
except Late:
    print("interrupted a read")

try:
    os.kill(os.getpid(), signal.SIGINT)
    time.sleep(10)
except KeyboardInterrupt:
    print("KeyboardInterrupt")

signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGUSR2])
os.kill(os.getpid(), signal.SIGUSR2)
print(signal.sigpending() == {signal.SIGUSR2}, signal.sigwait([signal.SIGUSR2]).name)
info = signal.sigtimedwait([signal.SIGUSR2], 0.05)
print(info)

reader, writer = os.pipe()
os.set_blocking(writer, False)
signal.set_wakeup_fd(writer)
threading.Timer(0.05, lambda: os.kill(os.getpid(), signal.SIGUSR1)).start()
while not select.select([reader], [], [], 60)[0]:
    pass
print(signal.Signals(os.read(reader, 1)[0]).name)
signal.set_wakeup_fd(-1)

signal.signal(signal.SIGCHLD, lambda *_: seen.append("child"))
if os.fork() == 0:
    os._exit(0)
while "child" not in seen:
    time.sleep(0.01)
print(os.wait()[1])

signal.signal(signal.SIGPIPE, signal.SIG_IGN)
reader, writer = os.pipe()
os.close(reader)
try:
    os.write(writer, b"x")
except BrokenPipeError:
    print("BrokenPipeError")

sys.stdout.flush()
if os.fork() == 0:
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    os.kill(os.getpid(), signal.SIGTERM)
print(os.waitstatus_to_exitcode(os.wait()[1]))
