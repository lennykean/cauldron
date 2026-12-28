#!/usr/bin/env python3
"""in-terminal.py KEYS COMMAND...

Runs a command in a terminal with 24 lines and 80 columns, and prints what appears there. KEYS says what
the user types: pieces with `;` in between, with `\\r`, `\\x03` and so on. Each piece is typed when the
text before it has appeared, as in `$ =>ls\\r`: wait for `$ `, then type. Without `=>`, it is typed at
once. Ends like the command.
"""

import fcntl, os, pty, select, struct, sys, termios, time

PATIENCE = 60


def unescape(text):
    return text.encode().decode('unicode_escape').encode('latin-1')


def main():
    keys, command = sys.argv[1], sys.argv[2:]
    steps = [step.rpartition('=>')[::2] for step in keys.split(';')] if keys else []
    pid, fd = pty.fork()
    if pid == 0:
        os.environ['TERM'] = 'xterm'
        # The size has to be there before the command looks.
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
        os.execvp(command[0], command)
    screen, seen, end = b'', 0, time.time() + PATIENCE
    while time.time() < end:
        while steps:
            awaited, typed = map(unescape, steps[0])
            at = screen.find(awaited, seen)
            if at < 0:
                break
            seen = at + len(awaited)
            os.write(fd, typed)
            steps.pop(0)
        ready, _, _ = select.select([fd], [], [], 0.1)
        if not ready:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            break  # Linux says so when the other side is closed.
        if not data:
            break
        screen += data
    else:
        os.kill(pid, 9)
        screen += b'\n(This has not ended.)'
    _, status = os.waitpid(pid, 0)
    text = screen.decode('utf-8', 'replace').replace('\r\n', '\n').replace('\x1b', '\\e').replace('\r', '\\r')
    sys.stdout.write(text)
    sys.stdout.flush()
    sys.exit(os.waitstatus_to_exitcode(status) & 255)


main()
