// Format fixtures only. No installer or embedded program here can run.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, deflateSync, gzipSync } from 'node:zlib';
import { writeTar } from '../../cli/tools/archive.ts';

function macos() {
  const toc = Buffer.from('<xar><toc><file><name>Distribution</name></file><file><name>bridge.pkg</name>' +
    '<file><name>PackageInfo</name></file><file><name>Bom</name></file>' +
    '<file><name>Payload</name><data><offset>0</offset><length>7</length></data></file></file></toc></xar>');
  const compressed = deflateSync(toc);
  const header = Buffer.alloc(28);
  header.write('xar!');
  header.writeUInt16BE(28, 4);
  header.writeUInt16BE(1, 6);
  header.writeBigUInt64BE(BigInt(compressed.length), 8);
  header.writeBigUInt64BE(BigInt(toc.length), 16);
  return Buffer.concat([header, compressed, Buffer.from('payload')]);
}

function image(machine, subsystem) {
  const image = Buffer.alloc(1024);
  image.write('MZ');
  image.writeUInt32LE(64, 60);
  image.write('PE\0\0', 64);
  image.writeUInt16LE(machine, 68);
  image.writeUInt16LE(1, 70);
  const size = machine === 0x14c ? 224 : 240;
  image.writeUInt16LE(size, 84);
  image.writeUInt16LE(machine === 0x14c ? 0x10b : 0x20b, 88);
  image.writeUInt16LE(subsystem, 88 + 68);
  image.writeUInt32LE(512, 88 + size + 16);
  image.writeUInt32LE(512, 88 + size + 20);
  return image;
}

export function windows(stub = 0x8664, payload = 0x8664) {
  const header = Buffer.alloc(28);
  header.writeUInt32LE(0xdeadbeef, 4);
  header.write('NullsoftInst', 8);
  const name = Buffer.from('cauldron-bridge.exe\0', 'utf16le');
  header.writeUInt32LE(name.length, 20);
  const inner = image(payload, 3);
  header.writeUInt32LE(header.length + name.length + inner.length + 4, 24);
  const setup = Buffer.concat([image(stub, 2), header, name, inner, Buffer.alloc(4)]);
  setup.writeUInt32LE(crc32(setup.subarray(512, -4)), setup.length - 4);
  return setup;
}

export function linux(arch, machine = arch === 'x64' ? 62 : 183, change = () => {}) {
  const program = Buffer.alloc(64);
  program.write('\x7fELF\x02\x01\x01');
  program.writeUInt16LE(3, 16);
  program.writeUInt16LE(machine, 18);
  const hash = createHash('sha256').update(program).digest('hex');
  const dir = 'cauldron-bridge-linux-' + arch;
  const files = [
    { path: dir, mode: 0o755 },
    { path: dir + '/cauldron-bridge', mode: 0o755, content: program },
    { path: dir + '/install.sh', mode: 0o755, content: Buffer.from('#!/bin/sh\nsha256=' + hash + '\n') },
  ];
  change(files);
  return gzipSync(writeTar(files));
}

export async function writeInstallers(dir) {
  await mkdir(dir, { recursive: true });
  const write = (name, bytes) => writeFile(join(dir, 'cauldron-bridge-' + name), bytes);
  await write('macos.pkg', macos());
  await write('windows-x64.exe', windows());
  await write('linux-x64.tar.gz', linux('x64'));
  await write('linux-arm64.tar.gz', linux('arm64'));
}
