// Build a release from the four separate installers, or verify and copy a completed release.
//   node tools/package-bridge.mjs SOURCE OUTPUT
//   node tools/package-bridge.mjs --verify OUTPUT
import { createHash } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { crc32, gunzipSync, inflateSync } from 'node:zlib';

// Keep the same limits as the download in the editor.
const limit = 32 * 1024 * 1024;
const manifest = 'installers.json';
const targets = {
  macos: 'cauldron-bridge-macos.pkg',
  'windows-x64': 'cauldron-bridge-windows-x64.exe',
  'linux-x64': 'cauldron-bridge-linux-x64.tar.gz',
  'linux-arm64': 'cauldron-bridge-linux-arm64.tar.gz',
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Check the flat package's index and heap bounds without extracting or running it.
function checkMac(bytes) {
  if (bytes.length < 28 || bytes.toString('latin1', 0, 4) !== 'xar!' || bytes.readUInt16BE(6) !== 1) {
    throw new Error('Expected a macOS package');
  }
  const start = bytes.readUInt16BE(4);
  const heap = start + Number(bytes.readBigUInt64BE(8));
  if (start < 28 || heap >= bytes.length) throw new Error('Truncated package');
  const toc = inflateSync(bytes.subarray(start, heap), { maxOutputLength: 1024 * 1024 });
  if (toc.length !== Number(bytes.readBigUInt64BE(16))) throw new Error('Truncated package index');
  for (const name of ['Distribution', 'bridge.pkg', 'PackageInfo', 'Bom', 'Payload']) {
    if (!toc.includes('<name>' + name + '</name>')) throw new Error('Missing ' + name);
  }
  const data = toc.toString().match(/<data>.*?<\/data>/gs);
  if (!data) throw new Error('Empty package');
  for (const entry of data) {
    const offset = Number(/<offset>(\d+)<\/offset>/.exec(entry)?.[1]);
    const length = Number(/<length>(\d+)<\/length>/.exec(entry)?.[1]);
    if (!(heap + offset + length <= bytes.length)) throw new Error('Truncated package data');
  }
}

// PE32 NSIS launchers can carry the same PE32+ program as PE32+ launchers.
function isProgram(bytes, gui) {
  if (bytes.length < 64 || bytes.toString('latin1', 0, 2) !== 'MZ') return false;
  const pe = bytes.readUInt32LE(60);
  const optional = pe + 24;
  if (optional + 70 > bytes.length || bytes.toString('latin1', pe, pe + 4) !== 'PE\0\0') return false;
  const machine = bytes.readUInt16LE(pe + 4);
  const magic = bytes.readUInt16LE(optional);
  const x64 = machine === 0x8664 && magic === 0x20b;
  if (!x64 && !(gui && machine === 0x14c && magic === 0x10b)) return false;
  if (bytes.readUInt16LE(optional + 68) !== (gui ? 2 : 3)) return false;
  const count = bytes.readUInt16LE(pe + 6);
  const table = optional + bytes.readUInt16LE(pe + 20);
  if (!count || table + 40 * count > bytes.length) return false;
  for (let i = 0; i < count; i++) {
    const section = table + 40 * i;
    if (bytes.readUInt32LE(section + 20) + bytes.readUInt32LE(section + 16) > bytes.length) return false;
  }
  return true;
}

function checkWindows(bytes) {
  const start = bytes.indexOf('NullsoftInst') - 8;
  if (!isProgram(bytes, true) || start < 512 || start + 32 > bytes.length || bytes.readUInt32LE(start + 4) !== 0xdeadbeef ||
      !bytes.includes(Buffer.from('cauldron-bridge.exe', 'utf16le'))) throw new Error('Expected a Bridge NSIS installer');
  // NSIS excludes the first sector and its own four-byte trailer from the checksum.
  const end = start + bytes.readUInt32LE(start + 24);
  if (end > bytes.length || end < start + 32 || crc32(bytes.subarray(512, end - 4)) !== bytes.readUInt32LE(end - 4)) {
    throw new Error('Incomplete or corrupt NSIS installer');
  }
  // The Windows builder stores the payload uncompressed.
  const data = bytes.subarray(start + 28, end - 4);
  for (let i = data.indexOf('MZ'); i !== -1; i = data.indexOf('MZ', i + 2)) {
    if (isProgram(data.subarray(i), false)) return;
  }
  throw new Error('Missing Windows x64 program');
}

// Only the three USTAR entries written by the Linux builder are valid.
function checkLinux(bytes, target) {
  const tar = gunzipSync(bytes, { maxOutputLength: limit });
  const dir = 'cauldron-bridge-' + target + '/';
  const entries = new Map();
  let at = 0;
  for (let i = 0; i < 3; i++) {
    const header = tar.subarray(at, at + 512);
    const text = (offset, length) => header.toString('latin1', offset, offset + length).split('\0')[0];
    const octal = (offset, length) => Number('0o' + text(offset, length).trim());
    const name = text(0, 100);
    const size = octal(124, 12);
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (text(257, 6) !== 'ustar' || header[345] !== 0 || checksum !== octal(148, 8) ||
        octal(100, 8) !== 0o755 || text(156, 1) !== (name === dir ? '5' : '0') ||
        !(name === dir ? size === 0 : size > 0)) throw new Error('Invalid tar entry ' + name);
    at += 512;
    entries.set(name, tar.subarray(at, at + size));
    at += Math.ceil(size / 512) * 512;
  }
  if (!entries.has(dir) || tar.length < at + 1024 || tar.length % 512 || tar.subarray(at).some(Boolean)) {
    throw new Error('Invalid tar archive for ' + target);
  }
  const program = entries.get(dir + 'cauldron-bridge');
  const machine = target === 'linux-x64' ? 62 : 183;
  if (!program || program.length < 64 || program.toString('latin1', 0, 7) !== '\x7fELF\x02\x01\x01' ||
      ![2, 3].includes(program.readUInt16LE(16)) || program.readUInt16LE(18) !== machine) {
    throw new Error('Expected an ELF executable for ' + target);
  }
  const script = entries.get(dir + 'install.sh');
  if (!script?.toString().startsWith('#!/bin/sh\n') || !script.includes(digest(program))) {
    throw new Error('Missing or mismatched install.sh');
  }
}

async function read(path, max) {
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error('Expected a regular file: ' + path);
  if (!info.size || info.size > max) throw new Error('Invalid file size: ' + path);
  const data = await readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  if (data.length !== info.size) throw new Error('File changed during packaging: ' + path);
  return data;
}

async function inspect(source, allowRaw, staging) {
  if (!lstatSync(source).isDirectory()) throw new Error('Expected an installer directory: ' + source);
  const names = await readdir(source);
  const expected = Object.values(targets);
  const supplied = names.includes(manifest);
  if (!allowRaw || supplied) expected.push(manifest);
  for (const name of expected) {
    if (!names.includes(name)) throw new Error('Missing ' + name + ' in ' + source);
  }
  for (const name of names) {
    if (!expected.includes(name)) throw new Error('Unexpected installer file: ' + name);
  }

  const files = {};
  for (const [target, name] of Object.entries(targets)) {
    const data = await read(join(source, name), limit);
    try {
      if (target === 'macos') checkMac(data);
      else if (target === 'windows-x64') checkWindows(data);
      else checkLinux(data, target);
    } catch (error) {
      throw new Error(name + ': ' + error.message, { cause: error });
    }
    files[target] = { bytes: data.length, sha256: digest(data) };
    if (staging) await writeFile(join(staging, name), data, { flag: 'wx' });
  }
  const result = { version: 1, files };
  let json = JSON.stringify(result, null, 2) + '\n';
  if (supplied) {
    json = await read(join(source, manifest), 16 * 1024);
    let parsed;
    try {
      parsed = JSON.parse(json);
    } catch (error) {
      throw new Error('Invalid ' + manifest, { cause: error });
    }
    if (!isDeepStrictEqual(parsed, result)) throw new Error('Mismatched ' + manifest + ' in ' + source);
  }
  if (staging) await writeFile(join(staging, manifest), json, { flag: 'wx' });
  return result;
}

export async function verifyBridge(source, { allowRaw = false } = {}) {
  return inspect(resolve(source), allowRaw);
}

export async function packageBridge(source, output) {
  const input = resolve(source);
  const dest = resolve(output);
  const parent = dirname(dest);
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || (await readdir(dest)).length)) {
    throw new Error('Expected an empty output directory: ' + dest);
  }
  let ancestor = parent;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  if (await realpath(input) === await realpath(ancestor)) throw new Error('Output must be outside the installer directory');
  await mkdir(parent, { recursive: true });

  // Publish all five files together. Never remove a caller's directory on failure.
  const temp = await mkdtemp(join(parent, '.bridge-'));
  try {
    const result = await inspect(input, true, temp);
    await rename(temp, dest);
    return result;
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [source, output] = process.argv.slice(2);
  if (!source || !output || process.argv.length !== 4) {
    console.error('Usage: node tools/package-bridge.mjs SOURCE OUTPUT | --verify OUTPUT');
    process.exitCode = 2;
  } else {
    try {
      if (source === '--verify') await verifyBridge(output);
      else await packageBridge(source, output);
      console.log('Verified Bridge installers in ' + output);
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
