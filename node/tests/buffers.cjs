// Prints the same with every Node 24: what Buffer does with thousands of random inputs.
let seed = 12345;
const random = (limit) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % limit; };
const { createHash } = process.argv[2] === 'print' ? {} : require('crypto');
const lines = [];
const note = (...values) => { const line = values.map((value) => Buffer.isBuffer(value) ? value.toString('hex') : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value)).join(' '); lines.push(line); if (process.argv[2] === 'print') console.log(line); };
const attempt = (act) => { try { return act(); } catch (error) { return `${error.name} ${error.code} ${error.message}`; } };
const ENCODINGS = ['utf8', 'ucs2', 'utf16le', 'latin1', 'ascii', 'base64', 'base64url', 'hex', 'binary'];
const make = (size) => { const few = random(3); const bytes = Buffer.alloc(size); for (let i = 0; i < size; i++) bytes[i] = few === 0 ? 97 + random(2) : few === 1 ? random(256) : random(4) ? 32 + random(90) : random(256); return bytes; };
const text = (size) => Array.from({ length: size }, () => ['a', 'b', 'é', '€', '😀', '\ud800', ' ', '=', '+', 'zz', '\0'][random(11)]).join('');
for (let round = 0; round < 6000; round++) {
  const buffer = make(random(40));
  const encoding = ENCODINGS[random(ENCODINGS.length)];
  const offset = [undefined, random(50) - 25, random(50), NaN, 0, -1][random(6)];
  const end = random(4) ? undefined : random(50) - 5;
  const at = random(Math.max(buffer.length, 1));
  const part = buffer.subarray(at, at + random(5));
  switch (round % 12) {
    case 0: note('indexOf', buffer.indexOf(part, offset), buffer.lastIndexOf(part, offset), buffer.includes(part, offset)); break;
    case 1: { const needle = part.toString(encoding); note('text', encoding, attempt(() => buffer.indexOf(needle, offset, encoding)), attempt(() => buffer.lastIndexOf(needle, offset, encoding)), attempt(() => buffer.indexOf(needle, offset, end, encoding))); break; }
    case 2: { const byte = random(300) - 20; note('byte', buffer.indexOf(byte, offset), buffer.lastIndexOf(byte, offset), buffer.lastIndexOf(byte)); break; }
    case 3: note('string', encoding, buffer.toString(encoding), buffer.toString(encoding, random(20), random(45))); break;
    case 4: { const value = text(random(12)); note('from', encoding, attempt(() => Buffer.from(value, encoding)), attempt(() => Buffer.byteLength(value, encoding))); break; }
    case 5: { const value = text(random(12)); const target = Buffer.alloc(20, 1); note('write', encoding, attempt(() => target.write(value, random(22), random(22), encoding)), target); break; }
    case 6: { const target = make(20); note('fill', encoding, attempt(() => target.fill([part, text(random(4)), random(300)][random(3)], random(20), random(24), encoding)), target); break; }
    case 7: { const size = 2 << random(3); const target = make(size * random(6) + (random(8) ? 0 : 1)); note('swap', attempt(() => target[`swap${size * 8}`]())); break; }
    case 8: { const other = random(2) ? make(random(6)) : buffer; note('compare', buffer.compare(other), attempt(() => buffer.compare(other, random(4), random(6), random(4), random(6))), buffer.equals(other), Buffer.compare(buffer, other)); break; }
    case 9: { const target = make(12); note('copy', attempt(() => buffer.copy(target, random(14), random(14), random(20))), target, Buffer.concat([buffer, target], random(60))); break; }
    case 10: { const copy = Uint8Array.prototype.slice.call(buffer, 1, 5), view = buffer.slice(1, 5); if (view.length) view[0] ^= 255; note('slice', Buffer.from(copy), view, buffer); break; }
    case 11: note('valid', require('buffer').isUtf8(buffer), require('buffer').isAscii(buffer), attempt(() => btoa(buffer.toString('latin1'))), attempt(() => atob(buffer.toString('latin1')))); break;
  }
}
if (createHash) for (let at = 0; at < lines.length; at += 500) console.log(at, createHash('md5').update(lines.slice(at, at + 500).join('\n')).digest('hex'));
// What a Buffer gives away must not change behind anybody's back.
const { createSecretKey } = require('crypto');
const secret = Buffer.from('0123456789abcdef'), key = createSecretKey(secret);
secret.fill(0);
console.log('a key keeps its own copy:', key.export().toString());
