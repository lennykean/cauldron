# Runs a script in a Python program that is there already, without a restart:
#
#   python -I attach.py PID SCRIPT [later]
#
# With "later", nobody waits until the script has run. Flask's reloader sleeps until the program that it has started ends,
# and then runs the script before it starts the next one.
#
# From version 3.14 on, Python does this itself. Older versions have a list of C functions that the main thread calls as
# soon as it can, for signals and for libraries. This puts a call of `PyRun_SimpleString` on that list, by writing into
# the memory of the program.
#
# Where the list is differs from version to version. But this runs with the same Python as the program, so it finds out
# by itself: it puts something on its own list, and looks for it in its own memory.

import ctypes
import os
import re
import signal
import struct
import sys
import time

api = ctypes.pythonapi
FUNCTION = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p)
MARKS = [0x5AFE0123456789A1, 0x5AFE0123456789A2]
# The places that the list can have. It is a ring.
LENGTHS = [32, 300]
MEGABYTE = 1 << 20
# Seconds. A main thread that only calculates never looks at the list.
PATIENCE = 10
# So long a program may sleep before this wakes it.
NAP = 1


class Memory:
    """That of a process, by its number."""

    def __init__(self, pid):
        self.file = os.open("/proc/%s/mem" % pid, os.O_RDWR)
        self.areas = []
        with open("/proc/%s/maps" % pid) as maps:
            for line in maps:
                match = re.match(r"(\w+)-(\w+) (\S+) \w+ (\S+) (\d+) *(.*)", line)
                start, end, access, device, inode, path = match.groups()
                self.areas.append((int(start, 16), int(end, 16), access, (device, inode), path))

    def read(self, address, size):
        return os.pread(self.file, size, address)

    def write(self, address, data):
        os.pwrite(self.file, data, address)

    def numbers(self, address, count):
        return struct.unpack("<%di" % count, self.read(address, 4 * count))

    def pointer(self, address):
        return struct.unpack("<Q", self.read(address, 8))[0]

    def file_at(self, address):
        """The program or library to which this address belongs."""
        # What starts with zeros has no file of its own, and comes right after the rest.
        files = [area for area in self.areas if area[0] <= address and area[3][1] != "0"]
        return files[-1][3]

    def start_of(self, file):
        return min(area[0] for area in self.areas if area[3] == file)

    def from_here(self, address, size):
        """At most this much, up to the end of what can be written."""
        end = address
        for start, stop, access, _, _ in self.areas:
            if start <= end < stop and "w" in access:
                end = stop
        return self.read(address, min(size, end - address))


def address_of(name):
    return ctypes.addressof(ctypes.c_char.in_dll(api, name))


class List:
    """Where the list is, and how it looks in this version."""

    def __init__(self, own):
        self.runtime = address_of("_PyRuntime")
        api.PyInterpreterState_Main.restype = ctypes.c_void_p
        interpreter = api.PyInterpreterState_Main()
        for self.is_in_interpreter, begin in [(False, self.runtime), (True, interpreter)]:
            if self.find(begin, self.look(own, begin)):
                break
        else:
            raise RuntimeError("This version of Python has no list that this script knows")
        if self.is_in_interpreter:
            data = own.from_here(self.runtime, MEGABYTE)
            self.pointer = data.index(struct.pack("<Q", interpreter))

    def look(self, own, begin):
        """Its memory without a new call, with one and with two."""
        states = []
        nothing = FUNCTION(lambda _: 0)

        # As long as one call goes on, the others wait.
        @FUNCTION
        def add(_):
            states.append(own.from_here(begin, 2 * MEGABYTE))
            for mark in MARKS:
                api.Py_AddPendingCall(nothing, ctypes.c_void_p(mark))
                states.append(own.from_here(begin, 2 * MEGABYTE))
            return 0

        api.Py_AddPendingCall(add, None)
        while len(states) < 3:
            pass
        return states

    def find(self, begin, states):
        none, one, two = states
        first, second = [two.find(struct.pack("<Q", mark)) for mark in MARKS]
        if first < 0:
            return False
        self.size = second - first
        entry = first - 8
        self.entry = two[entry : entry + self.size]
        for index in range(32):
            self.calls = entry - index * self.size
            for self.length in LENGTHS:
                # Two numbers: the next call, and the next free place.
                self.ends = self.calls + self.length * self.size
                if [state[self.ends : self.ends + 8] for state in states] == [struct.pack("<2i", index, index + more) for more in range(3)]:
                    # Before the calls is a number that says whether there are any, or how many.
                    for self.waiting in range(self.calls - 4, self.calls - 64, -4):
                        numbers = [struct.unpack_from("<i", state, self.waiting)[0] for state in states]
                        if numbers in ([0, 1, 1], [0, 1, 2]):
                            self.is_counted = numbers[2] == 2
                            return True
        return False


def wake(pid):
    """An idle worker of gunicorn sleeps for 15 seconds. This signal only says that a window has another size, and it
    reaches only programs that listen to it."""
    with open("/proc/%s/status" % pid) as status:
        caught = int(re.search(r"SigCgt:\s*(\w+)", status.read()).group(1), 16)
    if caught >> (signal.SIGWINCH - 1) & 1:
        os.kill(int(pid), signal.SIGWINCH)


def run(pid, code, is_later):
    own, other = Memory("self"), Memory(pid)
    here = List(own)

    def there(address):
        file = own.file_at(address)
        if file not in [area[3] for area in other.areas]:
            raise RuntimeError("The program runs with another Python than this script")
        return address - own.start_of(file) + other.start_of(file)

    begin = there(here.runtime)
    if here.is_in_interpreter:
        begin = other.pointer(begin + here.pointer)
    first, free = other.numbers(begin + here.ends, 2)
    if not (0 <= first < here.length and 0 <= free < here.length):
        raise RuntimeError("The list of this program looks different")

    function = there(ctypes.cast(api.PyRun_SimpleString, ctypes.c_void_p).value)
    entry = begin + here.calls + first * here.size
    if is_later and first != free and other.pointer(entry) == function:
        # It has not run the script from the last time. That has the same name, so it will run the new one.
        return

    # The text goes to places of the list that nobody needs now.
    text = code.encode() + b"\0"
    places = len(text) // here.size + 1
    place = free + 4 if first <= free and free + 4 + places <= here.length else 0
    if place == 0 and places >= min(first, free):
        raise RuntimeError("The list of this program is full")
    other.write(begin + here.calls + place * here.size, text)
    call = struct.pack("<2Q", function, begin + here.calls + place * here.size) + here.entry[16:]
    other.write(begin + here.calls + free * here.size, call)
    other.write(begin + here.ends + 4, struct.pack("<i", (free + 1) % here.length))
    waiting = other.numbers(begin + here.waiting, 1)[0]
    other.write(begin + here.waiting, struct.pack("<i", waiting + 1 if here.is_counted else 1))

    if is_later:
        return
    begun, is_awake = time.time(), False
    while other.numbers(begin + here.ends, 1)[0] == first:
        if time.time() > begun + NAP and not is_awake:
            is_awake = True
            wake(pid)
        if time.time() > begun + PATIENCE:
            raise RuntimeError("The program has been busy for %d seconds" % PATIENCE)
        time.sleep(0.02)


def main(pid, script, when=None):
    if hasattr(sys, "remote_exec"):
        sys.remote_exec(int(pid), script)
        if not when:
            time.sleep(NAP / 2)
            wake(pid)
    else:
        # A mistake in there must not end the program.
        run(pid, "try:\n exec(open(%r).read(), {})\nexcept BaseException:\n import traceback\n traceback.print_exc()\n" % script, when == "later")


main(*sys.argv[1:])
