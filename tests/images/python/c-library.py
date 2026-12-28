"""ctypes: calls C functions, and lets C call Python."""
import ctypes
import ctypes.util
import os

libc = ctypes.CDLL(None, use_errno=True)
print(libc.getpid() == os.getpid(), libc.strlen(b"four"), libc.abs(-5), libc.toupper(ord("a")))
libc.strtod.restype = ctypes.c_double
print(libc.strtod(b"2.5", None))
buffer = ctypes.create_string_buffer(50)
print(libc.snprintf(buffer, 50, b"%s %d %.2f", b"text", 42, ctypes.c_double(1.5)), buffer.value)
print(libc.open(b"/nosuchfile", 0), os.strerror(ctypes.get_errno()))

Compare = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int))
numbers = (ctypes.c_int * 8)(5, 3, 9, 1, 7, 2, 8, 4)
libc.qsort(numbers, len(numbers), ctypes.sizeof(ctypes.c_int), Compare(lambda a, b: a[0] - b[0]))
print(list(numbers))


class Time(ctypes.Structure):
    _fields_ = [("seconds", ctypes.c_long), ("nanoseconds", ctypes.c_long)]


time = Time()
print(libc.clock_gettime(1, ctypes.byref(time)), 0 <= time.nanoseconds < 10**9)
environment = ctypes.POINTER(ctypes.c_char_p).in_dll(libc, "environ")
print(b"=" in environment[0])
