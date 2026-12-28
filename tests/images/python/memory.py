"""Memory: mappings, large objects, the garbage collector and deep recursion."""
import gc
import mmap
import os
import resource
import sys
import tempfile
import threading

with mmap.mmap(-1, 1 << 20) as memory:
    memory[:5] = b"hello"
    memory.seek(1000)
    memory.write(b"world")
    print(memory[:5], memory.find(b"world"), len(memory))

shared = mmap.mmap(-1, 4096)
if os.fork() == 0:
    shared[:11] = b"from a fork"
    os._exit(0)
os.wait()
print(shared[:11])

path = os.path.join(tempfile.mkdtemp(), "file")
with open(path, "wb+") as file:
    file.write(b"0123456789" * 1000)
    file.flush()
    with mmap.mmap(file.fileno(), 0) as memory:
        print(len(memory), memory[9995:])
        memory[0:4] = b"ABCD"
        memory.flush()
        file.seek(0)
        print(file.read(6))
        file.seek(5000)
        file.write(b"written")
        file.flush()
        print(memory[5000:5007])
    with mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_COPY) as memory:
        memory[0:4] = b"mine"
        file.seek(0)
        print(memory[:4], file.read(4))
    with mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as memory:
        print(memory[-3:])

block = bytearray(300_000_000)
block[::4096] = b"x" * len(block[::4096])
print(block.count(b"x"))
del block
try:
    bytearray(1 << 60)
except MemoryError:
    print("MemoryError")


class Node:
    def __init__(self):
        self.other = self


gc.collect()
gc.disable()
for _ in range(10_000):
    Node()
print(gc.collect() >= 10_000)
gc.enable()
numbers = [str(i) for i in range(1_000_000)]
print(len(numbers), sum(map(len, numbers)))
table = {i: [i] for i in range(200_000)}
print(sum(value[0] for value in table.values()))


def down(n):
    return 0 if n == 0 else 1 + down(n - 1)


print(down(900))
try:
    down(10**9)
except RecursionError as error:
    print(error)
sys.setrecursionlimit(60_000)
threading.stack_size(64 << 20)
results = []
thread = threading.Thread(target=lambda: results.append(down(50_000)))
thread.start()
thread.join()
print(results)
print(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss > 10_000)
