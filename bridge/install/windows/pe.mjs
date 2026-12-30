// The installer stores the bridge uncompressed. Use the same extraction at build and smoke test.
import assert from 'node:assert/strict';

export function embeddedBridge(setup) {
  for (let i = setup.indexOf('MZ', 2); i !== -1; i = setup.indexOf('MZ', i + 2)) {
    const bytes = setup.subarray(i);
    if (bytes.length < 64) continue;
    const pe = bytes.readUInt32LE(0x3c);
    const optional = pe + 24;
    if (optional + 160 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550 ||
        bytes.readUInt16LE(pe + 4) !== 0x8664 || bytes.readUInt16LE(optional) !== 0x20b ||
        bytes.readUInt16LE(optional + 68) !== 3) continue; // AMD64 PE32+ console

    const sections = optional + bytes.readUInt16LE(pe + 20);
    const count = bytes.readUInt16LE(pe + 6);
    let end = 0;
    for (let s = sections; s < sections + count * 40; s += 40) {
      end = Math.max(end, bytes.readUInt32LE(s + 20) + bytes.readUInt32LE(s + 16));
    }
    assert.ok(end >= sections + count * 40 && end <= bytes.length, 'invalid bridge size');
    return bytes.subarray(0, end);
  }
  assert.fail('no embedded Windows bridge');
}

// Windows applies these fixups before main. A 32-bit HIGHLOW can corrupt x64 code at startup.
export function checkRelocations(bytes) {
  const pe = bytes.readUInt32LE(0x3c);
  const optional = pe + 24;
  const sections = optional + bytes.readUInt16LE(pe + 20);
  const address = bytes.readUInt32LE(optional + 152);
  const size = bytes.readUInt32LE(optional + 156);
  assert.ok(address && size, 'no relocation table');
  for (let i = 0; i < bytes.readUInt16LE(pe + 6); i++) {
    const section = sections + i * 40;
    const offset = address - bytes.readUInt32LE(section + 12);
    if (offset < 0 || offset + size > bytes.readUInt32LE(section + 16)) continue;
    const start = bytes.readUInt32LE(section + 20) + offset;
    const end = start + size;
    assert.ok(end <= bytes.length, 'truncated relocation table');
    for (let block = start; block < end;) {
      assert.ok(block + 8 <= end, 'truncated relocation block');
      const length = bytes.readUInt32LE(block + 4);
      assert.ok(length >= 8 && length % 2 === 0 && block + length <= end, 'broken relocation block');
      for (let at = block + 8; at < block + length; at += 2) {
        const type = bytes.readUInt16LE(at) >> 12;
        assert.ok(type === 0 || type === 10, `unexpected relocation type ${type}. Check the Windows linker version.`);
      }
      block += length;
    }
    return;
  }
  assert.fail('relocation section not found');
}
