"""What ordinary Python programs do most: calls, attributes, dictionaries, strings."""
import json


class Shape:
    def __init__(self, name, size):
        self.name = name
        self.size = size

    def area(self):
        return self.size * self.size


def fib(n):
    return n if n < 2 else fib(n - 1) + fib(n - 2)


print(fib(23))
shapes = [Shape(f"shape {i % 100}", i % 50) for i in range(60_000)]
totals = {}
for shape in shapes:
    totals[shape.name] = totals.get(shape.name, 0) + shape.area()
print(len(totals), sum(totals.values()))
words = " ".join(shape.name for shape in shapes).split()
print(len(words), len(set(words)), len(json.loads(json.dumps(totals))))
sieve = bytearray([1]) * 300_000
for i in range(2, 550):
    if sieve[i]:
        sieve[i * i :: i] = bytes(len(range(i * i, len(sieve), i)))
print(sum(sieve) - 2)
print(sorted(shapes, key=lambda shape: (-shape.size, shape.name))[0].name)
