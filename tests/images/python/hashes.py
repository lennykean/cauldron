"""Hashes and compression, done by C libraries."""
import bz2
import hashlib
import hmac
import lzma
import secrets
import zlib

data = b"".join(b"line %d\n" % i for i in range(20000))
for name in "md5 sha1 sha256 sha512 sha3_256 blake2b blake2s".split():
    print(name, hashlib.new(name, data).hexdigest()[:32])
print("hmac", hmac.new(b"key", data, "sha256").hexdigest()[:32])
print("pbkdf2", hashlib.pbkdf2_hmac("sha256", b"password", b"salt", 1000).hex()[:32])
print("scrypt", hashlib.scrypt(b"password", salt=b"salt", n=1024, r=8, p=1).hex()[:32])
print("crc32", zlib.crc32(data), "adler32", zlib.adler32(data))
for module in (zlib, bz2, lzma):
    packed = module.compress(data)
    print(module.__name__, len(packed) < len(data) // 3, module.decompress(packed) == data)
print(len(secrets.token_bytes(16)), secrets.token_hex(4) != secrets.token_hex(4))
