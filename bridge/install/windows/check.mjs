// Check the actual compiler output before it leaves the disposable build directory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkRelocations, embeddedBridge } from './pe.mjs';

function checkImage(file, subsystem) {
  const bytes = readFileSync(file);
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.toString('ascii', 0, 2), 'MZ');
  assert.equal(bytes.readUInt32LE(pe), 0x4550, 'PE signature');
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, 'AMD64');
  assert.equal(bytes.readUInt16LE(pe + 24), 0x20b, 'PE32+');
  assert.equal(bytes.readUInt16LE(pe + 24 + 68), subsystem, 'Windows subsystem');
  console.log(file, 'AMD64 PE32+', subsystem === 2 ? 'GUI' : 'console', bytes.length,
    createHash('sha256').update(bytes).digest('hex'));
  return bytes;
}

const setup = checkImage(process.argv[2], 2);
const bridge = checkImage(process.argv[3], 3);
assert.ok(setup.includes('NullsoftInst'), 'NSIS signature');
assert.ok(setup.includes('level="asInvoker"'), 'per-user setup');
checkRelocations(bridge);
assert.ok(embeddedBridge(setup).equals(bridge), 'missing or changed bridge payload');
console.log('Embedded bridge matches the Rust build.');
