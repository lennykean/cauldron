"""Work without the kernel: strings, regular expressions, JSON, numbers."""
import base64
import collections
import csv
import datetime
import decimal
import fractions
import io
import json
import math
import random
import re
import string
import struct
import textwrap
import xml.etree.ElementTree as ElementTree

data = {"name": "Grüße", "list": [1, 2.5, None, True], "nested": {"key": "value\n\t\"quoted\""}}
text = json.dumps(data, sort_keys=True)
print(text)
print(json.loads(text) == data, json.dumps(data, indent=2, ensure_ascii=False).count("\n"))
try:
    json.loads('{"broken": ')
except json.JSONDecodeError as error:
    print(error)

print(re.findall(r"(\w+)@(\w+)\.com", "ann@example.com, bob@test.com"))
print(re.sub(r"(\d+)", lambda match: str(int(match[1]) * 2), "1 and 22 and 333"))
print(re.split(r"[;,\s]\s*", "a, b;c  d"), bool(re.fullmatch(r"(?i)hello\b.*", "HELLO world")))

print(2**200, -7 // 2, -7 % 2, divmod(17, 5), 0.1 + 0.2, 1e300 * 1e10, round(2.5), 7.0.hex())
print(math.sqrt(2), math.pi, math.sin(1), math.exp(1), math.log(10), math.factorial(25), math.isqrt(10**20))
print(decimal.Decimal(1) / decimal.Decimal(7), fractions.Fraction(3, 4) + fractions.Fraction(1, 6), complex(1, 2) ** 2)
decimal.getcontext().prec = 60
print(decimal.Decimal(2).sqrt())

print("%05d|%-8s|%+.3e" % (42, "left", 12345.678), f"{255:#x} {1234567:,} {0.5:.1%} {'mid':^9}|")
print("ß".upper(), "ǅ".lower(), "ÀÉ".casefold(), len("👩‍👩‍👧"), "日本語".encode().hex(), b"\xe6\x97".decode(errors="replace"))
print(textwrap.fill("The quick brown fox jumps over the lazy dog", 20), string.Template("$a-$b").substitute(a=1, b=2))
print(struct.pack("<IhQ", 1, -2, 3).hex(), struct.unpack(">f", b"\x40\x49\x0f\xdb"))
print(base64.b64encode(bytes(range(10))).decode(), int.from_bytes(b"\x01\x00", "big"))

print(collections.Counter("mississippi").most_common(2), collections.deque(range(5), maxlen=3))
rows = list(csv.reader(io.StringIO('a,"b,c",d\n1,2,3\n')))
print(rows)
root = ElementTree.fromstring("<a x='1'><b>text</b><b/></a>")
print(root.attrib, [child.text for child in root], ElementTree.tostring(root))

random.seed(42)
print(random.random(), random.randint(1, 100), random.sample(range(100), 4), random.gauss(0, 1))
day = datetime.datetime(2024, 2, 29, 12, tzinfo=datetime.timezone.utc)
print(day.isoformat(), (day + datetime.timedelta(days=366)).date(), day.timestamp(), day.strftime("%A %j %U"))
